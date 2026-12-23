/**
 * The `all` and `settle` modes of `inParallel`: both run every path, `all` until one fails
 * and `settle` whatever fails.
 */

import type {
  Context,
  DependentPathInput,
  SettleResult,
  StepInParallelAll,
  StepInParallelSettle,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { NoeticAttr } from '../observability/genai-attributes';
import type { ContextImpl } from '../runtime/context-impl';
import { taintCassette } from '../runtime/durable/cassette-helpers';
import { releasePathLeases } from './connection-steps';
import { OpenGraph } from './parallel-open';
import type { PathRun, StepError } from './parallel-run';
import { abortOthers, assertParentRunning, leaveRecording, wasCancelled } from './parallel-run';
import { dropFailures } from './path-failures';
import { startedPaths } from './path-progress';
import type { PathOutcome, PathSchedule, PathSlot } from './path-schedule';
import { runPaths } from './path-schedule';
import {
  isRunStopping,
  RACE_LOST_ABORT,
  runStopIn,
  siblingAbort,
  toNoeticError,
  turnEndingIn,
} from './turn-ending';

//#region Running paths

/** What path `index` takes as input: the step's own, or with `dependsOn` its dependencies' outputs too. */
function pathInput<TContext, I, O>(
  step: StepInParallelAll<TContext, I, O> | StepInParallelSettle<TContext, I, O>,
  { paths, input, dependsOn }: PathRun<TContext, I, O>,
  outcomes: ReadonlyArray<PathOutcome<O> | undefined>,
  index: number,
): I {
  const dependencies = dependsOn?.[index];
  if (!dependencies) {
    return input;
  }
  const dependent: DependentPathInput<I, O> = {
    input,
    outputs: Object.fromEntries(
      dependencies.flatMap((dependency) => {
        const outcome = outcomes[dependency];
        return outcome?.status === 'fulfilled'
          ? [
              [
                paths[dependency].id,
                outcome.value,
              ],
            ]
          : [];
      }),
    ),
  };
  return frameworkCast<I>(step._dependentInput?.(dependent) ?? dependent);
}

/** Runs the paths at `indices`, each once its dependencies have completed, into `outcomes`. */
function runPathsOf<TContext, I, O>(
  step: StepInParallelAll<TContext, I, O> | StepInParallelSettle<TContext, I, O>,
  run: PathRun<TContext, I, O>,
  opts: {
    indices: number[];
    outcomes: Array<PathOutcome<O> | undefined>;
    runPath: (index: number, input: I, slot: PathSlot) => Promise<PathOutcome<O>>;
    started?: ReadonlyArray<number>;
    open?: PathSchedule<O>['open'];
  },
): Promise<void> {
  const { childContexts, cassette, holds, dependsOn } = run;
  return runPaths<O>({
    indices: opts.indices,
    concurrency: run.concurrency,
    dependsOn,
    outcomes: opts.outcomes,
    run: async (index, slot) => {
      holds.begin(index);
      if (dependsOn) {
        // On replay a finished path may wait for one that has not started yet.
        cassette?.gate?.onBlocked(index, slot.give);
        if (dependsOn[index]?.some((dependency) => childContexts[dependency].cassetteTainted)) {
          childContexts[index].cassetteTainted = true;
        }
      }
      try {
        return await opts.runPath(index, pathInput(step, run, opts.outcomes, index), slot);
      } finally {
        // A path's `fresh: 'path'` connections go back now: a path waiting for it may need one.
        await releasePathLeases([
          childContexts[index],
        ]);
      }
    },
    ended: holds.end,
    started: opts.started,
    open: opts.open,
  });
}

function fulfilled<T>(value: T): PathOutcome<T> {
  return {
    status: 'fulfilled',
    value,
  };
}

interface StepResult<T> {
  stepId: string;
  value: T;
}

/**
 * A path whose error ends the turn ends it for every path: it is not folded into
 * `fork_partial`, handed to a `settle` merge, or lost to a race.
 *
 * @throws The turn-ending error of the first path that has one.
 */
function throwTurnEnding(settled: ReadonlyArray<PathOutcome<unknown>>): void {
  for (const result of settled) {
    const ending = result.status === 'rejected' ? turnEndingIn(result.reason) : undefined;
    if (ending) {
      throw ending;
    }
  }
}

function classifyResults<T>(
  settled: PromiseSettledResult<T>[],
  paths: {
    id: string;
  }[],
): {
  succeeded: StepResult<T>[];
  failed: StepError[];
} {
  const succeeded: StepResult<T>[] = [];
  const failed: StepError[] = [];

  settled.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      succeeded.push({
        stepId: paths[i].id,
        value: result.value,
      });
    } else {
      failed.push({
        stepId: paths[i].id,
        error: toNoeticError(result.reason, paths[i].id),
      });
    }
  });

  return {
    succeeded,
    failed,
  };
}

/** Runs path `index`'s step in its child context. */
function runPathStep<TContext, I, O>(
  { paths, childContexts, executeStep }: PathRun<TContext, I, O>,
  index: number,
  input: I,
): Promise<O> {
  return executeStep<TContext, I, O>(
    paths[index],
    input,
    frameworkCast<Context<TContext>>(childContexts[index]),
  );
}

/** Marks the parent as diverged when a path was, so what follows runs live too. */
function taintFromPaths<TContext, I, O>({ ctx, childContexts }: PathRun<TContext, I, O>): void {
  if (childContexts.some((child) => child.cassetteTainted)) {
    taintCassette(ctx);
  }
}

//#endregion

//#region all

/** An `all` run, and whether one of its paths has failed on its own yet. */
interface FailFastRun<TContext, I, O> {
  readonly stepId: string;
  readonly run: PathRun<TContext, I, O>;
  hasFailed: boolean;
}

function siblingFailedReason(stepId: string): string {
  return `inParallel '${stepId}' sibling failed`;
}

function siblingFailed(stepId: string): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'cancelled',
    reason: siblingFailedReason(stepId),
  });
}

/** A replayed path that settled in the recording settles again, also after a sibling's failure. */
function canCancel<TContext, I, O>(
  { cassette, childContexts }: PathRun<TContext, I, O>,
  index: number,
): boolean {
  const recorded = cassette?.recorded?.outcomes[index];
  return !recorded || recorded === 'cancelled' || childContexts[index].cassetteTainted;
}

/**
 * Runs one path. The first genuine failure (a cancellation is none) aborts the siblings,
 * and a path that comes up after it does not start.
 */
async function runFailFast<TContext, I, O>(
  scope: FailFastRun<TContext, I, O>,
  index: number,
  input: I,
): Promise<O> {
  const { run, stepId } = scope;
  if (scope.hasFailed && canCancel(run, index)) {
    throw siblingFailed(stepId);
  }
  try {
    return await runPathStep(run, index, input);
  } catch (e) {
    const isCancellation = isNoeticError(e) && e.noeticError.kind === 'cancelled';
    if (!isCancellation && !scope.hasFailed) {
      scope.hasFailed = true;
      abortOthers(run.childContexts, index, {
        reason: siblingAbort(e, frameworkCast<Context>(run.ctx), siblingFailedReason(stepId)),
        canAbort: (path) => canCancel(run, path),
      });
    }
    throw e;
  }
}

/**
 * Fail-fast (specs 03/09): the first genuine path failure aborts every
 * sibling child context. Cancellation is cooperative — in-flight siblings
 * are still awaited (they stop at their next step boundary / blocked
 * channel op) so fork_partial's succeeded/failed stay accurate; paths
 * still queued behind the concurrency limit, or waiting for a dependency, are
 * skipped outright. Skipped and aborted paths appear in `failed` with kind
 * 'cancelled'.
 */
export async function executeAll<TContext, I, O>(
  step: StepInParallelAll<TContext, I, O>,
  run: PathRun<TContext, I, O>,
): Promise<O> {
  const { paths, ctx } = run;
  const scope: FailFastRun<TContext, I, O> = {
    stepId: step.id,
    run,
    hasFailed: false,
  };
  const runPath = async (index: number, input: I): Promise<PathOutcome<O>> =>
    fulfilled(await runFailFast(scope, index, input));
  const allIndices = paths.map((_path, i) => i);
  const outcomes = new Array<PathOutcome<O> | undefined>(paths.length);
  await runPathsOf(step, run, {
    // A path the recording cancelled is left for last: a failure should cancel it again.
    indices: allIndices.filter((i) => !wasCancelled(run, i)),
    outcomes,
    runPath,
    started: await startedPaths(run),
  });

  const deferredIndices = allIndices.filter((i) => outcomes[i] === undefined);
  if (deferredIndices.length > 0 && !scope.hasFailed) {
    const divergence = leaveRecording(run, step.id, deferredIndices);
    if (divergence) {
      throw divergence;
    }
    await runPathsOf(step, run, {
      indices: deferredIndices,
      outcomes,
      runPath,
    });
  }
  // A path that never started, for a failure behind it or beside it, was cancelled.
  const settled = allIndices.map((i): PromiseSettledResult<O> => {
    const outcome = outcomes[i];
    return outcome?.status === 'fulfilled' || outcome?.status === 'rejected'
      ? outcome
      : {
          status: 'rejected',
          reason: siblingFailed(step.id),
        };
  });
  throwTurnEnding(settled);
  const { succeeded, failed } = classifyResults(settled, paths);

  // If the PARENT context was aborted mid-inParallel, the whole inParallel is cancelled —
  // surface 'cancelled', not a partial-failure shape (spec 09, item 3).
  assertParentRunning(ctx);

  if (failed.length > 0) {
    throw new NoeticErrorImpl({
      kind: 'fork_partial',
      stepId: step.id,
      succeeded,
      failed,
    });
  }

  taintFromPaths(run);
  const results: O[] = succeeded.map((s) => s.value);
  return step.merge(results, ctx);
}

//#endregion

//#region settle

/** What was decided for an open graph's paths holds until its result is kept, or a race it was in is over. */
function forgetOnceOver<TContext, I, O>(
  open: OpenGraph<TContext, I, O>,
  { ctx, onRecorded }: PathRun<TContext, I, O>,
): void {
  const { ledger } = frameworkCast<ContextImpl>(ctx);
  onRecorded?.(async (stored, failed) => {
    const isGivenUp = failed && ctx.aborted && !isRunStopping(frameworkCast<Context>(ctx));
    const isLost = isGivenUp && ctx.abortReason === RACE_LOST_ABORT;
    if (stored || isLost || (!failed && !ledger)) {
      // What storage failed to drop goes with the turn's other records.
      await open.forget().catch(() => undefined);
    } else if (isGivenUp) {
      await open.giveUp().catch(() => undefined);
    }
  });
}

/**
 * A path's failure outlives this attempt only when the turn stops to go on later from
 * here. An attempt that failed, or that a sibling's failure cancelled, made no result of
 * it: a retry runs the path again.
 */
function dropFailuresOnRetry<TContext, I, O>(
  { ctx, childContexts, onRecorded }: PathRun<TContext, I, O>,
  isEnding: () => boolean,
): void {
  onRecorded?.(async (_stored, failed) => {
    if (failed && !isEnding() && !isRunStopping(frameworkCast<Context>(ctx))) {
      await dropFailures(childContexts);
    }
  });
}

export async function executeSettle<TContext, I, O>(
  step: StepInParallelSettle<TContext, I, O>,
  run: PathRun<TContext, I, O>,
): Promise<O> {
  const { paths, ctx, childContexts } = run;
  const open = step.onFailure === 'hold' ? new OpenGraph(step, run) : undefined;
  let ending: NoeticErrorImpl | undefined;
  if (open) {
    forgetOnceOver(open, run);
  } else {
    dropFailuresOnRetry(run, () => ending !== undefined);
  }

  const runPath = async (i: number, input: I, slot: PathSlot): Promise<PathOutcome<O>> => {
    if (ending) {
      throw ending;
    }
    const attempt = (): Promise<O> => runPathStep(run, i, input);
    try {
      return open ? await open.runPath(i, slot, attempt) : fulfilled(await attempt());
    } catch (error) {
      const failure = runStopIn(error, frameworkCast<Context>(ctx)) ?? open?.storageError;
      if (failure && !ending) {
        ending = failure;
        abortOthers(childContexts, i, {
          reason: siblingAbort(failure, frameworkCast<Context>(ctx)),
        });
        // Nor does it wait for more paths.
        open?.end();
      }
      throw error;
    }
  };

  await open?.open();
  const outcomes = open?.outcomes ?? new Array<PathOutcome<O> | undefined>(paths.length);
  try {
    await runPathsOf(step, run, {
      indices: paths.map((_path, i) => i),
      outcomes,
      runPath,
      started: open ? open.started : await startedPaths(run),
      open: open?.schedule,
    });
  } finally {
    open?.stop();
  }
  if (ending) {
    throw ending;
  }

  // Parent aborted mid-inParallel: the inParallel is cancelled, merge never runs
  // (spec 09, Cancellation item 3 — same rule as mode 'all').
  assertParentRunning(ctx);

  const results = outcomes.flatMap((outcome, i) =>
    outcome && !open?.dropped.has(i)
      ? [
          settleResult(outcome, i, paths, childContexts),
        ]
      : [],
  );

  taintFromPaths(run);
  return step.merge(results, ctx);
}

function settleResult<O>(
  outcome: PathOutcome<O>,
  index: number,
  paths: ReadonlyArray<{
    id: string;
  }>,
  childContexts: ContextImpl[],
): SettleResult<O> {
  const stepId = paths[index].id;
  if (outcome.status === 'fulfilled') {
    return {
      stepId,
      status: 'fulfilled',
      value: outcome.value,
    };
  }
  if (outcome.status === 'rejected') {
    return {
      stepId,
      status: 'rejected',
      error: toNoeticError(outcome.reason, stepId),
    };
  }
  if (outcome.status === 'withdrawn') {
    return {
      stepId,
      status: 'skipped',
    };
  }
  const failedDependency = paths[outcome.failedDependency].id;
  childContexts[index].span.setAttribute(NoeticAttr.PARALLEL_FAILED_DEPENDENCY, failedDependency);
  return {
    stepId,
    status: 'skipped',
    failedDependency,
  };
}

//#endregion
