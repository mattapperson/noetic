/** Errors of a tool's work that are no result of the tool (spec 23a § Steps that a tool runs). */

import type { NoeticError } from '@noetic-tools/types';
import { isAcpConnectError, isNoeticError } from '@noetic-tools/types';
import { isHarnessClosing } from '../util/harness-internals';

/**
 * The connection was gone, or went away while the provider served the request, or an
 * agent's connection ended before it was sent the step's prompt.
 */
export function isLostConnection(error: NoeticError): boolean {
  return (
    error.kind === 'connection_unavailable' ||
    (error.kind === 'connection_failed' && error.error.code === 'unavailable') ||
    (error.kind === 'step_failed' && isAcpConnectError(error.cause) && error.cause.unsent)
  );
}

/**
 * Whether what a tool threw is no result of the tool: it ends the turn, or holds the open
 * graph's path. A step that the tool ran and this turn's storage refused is one: told of it, the
 * model would have the tool do again what it did. Another harness's storage is the tool's matter.
 * So is a connection that `harness.close()` took away: the turn goes on elsewhere. And so is a call that
 * may be one which its code sent before: the model would have the tool make it once more.
 */
export function isPastTool(
  error: unknown,
  run: {
    readonly harness: unknown;
    /** Whether another harness can go on with it. */
    readonly isOnRecord: boolean;
    /** What the turn's records go under. */
    readonly executionIds: ReadonlyArray<string | undefined>;
  },
): boolean {
  if (!isNoeticError(error)) {
    return false;
  }
  const { noeticError } = error;
  if (
    noeticError.kind === 'ledger_write_failed' ||
    noeticError.kind === 'turn_stuck' ||
    noeticError.kind === 'lease_lost'
  ) {
    return run.executionIds.includes(noeticError.executionId);
  }
  if (noeticError.kind === 'connection_outcome_unknown' && noeticError.changed !== undefined) {
    // Its key begins with the execution that sent it.
    return run.executionIds.some((id) => noeticError.key.startsWith(`${id}:`));
  }
  return (
    noeticError.kind === 'replay_diverged' ||
    (run.isOnRecord && isHarnessClosing(run.harness) && isLostConnection(noeticError))
  );
}
