/** The harness's context layers: their state, their hooks in flight, and the calls into each hook. */

import type {
  AgentHarnessContract,
  CallModelRequest,
  Context,
  ContextCacheStore,
  ContextLayer,
  ContextWindow,
  DecisionRecord,
  ExecutionContext,
  Item,
  ItemSchemaRegistry,
  LLMResponse,
  OnSteerParams,
  RecallLayerOutput,
  RecallOptions,
  SteeringDecision,
  SteerVerdict,
  StorageAdapter,
} from '@noetic-tools/types';
import { SteeringAction } from '@noetic-tools/types';
import { setHarnessInternals } from '../util/harness-internals';
import { previewContext } from './context-preview';
import { ContextStreams } from './context-stream';
import type { LayerStateStore, RecallCache } from './deps/context';
import {
  afterModelCallLayers,
  allocateBudgets,
  beforeToolCallLayers,
  completeLayers,
  contextToExecCtx,
  createContextCacheStore,
  createRecallCache,
  DEFAULT_PROJECTION,
  disposeLayers,
  dropNamedThreadLineages,
  dropNamedThreadRecalls,
  executeRerender,
  initLayers,
  notifyDecision,
  onSteerLayers,
  projectHistoryLayers,
  recallLayers,
  recallLayersAtomic,
  recallLayersEventual,
  runAppendPipeline,
  storeLayers,
} from './deps/context';
import type { CheckpointStore } from './deps/runtime';
import { ContextImpl, laneBase, wrapLayerStoreForCassette } from './deps/runtime';
import { harnessLayerStore } from './harness-options';
import { callModelForLayer } from './layer-model-call';
import { LayerNamespaces } from './layer-namespaces';
import { buildItemSchemaRegistry } from './model-schema';

//#region Types

type HookedHarness = AgentHarnessContract & {
  readonly checkpointStore?: CheckpointStore;
  readonly layerStateStore: LayerStateStore;
  readonly itemSchemas: ItemSchemaRegistry;
};

export interface HarnessLayersOptions {
  harness: HookedHarness;
  /** The layers the harness was built with. */
  configured: ReadonlyArray<ContextLayer> | undefined;
  /** Layer-state store override. */
  store: LayerStateStore | undefined;
  hasSession(threadId: string): boolean;
  /** Whether the harness keeps `execute()` threads in storage. */
  keepsSessions(): boolean;
  /** `callModel` past the strict cassette's block on live calls. */
  callModelLive(request: CallModelRequest): Promise<LLMResponse>;
  saveCheckpoint(ctx: Context): Promise<boolean>;
}

/** What a recall runs under, besides the layers and the query. */
interface RecallScope {
  ctx: Context;
  budgets: Map<string, number>;
  opts?: RecallOptions;
}

type RerenderRequests = Parameters<AgentHarnessContract['executeRerender']>[0];

const ALLOW: SteeringDecision = {
  action: SteeringAction.Allow,
};

//#endregion

//#region Public API

export class HarnessLayers {
  readonly store: LayerStateStore;
  /** Per-harness memoization cache for `recallMode: 'eventual'` layers. */
  readonly recallCache: RecallCache = createRecallCache();
  /** Per-harness pinned anchor output and epoch bookkeeping, keyed by cache lineage. */
  readonly contextCache: ContextCacheStore = createContextCacheStore();
  readonly streams: ContextStreams;
  readonly namespaces: LayerNamespaces;
  readonly #options: HarnessLayersOptions;
  /** Tells the plans the context layers keep, as their state changes. */
  private readonly plans: ReturnType<typeof harnessLayerStore>['plans'];
  /** Ids of the context layers whose state this harness has kept durably. */
  private readonly durableIds = new Set<string>();
  /**
   * Execution ids whose layer `init` hooks have already run, so repeated/nested
   * `run()` calls and the session turn path never re-init (which would clobber
   * accumulated in-memory state by re-hydrating from storage). Keyed by
   * `ctx.id` (the layer-state store's executionId).
   */
  private readonly initialized = new Set<string>();
  /** Executions restored from a checkpoint: their first layer init keeps the restored state. */
  private readonly restored = new Set<string>();
  /**
   * Layer hooks still running per context. `cancel()` waits for them before
   * `onComplete`/`dispose`, so teardown never races a half-finished `store`
   * or `recall`. Each hook is bounded by its own timeout.
   */
  private readonly runningHooks = new WeakMap<Context, Set<Promise<unknown>>>();

  constructor(options: HarnessLayersOptions) {
    this.#options = options;
    const { harness } = options;
    const { store, plans } = harnessLayerStore(harness, options.store, this.durableIds);
    this.store = store;
    this.plans = plans;
    this.streams = new ContextStreams(options.hasSession);
    this.recallCache.onStale = (layer, ctx) => {
      this.streams.stale(layer, ctx);
    };
    this.namespaces = new LayerNamespaces({
      harness,
      keepsSessions: options.keepsSessions,
      watchPlans: (ctx, layers) => this.plans.watch(ctx, layers),
      toExecCtx: (ctx) => this.toExecCtx(ctx),
      storeFor: (ctx) => this.storeFor(ctx),
      saveCheckpoint: options.saveCheckpoint,
    });
    setHarnessInternals(harness, {
      initLayerNamespace: (ctx: ContextImpl) => this.namespaces.init(ctx),
      disposeNamespaces: (ctx: Context, aborted?: boolean) => this.namespaces.dispose(ctx, aborted),
      recallCacheFor: (ctx: Context) => this.recallCacheFor(ctx),
    });
  }

  /** Ids of the layers that may keep durable state: the harness's thread-wide layers, and any it has kept state for. */
  ids(): string[] {
    const ids = new Set(this.durableIds);
    for (const layer of this.#options.configured ?? []) {
      if (layer.scope !== 'execution') {
        ids.add(layer.id);
      }
    }
    return [
      ...ids,
    ];
  }

  /** Render what the model would be given on `ctx`, without changing it. `isLive` reads the state of a run in flight. */
  preview(ctx: Context, isLive: boolean): Promise<ContextWindow> {
    const { harness } = this.#options;
    return previewContext({
      ctx,
      liveState: isLive ? this.store : undefined,
      cache: this.contextCache,
      storage: harness.config.storage,
      schemas: buildItemSchemaRegistry({
        base: harness.itemSchemas,
        layers: ctx.layers,
      }),
    });
  }

  /** Drop what the caches hold for a forgotten thread's named contexts. */
  forgetThread(threadId: string): void {
    dropNamedThreadRecalls(this.recallCache, threadId);
    dropNamedThreadLineages(this.contextCache, threadId);
  }

  //#region Lifecycle

  /** Keep the state a restore put back when the execution's layers next init. */
  keepRestored(executionId: string): void {
    this.restored.add(executionId);
  }

  /**
   * Idempotently run layer `init` hooks for `ctx` (keyed by `ctx.id`). Init
   * MUST complete before any recall/store fires so init-bearing layers are not
   * treated as disabled. Guarded so nested/repeated `run()` calls and the
   * session turn path never re-init — re-init would re-hydrate from storage and
   * clobber accumulated in-memory state.
   */
  async ensureInit(ctx: Context): Promise<void> {
    const layers = ctx.layers;
    const storage = this.#options.harness.config.storage;
    if (!layers || layers.length === 0 || !storage) {
      return;
    }
    if (this.initialized.has(ctx.id)) {
      return;
    }
    this.initialized.add(ctx.id);
    const keep = this.restored.delete(ctx.id);
    this.plans.watch(ctx, layers);
    await initLayers({
      layers,
      ctx: this.toExecCtx(ctx),
      storage,
      store: this.storeFor(ctx),
      keep,
    });
  }

  async init(layers: ContextLayer[], ctx: Context, storage: StorageAdapter): Promise<void> {
    this.plans.watch(ctx, layers);
    await initLayers({
      layers,
      ctx: this.toExecCtx(ctx),
      storage,
      store: this.storeFor(ctx),
    });
  }

  async dispose(layers: ContextLayer[], ctx: Context): Promise<void> {
    // Drop the init guard so a deliberate dispose→run cycle re-hydrates from
    // storage (disposeLayers also clears the layer-state store for this id).
    this.initialized.delete(ctx.id);
    await disposeLayers({
      layers,
      ctx: this.toExecCtx(ctx),
      store: this.storeFor(ctx),
    });
    this.plans.forget(ctx.id);
  }

  /**
   * Run the layer lifecycle's abort path for one cancelled context: wait for
   * its in-flight layer hooks to settle, then `onComplete` with
   * `outcome: 'aborted'`, then `dispose`. Both always run under cancellation
   * (spec 09, Cancellation item 6).
   */
  async teardownCancelled(ctx: Context): Promise<void> {
    const layers = ctx.layers ?? [];
    if (layers.length === 0) {
      return;
    }
    await Promise.allSettled(this.runningHooks.get(laneBase(ctx)) ?? []);
    await this.namespaces.dispose(ctx, true);
    await completeLayers({
      layers: [
        ...layers,
      ],
      ctx: this.toExecCtx(ctx),
      log: ctx.itemLog,
      outcome: 'aborted',
      store: this.storeFor(ctx),
    });
    await this.#options.harness.disposeLayers(
      [
        ...layers,
      ],
      ctx,
    );
  }

  //#endregion

  //#region Hooks

  async recall(layers: ContextLayer[], query: string, ctx: Context): Promise<RecallLayerOutput[]> {
    return this.trackHook(
      ctx,
      recallLayers({
        layers,
        query,
        ctx: this.toExecCtx(ctx),
        log: ctx.itemLog,
        budgets: this.layerBudgets(layers),
        store: this.storeFor(ctx),
        itemSchemas: this.#options.harness.itemSchemas,
      }),
    );
  }

  async recallAtomic(
    layers: ContextLayer[],
    query: string,
    { ctx, budgets, opts }: RecallScope,
  ): Promise<RecallLayerOutput[]> {
    const { config, itemSchemas } = this.#options.harness;
    return this.trackHook(
      ctx,
      recallLayersAtomic({
        layers,
        query,
        ctx: this.toExecCtx(ctx),
        log: ctx.itemLog,
        budgets,
        store: this.storeFor(ctx),
        itemSchemas,
        forceAtomic: config.forceAtomicRecall,
        ...opts,
      }),
    );
  }

  async recallEventual(
    layers: ContextLayer[],
    query: string,
    { ctx, budgets, opts }: RecallScope,
  ): Promise<RecallLayerOutput[]> {
    const { config, itemSchemas } = this.#options.harness;
    return this.trackHook(
      ctx,
      recallLayersEventual({
        layers,
        query,
        ctx: this.toExecCtx(ctx),
        log: ctx.itemLog,
        budgets,
        store: this.storeFor(ctx),
        itemSchemas,
        forceAtomic: config.forceAtomicRecall,
        cache: this.recallCacheFor(ctx),
        ...opts,
      }),
    );
  }

  async afterResponse(layers: ContextLayer[], response: LLMResponse, ctx: Context): Promise<void> {
    const storage = this.#options.harness.config.storage;
    if (!storage) {
      return;
    }
    await this.trackHook(
      ctx,
      storeLayers({
        layers,
        response,
        ctx: this.toExecCtx(ctx),
        log: ctx.itemLog,
        store: this.storeFor(ctx),
        storage,
        recallCache: this.recallCacheFor(ctx),
      }),
    );
  }

  async notifyDecision(
    layers: ContextLayer[],
    record: DecisionRecord,
    ctx: Context,
  ): Promise<void> {
    await this.trackHook(
      ctx,
      notifyDecision({
        layers,
        record,
        ctx: this.toExecCtx(ctx),
        store: this.storeFor(ctx),
        recallCache: this.recallCacheFor(ctx),
      }),
    );
  }

  async beforeToolCall(
    layers: ContextLayer[],
    call: {
      toolName: string;
      toolArgs: unknown;
      callId: string | undefined;
    },
    ctx: Context,
  ): Promise<SteeringDecision> {
    if (!layers.some((l) => l.hooks.beforeToolCall)) {
      return {
        ...ALLOW,
      };
    }
    return this.trackHook(
      ctx,
      beforeToolCallLayers({
        layers,
        ...call,
        ctx: this.toExecCtx(ctx),
        store: this.storeFor(ctx),
      }),
    );
  }

  async afterModelCall(
    layers: ContextLayer[],
    response: LLMResponse,
    ctx: Context,
  ): Promise<SteeringDecision> {
    if (!layers.some((l) => l.hooks.afterModelCall)) {
      return {
        ...ALLOW,
      };
    }
    return this.trackHook(
      ctx,
      afterModelCallLayers({
        layers,
        response,
        ctx: this.toExecCtx(ctx),
        store: this.storeFor(ctx),
      }),
    );
  }

  async onSteer(
    layers: ContextLayer[],
    params: Pick<OnSteerParams, 'steer' | 'point' | 'action' | 'pendingCalls'>,
    ctx: Context,
  ): Promise<SteerVerdict> {
    return this.trackHook(
      ctx,
      onSteerLayers({
        layers,
        ...params,
        ctx: this.toExecCtx(ctx),
        store: this.storeFor(ctx),
      }),
    );
  }

  async projectHistory(
    layers: ContextLayer[],
    items: ReadonlyArray<Item>,
    ctx: Context,
  ): Promise<ReadonlyArray<Item>> {
    if (!layers.some((l) => l.hooks.projectHistory)) {
      return items;
    }
    return projectHistoryLayers({
      layers,
      items,
      ctx: this.toExecCtx(ctx),
      store: this.storeFor(ctx),
    });
  }

  async runAppendPipeline(
    layers: ContextLayer[],
    items: Item[],
    ctx: Context,
  ): ReturnType<AgentHarnessContract['runAppendPipeline']> {
    if (!layers.some((l) => l.hooks.onItemAppend)) {
      return {
        items,
        rerenderRequests: [],
      };
    }
    const piped = await runAppendPipeline({
      layers,
      items,
      ctx: this.toExecCtx(ctx),
      log: ctx.itemLog,
      store: this.storeFor(ctx),
    });
    // Layer state can mutate as items land, so the snapshot must follow the fold.
    await this.#options.harness.checkpoint(ctx);
    return piped;
  }

  async rerender(
    requests: RerenderRequests,
    layers: ContextLayer[],
    {
      ctx,
      budgets,
      query,
      opts,
    }: RecallScope & {
      query: string | undefined;
    },
  ): ReturnType<AgentHarnessContract['executeRerender']> {
    return executeRerender({
      requests,
      layers,
      ctx: this.toExecCtx(ctx),
      log: ctx.itemLog,
      budgets,
      store: this.storeFor(ctx),
      query,
      itemSchemas: this.#options.harness.itemSchemas,
      observe: opts?.observe,
    });
  }

  //#endregion

  private storeFor(ctx: Context): LayerStateStore {
    return wrapLayerStoreForCassette(this.#options.harness.layerStateStore, ctx);
  }

  private toExecCtx(ctx: Context): ExecutionContext {
    const { harness, callModelLive } = this.#options;
    return contextToExecCtx(ctx, {
      callModel: (request) =>
        callModelForLayer(
          {
            model: harness.config.model,
            callModel: (r) => harness.callModel(r),
            callModelLive,
          },
          ctx,
          request,
        ),
    });
  }

  private recallCacheFor(ctx: Context): RecallCache {
    if (ctx.contextNamespace !== undefined && ctx instanceof ContextImpl) {
      const owner = ctx.namespaceOwner();
      if (owner.isolateNamespaces) {
        owner.namespaceRecallCache ??= createRecallCache();
        return owner.namespaceRecallCache;
      }
    }
    return this.recallCache;
  }

  /** Allocate per-layer recall budgets from the harness projection policy. */
  private layerBudgets(layers: ContextLayer[]): Map<string, number> {
    const policy = this.#options.harness.config.projection ?? DEFAULT_PROJECTION;
    const { allocations } = allocateBudgets({
      layers,
      totalBudget: policy.tokenBudget,
      systemPromptTokens: 0,
      responseReserve: policy.responseReserve,
    });
    return new Map(
      allocations.map((a) => [
        a.layerId,
        a.allocated,
      ]),
    );
  }

  /** Record `hook` as running on `ctx` until it settles (see `runningHooks`). */
  private trackHook<T>(ctx: Context, hook: Promise<T>): Promise<T> {
    const owner =
      ctx instanceof ContextImpl && ctx.contextNamespace !== undefined
        ? ctx.namespaceOwner()
        : laneBase(ctx);
    let running = this.runningHooks.get(owner);
    if (!running) {
      running = new Set();
      this.runningHooks.set(owner, running);
    }
    running.add(hook);
    const forget = (): void => {
      running.delete(hook);
    };
    hook.then(forget, forget);
    return hook;
  }
}

//#endregion
