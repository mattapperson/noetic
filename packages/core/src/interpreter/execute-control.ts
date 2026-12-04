/**
 * Control-flow step handlers: conditional, inParallel, loop, schedule.
 */

import type { ContextData } from '@noetic-tools/context';
import type {
  Channel,
  Context,
  ExecuteStepFn,
  NoeticError,
  SettleResult,
  Snapshot,
  Span,
  Step,
  StepConditional,
  StepInParallel,
  StepInParallelAll,
  StepInParallelRace,
  StepInParallelSettle,
  StepLoop,
  StepSchedule,
  StepSequence,
  Until,
  UntilRun,
  Verdict,
} from '@noetic-tools/types';
import {
  createMessage,
  frameworkCast,
  isNoeticConfigError,
  isNoeticError,
  NoeticErrorImpl,
} from '@noetic-tools/types';
import { recordLoopRuns } from '../expression/step-outputs';
import { NoeticAttr, NoeticEvent } from '../observability/genai-attributes';
import type { ChannelStore } from '../runtime/channel-store';
import { ContextImpl, PathNode } from '../runtime/context-impl';
import { snapshotCwdState } from '../runtime/cwd-helpers';
import {
  cassetteCollectorOf,
  cassettePathOf,
  cassetteTurnOf,
  handleCassetteMiss,
  isCassetteTainted,
  taintCassette,
} from '../runtime/durable/cassette-helpers';
import {
  canonicalizeValue,
  fingerprintRequest,
  replayDivergedError,
} from '../runtime/durable/cassette-policy';
import { watchLayerPlans } from '../runtime/layer-plans';
import { toUntil } from '../until/decider';
import type { ItemSchemaRegistry, LayerStateStore } from './action-deps';
import { contextToExecCtx, returnLayers, spawnLayers } from './action-deps';
import type { ParallelCassetteController } from './cassette-parallel';
import { openParallelCassette } from './cassette-parallel';
import { closeUnstartedSpan, openChildSpan, traceChild } from './child-span';
import { cloneWithGuard } from './clone-guard';
import { releasePathLeases } from './connection-steps';
import { forgetAnswers } from './execute-decide';
import { recoverableAbort, turnEndingIn } from './turn-ending';
import { getContextChannelStore, isContextImpl, isMutableContext } from './typeguards';

//#region conditional

export async function executeConditional<TContext, I, O>(
  step: StepConditional<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  executeStep: ExecuteStepFn,
): Promise<O> {
  const selected = await step.route(input, ctx, executeStep);
  if (selected === null) {
    // Requires I assignable to O for null route — when no route is selected,
    // the input passes through. Callers must ensure I is compatible with O.
    return frameworkCast<O>(input);
  }
  return executeStep<TContext, I, O>(selected, input, ctx);
}

//#endregion

//#region inParallel

function createChildContexts(
  ctx: Context,
  paths: ReadonlyArray<{
    id: string;
  }>,
  stepId: string,
): ContextImpl[] {
  const threadId = isContextImpl(ctx) ? ctx.threadId : crypto.randomUUID();
  const resourceId = isContextImpl(ctx) ? ctx.resourceId : undefined;
  const channelStore = getContextChannelStore(ctx);
  const parentLedger = isContextImpl(ctx) ? ctx.ledger : undefined;

  return paths.map(
    (path, index) =>
      new ContextImpl({
        harness: ctx.harness,
        parent: ctx,
        span: openPathSpan(ctx, {
          stepId,
          pathId: path.id,
          index,
        }),
        /* Ledger paths must stay unique across sibling paths: a child ContextImpl
         * starts with an empty frontier, so without a prefix every path would
         * restart at the root and collide with its siblings. */
        path: isContextImpl(ctx)
          ? ctx.branchPath(`[${index}]`)
          : new PathNode(undefined, `[${index}]`),
        ledger: parentLedger,
        // A path's steps checkpoint the root: its usage, state, and layer folds roll
        // into what a resumed root restores.
        checkpointFn: () => ctx.checkpoint(),
        items: [
          ...ctx.itemLog.items,
        ],
        state: cloneWithGuard(ctx.state, `Fork '${stepId}'`),
        threadId,
        resourceId,
        channelStore,
        cwdState: snapshotCwdState(ctx),
        // Layers and the harness tool pool cross the inParallel boundary: without
        // them a `callModel` step inside a path would run with no context
        // projection and no layer tools, and a nested `spawn` would have no
        // parent layers to inherit. Per-path layer STATE is still isolated —
        // see `createForkLayerBridge`.
        layers: ctx.layers,
        unifiedTools: ctx.unifiedTools,
        ...(isContextImpl(ctx) && ctx.cassetteTurn
          ? {
              id: ctx.cassetteTurn.idFactory('fork', `${ctx.currentPath()}[${index}]`),
              cassetteTurn: ctx.cassetteTurn,
              cassetteCollector: ctx.cassetteCollector,
            }
          : {}),
      }),
  );
}

function openPathSpan(
  ctx: Context,
  {
    stepId,
    pathId,
    index,
  }: {
    stepId: string;
    pathId: string;
    index: number;
  },
): Span {
  const span = openChildSpan(ctx, 'inParallel.path', pathId);
  span.setAttribute(NoeticAttr.PARALLEL_ID, stepId);
  span.setAttribute(NoeticAttr.PARALLEL_INDEX, index);
  return span;
}

/**
 * Ends each path's span when the path settles. A path that never starts (queued
 * behind a fail-fast abort, or unstarted when a race settles) has no run to
 * wrap, so `closeUnstarted` ends its span as cancelled.
 */
function tracePaths(
  ctx: Context,
  executeStep: ExecuteStepFn,
  childContexts: ContextImpl[],
): {
  executeStep: ExecuteStepFn;
  closeUnstarted(): Promise<void>;
} {
  const unstarted = new Set<Context>(childContexts);
  return {
    executeStep: <TContext, I, O>(
      step: Step<TContext, I, O>,
      input: I,
      childCtx: Context<TContext>,
    ): Promise<O> => {
      const child = frameworkCast<Context>(childCtx);
      if (!unstarted.delete(child)) {
        return executeStep<TContext, I, O>(step, input, childCtx);
      }
      return traceChild(ctx, child.span, () => executeStep<TContext, I, O>(step, input, childCtx));
    },
    async closeUnstarted() {
      for (const child of unstarted) {
        await closeUnstartedSpan(ctx, child.span);
      }
      unstarted.clear();
    },
  };
}

/**
 * Runs the context-layer child-boundary lifecycle around each forked path.
 *
 * An inParallel path is a child execution exactly like a spawn child: `onSpawn`
 * seeds its layer state from the parent's, and `onReturn` merges the path's
 * contribution back when it succeeds. Without this, layer state written
 * inside a path is keyed to the path's own execution id and is dropped when
 * the path ends — so `task-state` artifacts recorded by fan-out
 * workers never reached the coordinator.
 *
 * Differences from `executeSpawn`, both deliberate:
 * - `onSpawn` items are NOT appended. An inParallel child already inherits the
 *   parent's full item log; spawn children start empty, which is what those
 *   items exist to seed.
 * - `onReturn` calls are serialised. Paths finish concurrently and each merge
 *   is a read-modify-write of one parent state; unserialised, the last writer
 *   would silently drop its siblings' contributions.
 *
 * Failed paths are not merged (same rule as `spawn`, whose `onReturn` is
 * skipped when the child throws); their layer state is discarded on cleanup.
 */
interface ForkLayerBridge {
  seed(index: number): Promise<void>;
  settle<T>(index: number, result: T): Promise<T>;
  cleanup(index: number): void;
}

function createForkLayerBridge({
  stepId,
  ctx,
  childContexts,
  opts,
}: {
  stepId: string;
  ctx: Context<ContextData>;
  childContexts: ContextImpl[];
  opts?: ExecuteForkOpts;
}): ForkLayerBridge | null {
  const layers = ctx.layers;
  const layerStore = opts?.layerStore;
  if (!layers || layers.length === 0 || !layerStore) {
    return null;
  }

  const parentExecCtx = contextToExecCtx(ctx);
  const childExecCtxs = childContexts.map((child) => contextToExecCtx(child));
  let tail: Promise<unknown> = Promise.resolve();

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    async seed(index) {
      await spawnLayers({
        layers: layers ?? [],
        parentCtx: parentExecCtx,
        childCtx: childExecCtxs[index],
        store: layerStore,
        itemSchemas: opts?.itemSchemas,
      });
      watchLayerPlans(childContexts[index], layers);
      layerStore.adopt?.({
        parentExecutionId: parentExecCtx.executionId,
        ctx: childExecCtxs[index],
        layers: layers ?? [],
        log: childContexts[index].itemLog,
        itemSchemas: opts?.itemSchemas,
      });
    },
    settle(index, result) {
      return serialize(() =>
        returnLayers({
          layers: layers ?? [],
          stepId,
          parentCtx: parentExecCtx,
          childCtx: childExecCtxs[index],
          childLog: childContexts[index].itemLog,
          result,
          store: layerStore,
        }),
      );
    },
    cleanup(index) {
      layerStore.cleanup(childExecCtxs[index].executionId);
    },
  };
}

/**
 * Wraps the interpreter's `executeStep` so every forked path runs inside the
 * layer child boundary. Contexts that are not one of this inParallel's children
 * (nested steps within a path) pass straight through.
 */
function withForkLayers({
  executeStep,
  childContexts,
  bridge,
  cassette,
}: {
  executeStep: ExecuteStepFn;
  childContexts: ContextImpl[];
  bridge: ForkLayerBridge | null;
  cassette?: ParallelCassetteController;
}): ExecuteStepFn {
  if (!bridge && !cassette) {
    return executeStep;
  }
  const indexByContext = new Map<Context, number>(
    childContexts.map((child, i) => [
      child,
      i,
    ]),
  );

  return async <TContext, I, O>(
    step: Step<TContext, I, O>,
    input: I,
    childCtx: Context<TContext>,
  ): Promise<O> => {
    const index = indexByContext.get(frameworkCast<Context>(childCtx));
    if (index === undefined) {
      return executeStep<TContext, I, O>(step, input, childCtx);
    }
    await bridge?.seed(index);
    let advanced = false;
    try {
      const output = await executeStep<TContext, I, O>(step, input, childCtx);
      // Acquire settle gate AFTER raw executeStep fulfils and BEFORE bridge.settle (spec 39).
      if (cassette?.gate) {
        if (childContexts[index]!.cassetteTainted) {
          cassette.gate.releaseAll();
        } else {
          await cassette.gate.waitForTurn(index);
        }
      }
      const settled = bridge ? await bridge.settle(index, output) : output;
      cassette?.noteFulfilled(index);
      cassette?.gate?.advance(index);
      advanced = true;
      return settled;
    } catch (error) {
      const isCancelled = isNoeticError(error) && error.noeticError.kind === 'cancelled';
      cassette?.noteRejected(index, isCancelled);
      advanced = true;
      throw error;
    } finally {
      if (!advanced) {
        cassette?.gate?.releaseAll();
      }
      bridge?.cleanup(index);
    }
  };
}

/** Layer-boundary wiring supplied by the interpreter (see `buildSpawnOpts`). */
export interface ExecuteForkOpts {
  layerStore?: LayerStateStore;
  itemSchemas?: ItemSchemaRegistry;
}

export async function executeInParallel<TContext, I, O>(
  step: StepInParallel<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  rawExecuteStep: ExecuteStepFn,
  opts?: ExecuteForkOpts,
): Promise<O> {
  const baseCtx = frameworkCast<Context<ContextData>>(ctx);
  const paths = step.paths(input, ctx);

  if (paths.length === 0) {
    if (step.mode === 'all') {
      return step.merge([], ctx);
    }
    if (step.mode === 'settle') {
      return step.merge([], ctx);
    }
    throw new NoeticErrorImpl({
      kind: 'fork_partial',
      stepId: step.id,
      succeeded: [],
      failed: [],
    });
  }

  const childContexts = createChildContexts(baseCtx, paths, step.id);
  const concurrency = step.concurrency ?? paths.length;
  const cassette = openParallelCassette({
    ctx: baseCtx,
    stepId: step.id,
    mode: step.mode,
    concurrency,
    paths: frameworkCast<readonly Step<unknown, unknown, unknown>[]>(paths),
    childContexts,
  });
  const traced = tracePaths(
    baseCtx,
    withForkLayers({
      executeStep: rawExecuteStep,
      childContexts,
      bridge: createForkLayerBridge({
        stepId: step.id,
        ctx: baseCtx,
        childContexts,
        opts,
      }),
      cassette,
    }),
    childContexts,
  );
  const executeStep = traced.executeStep;

  try {
    switch (step.mode) {
      case 'all':
        return await executeAll(
          step,
          paths,
          input,
          ctx,
          childContexts,
          executeStep,
          concurrency,
          cassette,
        );
      case 'race':
        return await executeRace(
          step,
          paths,
          input,
          ctx,
          childContexts,
          executeStep,
          concurrency,
          cassette,
        );
      case 'settle':
        return await executeSettle(
          step,
          paths,
          input,
          ctx,
          childContexts,
          executeStep,
          concurrency,
        );
      default: {
        const _exhaustive: never = step;
        throw new NoeticErrorImpl({
          kind: 'step_failed',
          stepId: 'unknown',
          cause: new Error('Unknown inParallel mode'),
          retriesExhausted: false,
        });
      }
    }
  } finally {
    cassette?.finalize(baseCtx, childContexts);
    // Every path has settled (or been abandoned in `race`): leave the parent's
    // abort cascade so it retains only children that are still cancellable.
    for (const child of childContexts) {
      child.detachFromParent();
    }
    await traced.closeUnstarted();
    // Each path's `fresh: 'path'` connections go back to their pools as the path's scope ends.
    await releasePathLeases(childContexts);
  }
}

async function runWithConcurrency<T>(
  tasks: (() => Promise<T>)[],
  concurrency: number,
): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length);
  let nextIndex = 0;

  async function runNext(): Promise<void> {
    while (nextIndex < tasks.length) {
      const index = nextIndex++;
      try {
        const value = await tasks[index]();
        results[index] = {
          status: 'fulfilled',
          value,
        };
      } catch (reason) {
        results[index] = {
          status: 'rejected',
          reason,
        };
      }
    }
  }

  const workers = Array.from(
    {
      length: Math.min(concurrency, tasks.length),
    },
    () => runNext(),
  );
  await Promise.all(workers);
  return results;
}

interface StepResult<T> {
  stepId: string;
  value: T;
}
interface StepError {
  stepId: string;
  error: NoeticError;
}

function toNoeticError(err: unknown, stepId: string): NoeticError {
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

/**
 * A path whose error ends the turn ends it for every path: it is not folded into
 * `fork_partial`, handed to a `settle` merge, or lost to a race.
 *
 * @throws The turn-ending error of the first path that has one.
 */
function throwTurnEnding(settled: ReadonlyArray<PromiseSettledResult<unknown>>): void {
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

async function executeAll<TContext, I, O>(
  step: StepInParallelAll<TContext, I, O>,
  paths: Step<TContext, I, O>[],
  _input: I,
  ctx: Context<TContext>,
  childContexts: ContextImpl[],
  executeStep: ExecuteStepFn,
  concurrency: number,
  cassette?: ParallelCassetteController,
): Promise<O> {
  // Fail-fast (specs 03/09): the first genuine path failure aborts every
  // sibling child context. Cancellation is cooperative — in-flight siblings
  // are still awaited (they stop at their next step boundary / blocked
  // channel op) so fork_partial's succeeded/failed stay accurate; paths
  // still queued behind the concurrency limit are skipped outright. Skipped
  // and aborted paths appear in `failed` with kind 'cancelled'.
  let firstFailureSeen = false;
  const recordedOutcomes = cassette?.recorded?.outcomes;
  const deferredIndices: number[] = [];
  const initialIndices: number[] = [];
  for (let i = 0; i < paths.length; i++) {
    if (recordedOutcomes?.[i] === 'cancelled' && !childContexts[i]!.cassetteTainted) {
      deferredIndices.push(i);
    } else {
      initialIndices.push(i);
    }
  }

  const makeTask = (i: number) => async (): Promise<O> => {
    const recOutcome = recordedOutcomes?.[i];
    if (
      firstFailureSeen &&
      (!recOutcome || recOutcome === 'cancelled' || childContexts[i]!.cassetteTainted)
    ) {
      throw new NoeticErrorImpl({
        kind: 'cancelled',
        reason: `inParallel '${step.id}' sibling failed`,
      });
    }
    try {
      return await executeStep<TContext, I, O>(
        paths[i],
        _input,
        frameworkCast<Context<TContext>>(childContexts[i]),
      );
    } catch (e) {
      const isCancellation = isNoeticError(e) && e.noeticError.kind === 'cancelled';
      if (!isCancellation && !firstFailureSeen) {
        firstFailureSeen = true;
        const reason = recoverableAbort(e, `inParallel '${step.id}' sibling failed`);
        for (let j = 0; j < childContexts.length; j++) {
          if (j !== i) {
            const sibOutcome = recordedOutcomes?.[j];
            if (!sibOutcome || sibOutcome === 'cancelled' || childContexts[j]!.cassetteTainted) {
              childContexts[j].abort(reason);
            }
          }
        }
      }
      throw e;
    }
  };

  const settled: PromiseSettledResult<O>[] = new Array<PromiseSettledResult<O>>(paths.length);
  const initialSettled = await runWithConcurrency(
    initialIndices.map((i) => makeTask(i)),
    concurrency,
  );
  for (let k = 0; k < initialIndices.length; k++) {
    settled[initialIndices[k]!] = initialSettled[k]!;
  }

  if (deferredIndices.length > 0) {
    if (firstFailureSeen) {
      for (const i of deferredIndices) {
        settled[i] = {
          status: 'rejected',
          reason: new NoeticErrorImpl({
            kind: 'cancelled',
            reason: `inParallel '${step.id}' sibling failed`,
          }),
        };
      }
    } else if (cassette?.turn.strict) {
      throw cassette.turn.latchStrict(
        replayDivergedError({
          threadId: cassette.turn.threadId,
          path: cassette.path,
          stepId: step.id,
          reason: 'request_changed',
          diff: {
            expected: recordedOutcomes,
            actual: 'deferred_legs_needed',
          },
        }),
      );
    } else {
      taintCassette(ctx, {
        path: cassette?.path,
        stepId: step.id,
        reason: 'request_changed',
        expected: recordedOutcomes,
        actual: 'deferred_legs_needed',
      });
      for (const i of deferredIndices) {
        childContexts[i]!.cassetteTainted = true;
      }
      const deferredSettled = await runWithConcurrency(
        deferredIndices.map((i) => makeTask(i)),
        concurrency,
      );
      for (let k = 0; k < deferredIndices.length; k++) {
        settled[deferredIndices[k]!] = deferredSettled[k]!;
      }
    }
  }
  throwTurnEnding(settled);
  const { succeeded, failed } = classifyResults(settled, paths);

  // If the PARENT context was aborted mid-inParallel, the whole inParallel is cancelled —
  // surface 'cancelled', not a partial-failure shape (spec 09, item 3).
  if (ctx.aborted) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: ctx.abortReason ?? 'context aborted',
    });
  }

  if (failed.length > 0) {
    throw new NoeticErrorImpl({
      kind: 'fork_partial',
      stepId: step.id,
      succeeded,
      failed,
    });
  }

  if (childContexts.some((c) => c.cassetteTainted)) {
    taintCassette(ctx);
  }
  const results: O[] = succeeded.map((s) => s.value);
  return step.merge(results, ctx);
}

async function executeRace<TContext, I, O>(
  step: StepInParallelRace<TContext, I, O>,
  paths: Step<TContext, I, O>[],
  input: I,
  ctx: Context<TContext>,
  childContexts: ContextImpl[],
  executeStep: ExecuteStepFn,
  concurrency: number,
  cassette?: ParallelCassetteController,
): Promise<O> {
  const raceBaseCtx = frameworkCast<Context<ContextData>>(ctx);
  let pinnedWinner = cassette?.recorded?.winner;
  return new Promise<O>((resolve, reject) => {
    let settled = false;
    let failedCount = 0;
    let nextIndex = 0;
    const deferredIndices: number[] = [];
    const deferredQueue: number[] = [];
    let dispatchedDeferred = false;
    const errors: StepError[] = [];
    const bufferedWinners: Array<{
      index: number;
      result: O;
    }> = [];
    const totalPaths = paths.length;
    const active = new Set<Promise<void>>();

    function settleWithWinner(index: number, result: O): void {
      if (settled) {
        return;
      }
      settled = true;
      cassette?.noteWinner(index);
      // Winner's state replaces parent's
      if (isContextImpl(raceBaseCtx)) {
        raceBaseCtx.state = childContexts[index].state;
      }
      const recordedOutcomes = cassette?.recorded?.outcomes;
      const untaintedPinnedWin =
        recordedOutcomes !== undefined &&
        index === pinnedWinner &&
        !childContexts[index]!.cassetteTainted;
      for (let j = 0; j < childContexts.length; j++) {
        if (j !== index) {
          const keepFulfilled =
            untaintedPinnedWin &&
            recordedOutcomes[j] === 'fulfilled' &&
            !childContexts[j]!.cassetteTainted;
          if (!keepFulfilled) {
            childContexts[j].abort('race lost');
          }
        }
      }
      // In cassette mode, wait for aborted losers (and recorded-fulfilled siblings) to settle
      // before resolving so draft recording and strict-mode consumption are deterministic.
      if (cassette) {
        void Promise.allSettled(active).then(() => resolve(result));
      } else {
        resolve(result);
      }
    }

    function maybeSettle(): void {
      if (settled) {
        return;
      }
      if (bufferedWinners.length > 0 && pinnedWinner === undefined) {
        const fallback = bufferedWinners.shift()!;
        settleWithWinner(fallback.index, fallback.result);
        return;
      }
      if (
        !dispatchedDeferred &&
        deferredIndices.length > 0 &&
        failedCount === totalPaths - deferredIndices.length
      ) {
        dispatchedDeferred = true;
        if (cassette?.turn.strict) {
          settled = true;
          reject(
            cassette.turn.latchStrict(
              replayDivergedError({
                threadId: cassette.turn.threadId,
                path: cassette.path,
                stepId: step.id,
                reason: 'request_changed',
                diff: {
                  expected: cassette.recorded?.outcomes,
                  actual: 'deferred_legs_needed',
                },
              }),
            ),
          );
          return;
        }
        taintCassette(raceBaseCtx, {
          path: cassette?.path,
          stepId: step.id,
          reason: 'request_changed',
          expected: cassette?.recorded?.outcomes,
          actual: 'deferred_legs_needed',
        });
        for (const idx of deferredIndices) {
          childContexts[idx]!.cassetteTainted = true;
          deferredQueue.push(idx);
        }
        for (let k = 0; k < Math.min(concurrency, deferredQueue.length); k++) {
          startNext();
        }
        return;
      }
      if (failedCount === totalPaths) {
        settled = true;
        reject(
          new NoeticErrorImpl({
            kind: 'fork_partial',
            stepId: step.id,
            succeeded: [],
            failed: errors,
          }),
        );
      }
    }

    function startNext(): void {
      while (!settled && (nextIndex < totalPaths || deferredQueue.length > 0)) {
        const i = nextIndex < totalPaths ? nextIndex++ : deferredQueue.shift()!;
        if (
          !dispatchedDeferred &&
          cassette?.recorded?.outcomes[i] === 'cancelled' &&
          !childContexts[i]!.cassetteTainted
        ) {
          deferredIndices.push(i);
          maybeSettle();
          continue;
        }

        const task = executeStep<TContext, I, O>(
          paths[i],
          input,
          frameworkCast<Context<TContext>>(childContexts[i]),
        )
          .then((result) => {
            if (settled) {
              return;
            }
            // On untainted replay, buffer fast losers while the pinned winner is still running.
            if (
              pinnedWinner !== undefined &&
              i !== pinnedWinner &&
              !childContexts[i]!.cassetteTainted
            ) {
              bufferedWinners.push({
                index: i,
                result,
              });
              if (!settled) {
                startNext();
              }
              return;
            }
            settleWithWinner(i, result);
          })
          .catch((err: unknown) => {
            const ending = turnEndingIn(err);
            if (ending && !settled) {
              settled = true;
              const reason = recoverableAbort(ending, 'parallel path failed');
              for (let j = 0; j < childContexts.length; j++) {
                if (j !== i) {
                  childContexts[j].abort(reason);
                }
              }
              void Promise.allSettled(active).then(() => reject(ending));
              return;
            }
            failedCount++;
            errors.push({
              stepId: paths[i].id,
              error: toNoeticError(err, paths[i].id),
            });
            if (pinnedWinner === i) {
              pinnedWinner = undefined;
            }

            // Start next task if available
            if (!settled) {
              startNext();
            }

            maybeSettle();
          });
        active.add(task);
        void task.then(() => active.delete(task));
        return;
      }
    }

    // Launch initial batch respecting concurrency
    const initialBatch = Math.min(concurrency, totalPaths);
    for (let i = 0; i < initialBatch; i++) {
      startNext();
    }
  });
}

async function executeSettle<TContext, I, O>(
  step: StepInParallelSettle<TContext, I, O>,
  paths: Step<TContext, I, O>[],
  input: I,
  ctx: Context<TContext>,
  childContexts: ContextImpl[],
  executeStep: ExecuteStepFn,
  concurrency: number,
): Promise<O> {
  let ending: NoeticErrorImpl | undefined;
  const tasks = paths.map((path, i) => async () => {
    if (ending) {
      throw ending;
    }
    try {
      return await executeStep<TContext, I, O>(
        path,
        input,
        frameworkCast<Context<TContext>>(childContexts[i]),
      );
    } catch (error) {
      const failure = turnEndingIn(error);
      if (failure && !ending) {
        ending = failure;
        for (let j = 0; j < childContexts.length; j++) {
          if (j !== i) {
            childContexts[j].abort(recoverableAbort(failure, 'parallel path failed'));
          }
        }
      }
      throw error;
    }
  });
  const settled = await runWithConcurrency(tasks, concurrency);
  if (ending) {
    throw ending;
  }

  // Parent aborted mid-inParallel: the inParallel is cancelled, merge never runs
  // (spec 09, Cancellation item 3 — same rule as mode 'all').
  if (ctx.aborted) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: ctx.abortReason ?? 'context aborted',
    });
  }

  const results: SettleResult<O>[] = settled.map((result, i) => {
    if (result.status === 'fulfilled') {
      return {
        stepId: paths[i].id,
        status: 'fulfilled' as const,
        value: result.value,
      };
    }
    return {
      stepId: paths[i].id,
      status: 'rejected' as const,
      error: toNoeticError(result.reason, paths[i].id),
    };
  });

  if (childContexts.some((c) => c.cassetteTainted)) {
    taintCassette(ctx);
  }
  return step.merge(results, ctx);
}

//#endregion

//#region loop

/** History entries a loop keeps when `maxHistorySize` is unset; oldest drop first. */
const DEFAULT_MAX_HISTORY = 100;

type InboxFields = Pick<StepLoop<unknown, unknown, unknown>, 'inbox' | 'parkTimeout'>;

function hasTextField(value: unknown): value is {
  text: unknown;
} {
  return typeof value === 'object' && value !== null && 'text' in value;
}

async function recvInboxWithTimeout(ctx: Context, step: InboxFields): Promise<string | null> {
  if (!step.inbox) {
    return null;
  }
  if ((step.parkTimeout ?? 0) <= 0) {
    return ctx.tryRecv(step.inbox);
  }
  try {
    return await ctx.recv(step.inbox, {
      timeout: step.parkTimeout,
    });
  } catch (e) {
    // Cancellation must terminate the loop, not read as "no message".
    if (isNoeticError(e) && e.noeticError.kind === 'cancelled') {
      throw e;
    }
    // Expected: channel_timeout error when parkTimeout expires with no message.
    return null;
  }
}

function prepareNextInput<TContext, I, O>(
  step: StepLoop<TContext, I, O>,
  lastOutput: O,
  verdict: Verdict,
  ctx: Context<TContext>,
): I {
  if (step.prepareNext) {
    return step.prepareNext(lastOutput, verdict, ctx);
  }
  // Requires I === O when prepareNext is omitted — the loop feeds output
  // back as input. Callers must ensure I and O are compatible types.
  return frameworkCast<I>(lastOutput);
}

/** A loop cap is a positive integer, or `Infinity` for a loop only its `until` predicate (or an error/abort) ends. */
function isValidIterationCap(cap: number): boolean {
  return cap === Number.POSITIVE_INFINITY || (Number.isInteger(cap) && cap >= 1);
}

/**
 * Runs steps for an until predicate. A decide step forgets its earlier answers
 * first: each iteration is a new question even when the output and the
 * conversation length repeat, and decide's reuse within an execution would
 * otherwise hand back the first iteration's answer forever.
 */
function untilRun<TContext>(ctx: Context<TContext>, executeStep: ExecuteStepFn): UntilRun {
  return {
    ctx: frameworkCast<Context>(ctx),
    executeStep: <C, I, O>(s: Step<C, I, O>, input: I, stepCtx: Context<C>): Promise<O> => {
      if (s.kind === 'decide') {
        forgetAnswers(frameworkCast<Context<ContextData>>(stepCtx), s.id);
      }
      return executeStep(s, input, stepCtx);
    },
  };
}

/**
 * A predicate that throws stops the loop, with two exceptions that propagate:
 * cancellation (spec 09), and a `NoeticConfigError`, which marks a broken
 * loop definition that a stop would pass off as done.
 */
async function judge(until: Until, snapshot: Snapshot, run: UntilRun): Promise<Verdict> {
  try {
    return await until(snapshot, run);
  } catch (predicateError) {
    const ending = turnEndingIn(predicateError);
    if (ending) {
      throw ending;
    }
    if (isNoeticConfigError(predicateError)) {
      throw predicateError;
    }
    if (isNoeticError(predicateError) && predicateError.noeticError.kind === 'cancelled') {
      throw predicateError;
    }
    return {
      stop: true,
      reason: `Predicate error: ${predicateError instanceof Error ? predicateError.message : String(predicateError)}`,
    };
  }
}

export async function executeLoop<TContext, I, O>(
  step: StepLoop<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  executeStep: ExecuteStepFn,
): Promise<O> {
  const baseCtx = frameworkCast<Context<ContextData>>(ctx);
  let currentInput: I = input;
  let lastOutput: O | undefined;
  let lastText = '';
  const history: unknown[] = [];
  const startTime = Date.now();
  const cassetteTurn = cassetteTurnOf(baseCtx);
  const cassetteActive = cassetteTurn !== undefined && !cassetteCollectorOf(baseCtx);
  const loopPath = cassettePathOf(baseCtx);
  let lastReplayedElapsed = 0;
  let iterStartTime = startTime;
  let stepCount = 0;
  const maxIterations = step.maxIterations ?? 1e3;
  const maxHistory = step.maxHistorySize ?? DEFAULT_MAX_HISTORY;
  let totalIterations = 0;

  if (!isValidIterationCap(maxIterations)) {
    throw new NoeticErrorImpl({
      kind: 'step_failed',
      stepId: step.id,
      cause: new Error(`Invalid maxIterations: ${step.maxIterations}`),
      retriesExhausted: false,
    });
  }
  const until = toUntil(step.until);
  const run = untilRun(ctx, executeStep);
  recordLoopRuns(baseCtx, step, 0);

  while (true) {
    // Abort check at top of each iteration
    if (ctx.aborted) {
      throw new NoeticErrorImpl({
        kind: 'cancelled',
        reason: ctx.abortReason ?? 'context aborted',
      });
    }

    // Enforce hard iteration ceiling (includes retries)
    totalIterations++;
    if (totalIterations > maxIterations) {
      throw new NoeticErrorImpl({
        kind: 'step_failed',
        stepId: step.id,
        cause: new Error(`Loop exceeded maximum iterations (${maxIterations})`),
        retriesExhausted: false,
      });
    }

    // Execute body steps sequentially
    let output: O;
    try {
      let stepOutput: unknown = currentInput;
      for (const bodyStep of step.steps) {
        stepOutput = await executeStep(bodyStep, frameworkCast(stepOutput), ctx);
      }
      output = frameworkCast<O>(stepOutput);
      stepCount++;
      recordLoopRuns(baseCtx, step, stepCount);
    } catch (e) {
      if (!step.onError || !isNoeticError(e)) {
        throw e;
      }
      // Cancellation is not a retriable error (spec 09): it must terminate
      // the loop promptly rather than be consumed by 'retry'/'skip'. Same
      // guard as executeSchedule's 'continue' policy below.
      if (e.noeticError.kind === 'cancelled') {
        throw e;
      }
      // Nor is an error that ends the turn something a loop retries or skips.
      const ending = turnEndingIn(e);
      if (ending) {
        throw ending;
      }
      const action = step.onError(e.noeticError, ctx);
      if (action === 'retry') {
        continue;
      }
      if (action !== 'skip') {
        throw e;
      }
      // Skip does not increment stepCount — it is not a successful execution.
      if (lastOutput === undefined) {
        continue;
      }
      output = lastOutput;
    }

    lastOutput = output;
    history.push(output);

    // Trim history if it exceeds maxHistorySize
    if (history.length > maxHistory) {
      history.splice(0, history.length - maxHistory);
    }

    // Extract text from output for snapshot
    if (typeof output === 'string') {
      lastText = output;
    } else if (hasTextField(output)) {
      lastText = String(output.text);
    } else {
      lastText = output === undefined ? '' : JSON.stringify(output);
    }

    let elapsed = Date.now() - startTime;
    if (cassetteActive) {
      const untilPath = loopPath
        ? `${loopPath}/until#${totalIterations}`
        : `until#${totalIterations}`;
      const untilReq = canonicalizeValue({
        iteration: totalIterations,
      });
      const lookup = cassetteTurn.lookup({
        path: untilPath,
        stepId: step.id,
        kind: 'loop_until',
        request: untilReq,
        tainted: isCassetteTainted(baseCtx),
      });
      if (lookup.hit) {
        elapsed = frameworkCast<{
          elapsed: number;
        }>(lookup.entry.output).elapsed;
        lastReplayedElapsed = elapsed;
        iterStartTime = Date.now();
      } else {
        handleCassetteMiss({
          turn: cassetteTurn,
          ctx: baseCtx,
          path: untilPath,
          stepId: step.id,
          reason: lookup.reason,
          expected: lookup.expected,
          actual: untilReq,
          checkEffectGuard: false,
        });
        elapsed = lastReplayedElapsed + (Date.now() - iterStartTime);
        cassetteTurn.record({
          path: untilPath,
          stepId: step.id,
          kind: 'loop_until',
          request: untilReq,
          requestHash: fingerprintRequest(untilReq),
          output: {
            elapsed,
          },
        });
      }
    }

    // Build snapshot
    const snapshot: Snapshot = {
      stepCount,
      tokens: {
        ...ctx.tokens,
      },
      elapsed,
      cost: ctx.cost,
      heldCost: ctx.heldCost,
      lastOutput: output,
      lastText,
      history: [
        ...history,
      ],
      depth: ctx.depth,
      lastStepMeta: isMutableContext(baseCtx) ? baseCtx.lastStepMeta : null,
    };

    const verdict = await judge(until, snapshot, run);
    recordVerdict(ctx, step.id, totalIterations, verdict);

    if (verdict.stop) {
      if (lastOutput === undefined) {
        throw new NoeticErrorImpl({
          kind: 'step_failed',
          stepId: step.id,
          cause: new Error('Loop completed with no successful output'),
          retriesExhausted: false,
        });
      }

      // Check inbox before truly stopping
      if (step.inbox) {
        const inboxMessage = await recvInboxWithTimeout(baseCtx, step);
        if (inboxMessage !== null) {
          baseCtx.itemLog.append(createMessage(inboxMessage, 'developer'));
          // Continue the loop — don't stop
          currentInput = prepareNextInput(step, lastOutput, verdict, ctx);
          continue;
        }
      }

      return lastOutput;
    }

    // Prepare input for next iteration
    currentInput = prepareNextInput(step, output, verdict, ctx);
  }
}

//#endregion

//#region every

interface ParkContext<TContext> {
  ms: number;
  jitter: number;
  inbox?: Channel<unknown>;
  ctx: Context<TContext>;
  channelStore?: ChannelStore;
}

/** Returns the next park duration in ms, applying random jitter clamped to `[ms - jitter, ms + jitter]`. */
function nextParkMs(ms: number, jitter: number): number {
  if (jitter <= 0) {
    return ms;
  }
  // Math.random() returns [0, 1); shift to [-1, 1) so jitter is symmetric.
  const offset = (Math.random() * 2 - 1) * jitter;
  const value = ms + offset;
  if (value < 0) {
    return 0;
  }
  return value;
}

/**
 * Parks for `ms` ms, returning early if `inbox` receives a message or the
 * context is aborted. Always resolves; never throws (cancellation surfaces on
 * the next iteration's abort check).
 */
function park<TContext>(parkCtx: ParkContext<TContext>): Promise<void> {
  const duration = nextParkMs(parkCtx.ms, parkCtx.jitter);

  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let abortPoll: ReturnType<typeof setInterval> | null = null;
    let wakeUnsub: (() => void) | null = null;

    const settle = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (abortPoll !== null) {
        clearInterval(abortPoll);
      }
      if (wakeUnsub !== null) {
        wakeUnsub();
      }
      resolve();
    };

    timer = setTimeout(settle, duration);

    // Poll the abort flag at a coarse interval to wake parking when the
    // context is aborted. The Context interface exposes only `aborted` as a
    // boolean, so this is the simplest interruption strategy that respects
    // the public contract.
    abortPoll = setInterval(() => {
      if (parkCtx.ctx.aborted) {
        settle();
      }
    }, 5);

    if (!parkCtx.inbox) {
      return;
    }
    const { channelStore } = parkCtx;
    if (channelStore) {
      // Non-consuming subscription so the body still observes the message that
      // woke us — `recv()` would dequeue queue-mode messages and leave the
      // body's drain loop empty.
      wakeUnsub = channelStore.subscribeWake(parkCtx.inbox, settle);
      return;
    }
    // Contexts without a ContextImpl/channel store have no body draining the
    // channel anyway; the destructive `recv` is acceptable in that edge case.
    parkCtx.ctx
      .recv(parkCtx.inbox, {
        timeout: Math.max(duration, 1) + 1e2,
      })
      .then(settle)
      .catch(() => {
        // Channel timeout / store error — another path settles us.
      });
  });
}

/**
 * Adds a `loop.verdict` event to the enclosing span; loops open no span of
 * their own. Leaves out `feedback`, which can be large or sensitive.
 */
function recordVerdict<TContext>(
  ctx: Context<TContext>,
  loop: string,
  iteration: number,
  verdict: Verdict,
): void {
  const attributes: Record<string, string | number | boolean> = {
    loop,
    iteration,
    stop: verdict.stop,
  };
  if (verdict.reason !== undefined) {
    attributes.reason = verdict.reason;
  }
  ctx.span.addEvent(NoeticEvent.LOOP_VERDICT, attributes);
}

function recordIterationError<TContext>(ctx: Context<TContext>, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error && error.stack ? error.stack : '';
  ctx.span.addEvent('schedule.iteration.error', {
    message,
    stack,
  });
}

function throwCancelled(reason: string | undefined): never {
  throw new NoeticErrorImpl({
    kind: 'cancelled',
    reason: reason ?? 'context aborted',
  });
}

/**
 * Runs a `sequence` step: each child through the interpreter, in order, each
 * output the next child's input. The last child's output is the step's output.
 */
export async function executeSequence<TContext, I, O>(
  step: StepSequence<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  executeStep: ExecuteStepFn,
): Promise<O> {
  let current: unknown = input;
  for (const child of step.steps) {
    current = await executeStep(
      frameworkCast<Step<TContext, unknown, unknown>>(child),
      current,
      ctx,
    );
  }
  return frameworkCast<O>(current);
}

/**
 * Executes a `schedule` step: runs the body step forever, paced by `ms ± jitter`,
 * woken early by `inbox`. Throws `cancelled` when the context is aborted.
 *
 * On body throw, behavior depends on `onError`:
 * - `'continue'` (default): emit `schedule.iteration.error` span event and proceed
 *   to the park step as if no error occurred.
 * - `'fail'`: re-throw, terminating the operator.
 *
 * The body's output is discarded — `schedule` runs forever and does not accumulate
 * iteration outputs. Only ever returns by throwing on cancellation or `fail`.
 */
export async function executeSchedule<TContext, I, O>(
  step: StepSchedule<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  executeStep: ExecuteStepFn,
): Promise<O> {
  const onError = step.onError ?? 'continue';
  const jitter = step.jitter ?? 0;
  // Resolve once — the channel store reference is stable for the lifetime
  // of the every loop, no need to re-derive it per park.
  const channelStore = getContextChannelStore(ctx);

  while (true) {
    if (ctx.aborted) {
      throwCancelled(ctx.abortReason);
    }

    try {
      await executeStep(step.step, input, ctx);
    } catch (e) {
      if (onError === 'fail') {
        throw e;
      }
      const ending = turnEndingIn(e);
      if (ending) {
        throw ending;
      }
      // 'continue' policy — but a cancellation should still terminate the
      // operator promptly rather than be swallowed and re-parked.
      if (isNoeticError(e) && e.noeticError.kind === 'cancelled') {
        throw e;
      }
      recordIterationError(ctx, e);
    }

    if (ctx.aborted) {
      throwCancelled(ctx.abortReason);
    }

    await park({
      ms: step.interval,
      jitter,
      inbox: step.inbox,
      ctx,
      channelStore,
    });
  }
}

//#endregion
