/**
 * What the three modes of `inParallel` share: a run of its paths, how paths are cancelled,
 * and when a replay leaves its recording (spec 39).
 */

import type { Context, ExecuteStepFn, NoeticError, Step } from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import type { ContextImpl } from '../runtime/context-impl';
import { rootIdOf } from '../runtime/context-impl';
import { taintCassette } from '../runtime/durable/cassette-helpers';
import { replayDivergedError } from '../runtime/durable/cassette-policy';
import { ledgerWriteFailed } from '../runtime/durable/turn-storage';
import type { ParallelCassetteController } from './cassette-parallel';
import type { PathHolds } from './parallel-boundary';

//#region Types

/** A path that is given to a graph while it is open. */
export interface AddedPath<TContext, I, O> {
  readonly step: Step<TContext, I, O>;
  /** The ids of the paths it waits for, when it takes their outputs. */
  readonly dependsOn: ReadonlyArray<string> | undefined;
}

/** What running the paths of an `inParallel` step takes. */
export interface PathRun<TContext, I, O> {
  paths: Step<TContext, I, O>[];
  input: I;
  ctx: Context<TContext>;
  childContexts: ContextImpl[];
  /** Per path, the indices of the paths it depends on. Absent when no path can have any. */
  dependsOn: Array<ReadonlyArray<number> | undefined> | undefined;
  executeStep: ExecuteStepFn;
  concurrency: number;
  cassette: ParallelCassetteController | undefined;
  holds: PathHolds;
  /** Gives path `index` a context as new, to run once more. */
  renewChild(index: number): Promise<ContextImpl>;
  /** Gives the run more paths, after those it has. Resolves the index of the first. */
  addPaths(added: ReadonlyArray<AddedPath<TContext, I, O>>): number;
  /** Registers what to do once the step has been recorded, or has not (see `StepKindScope`). */
  onRecorded?(cleanup: (stored: boolean, failed: boolean) => Promise<void>): void;
}

/** The part of a run that says how the recording being replayed saw its paths settle. */
type ReplayedPaths = Pick<PathRun<unknown, unknown, unknown>, 'cassette' | 'childContexts'>;

export interface StepError {
  stepId: string;
  error: NoeticError;
}

//#endregion

//#region Public API

/** Aborts every path but `index`, or those of them that `canAbort` accepts. */
export function abortOthers(
  childContexts: ReadonlyArray<ContextImpl>,
  index: number,
  {
    reason,
    canAbort,
  }: {
    reason: string;
    canAbort?(path: number): boolean;
  },
): void {
  for (const [path, child] of childContexts.entries()) {
    if (path !== index && canAbort?.(path) !== false) {
      child.abort(reason);
    }
  }
}

/**
 * True for a path the recording cancelled. Its replay is put off: what cancelled it then
 * should do so again.
 */
export function wasCancelled({ cassette, childContexts }: ReplayedPaths, index: number): boolean {
  return (
    cassette?.recorded?.outcomes[index] === 'cancelled' && !childContexts[index].cassetteTainted
  );
}

/**
 * Runs the paths at `indices` live after all: the recording cancelled them, and this run
 * needs them. Returns the error to fail with instead in strict mode.
 */
export function leaveRecording<TContext, I, O>(
  { ctx, cassette, childContexts }: PathRun<TContext, I, O>,
  stepId: string,
  indices: ReadonlyArray<number>,
): NoeticErrorImpl | undefined {
  const divergence = {
    expected: cassette?.recorded?.outcomes,
    actual: 'deferred_legs_needed',
  };
  if (cassette?.turn.strict) {
    return cassette.turn.latchStrict(
      replayDivergedError({
        threadId: cassette.turn.threadId,
        path: cassette.path,
        stepId,
        reason: 'request_changed',
        diff: divergence,
      }),
    );
  }
  taintCassette(ctx, {
    path: cassette?.path,
    stepId,
    reason: 'request_changed',
    ...divergence,
  });
  for (const index of indices) {
    childContexts[index].cassetteTainted = true;
  }
  return undefined;
}

/**
 * Reads or writes, with `work`, what storage holds of a run, under the turn's lease. Storage
 * that fails cuts the turn, as it does for the ledger, so that a later run goes by what was
 * stored. Without a lease nothing would run the turn again, so the error stays as it is.
 */
export async function underLease<TContext, I, O, T>(
  { ctx }: Pick<PathRun<TContext, I, O>, 'ctx'>,
  work: () => Promise<T>,
): Promise<T> {
  const { ledger } = frameworkCast<ContextImpl>(ctx);
  try {
    await ledger?.verifyHeld();
    const result = await work();
    await ledger?.verifyHeld();
    return result;
  } catch (error) {
    if (!ledger?.isLeased) {
      throw error;
    }
    throw ledgerWriteFailed(
      rootIdOf(frameworkCast<Context>(ctx)),
      frameworkCast<ContextImpl>(ctx).currentPath(),
      error,
    );
  }
}

/** @throws `cancelled` when the parent was aborted while its paths ran: the whole step is (spec 09). */
export function assertParentRunning<TContext>(ctx: Context<TContext>): void {
  if (ctx.aborted) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: ctx.abortReason ?? 'context aborted',
    });
  }
}

//#endregion
