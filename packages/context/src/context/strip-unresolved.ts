/**
 * What makes a conversation one that providers take. They refuse:
 *
 * - a `function_call` without its `function_call_output`, or the other way round;
 * - reasoning without what it led to. A run of reasoning items belongs to what the model said right
 *   after it, and is sent back whole and in place, or not at all.
 *
 * Reasoning that led to several things is kept with all of them, or goes with all of them. What
 * providers do when only one of several calls is missing is undocumented, and was not tried here:
 * this is the form that both known rules allow. So a call without a result gets one when something
 * else of its group stays, and is left out otherwise.
 *
 * Whatever keeps, resumes or takes over part of a model's answer leaves such items behind, as does
 * a crash or a slice of the history. All of these functions are pure and keep the order.
 */

import type { FunctionCallItem, FunctionCallOutputItem, Item } from '@noetic-tools/types';

/** What is looked at of an item, so that recorded ones need not be parsed. */
interface ItemShape {
  readonly type: string;
  readonly role?: unknown;
}

/** Whether the item is the framework's own, which no provider is sent. */
const isUnsent = ({ type }: ItemShape): boolean => type.startsWith('noetic:');

/** Whether the model said it: a call, a message of its own, a search it had made. */
const isOfModel = ({ type, role }: ItemShape): boolean =>
  type !== 'function_call_output' && (type !== 'message' || role === 'assistant');

/**
 * @internal
 * `items` without those that `isLeftOut`, and without the reasoning that led to nothing else.
 */
export function withoutLoneReasoning<T extends ItemShape>(
  items: ReadonlyArray<T>,
  isLeftOut: (item: T) => boolean = () => false,
): T[] {
  const kept: T[] = [];
  // From the end: whether the reasoning that comes next led to something, and was the last looked at.
  let leads = false;
  let isInReasoning = false;
  for (const item of items.toReversed()) {
    if (isUnsent(item)) {
      kept.push(item);
      continue;
    }
    if (item.type === 'reasoning') {
      isInReasoning = true;
      if (leads) {
        kept.push(item);
      }
      continue;
    }
    if (isLeftOut(item)) {
      // What follows it counts, unless that has reasoning of its own.
      leads &&= !isInReasoning;
    } else {
      leads = isOfModel(item);
      kept.push(item);
    }
    isInReasoning = false;
  }
  return kept.reverse();
}

/**
 * @internal
 * The items that `isLeftOut` would take from a group whose reasoning stays, by the last item that
 * the model said in it: they have to stay, with a result. A group is a run of reasoning and all that
 * the model said after it, up to other reasoning, a result or a message of someone else.
 */
export function neededInGroups<T extends ItemShape>(
  items: ReadonlyArray<T>,
  isLeftOut: (item: T) => boolean,
): Map<T, T[]> {
  const needed = new Map<T, T[]>();
  let group: T[] | undefined;
  const close = (): void => {
    const last = group?.at(-1);
    const out = group?.filter(isLeftOut) ?? [];
    if (last && out.length > 0 && out.length < (group?.length ?? 0)) {
      needed.set(last, out);
    }
    group = undefined;
  };
  for (const item of items) {
    if (item.type === 'reasoning') {
      close();
      group = [];
      continue;
    }
    if (isUnsent(item)) {
      continue;
    }
    if (isOfModel(item)) {
      group?.push(item);
      continue;
    }
    if (!isLeftOut(item)) {
      close();
    }
  }
  close();
  return needed;
}

/** What the model is told of a call that nothing is known of. */
const NO_RESULT = 'No result is on record. It may have taken effect.';

const isCall = (item: Item): item is FunctionCallItem => item.type === 'function_call';

function noResultOf({ callId }: FunctionCallItem): FunctionCallOutputItem {
  return {
    id: `no-result-${callId}`,
    type: 'function_call_output',
    status: 'incomplete',
    callId,
    output: NO_RESULT,
  };
}

/** What `CallsOfResults` knows of the last call with an id. */
interface LastCall {
  readonly last: FunctionCallItem;
  /** The calls of its round with that id that have no result yet. */
  readonly open: FunctionCallItem[];
  readonly round: number;
}

/**
 * @internal
 * Tells whose result each result is, for one item of a history after the other. A call id can come
 * again in a later round, so a result is one of the last call before it with its id, and never of
 * one that an earlier round left open. Two calls of one round can have the same id too, and a result
 * each.
 */
export class CallsOfResults {
  private readonly calls = new Map<string, LastCall>();
  private round = 0;
  private isRoundOver = false;

  /**
   * For a result: the last call before it with its id, and the call it `answers`, unless that has a
   * result. `undefined` when there is no such call, and for any other item.
   */
  next(item: Item):
    | {
        last: FunctionCallItem;
        answers?: FunctionCallItem;
      }
    | undefined {
    if (isOfModel(item)) {
      this.round += this.isRoundOver ? 1 : 0;
      this.isRoundOver = false;
      if (isCall(item)) {
        this.note(item);
      }
      return undefined;
    }
    this.isRoundOver = true;
    const known = item.type === 'function_call_output' ? this.calls.get(item.callId) : undefined;
    return (
      known && {
        last: known.last,
        answers: known.open.pop(),
      }
    );
  }

  private note(call: FunctionCallItem): void {
    const { round } = this;
    const known = this.calls.get(call.callId);
    this.calls.set(call.callId, {
      last: call,
      open: [
        ...(known?.round === round ? known.open : []),
        call,
      ],
      round,
    });
  }
}

/**
 * @internal
 * The calls in `items` without a result, and the results that are of no call or of one that has one.
 */
export function unresolvedIn(items: ReadonlyArray<Item>): Set<Item> {
  const unresolved = new Set<Item>();
  const calls = new CallsOfResults();
  for (const item of items) {
    const result = calls.next(item);
    if (result?.answers) {
      unresolved.delete(result.answers);
      continue;
    }
    if (isCall(item) || item.type === 'function_call_output') {
      unresolved.add(item);
    }
  }
  return unresolved;
}

/**
 * @public
 * Make a history one that providers take. Drops a call without a result, a result without a call,
 * and reasoning that led to nothing that is left.
 *
 * It can also **add** a result. A call without one stays when something else that the same reasoning
 * led to stays, and is then answered with "No result is on record. It may have taken effect.", right
 * after what the model said there. So the list can be longer than `items`. That result is only for
 * the model to read. Don't store it as what the call returned.
 */
export function stripUnresolvedToolCalls(items: ReadonlyArray<Item>): Item[] {
  const unresolved = unresolvedIn(items);
  const needed = neededInGroups(items, (item) => unresolved.has(item));
  for (const item of [
    ...needed.values(),
  ].flat()) {
    unresolved.delete(item);
  }
  return withoutLoneReasoning(items, (item) => unresolved.has(item)).flatMap((item) => [
    item,
    ...(needed.get(item) ?? []).filter(isCall).map(noResultOf),
  ]);
}

/**
 * @internal
 * As `stripUnresolvedToolCalls`, for a history that must stay within a limit: `fits` says whether it
 * does. When a result that was added takes it over, the oldest items go until it does not.
 */
export function stripToFit(
  items: ReadonlyArray<Item>,
  fits: (items: ReadonlyArray<Item>) => boolean,
): Item[] {
  let kept = stripUnresolvedToolCalls(items);
  for (let start = 1; kept.length > 0 && !fits(kept); start += 1) {
    kept = stripUnresolvedToolCalls(items.slice(start));
  }
  return kept;
}
