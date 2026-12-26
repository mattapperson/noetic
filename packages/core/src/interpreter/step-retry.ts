/**
 * Runs a step's dispatch under its `execution.retry` policy. In cassette mode it also
 * records what each failed attempt left behind, which a replay has to put back (spec 39).
 */

import type { LayerStateStore } from '@noetic-tools/context';
import { layerStateId } from '@noetic-tools/context';
import type { Context, Step } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { ContextImpl } from '../runtime/context-impl';
import {
  isCassetteTainted,
  normalizeLayerStateExecId,
  reapplyCassetteSideChannels,
} from '../runtime/durable/cassette-helpers';
import type { CassetteLayerWrite, CassetteTurnSession } from '../runtime/durable/cassette-policy';
import {
  deepEqualStructural,
  fingerprintRequest,
  safeCloneState,
} from '../runtime/durable/cassette-policy';
import { markAppliedSteers } from '../runtime/steer-inbox';
import { retryStep } from './execute-run-code';
import { markNamedAttempt } from './named-context';

//#region Layer states

interface LayerStateEntry {
  executionId: string;
  layerId: string;
  state: unknown;
}

/** The state of every layer on `ctx` and its ancestors. */
function* ancestorLayerStates(ctx: ContextImpl): Generator<LayerStateEntry> {
  const store =
    'layerStateStore' in ctx.harness
      ? frameworkCast<LayerStateStore | undefined>(ctx.harness.layerStateStore)
      : undefined;
  if (!store) {
    return;
  }
  for (let cur: Context | null = ctx; cur !== null; cur = cur.parent) {
    const executionId = layerStateId(cur);
    for (const layer of cur.layers ?? []) {
      yield {
        executionId,
        layerId: layer.id,
        state: store.get(executionId, layer.id),
      };
    }
  }
}

function layerStateKey({ executionId, layerId }: LayerStateEntry): string {
  return `${executionId}\0${layerId}`;
}

/** A copy of `state` that later writes cannot change, or `state` itself when it cannot be cloned. */
function copyOf(state: unknown): unknown {
  const cloned = safeCloneState(state);
  return cloned.ok ? cloned.value : state;
}

function snapshotLayerStates(ctx: ContextImpl): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const entry of ancestorLayerStates(ctx)) {
    out.set(layerStateKey(entry), copyOf(entry.state));
  }
  return out;
}

function diffLayerStates(ctx: ContextImpl, before: Map<string, unknown>): CassetteLayerWrite[] {
  const writes: CassetteLayerWrite[] = [];
  for (const entry of ancestorLayerStates(ctx)) {
    if (deepEqualStructural(before.get(layerStateKey(entry)), entry.state)) {
      continue;
    }
    writes.push({
      executionId: normalizeLayerStateExecId(entry.executionId, ctx),
      layerId: entry.layerId,
      state: copyOf(entry.state),
    });
  }
  return writes;
}

//#endregion

//#region Retry cassette

/** What a failed attempt is compared with, to find what it left behind. */
interface AttemptStart {
  itemCount: number;
  layers: Map<string, unknown>;
  cwd: string;
  previousCwd: string | undefined;
  meta: unknown;
}

/** The `<step>/retry#<k>` cassette entries of one step: what attempt k-1 left behind. */
class RetryCassette {
  private readonly stepPath: string;
  /** Entries put back before the first attempt, by path. */
  private readonly preloaded: string[] = [];
  /** Entries this run recorded, by path. */
  private readonly recorded = new Set<string>();
  private start: AttemptStart | undefined;

  constructor(
    private readonly lane: ContextImpl,
    private readonly turn: CassetteTurnSession,
    private readonly stepId: string,
  ) {
    this.stepPath = lane.cassettePath();
  }

  /** On replay, reapplies what the recorded failed attempts left behind before attempt 0 runs. */
  reapplyRecorded(): void {
    const { turn } = this;
    const lane = this.lane;
    if (!turn.recorded || isCassetteTainted(lane)) {
      return;
    }
    const { entries } = turn.recorded;
    const prefix = `${this.stepPath}/retry#`;
    const paths = Object.keys(entries)
      .filter((path) => path.startsWith(prefix))
      .sort((a, b) => Number(a.slice(prefix.length)) - Number(b.slice(prefix.length)));
    for (const path of paths) {
      turn.readPaths.add(path);
      this.preloaded.push(path);
      reapplyCassetteSideChannels({
        ctx: lane,
        entry: entries[path],
      });
    }
  }

  /** Marks where an attempt starts from. A named context is rewound instead. */
  startAttempt(): void {
    const lane = this.lane;
    if (lane.contextNamespace !== undefined) {
      return;
    }
    this.start = {
      itemCount: lane.itemLog.items.length,
      layers: snapshotLayerStates(lane),
      cwd: lane.cwdState.cwd,
      previousCwd: lane.cwdState.previousCwd,
      meta: lane.lastStepMeta,
    };
  }

  /** Drops what the failed attempt before `attempt` recorded, and records what it left behind. */
  foldFailedAttempt(attempt: number): void {
    const { turn, recorded } = this;
    const lane = this.lane;
    lane.resetBoundaryOrdinals();
    for (const path of this.preloaded) {
      if (!recorded.has(path)) {
        turn.readPaths.delete(path);
      }
    }
    turn.dropSubtree(this.stepPath, false, (key) => recorded.has(key));
    if (this.start) {
      this.recordLeftovers(attempt, this.start);
    }
  }

  private recordLeftovers(attempt: number, start: AttemptStart): void {
    const lane = this.lane;
    const { cwd, previousCwd } = lane.cwdState;
    const appendedItems = lane.itemLog.items.slice(start.itemCount);
    const layerWrites = diffLayerStates(lane, start.layers);
    const cwdChanged = cwd !== start.cwd || previousCwd !== start.previousCwd;
    const metaChanged = !deepEqualStructural(start.meta, lane.lastStepMeta);
    if (appendedItems.length === 0 && layerWrites.length === 0 && !cwdChanged && !metaChanged) {
      return;
    }
    const path = `${this.stepPath}/retry#${attempt}`;
    const request = {
      attempt,
    };
    this.recorded.add(path);
    this.turn.record({
      path,
      stepId: this.stepId,
      kind: 'retry',
      request,
      requestHash: fingerprintRequest(request),
      output: null,
      ...(layerWrites.length > 0 && {
        layerWrites,
      }),
      ...(metaChanged &&
        lane.lastStepMeta !== undefined && {
          lastStepMeta: lane.lastStepMeta,
        }),
      ...(cwdChanged && {
        cwd: {
          cwd,
          ...(previousCwd !== undefined && {
            previousCwd,
          }),
        },
      }),
      ...(appendedItems.length > 0 && {
        appendedItems,
      }),
    });
  }
}

/** Undefined outside cassette mode, and inside a tool that records its nested steps itself. */
function openRetryCassette(lane: ContextImpl | null, stepId: string): RetryCassette | undefined {
  if (!lane?.cassetteTurn || lane.cassetteCollector) {
    return undefined;
  }
  return new RetryCassette(lane, lane.cassetteTurn, stepId);
}

//#endregion

//#region Public API

/**
 * Runs `dispatch`, again as often as the step's `execution.retry` allows. `release` lets go
 * of what a failed attempt still holds as soon as it failed: a host that dies before the next one
 * starts must not leave an answer that this one used up.
 */
export function dispatchWithRetry<TContext, I, O>({
  step,
  ctx,
  lane,
  dispatch,
  release,
}: {
  step: Step<TContext, I, O>;
  ctx: Context<TContext>;
  lane: ContextImpl | null;
  dispatch: () => Promise<O>;
  release: (error: unknown) => Promise<void>;
}): Promise<O> {
  const retry = step.execution?.retry;
  // runCode shares the attempt budget between launch and its local body.
  if (!retry || step.kind === 'runCode') {
    return dispatch();
  }
  const cassette = openRetryCassette(lane, step.id);
  cassette?.reapplyRecorded();
  const requeueSteers = markAppliedSteers(frameworkCast<Context>(ctx));
  let rewind: (() => Promise<void>) | undefined;

  return retryStep({
    stepId: step.id,
    ctx,
    retry,
    run: async (attempt) => {
      if (attempt === 0 && retry.maxAttempts > 1 && lane?.contextNamespace !== undefined) {
        rewind = await markNamedAttempt(lane);
      }
      if (attempt > 0) {
        await rewind?.();
        requeueSteers();
        lane?.retryAttempt();
        cassette?.foldFailedAttempt(attempt);
      }
      cassette?.startAttempt();
      try {
        return await dispatch();
      } catch (error) {
        lane?.endAttempt();
        await release(error);
        throw error;
      }
    },
  });
}

//#endregion
