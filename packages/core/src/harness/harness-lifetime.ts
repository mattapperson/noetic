import { runEvery } from '../connections/settle';
import { acpSessionsOf } from '../runtime/acp-session-store';
import { heldCallsOf } from '../runtime/held-calls';
import { isHarnessClosing, setHarnessInternals } from '../util/harness-internals';

/**
 * Record that `harness` is closing: a connection lost from here on was lost to it, and it
 * starts no agent.
 */
export function markClosing(harness: object): void {
  setHarnessInternals(harness, {
    closing: true,
  });
  acpSessionsOf(harness).stopOpening();
}

export { isHarnessClosing };

/** Stop external work in every scope, even when one close fails. */
export async function closeHarness(
  harness: Parameters<typeof heldCallsOf>[0],
  cleanup: ReadonlyArray<() => Promise<void>>,
): Promise<void> {
  heldCallsOf(harness).releaseWatches();
  await runEvery([
    ...cleanup,
    () => acpSessionsOf(harness).closeAll(),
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
