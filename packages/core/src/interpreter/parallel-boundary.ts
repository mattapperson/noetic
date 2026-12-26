/**
 * What wraps each path of an `inParallel` step as it runs: the context-layer child
 * boundary, the settle order a cassette replays, and the hold that keeps the turn from
 * parking between steps.
 */

import type { Context, ContextData, ExecuteStepFn, Step } from '@noetic-tools/types';
import { frameworkCast, isNoeticError } from '@noetic-tools/types';
import type { ContextImpl } from '../runtime/context-impl';
import { watchLayerPlans } from '../runtime/layer-plans';
import type { ItemSchemaRegistry, LayerStateStore } from './action-deps';
import { contextToExecCtx, returnLayers, spawnLayers } from './action-deps';
import type { ParallelCassetteController } from './cassette-parallel';

/** Layer-boundary wiring supplied by the interpreter (see `buildSpawnOpts`). */
export interface ForkLayerOpts {
  layerStore?: LayerStateStore;
  itemSchemas?: ItemSchemaRegistry;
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

export function createForkLayerBridge({
  stepId,
  ctx,
  childContexts,
  opts,
}: {
  stepId: string;
  ctx: Context<ContextData>;
  childContexts: ContextImpl[];
  opts?: ForkLayerOpts;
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
      // A path that runs again has a context of its own each time.
      childExecCtxs[index] = contextToExecCtx(childContexts[index]);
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
export function withForkLayers({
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
  return async <TContext, I, O>(
    step: Step<TContext, I, O>,
    input: I,
    childCtx: Context<TContext>,
  ): Promise<O> => {
    const index = childContexts.indexOf(frameworkCast<ContextImpl>(childCtx));
    if (index === -1) {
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

/**
 * Keeps the turn from parking while a path does anything but run its step. A
 * turn parks once every step in flight is waiting, and between a path's step
 * finishing and the paths that depend on it starting, no step stands for the
 * work still to do (spec 23 § Parked turns).
 */
export interface PathHolds {
  begin(index: number): void;
  end(index: number): void;
  /** `executeStep`, letting go of the hold while a path's own step runs. */
  around(executeStep: ExecuteStepFn): ExecuteStepFn;
  /** Runs `wait`, in which path `index` only waits: the turn may park until it is over. */
  waiting<T>(index: number, wait: () => Promise<T>, isForPerson?: boolean): Promise<T>;
}

export function createPathHolds(childContexts: ContextImpl[]): PathHolds {
  const releases = new Map<number, () => void>();
  const begin = (index: number): void => {
    const { ledger } = childContexts[index];
    if (ledger) {
      releases.set(index, ledger.parking.enter(undefined));
    }
  };
  const end = (index: number): void => {
    releases.get(index)?.();
    releases.delete(index);
  };
  return {
    begin,
    end,
    around: (executeStep) => {
      return async <TContext, I, O>(
        step: Step<TContext, I, O>,
        input: I,
        childCtx: Context<TContext>,
      ): Promise<O> => {
        const index = childContexts.indexOf(frameworkCast<ContextImpl>(childCtx));
        if (!releases.has(index)) {
          return executeStep<TContext, I, O>(step, input, childCtx);
        }
        end(index);
        try {
          return await executeStep<TContext, I, O>(step, input, childCtx);
        } finally {
          begin(index);
        }
      };
    },
    async waiting(index, wait, isForPerson) {
      const child = childContexts[index];
      const path = child.currentPath();
      const leave = child.ledger?.parking.enter(path);
      child.ledger?.parking.wait(path, Number.POSITIVE_INFINITY, {
        isForPerson,
      });
      end(index);
      try {
        return await wait();
      } finally {
        begin(index);
        leave?.();
      }
    },
  };
}
