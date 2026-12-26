import { unresolvedIn } from '@noetic-tools/context';
import type { FunctionCallItem, FunctionCallOutputItem, Item } from '@noetic-tools/types';
import { isNotRun } from './not-run';

/** What the model is told of a tool call that never started. */
const NEVER_RAN = 'Cancelled before it ran.';
/** What it is told of one that had started, or may have. */
const MAY_HAVE_RUN = 'Interrupted while it was running. It may have taken effect.';

const cancelledId = (callId: unknown): string => `cancelled-${callId}`;

/** Whether the item is what the model is told in place of a result, and no result that anything gave. */
export function isStandIn(item: FunctionCallOutputItem): boolean {
  return isNotRun(item) || (item.status === 'incomplete' && item.id === cancelledId(item.callId));
}

/** The calls in `items` that have no result there. */
export function unansweredCalls(items: ReadonlyArray<Item>): FunctionCallItem[] {
  return [
    ...unresolvedIn(items),
  ].filter((item) => item.type === 'function_call');
}

/**
 * `items`, and after them what the model is told of each tool call without a result, by whether
 * it `mayHaveBegun`: no provider accepts those in history.
 */
export async function withEveryCallAnswered(
  items: ReadonlyArray<Item>,
  mayHaveBegun: (call: FunctionCallItem) => Promise<boolean>,
): Promise<Item[]> {
  const all = [
    ...items,
  ];
  for (const call of unansweredCalls(items)) {
    const { callId } = call;
    all.push({
      id: cancelledId(callId),
      type: 'function_call_output',
      status: 'incomplete',
      callId,
      output: (await mayHaveBegun(call)) ? MAY_HAVE_RUN : NEVER_RAN,
    });
  }
  return all;
}
