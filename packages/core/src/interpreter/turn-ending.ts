/**
 * Errors that end the whole turn, whichever step they surface in (spec 23
 * § Versions, § One writer per turn). A step that retries, wraps, collects or
 * skips its children's errors must let these through as they are: the harness
 * reads the kind to know why the turn stopped, and a retry could not help.
 */

import type { Context, NoeticError, TurnCutReason } from '@noetic-tools/types';
import { isAcpConnectError, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { TURN_CUT_ABORT } from '../runtime/durable/parking';
import { RefusedEntry } from '../runtime/durable/step-ledger';
import { harnessInternal } from '../util/harness-internals';
import { rootOf } from '../util/root-context';
import { isContextImpl } from './typeguards';

/** @internal The kinds that end a turn. */
export const TURN_ENDING_KINDS: ReadonlySet<string> = new Set([
  'turn_stuck',
  'lease_lost',
  'ledger_write_failed',
  'acp_link_lost',
  'acp_outcome_unknown',
  'connection_outcome_unknown',
  'subprocess_outcome_unknown',
  'replay_diverged',
]);

/** Why paths are aborted when a sibling's error ends the turn, or closing the harness cut it off. */
const TURN_ENDED_ABORT: string = 'parallel path failed';

/** Why paths are aborted when a sibling's error holds the open graph's path that they are in. */
const PATH_HELD_ABORT = 'enclosing path held';

/** Why the other paths of a race are aborted once one has won. */
export const RACE_LOST_ABORT = 'race lost';

type ErrorTest = (error: NoeticError) => boolean;

const endsTurn: ErrorTest = (error) => TURN_ENDING_KINDS.has(error.kind);

/**
 * The connection was gone, or went away while the provider served the request, or an
 * agent's connection ended before it was sent the step's prompt.
 */
const lostConnection: ErrorTest = (error) =>
  error.kind === 'connection_unavailable' ||
  (error.kind === 'connection_failed' && error.error.code === 'unavailable') ||
  (error.kind === 'step_failed' && isAcpConnectError(error.cause) && error.cause.unsent);

/** `error`, or the first error it wraps, that passes `test`. */
function findWrapped(error: NoeticError, test: ErrorTest): NoeticError | undefined {
  if (test(error)) {
    return error;
  }
  if (error.kind === 'fork_partial') {
    for (const failure of error.failed) {
      const found = findWrapped(failure.error, test);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (error.kind === 'step_failed') {
    return isNoeticError(error.cause) ? findWrapped(error.cause.noeticError, test) : undefined;
  }
  return undefined;
}

function findError(error: unknown, test: ErrorTest): NoeticErrorImpl | undefined {
  if (!isNoeticError(error)) {
    return undefined;
  }
  const found = findWrapped(error.noeticError, test);
  if (!found) {
    return undefined;
  }
  return found === error.noeticError ? error : new NoeticErrorImpl(found);
}

/**
 * @internal
 * The turn-ending error inside `error`, when there is one: `error` itself, the
 * cause of a `step_failed`, or a path's failure folded into a `fork_partial`.
 */
export function turnEndingIn(error: unknown): NoeticErrorImpl | undefined {
  return findError(error, endsTurn);
}

/** The lost connection inside `error`, when `harness.close()` is what took it away. */
function closeCutIn(error: unknown, ctx: Context): NoeticErrorImpl | undefined {
  return harnessInternal<true>(ctx.harness, 'closing')
    ? findError(error, lostConnection)
    : undefined;
}

/**
 * @internal
 * The error no step may retry, skip or take as a path's result: one that ends the turn, or
 * a connection that `harness.close()` took away while the step used it.
 */
export function runStopIn(error: unknown, ctx: Context): NoeticErrorImpl | undefined {
  return turnEndingIn(error) ?? closeCutIn(error, ctx);
}

/** What step `stepId` failed with, as a Noetic error: anything else thrown becomes a `step_failed`. */
export function toNoeticError(err: unknown, stepId: string): NoeticError {
  if (isNoeticError(err)) {
    return err.noeticError;
  }
  return {
    kind: 'step_failed',
    stepId,
    cause: err instanceof Error ? err : new Error(String(err)),
    retriesExhausted: false,
  };
}

/** A cut is an interruption the harness can resume from its ledger. */
export function cutReasonOf(error: unknown): TurnCutReason | undefined {
  const failure = turnEndingIn(error)?.noeticError;
  switch (failure?.kind) {
    case 'lease_lost':
    case 'ledger_write_failed':
    case 'acp_link_lost':
      return failure.kind;
    case 'connection_outcome_unknown':
      return failure.retry === undefined ? undefined : failure.kind;
  }
}

/**
 * True for an error that says an effect may or may not have landed, and that nothing can
 * find out by itself, or that storage refuses what a step gave. A person can put it right, so an open graph holds the path (spec 03 § Open Graphs).
 */
export function needsPerson(error: NoeticErrorImpl): boolean {
  return (
    refusedEntryIn(error) !== undefined ||
    (error.noeticError.kind.endsWith('_outcome_unknown') && cutReasonOf(error) === undefined)
  );
}

/** What storage refused to keep of a path of an open graph, when `error` says so. */
export function refusedEntryIn(error: unknown): RefusedEntry | undefined {
  const failure = turnEndingIn(error)?.noeticError;
  return failure?.kind === 'ledger_write_failed' && failure.cause instanceof RefusedEntry
    ? failure.cause
    : undefined;
}

/** True when a later process can go on with the run. An invocation ends as failed with its turn. */
function isResumable(ctx: Context): boolean {
  const root = rootOf(ctx);
  return isContextImpl(root) && root.ledger !== undefined && root.invocationId === undefined;
}

/**
 * Why the siblings of a path that failed with `error` are aborted: `failed` when the error
 * is the path's own and the run may go on. Live external work is left for the next owner when
 * the error cuts the turn, or when the harness closes on a run a later process can resume.
 */
export function siblingAbort(error: unknown, ctx: Context, failed = TURN_ENDED_ABORT): string {
  if (refusedEntryIn(error)) {
    // Only the path is over for now, not the turn: what its steps hold goes, as for a failure.
    return PATH_HELD_ABORT;
  }
  if (cutReasonOf(error) || (isResumable(ctx) && closeCutIn(error, ctx))) {
    return TURN_CUT_ABORT;
  }
  return runStopIn(error, ctx) ? TURN_ENDED_ABORT : failed;
}

/**
 * True when the whole run was aborted (parked, interrupted, cancelled) or a sibling's error
 * ends it, false when only `ctx` was, as by a sibling's own failure.
 */
export function isRunStopping(ctx: Context): boolean {
  return (
    rootOf(ctx).aborted ||
    ctx.abortReason === TURN_CUT_ABORT ||
    ctx.abortReason === TURN_ENDED_ABORT
  );
}
