import type { FunctionCallItem, FunctionCallOutputItem } from '@noetic-tools/types';

/** What the model is told of a tool call that never started, and that it is still to ask for if it needs it. */
const NOT_RUN =
  'Not run: the turn was cut off before it started. Ask for it again if it is still needed.';

const notRunId = (callId: unknown): string => `not-run-${callId}`;

/**
 * What the model is told of `call`, which is known not to have started, when it cannot be left out.
 * It is no result of the call: whatever asks if a call finished looks at `isNotRun`.
 */
export function notRunResult({ callId }: FunctionCallItem): FunctionCallOutputItem {
  return {
    id: notRunId(callId),
    type: 'function_call_output',
    status: 'incomplete',
    callId,
    output: NOT_RUN,
  };
}

/**
 * Whether the item is a `notRunResult`, also once it was stored and read. A tool's result has a
 * random id, and no provider is sent this one.
 */
export function isNotRun(item: {
  readonly type: string;
  readonly id?: unknown;
  readonly status?: unknown;
  readonly callId?: unknown;
}): boolean {
  return (
    item.type === 'function_call_output' &&
    item.status === 'incomplete' &&
    item.id === notRunId(item.callId)
  );
}
