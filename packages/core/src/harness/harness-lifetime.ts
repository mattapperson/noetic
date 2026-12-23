import { runEvery } from '../connections/settle';
import { acpSessionsOf } from '../runtime/acp-session-store';
import { heldCallsOf } from '../runtime/held-calls';
import { isHarnessClosing, setHarnessInternals } from '../util/harness-internals';

export { isHarnessClosing };

/**
 * Stop external work in every scope, even when one close fails. A connection lost from here
 * on was lost to it. Every agent goes at once, before `cleanup` takes its time: a turn this
 * cuts off would leave its agent running for another host, and out of reach here.
 */
export async function closeHarness(
  harness: Parameters<typeof heldCallsOf>[0],
  cleanup: ReadonlyArray<() => Promise<void>>,
): Promise<void> {
  setHarnessInternals(harness, {
    closing: true,
  });
  const agentsClosed = acpSessionsOf(harness).closeAll();
  heldCallsOf(harness).releaseWatches();
  await runEvery([
    ...cleanup,
    () => agentsClosed,
  ]);
}

/** The run owns its ACP sessions until its outermost step returns. */
export function closeRunAgents(
  harness: Parameters<typeof acpSessionsOf>[0],
  executionId: string,
): Promise<void> {
  return acpSessionsOf(harness).closeOwnedBy(executionId);
}

/** Named ACP sessions belong to the thread even when they outlive a run. */
export function closeThreadAgents(harness: object, threadId: string): Promise<void> {
  return acpSessionsOf(harness).closeThread(threadId);
}
