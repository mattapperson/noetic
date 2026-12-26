/**
 * A caller can send the result of a call that has one in the conversation: what the tool gave, or
 * what the model was told in its place (spec 08 § Valid history). A call has one result, so the late
 * one is told in a message instead. So is one for a call that the conversation does not have.
 */

import { CallsOfResults } from '@noetic-tools/context';
import type { FunctionCallOutputItem, InputMessageItem, Item } from '@noetic-tools/types';
import { outputText } from '../builders/output-text';
import { isStandIn } from '../util/answered-calls';
import { isNotRun } from '../util/not-run';

/** The last call that the conversation has with an id. */
interface Known {
  name: string;
  /** Whether its result says that it was not run. */
  isNotRun: boolean;
}

/** The result of a call that the conversation had in a message before it had the call. */
const TOLD_BEFORE = 'The result of this call came before it, in a message of the user.';

/** How a message starts that tells of a result whose call the conversation does not have. */
const loneText = (callId: string): string =>
  `A result for a call that is not in this conversation (${callId}): `;

const isResult = (item: Item): item is FunctionCallOutputItem =>
  item.type === 'function_call_output';

/** It keeps its id, so a steer that holds it is still found in the conversation. */
function toldOf({ id, callId, output }: FunctionCallOutputItem, known?: Known): InputMessageItem {
  const before = known?.isNotRun ? 'it was recorded as not run' : 'another was recorded';
  const what = known
    ? `A result for the call ${known.name} (${callId}) came after ${before}: `
    : loneText(callId);
  return {
    id,
    type: 'message',
    role: 'user',
    status: 'completed',
    content: [
      {
        type: 'input_text',
        text: `${what}${outputText(output)}`,
      },
    ],
  };
}

/**
 * `items`, which go `behind` those of the conversation, with each result of a call that has one by
 * then as a message of the user's, and each one whose call is in neither. That is so of what a caller
 * sends. With `isLoneKept` the second kind stays as it is.
 */
export function withLateResultsTold(
  items: ReadonlyArray<Item>,
  behind: ReadonlyArray<Item> = [],
  {
    isLoneKept = false,
  }: {
    isLoneKept?: boolean;
  } = {},
): Item[] {
  if (!items.some(isResult)) {
    return [
      ...items,
    ];
  }
  const calls = new CallsOfResults();
  const notRun = new Set<Item>();
  const told = (item: Item): Item => {
    const result = calls.next(item);
    if (!isResult(item)) {
      return item;
    }
    if (!result) {
      return isLoneKept ? item : toldOf(item);
    }
    const { last, answers } = result;
    if (!answers) {
      return toldOf(item, {
        name: last.name,
        isNotRun: notRun.has(last),
      });
    }
    if (isNotRun(item)) {
      notRun.add(answers);
    }
    return item;
  };
  behind.forEach(told);
  return items.map(told);
}

/** Whether one of `items` is a message that tells of a result for `callId`, whose call was not there. */
const isToldIn = (items: ReadonlyArray<Item>, callId: string): boolean =>
  items.some(
    (item) =>
      item.type === 'message' &&
      item.role === 'user' &&
      item.content.some(
        (part) => part.type === 'input_text' && part.text.startsWith(loneText(callId)),
      ),
  );

/**
 * `items`, which go `behind` those of the conversation, with the work of a turn that comes back. Its
 * caller can have sent the result of a call before anything knew of the call, and that is the call's
 * result, in its place. Told that the call was not run, the model would ask for it once more. One that
 * the conversation has in a message by then stays there, as earlier requests had it.
 */
export function withResultsInPlace(
  items: ReadonlyArray<Item>,
  behind: ReadonlyArray<Item>,
): Item[] {
  const calls = new CallsOfResults();
  for (const item of behind) {
    calls.next(item);
  }
  const early = new Map<string, FunctionCallOutputItem>();
  const placed = new Map<Item, Item | undefined>();
  for (const item of items) {
    const known = calls.next(item);
    if (!isResult(item)) {
      continue;
    }
    if (!known) {
      early.set(item.callId, item);
      continue;
    }
    if (!isStandIn(item)) {
      continue;
    }
    const sent = early.get(item.callId);
    if (sent) {
      early.delete(item.callId);
      placed.set(sent, undefined);
      placed.set(item, sent);
      continue;
    }
    // An earlier call with this id is not the one that this result was sent for.
    const isFirst = !behind.some(
      (other) => other.type === 'function_call' && other.callId === item.callId,
    );
    if (isFirst && isToldIn(behind, item.callId)) {
      placed.set(item, {
        ...item,
        id: `told-${item.callId}`,
        status: 'completed',
        output: TOLD_BEFORE,
      });
    }
  }
  return items.flatMap((item) => (placed.has(item) ? (placed.get(item) ?? []) : item));
}
