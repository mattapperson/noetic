import type {
  ContextLayer,
  DecisionRecord,
  ExecutionContext,
  Item,
  ItemLog,
  ItemSchemaRegistry,
  LayerTraceSpan,
  LLMResponse,
  OnSteerParams,
  RecallOptions,
  RecallResult,
  ScopedStorage,
  SteeringDecision,
  SteerVerdict,
  StorageAdapter,
} from '@noetic-tools/types';
import {
  createMessage,
  defaultItemSchemaRegistry,
  estimateTokens,
  frameworkCast,
  NoeticConfigError,
  NoeticErrorImpl,
  SteeringAction,
} from '@noetic-tools/types';
import { bindLayerStorage, canSetLayerState, snapshotLayerRead } from './exec-context-factory';
import { callHook, traceSkipped, withTimeout } from './hook-call';
import type { LiveChild } from './parent-updates';
import { createLiveChildren } from './parent-updates';
import { createScopedStorage, resolveScopeKey } from './scope';

//#region Types

export interface LayerStateStore {
  get<T>(executionId: string, layerId: string): T | undefined;
  set<T>(executionId: string, layerId: string, state: T): void;
  /**
   * Whether ANY state entry exists for the (execution, layer) pair — including
   * an explicit `undefined` written by a layer clearing its state. This is what
   * lets the lifecycle distinguish "init never ran for this execution" (no
   * entry → an init-bearing layer is skipped) from "layer legitimately cleared
   * its state" (entry present → hooks keep running with `undefined` state).
   * Optional so custom stores keep compiling; without it, the lifecycle falls
   * back to the legacy sentinel (init-bearing layer with no state is skipped).
   */
  has?(executionId: string, layerId: string): boolean;
  cleanup(executionId: string): void;
  /**
   * Forget one layer's state, durable target, and disabled mark for an
   * execution, leaving the execution's other layers alone. Optional so custom
   * stores keep compiling; without it, a scoped dispose leaves the state in
   * place for the next `init` to overwrite.
   */
  drop?(executionId: string, layerId: string): void;
  diagnostic: (layerId: string, hook: string, error: unknown) => void;
  /**
   * Register a durable write-through target for a layer's state under an
   * execution. Once registered, EVERY `set()` for that (execution, layer) pair
   * is asynchronously mirrored to `target` (key `'state'`); `set(…, undefined)`
   * deletes the durable key. Writes are coalesced per key (latest wins) and
   * mirror failures are reported via `diagnostic(layerId, 'persist', e)` —
   * they never throw. Optional so custom stores keep compiling; without it,
   * no durable mirroring occurs.
   */
  registerDurable?(executionId: string, layerId: string, target: ScopedStorage): void;
  /** Await all in-flight durable mirror writes for an execution. */
  flush?(executionId: string): Promise<void>;
  /**
   * Mark a layer disabled for an execution (its `init` failed with
   * `onInitError: 'disable'`, or its `onSpawn` returned `null` or failed for
   * a child execution). Disabled layers are skipped by every later
   * hook. Optional so custom stores keep compiling; without explicit
   * tracking, the lifecycle falls back to the legacy sentinel (init-bearing
   * layer with no state).
   */
  disable?(executionId: string, layerId: string): void;
  /** Whether a layer was disabled for an execution. */
  isDisabled?(executionId: string, layerId: string): boolean;
  /**
   * Register a running child. From now on every `set()` of the parent's state
   * for a layer is delivered to that layer's `onParentUpdate` in the child, in
   * the background. `cleanup(childExecutionId)` forgets the child. Optional so
   * custom stores keep compiling; without it, children get no parent updates.
   */
  adopt?(child: LiveChild): void;
  /** Stop parent updates to a child and wait for deliveries already running. */
  release?(childExecutionId: string): Promise<void>;
  /** Number of registered children, for leak checks. */
  liveChildren?(): number;
}

interface InitLayersParams {
  layers: ContextLayer[];
  ctx: ExecutionContext;
  storage: StorageAdapter;
  store: LayerStateStore;
  guard?: import('@noetic-tools/types').StorageGuard;
  active?: () => boolean;
  /**
   * Skip `init` for layers that already hold state for this execution. Set for
   * an execution restored from a checkpoint, whose snapshot state `init` would
   * otherwise overwrite with a fresh start.
   */
  keep?: boolean;
  readOnly?: boolean;
}

interface RecallLayersParams extends RecallOptions {
  layers: ContextLayer[];
  query: string;
  ctx: ExecutionContext;
  log: ItemLog;
  budgets: Map<string, number>;
  store: LayerStateStore;
  itemSchemas?: ItemSchemaRegistry;
}

interface StoreLayersParams {
  layers: ContextLayer[];
  response: LLMResponse;
  ctx: ExecutionContext;
  log: ItemLog;
  store: LayerStateStore;
  /**
   * Unused by storeLayers itself — durable persistence is centralized in the
   * state store's write-through (registered in `initLayers`). Accepted so
   * existing call sites keep compiling.
   */
  storage?: StorageAdapter;
  /** When provided, an eventual layer whose store produces new state is marked stale for the next recall. */
  recallCache?: RecallCache;
}

interface SpawnLayersParams {
  layers: ContextLayer[];
  parentCtx: ExecutionContext;
  childCtx: ExecutionContext;
  store: LayerStateStore;
  itemSchemas?: ItemSchemaRegistry;
  /**
   * When provided, durable write-through targets are registered for the child
   * execution (non-execution scopes only), so state written during the child's
   * run is mirrored durably just like the parent's.
   */
  storage?: StorageAdapter;
}

interface ReturnLayersParams<T = unknown> {
  layers: ContextLayer[];
  /**
   * Id of the spawn (or inParallel) step whose child is returning. Names the
   * step in `spawn_summary_failed` diagnostics; defaults to the child's
   * execution id.
   */
  stepId?: string;
  parentCtx: ExecutionContext;
  childCtx: ExecutionContext;
  childLog: ItemLog;
  result: T;
  store: LayerStateStore;
}

interface CompleteLayersParams {
  layers: ContextLayer[];
  ctx: ExecutionContext;
  log: ItemLog;
  outcome: 'success' | 'failure' | 'aborted';
  store: LayerStateStore;
}

interface DisposeLayersParams {
  layers: ContextLayer[];
  ctx: ExecutionContext;
  store: LayerStateStore;
  /**
   * The layers share their execution with layers that stay live (a
   * `withContext` boundary closing). Drop only these layers' state instead of
   * cleaning up the whole execution.
   */
  scoped?: boolean;
}

interface BeforeToolCallLayersParams {
  layers: ContextLayer[];
  toolName: string;
  toolArgs: unknown;
  callId?: string;
  ctx: ExecutionContext;
  store: LayerStateStore;
}

interface AfterModelCallLayersParams {
  layers: ContextLayer[];
  response: LLMResponse;
  ctx: ExecutionContext;
  store: LayerStateStore;
}

interface OnSteerLayersParams
  extends Pick<OnSteerParams, 'steer' | 'point' | 'action' | 'pendingCalls'> {
  layers: ContextLayer[];
  ctx: ExecutionContext;
  store: LayerStateStore;
}

interface ProjectHistoryLayersParams {
  layers: ContextLayer[];
  items: ReadonlyArray<Item>;
  ctx: ExecutionContext;
  store: LayerStateStore;
}

/** @public A request to re-render the context window, collected from onItemAppend hooks. */
export interface RerenderRequest {
  layerId: string;
  slot: number;
  timing: 'immediate' | 'batched';
  scope: 'self' | 'slot-after' | 'all';
}

/** @public Result of running items through the onItemAppend pipeline. */
export interface AppendPipelineResult {
  /** Final items to append after all transformations. */
  items: Item[];
  /** Re-render requests collected from layers. */
  rerenderRequests: RerenderRequest[];
}

interface RunAppendPipelineParams {
  layers: ContextLayer[];
  items: Item[];
  ctx: ExecutionContext;
  log: ItemLog;
  store: LayerStateStore;
}

interface ExecuteRerenderParams extends RecallOptions {
  requests: RerenderRequest[];
  layers: ContextLayer[];
  ctx: ExecutionContext;
  log: ItemLog;
  budgets: Map<string, number>;
  store: LayerStateStore;
  itemSchemas?: ItemSchemaRegistry;
  /** Query for context-aware recall (e.g., last user message) */
  query?: string;
  /** Current re-render depth (for loop protection) */
  depth?: number;
}

/** Maximum allowed re-render depth to prevent infinite loops */
const MAX_RERENDER_DEPTH = 3;

//#endregion

//#region Helper Functions

/** Per-(execution, layer) durable write-through bookkeeping. */
interface DurableEntry {
  layerId: string;
  target: ScopedStorage;
  /** Latest value to persist (latest-wins coalescing). */
  latest: unknown;
  /** True when `latest` has not been written yet. */
  dirty: boolean;
  /** The single in-flight write loop for this key, if any. */
  inFlight: Promise<void> | null;
}

export function createLayerStateStore(
  diagnostic?: (layerId: string, hook: string, error: unknown) => void,
): LayerStateStore {
  const states = new Map<string, Map<string, unknown>>();
  const durables = new Map<string, Map<string, DurableEntry>>();
  const disabled = new Map<string, Set<string>>();
  const report = diagnostic ?? ((): void => {});

  // One write loop per key: re-checks `dirty` after each write so a value set
  // mid-write is persisted by the same loop (coalesced, latest wins). Failures
  // are diagnostics only — durable mirroring must never break the agent.
  async function writeThrough(entry: DurableEntry): Promise<void> {
    while (entry.dirty) {
      entry.dirty = false;
      const value = entry.latest;
      try {
        if (value === undefined) {
          await entry.target.delete('state');
        } else {
          await entry.target.set('state', value);
        }
      } catch (e) {
        report(entry.layerId, 'persist', e);
      }
    }
    entry.inFlight = null;
  }

  const store: LayerStateStore = {
    get<T>(executionId: string, layerId: string): T | undefined {
      return frameworkCast<T | undefined>(states.get(executionId)?.get(layerId));
    },
    set<T>(executionId: string, layerId: string, state: T): void {
      let execMap = states.get(executionId);
      if (!execMap) {
        execMap = new Map();
        states.set(executionId, execMap);
      }
      execMap.set(layerId, state);
      children.notify(executionId, layerId, state);

      const entry = durables.get(executionId)?.get(layerId);
      if (!entry) {
        return;
      }
      entry.latest = state;
      entry.dirty = true;
      if (!entry.inFlight) {
        entry.inFlight = writeThrough(entry);
      }
    },
    has(executionId: string, layerId: string): boolean {
      return states.get(executionId)?.has(layerId) ?? false;
    },
    registerDurable(executionId: string, layerId: string, target: ScopedStorage): void {
      let execMap = durables.get(executionId);
      if (!execMap) {
        execMap = new Map();
        durables.set(executionId, execMap);
      }
      execMap.set(layerId, {
        layerId,
        target,
        latest: undefined,
        dirty: false,
        inFlight: null,
      });
    },
    async flush(executionId: string): Promise<void> {
      const execMap = durables.get(executionId);
      if (!execMap) {
        return;
      }
      await Promise.all(
        [
          ...execMap.values(),
        ].map((entry) => entry.inFlight ?? Promise.resolve()),
      );
    },
    disable(executionId: string, layerId: string): void {
      let set = disabled.get(executionId);
      if (!set) {
        set = new Set();
        disabled.set(executionId, set);
      }
      set.add(layerId);
    },
    isDisabled(executionId: string, layerId: string): boolean {
      return disabled.get(executionId)?.has(layerId) ?? false;
    },
    cleanup(executionId: string): void {
      children.drop(executionId);
      states.delete(executionId);
      durables.delete(executionId);
      disabled.delete(executionId);
    },
    drop(executionId: string, layerId: string): void {
      states.get(executionId)?.delete(layerId);
      durables.get(executionId)?.delete(layerId);
      disabled.get(executionId)?.delete(layerId);
    },
    adopt(child: LiveChild): void {
      children.adopt(child);
    },
    release(childExecutionId: string): Promise<void> {
      return children.release(childExecutionId);
    },
    liveChildren(): number {
      return children.size;
    },
    diagnostic: report,
  };
  const children = createLiveChildren(store, (executionId, layer) =>
    isLayerDisabled({
      store,
      executionId,
      layer,
      state: store.get(executionId, layer.id),
    }),
  );
  return store;
}

interface IsLayerDisabledParams {
  store: LayerStateStore;
  executionId: string;
  layer: ContextLayer;
  state: unknown;
}

/**
 * Whether a layer must be skipped for this execution — either explicitly
 * disabled (its `init` failed with `onInitError: 'disable'`) or never
 * initialized (init-bearing layer whose `init` did not run for this
 * execution, e.g. a bare `harness.run()` outside a session). A layer that
 * legitimately cleared its state (`{ state: undefined }`) has a state ENTRY
 * (see `LayerStateStore.has`) and keeps running with `undefined` state.
 * Legacy stores without `has` fall back to the old sentinel — an init-bearing
 * layer with no state — which cannot make that distinction.
 */
function isLayerDisabled({ store, executionId, layer, state }: IsLayerDisabledParams): boolean {
  if (store.isDisabled?.(executionId, layer.id)) {
    return true;
  }
  if (state !== undefined || layer.hooks.init === undefined) {
    return false;
  }
  // Init-bearing layer with no state in hand: skip when no entry was ever
  // written (uninitialized); keep running when the state was explicitly
  // cleared. Stores without `has` cannot tell the two apart → legacy skip.
  if (store.has) {
    return !store.has(executionId, layer.id);
  }
  return true;
}

//#region Recall Cache (eventual recall)

interface RecallCacheEntry {
  layerId: string;
  items: Item[];
  tokenCount: number;
  renderedAt?: number;
}

/**
 * Per-harness memoization for `recallMode: 'eventual'` layers. Eventual recall
 * serves the cached entry when warm and re-runs only when `store()` produces new
 * state (which marks the entry stale), so a slow layer's `recall()` does not run
 * on every turn.
 */
export interface RecallCache {
  entries: Map<string, RecallCacheEntry>;
  stale: Set<string>;
  onStale?: (layer: ContextLayer, ctx: ExecutionContext) => void;
}

const activeRefreshes = new WeakMap<RecallCache, Map<string, symbol>>();

function refreshesOf(cache: RecallCache): Map<string, symbol> {
  let active = activeRefreshes.get(cache);
  if (!active) {
    active = new Map();
    activeRefreshes.set(cache, active);
  }
  return active;
}

export function createRecallCache(): RecallCache {
  return {
    entries: new Map(),
    stale: new Set(),
  };
}

/**
 * Cache key for eventual recall. Keyed by the layer's SCOPE key (not the
 * per-turn executionId) so the cache survives across turns within a session —
 * matching where the layer's state lives. An 'execution'-scoped layer's key
 * rotates each turn (so its eventual recall behaves like atomic), which is
 * correct since its state does not persist either.
 */
function recallCacheKey(layer: ContextLayer, ctx: ExecutionContext): string {
  return JSON.stringify([
    layer.scope,
    resolveScopeKey(layer.scope, ctx),
    ctx.contextNamespace ?? null,
    layer.id,
  ]);
}

/** @internal Remove the recall of a layer whose scope has ended. */
export function dropLayerRecall(
  cache: RecallCache,
  ctx: ExecutionContext,
  layer: ContextLayer,
): void {
  dropRecall(cache, recallCacheKey(layer, ctx));
}

/** @internal Forget cached named recalls backed by a removed thread's storage scope. */
export function dropNamedThreadRecalls(cache: RecallCache, threadId: string): void {
  const active = activeRefreshes.get(cache);
  for (const key of [
    ...cache.entries.keys(),
    ...cache.stale,
    ...(active?.keys() ?? []),
  ]) {
    const [scope, scopeKey, name] = JSON.parse(key);
    if ((scope === 'thread' || scope === 'resource') && scopeKey === threadId && name !== null) {
      dropRecall(cache, key);
    }
  }
}

function dropRecall(cache: RecallCache, key: string): void {
  cache.entries.delete(key);
  cache.stale.delete(key);
  activeRefreshes.get(cache)?.delete(key);
}

function markRecallStale(
  cache: RecallCache | undefined,
  layer: ContextLayer,
  ctx: ExecutionContext,
): void {
  if (layer.recallMode === 'eventual' && cache) {
    const key = recallCacheKey(layer, ctx);
    cache.stale.add(key);
    activeRefreshes.get(cache)?.delete(key);
  }
  cache?.onStale?.(layer, ctx);
}

//#endregion

export function mostRestrictive(decisions: SteeringDecision[]): SteeringDecision {
  const guidances: string[] = [];

  let hasGuide = false;
  for (const d of decisions) {
    if (d.action === SteeringAction.Deny) {
      return d;
    }
    if (d.action === SteeringAction.Guide) {
      hasGuide = true;
      // Collect every non-empty guidance — a guidance-less Guide must never
      // overwrite/drop guidance carried by another Guide.
      if (d.guidance) {
        guidances.push(d.guidance);
      }
    }
  }

  if (!hasGuide) {
    return {
      action: SteeringAction.Allow,
    };
  }
  return {
    action: SteeringAction.Guide,
    guidance: guidances.length > 0 ? guidances.join('\n') : undefined,
  };
}

function layerItemSchemas(
  layer: ContextLayer,
  base = defaultItemSchemaRegistry,
): ItemSchemaRegistry {
  return base.extend(layer.itemSchemas);
}

/** Span event added to the child's span when a layer's `onReturn` hook fails. */
export const SPAWN_SUMMARY_FAILED_EVENT = 'spawn.summary_failed';

interface SummaryFailure {
  layerId: string;
  stepId: string;
  childOutput: unknown;
  cause: unknown;
  childCtx: ExecutionContext;
  store: LayerStateStore;
}

function reportSummaryFailure({
  layerId,
  stepId,
  childOutput,
  cause,
  childCtx,
  store,
}: SummaryFailure): void {
  const summaryCause = cause instanceof Error ? cause : new Error(String(cause));
  const error = new NoeticErrorImpl({
    kind: 'spawn_summary_failed',
    stepId,
    childOutput,
    summaryCause,
  });
  childCtx.trace.addEvent(SPAWN_SUMMARY_FAILED_EVENT, {
    stepId,
    layerId,
    message: summaryCause.message,
  });
  store.diagnostic(layerId, 'onReturn', error);
}

//#endregion

//#region Public API

export async function initLayers({
  layers,
  ctx,
  storage,
  store,
  keep = false,
  readOnly = false,
  guard,
  active,
}: InitLayersParams): Promise<void> {
  // Sequential, array order
  for (const layer of layers) {
    if (!layer.hooks.init) {
      continue;
    }
    const init = layer.hooks.init;
    if (keep && store.has?.(ctx.layerStateId ?? ctx.executionId, layer.id)) {
      await traceSkipped(ctx, layer.id, 'init');
      continue;
    }
    const scopeKey = resolveScopeKey(layer.scope, ctx);
    let open = true;
    const scopedStorage = createScopedStorage(storage, layer.id, {
      key: scopeKey,
      namespace: ctx.contextNamespace,
      guard: guard && {
        key: guard.key,
        check: (value) => open && guard.check(value),
      },
    });
    try {
      const result = await callHook({
        ctx,
        layerId: layer.id,
        hook: 'init',
        timeout: layer.timeouts?.init ?? 1e4,
        run: () =>
          init({
            storage: scopedStorage,
            scopeKey,
            ctx: active
              ? {
                  ...ctx,
                  readLayerState: <T>(id: string) =>
                    open && active() ? snapshotLayerRead(ctx.readLayerState<T>(id)) : undefined,
                }
              : ctx,
          }),
      });
      if (!active || active()) {
        const state = guard ? structuredClone(result.state) : result.state;
        store.set(ctx.layerStateId ?? ctx.executionId, layer.id, state);
      }
    } catch (e) {
      store.diagnostic(layer.id, 'init', e);
      // Fail loud by default: a failed init silently disabling a load-bearing
      // layer (e.g. steering → fail-open) hides real errors. Opt into graceful
      // degradation per layer with `onInitError: 'disable'`.
      if (layer.onInitError !== 'disable') {
        throw e;
      }
      if (!active || active()) {
        store.disable?.(ctx.layerStateId ?? ctx.executionId, layer.id);
      }
    } finally {
      open = false;
    }
  }

  if (!readOnly) {
    registerDurableTargets({
      layers,
      ctx,
      storage,
      store,
      guard,
    });
  }
}

/**
 * Register durable write-through targets for every non-execution-scope layer.
 * A separate pass, independent of `hooks.init`, run AFTER init's `set()` so
 * freshly-rehydrated state is not immediately rewritten to storage. From this
 * point on, ALL state writes through the store — provides functions,
 * beforeToolCall/afterModelCall, onComplete, onReturn, the append pipeline,
 * and `store()` hooks — are mirrored durably; `store()` is not special.
 * 'execution' scope is excluded: its scope key rotates each run, so there is
 * nothing durable to mirror.
 */
function registerDurableTargets({
  layers,
  ctx,
  storage,
  store,
  guard,
}: {
  layers: ContextLayer[];
  ctx: ExecutionContext;
  storage: StorageAdapter;
  store: LayerStateStore;
  guard?: InitLayersParams['guard'];
}): void {
  if (!store.registerDurable) {
    return;
  }
  for (const layer of layers) {
    if (layer.scope === 'execution') {
      continue;
    }
    const scopeKey = resolveScopeKey(layer.scope, ctx);
    store.registerDurable(
      ctx.layerStateId ?? ctx.executionId,
      layer.id,
      createScopedStorage(storage, layer.id, {
        key: scopeKey,
        namespace: ctx.contextNamespace,
        guard,
      }),
    );
  }
}

export async function recallLayers({
  layers,
  query,
  ctx,
  log,
  budgets,
  store,
  itemSchemas = defaultItemSchemaRegistry,
  peek = false,
  observe,
}: RecallLayersParams): Promise<RecallEntry[]> {
  const sorted = [
    ...layers,
  ].sort((a, b) => a.slot - b.slot);
  const results: RecallEntry[] = [];

  for (const layer of sorted) {
    if (!layer.hooks.recall) {
      continue;
    }
    const stored = store.get(ctx.layerStateId ?? ctx.executionId, layer.id);
    if (
      isLayerDisabled({
        store,
        executionId: ctx.layerStateId ?? ctx.executionId,
        layer,
        state: stored,
      })
    ) {
      if (!peek) {
        await traceSkipped(ctx, layer.id, 'recall');
      }
      observe?.({
        layer,
        source: 'fresh',
        outcome: 'disabled',
      });
      continue;
    }
    // Skipping the write is not enough for a peek: a hook may mutate the
    // stored object in place (steering splices its queue), so it gets a copy.
    const state = peek ? copyForPeek(stored) : stored;
    if (peek && state === PEEK_UNSAFE) {
      observe?.({
        layer,
        source: 'fresh',
        outcome: 'unpeekable',
      });
      continue;
    }

    const budget = budgets.get(layer.id) ?? 0;
    const recall = layer.hooks.recall;
    const run = (view: ExecutionContext) =>
      recall({
        log,
        query,
        ctx: view,
        state,
        budget,
      });
    const timeout = layer.timeouts?.recall ?? 5e3;
    observe?.({
      layer,
      source: 'fresh',
      outcome: 'running',
    });
    try {
      const result = peek
        ? await withTimeout(run(bindLayerStorage(ctx, layer.id, true)), timeout)
        : await callHook({
            ctx,
            layerId: layer.id,
            hook: 'recall',
            timeout,
            run,
            measure: (output) => measureRecall(output, budget),
          });
      if (!result) {
        observe?.({
          layer,
          source: 'fresh',
          outcome: 'no-result',
          at: ctx.now?.() ?? Date.now(),
        });
        continue;
      }
      const schemas = layerItemSchemas(layer, itemSchemas);
      const entry: RecallEntry =
        typeof result === 'string'
          ? {
              layerId: layer.id,
              items: [
                schemas.parseWithCategory(createMessage(result, 'developer'), 'developerMessages'),
              ],
              tokenCount: estimateTokens(result),
            }
          : {
              layerId: layer.id,
              items: schemas.parseMany(result.items),
              tokenCount: result.tokenCount,
              mutatedState: result.state !== undefined,
            };
      if (typeof result !== 'string' && entry.mutatedState && !peek && canSetLayerState(ctx)) {
        store.set(ctx.layerStateId ?? ctx.executionId, layer.id, result.state);
      }
      results.push(entry);
      observe?.({
        layer,
        source: 'fresh',
        outcome: entry.items.length ? 'items' : 'empty',
        items: entry.items,
        at: ctx.now?.() ?? Date.now(),
      });
    } catch (e) {
      store.diagnostic(layer.id, 'recall', e);
      observe?.({
        layer,
        source: 'fresh',
        outcome: 'failed',
      });
    }
  }

  return results;
}

const PEEK_UNSAFE = Symbol('peek-unsafe');

/** Budget and item count for a `layer.hook` recall event. */
function measureRecall(
  output: RecallResult | string | null | undefined,
  allocated: number,
): Pick<LayerTraceSpan, 'budget' | 'itemCount'> {
  const measured = (used: number, itemCount: number) => ({
    budget: {
      allocated,
      used,
      yielded: Math.max(0, allocated - used),
    },
    itemCount,
  });
  if (!output) {
    return measured(0, 0);
  }
  if (typeof output === 'string') {
    return measured(estimateTokens(output), 1);
  }
  return measured(output.tokenCount, output.items.length);
}

/** A deep copy, or `PEEK_UNSAFE` when the state cannot be copied (it holds functions). */
function copyForPeek(state: unknown): unknown {
  try {
    return structuredClone(state);
  } catch {
    return PEEK_UNSAFE;
  }
}

type RecallEntry = {
  layerId: string;
  items: Item[];
  tokenCount: number;
  /** See `RecallLayerOutput.mutatedState` — set when `recall` returned new state. */
  mutatedState?: boolean;
};

interface RecallLayersModeParams extends RecallLayersParams {
  /** When true, treat every layer as atomic regardless of its `recallMode`. */
  forceAtomic?: boolean;
}

/**
 * Recall the layers that must complete before the model call: those with
 * `recallMode !== 'eventual'`, or every layer when `forceAtomic` is set.
 */
export async function recallLayersAtomic({
  forceAtomic,
  ...params
}: RecallLayersModeParams): Promise<RecallEntry[]> {
  const atomicLayers = forceAtomic
    ? params.layers
    : params.layers.filter((l) => l.recallMode !== 'eventual');
  return recallLayers({
    ...params,
    layers: atomicLayers,
  });
}

interface RecallLayersEventualParams extends RecallLayersModeParams {
  cache: RecallCache;
}

/**
 * Recall `recallMode: 'eventual'` layers, served from {@link RecallCache}.
 * A cold or store-invalidated (stale) entry is recalled and cached; a warm
 * entry is returned as-is, so an eventual layer's `recall()` runs only after
 * its `store()` produces new state. Returns nothing when `forceAtomic` is set —
 * those layers are then handled by {@link recallLayersAtomic} instead.
 */
export async function recallLayersEventual({
  cache,
  forceAtomic,
  ...params
}: RecallLayersEventualParams): Promise<RecallEntry[]> {
  if (forceAtomic) {
    return [];
  }
  const eventualLayers = params.layers.filter((l) => l.recallMode === 'eventual');
  if (eventualLayers.length === 0) {
    return [];
  }

  const results: RecallEntry[] = [];
  for (const layer of eventualLayers) {
    const key = recallCacheKey(layer, params.ctx);
    const cached = cache.entries.get(key);
    const stale = cache.stale.has(key);

    // A peek renders a cold or stale layer but leaves the cache as it found it,
    // so the next real recall still sees the entry as needing a render.
    if (params.peek && (!cached || stale)) {
      results.push(
        ...(await recallLayers({
          ...params,
          layers: [
            layer,
          ],
        })),
      );
      continue;
    }

    if (!cached || stale) {
      const refresh = Symbol();
      const active = refreshesOf(cache);
      active.set(key, refresh);
      let renderedAt: number | undefined;
      try {
        const recalled = await recallLayers({
          ...params,
          observe: (event) => {
            renderedAt = event.at ?? renderedAt;
            params.observe?.({
              ...event,
              pendingUpdate: active.get(key) !== refresh,
            });
          },
          layers: [
            layer,
          ],
        });
        results.push(...recalled);
        if (renderedAt !== undefined && active.get(key) === refresh) {
          cache.stale.delete(key);
          if (recalled[0]) {
            cache.entries.set(key, {
              ...recalled[0],
              renderedAt,
            });
          } else {
            cache.entries.delete(key);
          }
        }
      } finally {
        if (active.get(key) === refresh) {
          active.delete(key);
        }
      }
      continue;
    }

    // Serving from cache commits nothing, so the flag from the render that
    // populated it must not ride along — it would force the layer out of the
    // anchor band for good, on turns where its recall never even ran.
    params.observe?.({
      layer,
      source: 'cache',
      outcome: cached.items.length ? 'items' : 'empty',
      items: cached.items,
      at: cached.renderedAt,
    });
    results.push({
      layerId: cached.layerId,
      items: cached.items,
      tokenCount: cached.tokenCount,
      mutatedState: false,
    });
  }

  return results;
}

export async function storeLayers({
  layers,
  response,
  ctx,
  log,
  store,
  recallCache,
}: StoreLayersParams): Promise<void> {
  // Concurrent via Promise.allSettled — each layer gets its own state snapshot
  const snapshots: {
    layer: ContextLayer;
    state: unknown;
    storeFn: NonNullable<ContextLayer['hooks']['store']>;
  }[] = [];
  for (const layer of layers) {
    if (!layer.hooks.store) {
      continue;
    }
    const state = store.get(ctx.layerStateId ?? ctx.executionId, layer.id);
    if (
      isLayerDisabled({
        store,
        executionId: ctx.layerStateId ?? ctx.executionId,
        layer,
        state,
      })
    ) {
      await traceSkipped(ctx, layer.id, 'store');
      continue;
    }
    snapshots.push({
      layer,
      state,
      storeFn: layer.hooks.store,
    });
  }

  await Promise.allSettled(
    snapshots.map(async ({ layer, state, storeFn }) => {
      try {
        const result = await callHook({
          ctx,
          layerId: layer.id,
          hook: 'store',
          timeout: layer.timeouts?.store ?? 3e4,
          run: (ctx) =>
            storeFn({
              newItems: response.items,
              log,
              response,
              ctx,
              state,
            }),
        });
        // `'state' in result` (not `!== undefined`) so a layer can explicitly
        // clear its state by returning `{ state: undefined }`. The store's
        // durable write-through mirrors the write (clearing deletes the
        // durable key) — no inline mirror needed here.
        if (result && 'state' in result && canSetLayerState(ctx)) {
          store.set(ctx.layerStateId ?? ctx.executionId, layer.id, result.state);
          // Invalidate this layer's eventual-recall cache so the next turn
          // re-runs recall() against the freshly stored state.
          markRecallStale(recallCache, layer, ctx);
        }
      } catch (e) {
        store.diagnostic(layer.id, 'store', e);
      }
    }),
  );

  await store.flush?.(ctx.layerStateId ?? ctx.executionId);
}

interface NotifyDecisionParams {
  layers: ContextLayer[];
  record: DecisionRecord;
  ctx: ExecutionContext;
  store: LayerStateStore;
  recallCache?: RecallCache;
}

/**
 * Run each layer's `onDecision` hook in slot order. Sequential, unlike
 * `storeLayers`: decisions are small and ordered, and a later layer may read
 * what an earlier one recorded.
 */
export async function notifyDecision({
  layers,
  record,
  ctx,
  store,
  recallCache,
}: NotifyDecisionParams): Promise<void> {
  const sorted = [
    ...layers,
  ].sort((a, b) => a.slot - b.slot);
  for (const layer of sorted) {
    if (!layer.hooks.onDecision) {
      continue;
    }
    const state = store.get(ctx.layerStateId ?? ctx.executionId, layer.id);
    if (
      isLayerDisabled({
        store,
        executionId: ctx.layerStateId ?? ctx.executionId,
        layer,
        state,
      })
    ) {
      await traceSkipped(ctx, layer.id, 'onDecision');
      continue;
    }
    const onDecision = layer.hooks.onDecision;
    try {
      const result = await callHook({
        ctx,
        layerId: layer.id,
        hook: 'onDecision',
        timeout: layer.timeouts?.onDecision ?? 5e3,
        run: (ctx) =>
          onDecision({
            state,
            record,
            ctx,
          }),
      });
      if (result && 'state' in result && canSetLayerState(ctx)) {
        store.set(ctx.layerStateId ?? ctx.executionId, layer.id, result.state);
        markRecallStale(recallCache, layer, ctx);
      }
    } catch (e) {
      store.diagnostic(layer.id, 'onDecision', e);
    }
  }
  await store.flush?.(ctx.layerStateId ?? ctx.executionId);
}

export async function disposeLayers({
  layers,
  ctx,
  store,
  scoped = false,
}: DisposeLayersParams): Promise<void> {
  // Sequential, REVERSE array order
  const reversed = [
    ...layers,
  ].reverse();
  for (const layer of reversed) {
    if (!layer.hooks.dispose) {
      continue;
    }
    const state = store.get(ctx.layerStateId ?? ctx.executionId, layer.id);
    // Skip disabled layers (init hook present but no state) — consistent with
    // recall/store; nothing was initialized, so there is nothing to dispose.
    if (
      isLayerDisabled({
        store,
        executionId: ctx.layerStateId ?? ctx.executionId,
        layer,
        state,
      })
    ) {
      await traceSkipped(ctx, layer.id, 'dispose');
      continue;
    }
    const dispose = layer.hooks.dispose;
    try {
      await callHook({
        ctx,
        layerId: layer.id,
        hook: 'dispose',
        timeout: layer.timeouts?.dispose ?? 5e3,
        run: () =>
          dispose({
            state,
          }),
      });
    } catch (e) {
      store.diagnostic(layer.id, 'dispose', e);
    }
  }
  // Settle any in-flight durable mirror writes before dropping registrations.
  await store.flush?.(ctx.layerStateId ?? ctx.executionId);
  if (!scoped) {
    store.cleanup(ctx.layerStateId ?? ctx.executionId);
    return;
  }
  for (const layer of layers) {
    store.drop?.(ctx.layerStateId ?? ctx.executionId, layer.id);
  }
}

export async function spawnLayers({
  layers,
  parentCtx,
  childCtx,
  store,
  itemSchemas = defaultItemSchemaRegistry,
  storage,
}: SpawnLayersParams): Promise<
  {
    layerId: string;
    childState: unknown;
    items: Item[];
  }[]
> {
  if (storage) {
    registerDurableTargets({
      layers,
      ctx: childCtx,
      storage,
      store,
    });
  }
  const results: {
    layerId: string;
    childState: unknown;
    items: Item[];
  }[] = [];
  const sorted = [
    ...layers,
  ].sort((a, b) => a.slot - b.slot);
  for (const layer of sorted) {
    if (!layer.hooks.onSpawn) {
      continue;
    }
    const parentState = store.get(parentCtx.layerStateId ?? parentCtx.executionId, layer.id);
    // Skip only disabled layers (init present but no state). An init-less layer
    // has legitimately undefined state and should still spawn — consistent with
    // how recall treats init-less layers.
    if (
      isLayerDisabled({
        store,
        executionId: parentCtx.layerStateId ?? parentCtx.executionId,
        layer,
        state: parentState,
      })
    ) {
      await traceSkipped(parentCtx, layer.id, 'onSpawn');
      continue;
    }
    const onSpawn = layer.hooks.onSpawn;
    try {
      const result = await callHook({
        ctx: parentCtx,
        layerId: layer.id,
        hook: 'onSpawn',
        timeout: layer.timeouts?.onSpawn ?? 1e4,
        run: () =>
          onSpawn({
            parentState,
            childCtx,
          }),
      });
      // A `null` result opts the layer out of this child: every later hook
      // skips it for the child's execution.
      if (!result) {
        store.disable?.(childCtx.layerStateId ?? childCtx.executionId, layer.id);
        continue;
      }
      // `childState: null` still injects items; the child just gets no state.
      if (result.childState !== null) {
        store.set(childCtx.layerStateId ?? childCtx.executionId, layer.id, result.childState);
      }
      results.push({
        layerId: layer.id,
        childState: result.childState,
        items: layerItemSchemas(layer, itemSchemas).parseMany(result.items ?? []),
      });
    } catch (e) {
      store.diagnostic(layer.id, 'onSpawn', e);
      store.disable?.(childCtx.layerStateId ?? childCtx.executionId, layer.id);
    }
  }
  return results;
}

/**
 * Pipes a child's result through each layer's `onReturn` hook in slot order.
 *
 * A failing hook never fails the spawn: the child's work already succeeded,
 * so the result passes on unchanged and the failure is reported as a
 * `spawn_summary_failed` diagnostic plus a span event on the child's span.
 */
export async function returnLayers<T>({
  layers,
  stepId,
  parentCtx,
  childCtx,
  childLog,
  result,
  store,
}: ReturnLayersParams<T>): Promise<T> {
  // The child has finished: no more parent updates, and the ones in flight
  // land before its state is merged.
  await store.release?.(childCtx.layerStateId ?? childCtx.executionId);
  const sorted = [
    ...layers,
  ].sort((a, b) => a.slot - b.slot);
  let currentResult: unknown = result;

  for (const layer of sorted) {
    if (!layer.hooks.onReturn) {
      continue;
    }
    const childState = store.get(childCtx.layerStateId ?? childCtx.executionId, layer.id);
    const parentState = store.get(parentCtx.layerStateId ?? parentCtx.executionId, layer.id);
    // Only the child's contribution is required to merge; a parent that never
    // initialized state can still be seeded from the child. Skip only when the
    // child produced nothing.
    if (childState === undefined) {
      await traceSkipped(childCtx, layer.id, 'onReturn');
      continue;
    }
    const onReturn = layer.hooks.onReturn;
    try {
      const returnResult = await callHook({
        ctx: childCtx,
        layerId: layer.id,
        hook: 'onReturn',
        timeout: layer.timeouts?.onReturn ?? 1e4,
        run: (childCtx) =>
          onReturn({
            childState,
            childLog,
            parentState,
            result: currentResult,
            childCtx,
          }),
      });
      if (returnResult?.parentState !== undefined && canSetLayerState(parentCtx)) {
        store.set(
          parentCtx.layerStateId ?? parentCtx.executionId,
          layer.id,
          returnResult.parentState,
        );
      }
      if (returnResult?.result !== undefined) {
        currentResult = returnResult.result;
      }
    } catch (e) {
      reportSummaryFailure({
        layerId: layer.id,
        stepId: stepId ?? childCtx.executionId,
        childOutput: currentResult,
        cause: e,
        childCtx,
        store,
      });
    }
  }

  // The child execution's store is typically cleaned up right after onReturn —
  // settle both sides' durable mirror writes before that happens.
  await store.flush?.(parentCtx.layerStateId ?? parentCtx.executionId);
  await store.flush?.(childCtx.layerStateId ?? childCtx.executionId);

  return frameworkCast<T>(currentResult);
}

export async function completeLayers({
  layers,
  ctx,
  log,
  outcome,
  store,
}: CompleteLayersParams): Promise<void> {
  for (const layer of layers) {
    if (!layer.hooks.onComplete) {
      continue;
    }
    const state = store.get(ctx.layerStateId ?? ctx.executionId, layer.id);
    // Skip disabled layers (init present but no state) — consistent with the
    // rest of the lifecycle; avoids invoking onComplete with undefined state.
    if (
      isLayerDisabled({
        store,
        executionId: ctx.layerStateId ?? ctx.executionId,
        layer,
        state,
      })
    ) {
      await traceSkipped(ctx, layer.id, 'onComplete');
      continue;
    }
    const onComplete = layer.hooks.onComplete;
    try {
      const result = await callHook({
        ctx,
        layerId: layer.id,
        hook: 'onComplete',
        timeout: layer.timeouts?.onComplete ?? 3e4,
        run: (ctx) =>
          onComplete({
            log,
            ctx,
            state,
            outcome,
          }),
      });
      if (result && 'state' in result && canSetLayerState(ctx)) {
        store.set(ctx.layerStateId ?? ctx.executionId, layer.id, result.state);
      }
    } catch (e) {
      store.diagnostic(layer.id, 'onComplete', e);
    }
  }

  await store.flush?.(ctx.layerStateId ?? ctx.executionId);
}

export async function beforeToolCallLayers({
  layers,
  toolName,
  toolArgs,
  callId,
  ctx,
  store,
}: BeforeToolCallLayersParams): Promise<SteeringDecision> {
  const sorted = [
    ...layers,
  ].sort((a, b) => a.slot - b.slot);
  const decisions: SteeringDecision[] = [];

  for (const layer of sorted) {
    if (!layer.hooks.beforeToolCall) {
      continue;
    }
    const state = store.get(ctx.layerStateId ?? ctx.executionId, layer.id);
    if (
      isLayerDisabled({
        store,
        executionId: ctx.layerStateId ?? ctx.executionId,
        layer,
        state,
      })
    ) {
      await traceSkipped(ctx, layer.id, 'beforeToolCall');
      continue;
    }
    const beforeToolCall = layer.hooks.beforeToolCall;
    try {
      const result = await callHook({
        ctx,
        layerId: layer.id,
        hook: 'beforeToolCall',
        timeout: layer.timeouts?.beforeToolCall ?? 5e3,
        run: (ctx) =>
          beforeToolCall({
            toolName,
            toolArgs,
            callId,
            ctx,
            state,
          }),
      });
      if (result.state !== undefined && canSetLayerState(ctx)) {
        store.set(ctx.layerStateId ?? ctx.executionId, layer.id, result.state);
      }
      if (result.decision.action === SteeringAction.Deny) {
        return result.decision;
      }
      decisions.push(result.decision);
    } catch (e) {
      if (e instanceof NoeticConfigError) {
        throw e;
      }
      store.diagnostic(layer.id, 'beforeToolCall', e);
      // A permission GATE must fail closed: a hook that threw or timed out is
      // a check that did not run, and for a gating layer that means deny, not
      // the silent approval an abstention would collapse into.
      if (layer.onBeforeToolCallError === 'deny') {
        return {
          action: SteeringAction.Deny,
          guidance: `tool call denied: gating layer '${layer.id}' failed (${e instanceof Error ? e.message : String(e)})`,
        };
      }
    }
  }

  return mostRestrictive(decisions);
}

export async function afterModelCallLayers({
  layers,
  response,
  ctx,
  store,
}: AfterModelCallLayersParams): Promise<SteeringDecision> {
  const sorted = [
    ...layers,
  ].sort((a, b) => a.slot - b.slot);
  const decisions: SteeringDecision[] = [];

  for (const layer of sorted) {
    if (!layer.hooks.afterModelCall) {
      continue;
    }
    const state = store.get(ctx.layerStateId ?? ctx.executionId, layer.id);
    if (
      isLayerDisabled({
        store,
        executionId: ctx.layerStateId ?? ctx.executionId,
        layer,
        state,
      })
    ) {
      await traceSkipped(ctx, layer.id, 'afterModelCall');
      continue;
    }
    const afterModelCall = layer.hooks.afterModelCall;
    try {
      const result = await callHook({
        ctx,
        layerId: layer.id,
        hook: 'afterModelCall',
        timeout: layer.timeouts?.afterModelCall ?? 1e4,
        run: (ctx) =>
          afterModelCall({
            response,
            ctx,
            state,
          }),
      });
      if (result.state !== undefined && canSetLayerState(ctx)) {
        store.set(ctx.layerStateId ?? ctx.executionId, layer.id, result.state);
      }
      if (result.decision.action === SteeringAction.Deny) {
        return result.decision;
      }
      decisions.push(result.decision);
    } catch (e) {
      if (e instanceof NoeticConfigError) {
        throw e;
      }
      store.diagnostic(layer.id, 'afterModelCall', e);
    }
  }

  return mostRestrictive(decisions);
}

/**
 * Run a steer through every layer's `onSteer` hook in slot order. Each layer
 * sees the action and items the previous layer left, so the last layer to
 * speak wins. Any layer asking to recall is enough. A hook that throws or
 * times out leaves the verdict unchanged.
 */
export async function onSteerLayers({
  layers,
  steer,
  point,
  action,
  pendingCalls,
  ctx,
  store,
}: OnSteerLayersParams): Promise<SteerVerdict> {
  const sorted = [
    ...layers,
  ].sort((a, b) => a.slot - b.slot);
  let verdict: SteerVerdict = {
    action,
    items: steer.items,
  };

  for (const layer of sorted) {
    if (!layer.hooks.onSteer) {
      continue;
    }
    const state = store.get(ctx.layerStateId ?? ctx.executionId, layer.id);
    if (
      isLayerDisabled({
        store,
        executionId: ctx.layerStateId ?? ctx.executionId,
        layer,
        state,
      })
    ) {
      await traceSkipped(ctx, layer.id, 'onSteer');
      continue;
    }
    const onSteer = layer.hooks.onSteer;
    const current = verdict;
    try {
      const result = await callHook({
        ctx,
        layerId: layer.id,
        hook: 'onSteer',
        timeout: layer.timeouts?.onSteer ?? 5e3,
        run: (ctx) =>
          onSteer({
            steer: {
              id: steer.id,
              items: current.items,
            },
            point,
            action: current.action,
            pendingCalls,
            ctx,
            state,
          }),
      });
      if (result.state !== undefined && canSetLayerState(ctx)) {
        store.set(ctx.layerStateId ?? ctx.executionId, layer.id, result.state);
      }
      verdict = {
        action: result.action ?? current.action,
        items: result.items ?? current.items,
        recall: current.recall || result.recall,
      };
    } catch (e) {
      if (e instanceof NoeticConfigError) {
        throw e;
      }
      store.diagnostic(layer.id, 'onSteer', e);
    }
  }

  return verdict;
}

/**
 * Run history items through every layer's `projectHistory` hook in slot order.
 * Each layer receives the previous layer's output. Storage (`itemLog`) is
 * never mutated — this is a pure projection over the input array. Returns
 * the projected items unchanged when no layer registers the hook.
 */
export async function projectHistoryLayers({
  layers,
  items,
  ctx,
  store,
}: ProjectHistoryLayersParams): Promise<ReadonlyArray<Item>> {
  const sorted = [
    ...layers,
  ].sort((a, b) => a.slot - b.slot);
  let current: ReadonlyArray<Item> = items;

  for (const layer of sorted) {
    if (!layer.hooks.projectHistory) {
      continue;
    }
    const state = store.get(ctx.layerStateId ?? ctx.executionId, layer.id);
    if (
      isLayerDisabled({
        store,
        executionId: ctx.layerStateId ?? ctx.executionId,
        layer,
        state,
      })
    ) {
      await traceSkipped(ctx, layer.id, 'projectHistory');
      continue;
    }
    const projectHistory = layer.hooks.projectHistory;
    try {
      const result = await callHook({
        ctx,
        layerId: layer.id,
        hook: 'projectHistory',
        timeout: layer.timeouts?.projectHistory ?? 5e3,
        run: (ctx) =>
          projectHistory({
            items: current,
            ctx,
            state,
          }),
      });
      current = result.items;
    } catch (e) {
      store.diagnostic(layer.id, 'projectHistory', e);
    }
  }

  return current;
}

const DEFAULT_ON_ITEM_APPEND_TIMEOUT = 5e3;

/**
 * Run items through the onItemAppend pipeline.
 * Each layer can filter, transform, or inject items.
 * Returns final items to append and any re-render requests.
 */
export async function runAppendPipeline({
  layers,
  items,
  ctx,
  log,
  store,
}: RunAppendPipelineParams): Promise<AppendPipelineResult> {
  const requests: RerenderRequest[] = [];
  let currentItems = items;

  // Run pipeline in slot order
  const sorted = [
    ...layers,
  ].sort((a, b) => a.slot - b.slot);

  for (const layer of sorted) {
    if (!layer.hooks.onItemAppend) {
      continue;
    }

    // Skip if no items left (all filtered by previous layer)
    if (currentItems.length === 0) {
      break;
    }

    const state = store.get(ctx.layerStateId ?? ctx.executionId, layer.id);
    // Skip if layer was disabled (has init but no state)
    if (
      isLayerDisabled({
        store,
        executionId: ctx.layerStateId ?? ctx.executionId,
        layer,
        state,
      })
    ) {
      await traceSkipped(ctx, layer.id, 'onItemAppend');
      continue;
    }

    const onItemAppend = layer.hooks.onItemAppend;
    try {
      const result = await callHook({
        ctx,
        layerId: layer.id,
        hook: 'onItemAppend',
        timeout: layer.timeouts?.onItemAppend ?? DEFAULT_ON_ITEM_APPEND_TIMEOUT,
        run: (ctx) =>
          onItemAppend({
            items: currentItems,
            log,
            ctx,
            state,
          }),
      });

      // Update items for next layer in pipeline
      currentItems = result.items;

      // Update state if provided
      if (result.state !== undefined && canSetLayerState(ctx)) {
        store.set(ctx.layerStateId ?? ctx.executionId, layer.id, result.state);
      }

      // Collect re-render request if present
      if (result.rerender) {
        requests.push({
          layerId: layer.id,
          slot: layer.slot,
          timing: result.timing ?? layer.rerenderTiming ?? 'batched',
          scope: result.scope ?? 'slot-after',
        });
      }
    } catch (e) {
      store.diagnostic(layer.id, 'onItemAppend', e);
      // On error, pass through items unchanged for this layer
    }
  }

  return {
    items: currentItems,
    rerenderRequests: requests,
  };
}

/**
 * Execute re-render based on collected requests.
 * Determines which layers need re-recall based on scope and runs them.
 * Returns new recall results to merge into view.
 */
export async function executeRerender({
  requests,
  layers,
  ctx,
  log,
  budgets,
  store,
  itemSchemas,
  query = '',
  depth = 0,
  observe,
}: ExecuteRerenderParams): Promise<
  {
    layerId: string;
    items: Item[];
    tokenCount: number;
  }[]
> {
  if (requests.length === 0) {
    return [];
  }

  // Prevent infinite re-render loops
  if (depth >= MAX_RERENDER_DEPTH) {
    // Log warning and return empty - don't throw to avoid breaking the flow
    console.warn(
      `[noetic] Re-render depth exceeded (${depth} >= ${MAX_RERENDER_DEPTH}). ` +
        'Possible infinite re-render loop detected. Stopping re-render cascade.',
    );
    return [];
  }

  // Determine which layers need re-recall based on scope
  const layersToRecall = new Set<string>();

  for (const req of requests) {
    switch (req.scope) {
      case 'self':
        layersToRecall.add(req.layerId);
        break;
      case 'slot-after':
        for (const layer of layers) {
          if (layer.slot >= req.slot) {
            layersToRecall.add(layer.id);
          }
        }
        break;
      case 'all':
        for (const layer of layers) {
          layersToRecall.add(layer.id);
        }
        break;
    }
  }

  // Re-run recall for affected layers
  const affectedLayers = layers
    .filter((l) => layersToRecall.has(l.id))
    .sort((a, b) => a.slot - b.slot);

  // Use existing recallLayers with filtered layers
  return recallLayers({
    layers: affectedLayers,
    query,
    ctx,
    log,
    budgets,
    store,
    itemSchemas,
    observe,
  });
}

//#endregion
