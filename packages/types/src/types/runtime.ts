import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { Channel, ChannelHandle, ExternalChannel } from './channel';
import type { LLMResponse, ModelParams, RoundUsage, ServerToolSpec, ToolChoice } from './common';
import type { ConnectionEntries } from './connection';
import type { Context, RestoreContextOptions } from './context';
import type { ContextCacheConfig, ContextCacheStore } from './context-cache';
import type {
  ContextData,
  ContextLayer,
  ProjectionPolicy,
  RecallOptions,
  StorageAdapter,
} from './context-layer';
import type {
  ContextInputOrigin,
  ContextObservation,
  ContextStreamEvent,
  ContextWindow,
} from './context-window';
import type { ContextDetachedSpawnOverrides, DetachedHandle } from './detached';
import type {
  ExecuteArgument,
  HarnessJudgmentContract,
  HeldCallHandler,
  HeldFailureHandler,
  HeldSteerPolicy,
  ToolApprover,
} from './harness-judgment';
import type { HarnessPlatform } from './harness-platform';
import type { HarnessResponse, StreamEvent, StreamingItem } from './harness-result';
import type { Item, ItemSchemaExtensions } from './items';
import type { Span, TraceExporter } from './observability';
import type { Step, StepLike, StepsInput, StepsOutput, ValidStepChain } from './step';
import type { Tool } from './tool';

/**
 * @public Hooks the interpreter runs around every step it executes, nested steps
 * included (spec 08 § Step hooks). A step replayed from the ledger does not execute,
 * so neither hook runs for it. A hook that throws fails the step it ran for.
 */
export interface AgentHooks {
  /** Runs before the step executes, on the context the step runs on. */
  beforeStep?: (step: Step, ctx: Context) => Promise<void>;
  /**
   * Runs once the step succeeded, with its output, before it is recorded: the step
   * completes only when this returns. Not called for a step that failed or was
   * cancelled.
   */
  afterStep?: (step: Step, result: unknown, ctx: Context) => Promise<void>;
}

/** @public Item-schema configuration: extension schemas plus validation strictness. */
export interface ItemSchemaConfig {
  /** Harness-wide item schema extensions used to validate emitted and returned items. */
  schemas?: ItemSchemaExtensions;
  /** Whether unknown extension item types must match a registered schema. Defaults to true. */
  strict?: boolean;
}

/** @public Top-level configuration object that defines an agent's model, tools, context, and behavior. */
export interface AgentConfig<TParams extends Record<string, unknown> = Record<string, unknown>> {
  name: string;
  storage?: StorageAdapter;
  hooks?: AgentHooks;
  params: TParams;
  /** Item schema extensions and validation strictness for emitted and returned items. */
  itemSchemas?: ItemSchemaConfig;
  /** Default projection policy for all LLM steps. Individual steps override via `step.projection`. */
  projection?: ProjectionPolicy;
  /** When true, every layer is recalled atomically regardless of its `recallMode` (no eventual/cached recall). */
  forceAtomicRecall?: boolean;
  /** Tuning for prompt-cache anchoring. See `ContextCacheConfig` for the defaults. */
  contextCache?: ContextCacheConfig;
  /** Default model for `callModel` steps. */
  model?: string;
  /** Default model for `decide` steps. */
  decisionModel?: string;
  /**
   * Whether a resumed run streams again the items its replayed steps emitted
   * (`step.emitItems`), as `item_appended`. Defaults to `false`: a replay rebuilds the
   * log quietly. Set it when a client that reconnects to a resumed run should see
   * the progress it missed.
   */
  emitItemsOnReplay?: boolean;
  /** Approves or refuses calls to tools that declare `needsApproval`. Without one, those calls run unapproved. */
  approveToolCall?: ToolApprover;
  /** Puts a held call in front of a person and returns their answer (spec 08 § Held tool calls). */
  onHeld?: HeldCallHandler;
  /** Told when a held call could not be answered: the handler threw, or its answer was not recorded. */
  onHeldFailed?: HeldFailureHandler;
  /** What a steer does at the `held` steer point before any layer has a say. Default `apply`. */
  steerWhileHeld?: HeldSteerPolicy;
  /** The clock deadlines, leases and wake times are read from. Default `Date.now`. */
  now?: () => number;
  /**
   * Stop every ACP agent this harness started when its process goes away
   * without closing them — a crash, Ctrl-C, a killed process. By default
   * (`false`) a local agent keeps working and holds what it sends until a
   * resumed run reattaches to it (spec 27 § A local agent outlives its host).
   */
  killAgentsOnExit?: boolean;
}

//#region Delivery Mode

/** @public How a message submitted during an active turn is delivered to the model.
 *
 *  - `next-turn` (default): queue the message; it becomes a new user turn after
 *    the current turn completes.
 *  - `between-rounds`: a steer applied before the next model call within the
 *    same turn. The model sees it partway through.
 *  - `next-item`: a steer applied as soon as the model finishes the output item
 *    it is writing. The stream stops there, the finished items are kept, any
 *    finished tool calls run, and the next round sees the message.
 *  - `interrupt`: cancel the in-flight LLM stream, keep the items the turn
 *    finished, append the message, and restart the turn from the merged history.
 *    The messages of a turn that was still opening are kept too, ahead of this one.
 *
 *  Context layers can change when a steer lands with the `onSteer` hook.
 */
export type DeliveryMode = 'next-turn' | 'between-rounds' | 'next-item' | 'interrupt';

//#endregion

//#region Base Call Model Request

/** @public Base fields shared by all callModel requests. */
interface CallModelRequestBase {
  model: string;
  items: ReadonlyArray<Item>;
  instructions?: string;
  params?: ModelParams;
  /**
   * How the model may use its tools. Defaults to `'auto'`. Combines with
   * `allowedToolNames` (spec 02, Unified Tool Set). A `{ tool }` naming a tool
   * the call cannot run throws `NoeticConfigError` `UNKNOWN_TOOL_CHOICE`.
   */
  toolChoice?: ToolChoice;
  /** When provided, the harness sends a JSON Schema constraint to the model so it returns structured JSON. */
  outputSchema?: StandardSchemaV1;
  /**
   * Explicit raw JSON Schema override for the structured-output constraint.
   * For non-Zod schemas, it takes precedence over StandardJSONSchemaV1 conversion.
   */
  outputJsonSchema?: Record<string, unknown>;
  /** Controls framework event emission. Defaults to `true`. Passed through from `StepLLM.emit`. */
  emit?: boolean | ((eventType: string, data: Record<string, unknown>, ctx?: Context) => boolean);
  /**
   * @internal
   * Framework-internal carrier for OpenRouter server tools (web search/fetch).
   * Server tools are an authoring concept inside `StepLLM.tools` — the
   * interpreter partitions those entries out of the client `tools` list and
   * stamps the specs here so the model caller can wrap them via the SDK's
   * `serverTool()` and append them to the SDK tools array. NOT an authored
   * field: public callers declare server tools as `tools` entries, never here.
   */
  _serverTools?: ServerToolSpec[];
  /**
   * @internal
   * The context the call's spend belongs to when it runs without `ctx` — a
   * `decide()` estimate, which must not stream into or record against the step.
   */
  _billTo?: Context;
  /** @internal */
  _contextObservation?: ContextObservation;
  /** @internal */
  _decisionSample?: number;
  /** @internal Steering attempt within this context assembly. */
  _contextAttempt?: number;
  /**
   * @internal How many rounds this step has had. The calls a step makes between recalls
   * share it, so each of its rounds has one number, in the ledger too.
   */
  _rounds?: {
    taken: number;
  };
  /** @internal Context contributors indexed by the original item object. */
  _contextOrigins?: ReadonlyMap<Item, Pick<ContextInputOrigin, 'layerIds' | 'placement'>>;
  /** Optional signal for cancelling the in-flight call (used by session abort). */
  signal?: AbortSignal;
  /**
   * @internal Parent span for the model-call spans this request produces. When
   * omitted, the caller falls back to `ctx.span`. Set by `parseAndRunWorkflow`
   * so model/tool spans nest under the root `workflow.run` span.
   */
  parentSpan?: Span;
  /**
   * @internal Id of the workflow node driving this call. Set by
   * `parseAndRunWorkflow` (from the executing step's id) so the `llm.call` and
   * `tool.call` spans this request produces carry `NoeticAttr.NODE_ID`, linking
   * each span back to its node in the declared DAG.
   */
  nodeId?: string;
  /**
   * @internal Attributes for the first `llm.call` span this request opens. Set
   * by `callModel` steps to record how the view was banded (the
   * `noetic.context.*` anchoring attributes).
   */
  spanAttributes?: Record<string, string | number | boolean>;
}

/** @public Request shape when tools are provided — ctx is required for tool execution callbacks. */
interface CallModelRequestWithTools extends CallModelRequestBase {
  tools: Tool[];
  ctx: Context;
  layers?: ContextLayer[];
  /** When set, restricts which tools the model may invoke for this call. */
  allowedToolNames?: string[];
}

/**
 * @public Request shape when no tools are provided. `ctx` is still accepted —
 * it carries the session broadcaster, without which a tool-less call streams
 * nothing to `getFullStream`/`getTextStream` — it just isn't *required* the
 * way the tools variant needs it for execution callbacks.
 */
interface CallModelRequestWithoutTools extends CallModelRequestBase {
  tools?: undefined;
  ctx?: Context;
  layers?: ContextLayer[];
  allowedToolNames?: undefined;
}

/** @public Request object for `AgentHarnessContract.callModel()`. Encapsulates all parameters needed for an LLM call using only Noetic types. */
export type CallModelRequest = CallModelRequestWithTools | CallModelRequestWithoutTools;

//#endregion

//#region Execute Options

/** @public Options for `AgentHarness.execute()` to configure the execution context. */
export interface ExecuteOptions {
  threadId?: string;
  resourceId?: string;
  state?: unknown;
  /** Context layers to apply to the execution context. Overrides harness-level layers if provided. */
  contextLayers?: ContextLayer[];
  /**
   * Additional context layers appended AFTER the effective layer set
   * (harness-level layers, or `contextLayers` when that override is given).
   * Use this to inject a per-turn layer — a permission gate, an observer —
   * without discarding the layers the harness was built with.
   */
  extraContextLayers?: ContextLayer[];
  /**
   * Connections for this turn only: entries keyed by name, or a list of named
   * entries (`[mcp({ name, … })]`). They connect when the turn starts, before
   * its tool set is built, and are released when it ends. A name already in
   * use must name the same provider with the same options, or the turn fails
   * with `CONNECTION_NAME_TAKEN`.
   */
  connections?: ConnectionEntries;
  /**
   * Tools for this turn only, offered beside the harness's own `tools`, its
   * connections' and its flow's. A tool with a name already offered replaces it.
   */
  tools?: ReadonlyArray<Tool>;
  /** Override the harness's default delivery mode for this message only. */
  deliveryMode?: DeliveryMode;
  /**
   * Stable id used for the enqueued message. When provided, this id is emitted
   * in the `turn_started` framework event (`messageIds`), allowing callers to
   * correlate their own UI state (e.g. flipping a `queued` indicator to
   * `sent`) with the message they submitted. A random id is generated when
   * omitted. It must be unique within the thread, whoever sends the message: one
   * the thread already has names a message delivered again.
   */
  messageId?: string;
  /**
   * What the turn this message starts does with the steers its thread's stored
   * record kept for it (spec 23a § Sessions). `'apply'` (default) puts them back
   * in the queue. Use `'drop'` when the sending connections are gone. It removes
   * their steers in the turn's start write, fenced when leased, then emits
   * `{name}:steer_dropped` with `{ messageId, reason: 'kept_steers' }` for each
   * removed steer absent from the saved conversation. Ordinary queued messages,
   * live queue entries, and messages this harness saved for a parked turn stay.
   *
   * The event also comes with `reason: 'given_up'`, for a steer whose thread had
   * given it up as it was sent, and with `point` in place of `reason`, for one that
   * a context layer dropped. No turn answers a message it names.
   */
  keptSteers?: KeptSteers;
}

/** @public What a starting turn does with the steers its stored record kept. */
export type KeptSteers = 'apply' | 'drop';

//#endregion

//#region Harness Status

/** @public Snapshot of a session's runtime state. */
export type HarnessStatus =
  | {
      readonly kind: 'idle';
    }
  | {
      readonly kind: 'generating';
      readonly startedAt: number;
      readonly turnId: string;
    }
  | {
      /** A graceful stop: no new work starts while in-flight model calls finish. */
      readonly kind: 'draining';
      readonly turnId: string;
      /** Epoch ms at which whatever is still in flight is cancelled. */
      readonly deadline: number;
    }
  | {
      readonly kind: 'aborting';
      readonly turnId: string;
    };

/**
 * @public Snapshot of a `run()` execution's state: `generating` while a run is
 * in flight on its root context, `draining` during a graceful stop, `aborting`
 * from the cancel until the run returns.
 */
export type ExecutionStatus =
  | {
      readonly kind: 'idle';
    }
  | {
      readonly kind: 'generating';
      readonly startedAt: number;
    }
  | {
      readonly kind: 'draining';
      /** Epoch ms at which whatever is still in flight is cancelled. */
      readonly deadline: number;
    }
  | {
      readonly kind: 'aborting';
    };

//#endregion

//#region Cancel Options

/**
 * @public How `cancel` and `abort` stop an execution.
 *
 * With `drainMs`, the stop is graceful: no new step, model round or tool call
 * starts, model calls already in flight get up to `drainMs` to finish and be
 * charged, and then the execution is cancelled as without it. A second stop
 * during the drain cancels at once.
 */
export interface CancelOptions {
  readonly reason?: string;
  readonly drainMs?: number;
}

/** @public A provider call a graceful stop waited on. */
export interface DrainCall {
  readonly kind: 'model_round' | 'decide';
  readonly model: string;
  /** Id of the context that made the call. */
  readonly executionId: string;
  /** The round within its `callModel`, for model rounds. */
  readonly round?: number;
  /** Id of the call's dispatch record, when the harness keeps them, to match `pendingSpend()`. */
  readonly dispatchId?: string;
  /** The provider's id for the call, once its response headers arrived. */
  readonly generationId?: string;
  /**
   * USD the call cost, exactly as charged to its context. Set on finished calls
   * the provider billed, a round rejected and asked again included; absent when the
   * call was refused or a steer cut its stream before its response.
   */
  readonly cost?: number;
  /** Tokens the call used, as charged to its context. Set exactly when `cost` is. */
  readonly usage?: RoundUsage;
}

/**
 * @public How a graceful stop went: what `cancel` and `abort` resolve with
 * after a drain, and the data of `{name}:drain_finished`.
 */
export interface DrainReport {
  /** Id of the drained context. */
  readonly executionId: string;
  /**
   * `settled`: nothing was left in flight. `deadline`: `drainMs` ran out.
   * `stopped`: a second stop, or an abort from elsewhere, cut it short.
   */
  readonly reason: 'settled' | 'deadline' | 'stopped';
  readonly durationMs: number;
  /** Calls that finished, each charged to its context. */
  readonly finished: ReadonlyArray<DrainCall>;
  /** Calls still running when the drain ended, cancelled with the tree. */
  readonly cutOff: ReadonlyArray<DrainCall>;
}

//#endregion

//#region Session Usage

/** @public Cumulative token usage and cost a session has accumulated across all of its turns. */
export interface SessionUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Undefined when no turn reported a cache figure, so callers can tell "provider says nothing about caching" from "nothing was cached". */
  readonly cachedTokens?: number;
  /** Output tokens spent on reasoning, already in `outputTokens`. Undefined when no turn reported a figure. */
  readonly reasoningTokens?: number;
  /**
   * Undefined when the accumulated cost is zero. Unlike `cachedTokens` this
   * cannot distinguish "no provider reported a cost" from "the work was free" —
   * per-turn cost is a plain number that starts at 0, so there is no
   * "unreported" signal to preserve.
   */
  readonly cost?: number;
  /**
   * USD the session's turns actually paid, as far as storage knows: replayed work
   * adds nothing. Undefined when zero, like `cost`.
   */
  readonly billedCost?: number;
  /**
   * USD held for the thread's paid calls that have no settled bill yet, as far as this
   * harness knows. Undefined when zero.
   */
  readonly heldCost?: number;
}

//#endregion

//#region Session Scope

/** @public Identifies which session the accessor targets. All methods fall back to the harness's default thread when omitted. */
export interface SessionScope {
  threadId?: string;
}

/** @public Names a `run()` execution by the id of its root context. */
export interface ExecutionScope {
  executionId: string;
}

//#endregion

//#region Agent Harness Contract

/** @public Type-level contract for the agent runtime. Used for type annotations throughout the interpreter, context layers, and context. Implemented by `AgentHarness`. */
export interface AgentHarnessContract<
  TParams extends Record<string, unknown> = Record<string, unknown>,
> extends HarnessJudgmentContract,
    HarnessPlatform {
  readonly config: AgentConfig<TParams>;
  callModel(request: CallModelRequest): Promise<LLMResponse>;

  /**
   * Submit input to the agent. The message is enqueued on the session identified
   * by `options.threadId` (or the default thread) and processed by the session
   * runner according to the effective `DeliveryMode`.
   *
   * Returns once the message has been accepted into the queue — NOT when the
   * model responds. Use `getAgentResponse()` or `getItemStream()` to observe
   * the response.
   */
  execute(input: ExecuteArgument, options?: ExecuteOptions): Promise<void>;

  /**
   * Resolves with the accumulated response once the session has finished
   * processing its queue (status returns to `idle` with no pending messages).
   */
  getAgentResponse(scope?: SessionScope): Promise<HarnessResponse>;

  /** Yields cumulative Item snapshots with isComplete flag across all turns in the session. */
  getItemStream(scope?: SessionScope): AsyncIterable<StreamingItem>;
  /** Yields text deltas as they arrive from the model, across all turns. */
  getTextStream(scope?: SessionScope): AsyncIterable<string>;
  /** Yields reasoning token deltas from reasoning-capable models, across all turns. */
  getReasoningStream(scope?: SessionScope): AsyncIterable<string>;
  /** Yields all raw stream events (SDK + framework) for the session. */
  getFullStream(scope?: SessionScope): AsyncIterable<StreamEvent>;
  getContextStream(scope?: SessionScope): AsyncIterable<ContextStreamEvent>;
  getCurrentContext(render?: true, scope?: SessionScope): Promise<ContextWindow | undefined>;
  /** @internal */
  _observeContext?(ctx: Context, stepId: string): ContextObservation | undefined;

  /**
   * Cancel the in-flight turn, if any, and settle once it has ended. Rejects when
   * storage fails to end it. Queued messages are preserved and run next, which this
   * does not wait for. With `drainMs` the turn drains first (see `CancelOptions`),
   * reports `draining` status, and resolves with the drain's report. Resolves
   * `undefined` when no drain ran.
   *
   * Do not await it in the turn it stops (a tool, a step, a layer hook) or in
   * `turnOptions`: it waits for that turn. Call it there without awaiting it.
   */
  abort(scope?: SessionScope & CancelOptions): Promise<DrainReport | undefined>;

  /** Current runtime state of a `run()` execution, by its root context's id. */
  getStatus(scope: ExecutionScope): ExecutionStatus;
  /** Current runtime status of a session. */
  getStatus(scope?: SessionScope): HarnessStatus;
  /** Number of messages currently queued on a session. */
  getQueueSize(scope?: SessionScope): number;
  /**
   * Cumulative token usage and cost the session has accumulated across all of
   * its turns, including turns that failed or were aborted after partial model
   * work. Returns zeros for a session that has not run yet.
   */
  getUsage(scope?: SessionScope): SessionUsage;

  /**
   * Pre-populate a session's accumulated history with prior items so the next
   * `execute()` turn sees them as established context. Used by resume flows to
   * seed a freshly-constructed session from a persisted transcript without
   * re-running the prior turns. Creates the session lazily if it does not
   * already exist. Replaces any previously-accumulated items for the session.
   */
  seedSessionHistory(threadId: string, items: ReadonlyArray<Item>): void;

  /** Runs a step, or an array of steps in sequence (each output the next one's input). */
  run<I, O>(step: Step<ContextData, I, O>, input: I, ctx: Context): Promise<O>;
  run<const T extends StepLike | ReadonlyArray<StepLike>>(
    steps: T & ValidStepChain<T>,
    input: StepsInput<T>,
    ctx: Context,
  ): Promise<StepsOutput<T>>;
  /**
   * Launch `step` as a fire-and-forget background execution.
   *
   * The returned `DetachedHandle` exposes status / result / error and an
   * `await()` for callers that want to block on settlement. The child runs
   * concurrently with the caller; pass `overrides.threadId` to give the child
   * its own session-scoped item log so background work does not pollute the
   * parent's accumulated turn history.
   *
   * @param step Step to execute in a fresh child context.
   * @param input Initial input passed to `step`.
   * @param parentCtx Parent context (the child inherits context layers and,
   * by default, threadId/resourceId).
   * @param overrides Optional: override threadId or resourceId on the child.
   */
  detachedSpawn<I, O>(
    step: Step<ContextData, I, O>,
    input: I,
    parentCtx: Context,
    overrides?: ContextDetachedSpawnOverrides,
  ): DetachedHandle<O>;
  /** An array of steps, launched as one background execution that runs them in sequence. */
  detachedSpawn<const T extends StepLike | ReadonlyArray<StepLike>>(
    steps: T & ValidStepChain<T>,
    input: StepsInput<T>,
    parentCtx: Context,
    overrides?: ContextDetachedSpawnOverrides,
  ): DetachedHandle<StepsOutput<T>>;
  createContext(opts?: {
    parent?: Context;
    /**
     * Charge this context's token/cost usage to `parent` as it is spent, so
     * the parent's `tokens` / `cost` include it. Default `true`; pass `false`
     * to keep the child's spend off the parent.
     */
    rollUpUsage?: boolean;
    items?: Item[];
    state?: unknown;
    threadId?: string;
    resourceId?: string;
    contextLayers?: ContextLayer[];
    /** Additional layers appended AFTER the effective layer set (see `ExecuteOptions.extraContextLayers`). */
    extraContextLayers?: ContextLayer[];
    /** Override the new context's initial cwd. */
    cwdInit?: string;
  }): Context;
  /**
   * Internal-sender channel write (back-pressured): resolves immediately
   * unless the queue channel is at capacity, in which case it parks until a
   * consumer frees a slot (30s default timeout → `channel_timeout`; context
   * abort → `cancelled`).
   */
  send<T>(channel: Channel<T>, value: NoInfer<T>, ctx: Context): Promise<void>;
  recv<T>(
    channel: Channel<T>,
    ctx: Context,
    opts?: {
      timeout?: number;
    },
  ): Promise<T>;
  tryRecv<T>(channel: Channel<T>, ctx: Context): T | null;
  getChannelHandle<T>(channel: ExternalChannel<T>, executionId: string): ChannelHandle<T>;
  /**
   * Read-side counterpart to `getChannelHandle`: subscribe to values the agent
   * sends on an external channel. Delivery is CHANNEL-scoped (state is keyed
   * by channel name per harness) — `executionId` bounds only the
   * subscription's lifetime: the iterable ends when that root execution
   * completes (success, failure, or cancellation), draining buffered values
   * first. An id no execution runs under never closes, giving a
   * harness-lifetime stream ended via `iterator.return()`. The returned
   * iterable owns a single iterator; subscribe again for a second consumer.
   */
  getChannelStream<T>(channel: ExternalChannel<T>, executionId: string): AsyncIterable<T>;
  /**
   * Pinned anchor output and epoch bookkeeping for prompt-cache anchoring,
   * shared by every thread on this harness. Optional so a hand-written harness
   * stays valid: without it nothing is pinned across turns and layers render
   * fresh every time, as they did before anchoring existed.
   */
  readonly contextCache?: ContextCacheStore;
  initLayers(layers: ContextLayer[], ctx: Context, storage: StorageAdapter): Promise<void>;
  recallLayers(layers: ContextLayer[], input: string, ctx: Context): Promise<RecallLayerOutput[]>;
  /** Recall only atomic layers (or all layers when the harness forces atomic recall). Blocks until complete. */
  recallLayersAtomic(
    layers: ContextLayer[],
    input: string,
    ctx: Context,
    budgets: Map<string, number>,
    opts?: RecallOptions,
  ): Promise<RecallLayerOutput[]>;
  /** Recall eventual layers from cache (non-blocking); returns nothing when the harness forces atomic recall. */
  recallLayersEventual(
    layers: ContextLayer[],
    input: string,
    ctx: Context,
    budgets: Map<string, number>,
    opts?: RecallOptions,
  ): Promise<RecallLayerOutput[]>;
  /**
   * Compute the items that would be sent to the model on the next turn for a
   * session — its accumulated history plus the harness's context-layer recall
   * outputs assembled in the same order `executeLLM` produces.
   */
  previewRequestItems(scope?: SessionScope): Promise<ReadonlyArray<Item>>;
  storeLayers(layers: ContextLayer[], response: LLMResponse, ctx: Context): Promise<void>;
  disposeLayers(layers: ContextLayer[], ctx: Context): Promise<void>;
  checkpoint(ctx: Context): Promise<void>;
  /**
   * Rebuild a `Context` from a persisted snapshot, or from the step-completion
   * ledger alone when no snapshot was saved (recorded steps replay, the rest run
   * fresh). Resolves `null` when neither is recorded. `opts` carries the wiring
   * the host attached when it created the original context — without it a
   * decorated context is silently replaced by a bare one on resume.
   */
  restore(executionId: string, opts?: RestoreContextOptions): Promise<Context | null>;
  /**
   * Cancel an execution. Aborts `ctx` and — cascading down the execution tree —
   * every live fork path and spawn child, then runs context-layer teardown
   * (`onComplete` with `outcome: 'aborted'`, then `dispose`) bottom-up.
   *
   * Blocked channel operations reject with `cancelled`, the in-flight model
   * call and ACP agent turn are cut short, and the next step boundary throws
   * `cancelled`. Idempotent: cancelling an already-cancelled context is a
   * no-op. Use `ctx.abort()` when you want the signal without layer teardown.
   *
   * Pass `{ drainMs }` to drain first (see `CancelOptions`); a string is the
   * reason alone. Resolves with the drain's report when a drain ran on `ctx`,
   * whether this call started it or cut it short; `undefined` otherwise.
   */
  cancel(ctx: Context, options?: string | CancelOptions): Promise<DrainReport | undefined>;
  /**
   * Detach this process from a running execution so another host can resume it
   * (for example on orderly shutdown or `SIGTERM`). Aborts `ctx` and its child
   * contexts with `turn_cut` without rewriting the reason, persisting a permanent
   * cancellation, or tearing down context layers as aborted.
   */
  detach?(ctx: Context): void;
  /** Trace exporter spans are flushed to. Defaults to a no-op exporter. */
  readonly traceExporter: TraceExporter;
  createSpan(name: string, parent: Span | null): Span;
  getLayerState<T>(executionId: string, layerId: string): T | undefined;
  setLayerState<T>(executionId: string, layerId: string, state: T): void;
  /**
   * Project the history items through every layer's `projectHistory` hook in
   * slot order. Pure read-side projection — `itemLog` is never mutated.
   * Returns the input unchanged if no layer registers the hook.
   */
  projectHistory(
    layers: ContextLayer[],
    items: ReadonlyArray<Item>,
    ctx: Context,
  ): Promise<ReadonlyArray<Item>>;
  /**
   * Run items through the onItemAppend pipeline before appending.
   * Each layer can filter, transform, or inject items.
   * Returns final items to append and any re-render requests.
   */
  runAppendPipeline(
    layers: ContextLayer[],
    items: Item[],
    ctx: Context,
  ): Promise<AppendPipelineResult>;
  /**
   * Execute re-render based on collected requests.
   * Determines which layers need re-recall based on scope and runs them.
   */
  executeRerender(
    requests: RerenderRequest[],
    layers: ContextLayer[],
    ctx: Context,
    budgets: Map<string, number>,
    query?: string,
    opts?: RecallOptions,
  ): Promise<RecallLayerOutput[]>;
}

//#endregion

/** @public Output from a single context layer's recall phase, including items and token budget used. */
export interface RecallLayerOutput {
  layerId: string;
  items: Item[];
  tokenCount: number;
  /**
   * Set when the layer's `recall` returned new state, meaning the call changed
   * something and cannot be replayed. Such a layer is never pinned — serving an
   * older render would drop the very thing the call committed (the steering
   * layer, for one, drains its queue as it renders).
   */
  mutatedState?: boolean;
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

export type { DetachedHandle } from './detached';
