import type { ZodType } from 'zod';
import type { LLMResponse } from './common';
import type { ItemLog } from './context-parts/item-log';
import type { ContextScope, ExecutionContext, ExecutionOutcome } from './context-scope';
import type { LayerRecallEvent } from './context-window';
import type { DecisionRecord } from './decide';
import type { Item, ItemSchemaExtensions } from './items';
import type {
  AfterModelCallParams,
  AfterModelCallResult,
  BeforeToolCallParams,
  BeforeToolCallResult,
  OnSteerParams,
  OnSteerResult,
} from './steering';
import type { AgentPlan } from './tool-activity';

/** @public Isolation scope controlling how a context layer's state is keyed and shared. */
export type BudgetConfig =
  | number
  | {
      min: number;
      max: number;
    }
  | 'auto';

/** @public Per-hook timeout overrides in milliseconds for a context layer. */
export interface LayerTimeouts {
  init?: number;
  recall?: number;
  store?: number;
  onSpawn?: number;
  onReturn?: number;
  onParentUpdate?: number;
  onComplete?: number;
  dispose?: number;
  beforeToolCall?: number;
  afterModelCall?: number;
  onItemAppend?: number;
  projectHistory?: number;
  onDecision?: number;
  onSteer?: number;
}

/** @public A read-only data projection from layer state, accessible via `ctx.context['layerId'].prop`. */
export interface LayerDataDecl<T = unknown, TState = unknown> {
  kind: 'data';
  /** Project a value from the layer's current state. Method syntax enables bivariant assignability. */
  read(state: TState): T;
}

/** @public A callable function backed by layer state, accessible via `ctx.context['layerId'].fn()` or as an LLM tool. */
export interface LayerFunctionDecl<TInput = unknown, TOutput = unknown, TState = unknown> {
  kind: 'function';
  /** Human-readable description (used as tool description when exposed to LLM). */
  description: string;
  /** Zod schema for input arguments. */
  input: ZodType<TInput>;
  /** Zod schema for return value. */
  output: ZodType<TOutput>;
  /** Execute the function with the layer's current state. Return optional state update. */
  execute(
    args: TInput,
    state: TState,
    ctx: ExecutionContext,
  ): Promise<{
    result: TOutput;
    state?: TState;
  }>;
}

/** @public Map of named data and function declarations exposed by a context layer. */
export type LayerProvides = Record<string, LayerDataDecl | LayerFunctionDecl>;

/**
 * Mapped type that produces a flat handle from a layer's `provides` declaration.
 * Data entries become direct property reads; function entries become callable async methods.
 * @public
 */
export type LayerHandle<T extends ContextLayer> = T extends {
  provides: infer P;
}
  ? {
      [K in keyof P]: P[K] extends LayerDataDecl<infer D, unknown>
        ? D
        : P[K] extends LayerFunctionDecl<infer I, infer O, unknown>
          ? (args: I) => Promise<O>
          : never;
    }
  : Record<string, never>;

/** @public Object keyed by layer ID, where each value is a resolved handle for that layer's provides. */
export type ContextData = Readonly<Record<string, Record<string, unknown>>>;

/**
 * Maps a tuple of context layers to a typed object keyed by layer ID.
 * Each layer's `provides` is flattened: data → value type, function → async callable.
 * @public
 */
export type InferContextShape<T extends readonly ContextLayer[]> = {
  [L in T[number] as L extends {
    readonly id: infer Id extends string;
  }
    ? Id
    : never]: L extends {
    provides: infer P;
  }
    ? {
        [K in keyof P]: P[K] extends LayerDataDecl<infer D, unknown>
          ? D
          : P[K] extends LayerFunctionDecl<infer I, infer O, unknown>
            ? (args: I) => Promise<O>
            : never;
      }
    : Record<string, never>;
};

/**
 * Typed wrapper around a tuple of context layers. Preserves individual layer types
 * for compile-time inference via `InferContext<typeof config>`.
 * @public
 */
export interface ContextConfig<TLayers extends readonly ContextLayer[] = readonly ContextLayer[]> {
  readonly layers: TLayers;
  /** Phantom field carrying the inferred context shape. Never accessed at runtime. */
  readonly _shape: InferContextShape<TLayers>;
}

/**
 * Extract the typed context shape from a ContextConfig.
 * Constrains structurally on the phantom `_shape` field rather than on
 * `ContextConfig` itself: `ContextConfig` is invariant in `TLayers` (the `_shape`
 * field carries it in an invariant position), so a concrete
 * `ContextConfig<readonly [SomeLayer]>` does not satisfy the defaulted
 * `ContextConfig<readonly ContextLayer[]>`. Since `InferContext` only reads
 * `_shape`, this constraint accepts any config the `context()` builder produces.
 * @public Usage: `type Mem = InferContext<typeof config>`
 */
export type InferContext<
  T extends {
    readonly _shape: unknown;
  },
> = T['_shape'];

//#endregion

/** @public Well-known ordering slots for positioning context layers in the recall/store pipeline. */
export const Slot = {
  REMINDER: 80,
  STEERING: 90,
  WORKING_MEMORY: 100,
  ENTITY: 150,
  OBSERVATIONS: 200,
  PROCEDURAL: 250,
  EPISODIC: 300,
  RAG: 350,
  SEMANTIC_RECALL: 400,
} as const satisfies Record<string, number>;

/** @public Read a second key inside a guarded write's atomic check. */
export interface StorageGuard {
  key: string;
  /** Synchronous, side-effect-free check of the current value (null for a missing key). */
  check(value: unknown): boolean;
}

/** @public Low-level key-value persistence backend used by scoped storage and context layers. */
export interface StorageAdapter {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
  /**
   * Batch read. Anything that lists a prefix and then reads each key is an N+1 —
   * one round trip per key on a network- or database-backed adapter, which is
   * exactly what a resume path cannot afford. Implement this and the round trips
   * collapse to one.
   *
   * Optional so existing adapters keep working: callers MUST NOT depend on it
   * directly — go through `storageGetMany`, which falls back to a parallel
   * `get` sweep when a backend has not implemented it.
   *
   * Keys with no stored value are ABSENT from the returned map. The map is never
   * sparse-with-nulls, so `map.size < keys.length` is the normal way to see that
   * something was missing.
   */
  getMany?<T>(keys: string[]): Promise<Map<string, T>>;
  /**
   * Compare-and-set: store `next` at `key` only when what is stored there now
   * equals `prev`, and resolve whether it did. `prev: null` means "nothing is
   * stored", so `swap(key, null, next)` creates the key or loses to whoever
   * created it first. Values compare by their JSON encoding.
   *
   * The check and the write must be one atomic step for every process that
   * shares the storage: this is what lets two harnesses contend for one turn
   * and exactly one win (spec 23 § One writer per turn).
   *
   * Optional. A harness on storage without it runs as before: durable, but
   * with nothing stopping a second harness from driving the same turn.
   */
  swap?<T>(key: string, prev: T | null, next: T): Promise<boolean>;
  /**
   * Like swap, with a second key checked in the same atomic operation. Check the
   * guard after any asynchronous staging. Both keys must share a storage owner.
   * Returns false when either check fails or changes while staging.
   */
  swapGuarded?<T>(write: {
    key: string;
    prev: T | null;
    next: T;
    guard: StorageGuard;
  }): Promise<boolean>;
}

/** @public Scope-namespaced storage interface provided to context layer init hooks. */
export interface ScopedStorage {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
  /**
   * Batch read, always available — the scoped wrapper supplies the fallback so a
   * layer never has to check. Returned keys are scope-relative (the namespace
   * prefix is stripped, as with `list`), and missing keys are absent rather than
   * null.
   */
  getMany<T>(keys: string[]): Promise<Map<string, T>>;
}

/** @public Parameters passed to a context layer's `init` hook. */
export interface InitParams {
  storage: ScopedStorage;
  scopeKey: string;
  ctx: ExecutionContext;
}

/** @public Value returned by a context layer's `init` hook, carrying the initial state. */
export interface InitResult<TState> {
  state: TState;
}

/** @public Parameters passed to a context layer's `recall` hook before each LLM call. */
export interface RecallParams<TState> {
  log: ItemLog;
  query: string;
  ctx: ExecutionContext;
  state: TState;
  budget: number;
}

/** @public Value returned by a context layer's `recall` hook, containing items and token count. */
export interface RecallResult<TState = unknown> {
  items: Item[];
  tokenCount: number;
  state?: TState;
}

/** @public Parameters passed to a context layer's `store` hook after each LLM response. */
export interface StoreParams<TState> {
  newItems: Item[];
  log: ItemLog;
  response: LLMResponse;
  ctx: ExecutionContext;
  state: TState;
}

/** @public Value returned by a context layer's `store` hook, carrying the updated state. */
export interface StoreResult<TState> {
  state: TState;
}

/**
 * @public Which band of the assembled view a layer's recall output sits in.
 *
 * Prompt caches match on a prefix, so a layer that re-renders every turn
 * invalidates everything after it. The bands let stable content sit ahead of
 * conversation history where it can be cached, and volatile content sit after
 * it where re-rendering is nearly free.
 *
 * - `'anchor'` — before history. Pinned for the epoch: the bytes sent on the
 *   first assembly are re-sent unchanged until the next re-anchor, and any
 *   change is published as a supersede instead of rewriting the prefix.
 * - `'live'` — after history. Re-rendered freely. Use for content that changes
 *   every turn, or whose `recall()` mutates state and so cannot be replayed.
 * - `'auto'` (default) — starts anchored; the runtime may move it to `'live'`
 *   at an epoch boundary once it has watched how often the layer changes.
 *   An explicit `'anchor'` or `'live'` is never overridden.
 */
export type LayerPlacement = 'anchor' | 'live' | 'auto';

/** @public Parameters passed to a context layer's `renderDelta` hook when its pinned output goes stale. */
export interface RenderDeltaParams<TState = unknown> {
  /** The items still pinned in the anchor band — what the model can currently see. */
  prev: ReadonlyArray<Item>;
  /** The freshly recalled items that would have replaced them. */
  next: ReadonlyArray<Item>;
  /**
   * The layer state captured when `prev` was pinned. Best-effort: it is held by
   * reference, so a layer that mutates its state in place sees the current
   * object here rather than a snapshot.
   */
  prevState: TState | undefined;
  /** The layer's current state. */
  state: TState | undefined;
  ctx: ExecutionContext;
  /** Soft token budget for the returned text. */
  budget: number;
}

/** @public Parameters passed to a context layer's `onSpawn` hook when a child execution starts. */
export interface SpawnParams<TState> {
  parentState: TState;
  childCtx: ExecutionContext;
}

/** @public Value returned by a context layer's `onSpawn` hook with the child's initial state. */
export interface SpawnResult<TState> {
  childState: TState | null;
  items?: Item[];
}

/** @public Parameters passed to a context layer's `onReturn` hook when a child execution completes. */
export interface ReturnParams<TState> {
  childState: TState;
  childLog: ItemLog;
  parentState: TState;
  result: unknown;
  /**
   * The child's execution context — the same one passed to `onSpawn`. Layers
   * that merge artifacts from several concurrent children (fan-out) use
   * `childCtx.executionId` to namespace the child's contribution instead of
   * letting the last child to return silently overwrite its siblings.
   */
  childCtx: ExecutionContext;
}

/** @public Value returned by a context layer's `onReturn` hook with the merged parent state. */
export interface ReturnResult<TState> {
  parentState: TState;
  result?: unknown;
}

/** @public Parameters passed to a context layer's `onParentUpdate` hook when the parent writes the layer's state while a child runs. */
export interface ParentUpdateParams<TState> {
  /** The state the parent just wrote. */
  parentState: TState;
  /** The child's state for the layer when the hook starts. */
  childState: TState;
  childCtx: ExecutionContext;
}

/** @public Value returned by a context layer's `onParentUpdate` hook. */
export interface ParentUpdateResult<TState> {
  /** New child state. Detected with `'childState' in result`, so `undefined` clears it. */
  childState?: TState;
  /** Items appended to the child's ItemLog. */
  items?: Item[];
}

/** @public Parameters passed to a context layer's `onComplete` hook at execution end. */
export interface CompleteParams<TState> {
  log: ItemLog;
  ctx: ExecutionContext;
  state: TState;
  outcome: ExecutionOutcome;
}

/** @public Parameters passed to a context layer's `dispose` hook during teardown. */
export interface DisposeParams<TState> {
  state: TState;
}

/** @public Parameters passed to a context layer's `projectHistory` hook to project the history portion of the LLM context window. */
export interface ProjectHistoryParams<TState> {
  /** Full historical items from the item log, uncapped. */
  items: ReadonlyArray<Item>;
  /** Current execution context. */
  ctx: ExecutionContext;
  /** Layer's current state snapshot. */
  state: TState;
}

/** @public Value returned by a context layer's `projectHistory` hook, carrying the projected items. */
export interface ProjectHistoryResult {
  /** Items to send to the LLM as history. Typically a subset of the input. */
  items: ReadonlyArray<Item>;
}

//#region onItemAppend Hook

/** @public Controls which layers re-run recall() when a re-render is triggered. */
export type RerenderScope =
  | 'self' // Only the triggering layer
  | 'slot-after' // Triggering layer and all higher-slot layers (DEFAULT)
  | 'all'; // All layers

/** @public Parameters passed to a context layer's `onItemAppend` hook when input items are about to be appended. */
export interface OnItemAppendParams<TState> {
  /** Items to be appended (may have been transformed by prior layers in the pipeline). */
  items: Item[];
  /** Full item log (read-only). */
  log: ItemLog;
  /** Current execution context. */
  ctx: ExecutionContext;
  /** Layer's current state snapshot. */
  state: TState;
}

/** @public Value returned by a context layer's `onItemAppend` hook. */
export interface OnItemAppendResult<TState> {
  /**
   * Items to actually append to the log.
   * - Return original items unchanged to pass through
   * - Return modified items to transform
   * - Return empty array to filter/drop items
   * - Return additional items to inject extras
   */
  items: Item[];
  /** Updated layer state. */
  state?: TState;
  /** Request context re-render. */
  rerender?: boolean;
  /** When to apply re-render (default: layer's configured `rerenderTiming`). */
  timing?: 'immediate' | 'batched';
  /** Which layers to re-recall (default: 'slot-after'). */
  scope?: RerenderScope;
}

//#endregion

/** @public Options for a recall pass. */
export interface RecallOptions {
  /**
   * Render without leaving a trace: returned state is not committed and
   * eventual-layer output is not cached. A `decide` step peeks so that it never
   * drains state (such as queued steering guidance) meant for the next model call.
   */
  peek?: boolean;
  /** @internal Observe this pass independently of whether recall may commit state. */
  observe?: (event: LayerRecallEvent) => void;
}

/** @public Parameters for the `onDecision` hook. */
export interface OnDecisionParams<TState> {
  state: TState;
  record: DecisionRecord;
  ctx: ExecutionContext;
}

/** @public Lifecycle hook implementations for a context layer. Method syntax enables bivariant assignability for typed layers. */
export interface ContextLayerHooks<TState = unknown> {
  init?(params: InitParams): Promise<InitResult<TState>>;
  recall?(params: RecallParams<TState>): Promise<RecallResult<TState> | string | null>;
  store?(params: StoreParams<TState>): Promise<StoreResult<TState> | undefined>;
  onSpawn?(params: SpawnParams<TState>): Promise<SpawnResult<TState> | null>;
  onReturn?(params: ReturnParams<TState>): Promise<ReturnResult<TState> | undefined>;
  /**
   * Called in a live child when its parent writes this layer's state. Runs in
   * the background: the parent's write never waits for it or fails because of
   * it. Return nothing to ignore the update.
   */
  onParentUpdate?(
    params: ParentUpdateParams<TState>,
  ): Promise<ParentUpdateResult<TState> | undefined>;
  onComplete?(params: CompleteParams<TState>): Promise<
    | undefined
    | {
        state: TState;
      }
  >;
  dispose?(params: DisposeParams<TState>): Promise<void>;
  beforeToolCall?(params: BeforeToolCallParams<TState>): Promise<BeforeToolCallResult<TState>>;
  afterModelCall?(params: AfterModelCallParams<TState>): Promise<AfterModelCallResult<TState>>;
  /**
   * Called when a running model call reaches a steer point with a steer
   * queued. Layers run in slot order; each sees the action and items left by
   * the layer before it, and may change either. Use it to hold steers while a
   * risky tool runs, cut the stream sooner, rewrite the message, or drop it.
   */
  onSteer?(params: OnSteerParams<TState>): Promise<OnSteerResult<TState>>;
  /**
   * Called when input items (user messages, tool outputs) are about to be appended.
   * Returns items to append — enables filtering, transformation, and injection.
   *
   * Pipeline: items flow through layers in slot order. Each layer receives
   * the output of the previous layer (or original items for first layer).
   *
   * NOT called for LLM response items — use `store()` for those.
   */
  onItemAppend?(params: OnItemAppendParams<TState>): Promise<OnItemAppendResult<TState>>;
  /**
   * Called once per LLM step to project (cap, transform) the history portion
   * of the context window before assembleView. Layers compose in slot order:
   * each receives the output of the previous layer. Storage (`itemLog`) is
   * NOT mutated — this is a read-side projection only.
   *
   * Use for: capping history, summarising old turns, redacting items.
   */
  projectHistory?(params: ProjectHistoryParams<TState>): Promise<ProjectHistoryResult>;
  /**
   * Called for an anchored layer whose pinned output has gone stale, to describe
   * the change compactly instead of re-sending the whole block.
   *
   * Return `null` to fall back to the default, which republishes the full new
   * content. Worth implementing only when the layer's output is large and its
   * changes are small — a file set where one file changed, a ledger that gained
   * a row. Never called for layers in the `'live'` band, which re-render anyway.
   */
  renderDelta?(params: RenderDeltaParams<TState>): Promise<string | null>;
  /**
   * Called after every `decide` step completes, in slot order. Return new state
   * to record the decision.
   */
  onDecision?(params: OnDecisionParams<TState>): Promise<
    | undefined
    | {
        state: TState;
      }
  >;
}

/**
 * A composable context layer that participates in the recall/store lifecycle.
 * @public
 */
export interface ContextLayer<TState = unknown> {
  /** Unique identifier for this layer instance. */
  id: string;
  /** Human-readable name for debugging and trace output. */
  name?: string;
  /** Ordering slot (lower = recalled first). Use `Slot` constants for well-known positions. */
  slot: number;
  /** Scope controlling state isolation: `'thread'`, `'resource'`, `'global'`, or `'execution'`. */
  scope: ContextScope;
  /** Token budget: a fixed number, a `{ min, max }` range, or `'auto'` for dynamic allocation. */
  budget?: BudgetConfig;
  /** Lifecycle hooks invoked by the runtime at each phase (init, recall, store, etc.). */
  hooks: ContextLayerHooks<TState>;
  /** Per-hook timeout overrides in ms. */
  timeouts?: Partial<LayerTimeouts>;
  /**
   * What to do when this layer's `init` hook throws.
   * - `'throw'` (default): surface the error and abort the execution — context is
   *   load-bearing, and silent disabling hides failures (and, for the steering
   *   layer, would fail *open*).
   * - `'disable'`: log a diagnostic and run the execution without this layer
   *   (its `recall`/`store`/etc. are skipped). Opt in only for non-critical layers.
   */
  onInitError?: 'throw' | 'disable';
  /**
   * What a failed `beforeToolCall` hook (throw or timeout) means for the
   * pending tool call.
   * - `'abstain'` (default): log a diagnostic and let the remaining layers /
   *   the default decide — correct for observational layers, where a bug must
   *   not block every tool.
   * - `'deny'`: the call is denied — correct for permission GATES, where a
   *   failed check must fail closed rather than silently approving.
   */
  onBeforeToolCallError?: 'abstain' | 'deny';
  /**
   * Recall mode controlling whether this layer's `recall()` blocks the model call.
   * - `'atomic'` (default): recall runs synchronously in the hot path; the
   *   harness waits for it before assembling the view.
   * - `'eventual'`: recall is served from cache and never blocks; the cache
   *   refreshes after `store()` produces new state, so the next turn sees it.
   *
   * A harness configured with `forceAtomicRecall` treats every layer as atomic,
   * ignoring this field.
   */
  recallMode?: 'atomic' | 'eventual';
  /** Typed functions and data exposed to code steps via `ctx.context['layerId']` and automatically as LLM tools. */
  provides?: LayerProvides;
  /** Optional item schemas contributed by this layer, primarily for developer-role context items. */
  itemSchemas?: Pick<ItemSchemaExtensions, 'developerMessages' | 'items'>;
  /** Default re-render timing when `onItemAppend` requests a re-render. */
  rerenderTiming?: 'immediate' | 'batched';
  /**
   * Which band of the assembled view this layer's recall output sits in, and so
   * whether it is pinned for the prompt cache. Defaults to `'auto'`.
   */
  placement?: LayerPlacement;
  /**
   * The plan this layer's state holds, for a layer that keeps the agent's plan
   * (the `plan()` layer, a task list), or null when it holds none. The harness
   * reads it as the step runs and emits `plan_updated` when it changes and
   * `plan_removed` when it goes — the events an agent step's agent reports its
   * plan with (spec 08 § Tool calls, plans and agent settings). Declared as a
   * method (bivariant params) so a concretely-typed layer assigns to the
   * erased `ContextLayer`.
   */
  plan?(state: TState): AgentPlan | null;
  /**
   * Controls the framework events this layer emits (its `plan_updated` /
   * `plan_removed`), as a step's `emit` controls a step's: `false` silences
   * them, a filter decides per event. Defaults to `true`.
   */
  emit?: boolean | ((eventType: string, data: Record<string, unknown>) => boolean);
}

/** @public Configuration for how the runtime projects conversation items into the model's context window. */
export interface ProjectionPolicy {
  tokenBudget: number;
  responseReserve: number;
  overflow: 'truncate' | 'summarize' | 'sliding_window';
  overflowModel?: string;
  windowSize?: number;
}
