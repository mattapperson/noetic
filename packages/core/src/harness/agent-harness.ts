import type {
  AdapterSets,
  AgentConfig,
  AgentHarnessContract,
  ApproveRequest,
  ArtifactStore,
  CallModelRequest,
  CancelOptions,
  Channel,
  ChannelHandle,
  ConnectionStatus,
  ConnectionTrigger,
  Context,
  ContextCacheStore,
  ContextData,
  ContextLayer,
  ContextObservation,
  ContextStreamEvent,
  ContextWindow,
  CustomItem,
  CustomItemOf,
  CustomItemStreamEvent,
  CustomStreamingItem,
  CwdState,
  DecideRequest,
  DecideResponse,
  DecisionItem,
  DecisionRecord,
  DeclaredItems,
  DeliveryMode,
  DetachedHandle,
  DrainReport,
  ExecuteArgument,
  ExecuteInput,
  ExecuteOptions,
  ExecutionScope,
  ExecutionStatus,
  ExternalChannel,
  ForgetOptions,
  ForgetReport,
  FsAdapter,
  HarnessResponse,
  HarnessStatus,
  HeldCall,
  HeldResolution,
  Item,
  ItemSchemaRegistry,
  ListStoredOptions,
  LLMResponse,
  OnSteerParams,
  PathsItem,
  PathsReceipt,
  PendingSpend,
  RecallLayerOutput,
  RecallOptions,
  ReconcileSpendOptions,
  RecordedToolCall,
  RunDueObservationsOptions,
  RunDueObservationsResult,
  SessionScope,
  SessionUsage,
  ShellAdapter,
  Span,
  SpendSettlement,
  SteeringDecision,
  SteerVerdict,
  Step,
  StepLike,
  Steps,
  StepsInput,
  StepsOutput,
  StorageAdapter,
  StoredExecution,
  StoredThread,
  StoredTurn,
  StreamEvent,
  StreamingItem,
  StuckTurn,
  SubprocessAdapter,
  TraceExporter,
  TrailMark,
  TriggerStatus,
  TurnCut,
  UsageCharge,
  ValidStepChain,
  WriteOffSpendOptions,
} from '@noetic-tools/types';
import {
  frameworkCast,
  hashItems,
  isDecisionItem,
  isEmptyMessage,
  isPathsItem,
  NoeticConfigError,
  NoeticErrorImpl,
} from '@noetic-tools/types';
import type { TriggerOutcome } from '../connections/trigger-outcomes';
import type { AcceptedDecision, HeldAnswerRequest } from '../runtime/held-calls';
import { heldCallsOf, holdIdOf } from '../runtime/held-calls';
import { ConnectionGate } from './connection-gate';
import type { LayerStateStore, RecallCache } from './deps/context';
import { assertLayerBudgets } from './deps/context';
import type { DetachedSpawnOverrides } from './deps/interpreter';
import { dispatchStepThroughAdapter, toStep } from './deps/interpreter';
import type {
  CassetteConfig,
  CassetteToolCollector,
  CassetteTurnSession,
  CheckpointStore,
  EventBroadcaster,
  QueuedMessage,
  QueuedPlain,
  RestoreCheckpointOptions,
  SentAim,
  StepLedgerRetention,
  StepLedgerStore,
} from './deps/runtime';
import {
  asMissed,
  buildItemStream,
  CassetteManager,
  ChannelStore,
  ContextImpl,
  cassetteTurnOf,
  createInMemoryStorage,
  createSpendLog,
  createStepLedgerStore,
  DEFAULT_CASSETTE_THREAD_ID,
  Drains,
  filterReasoningStream,
  filterTextStream,
  heldElsewhereUntil,
  INTERRUPT_REASON,
  isInterrupt,
  isSteer,
  NO_AIM,
  notingFailures,
  reasonOfHost,
  replayDivergedError,
  resolveStepLedgerRetention,
  restoreFromCheckpoint,
  rootIdOf,
  StepLedger,
  snapshotCwdState,
  TURN_CUT_ABORT,
  UNKNOWN_AIM,
  wrapHarnessForCassetteTracking,
} from './deps/runtime';
import type {
  GivenUpMark,
  GivenUpTurn,
  OutputSnapshot,
  ReadDecision,
  ReadPathsItem,
  Session,
  StoredTurnRecord,
  TurnCause,
} from './deps/turns';
import {
  abortsOf,
  accepted,
  addSpent,
  answerRecorded,
  asKept,
  asPathsRefusal,
  awaitApproval,
  bindContextRunHost,
  buildItemSchemaRegistry,
  closeHarness,
  closeThreadAgents,
  countSent,
  createSession,
  decideByLayers,
  dropGivenUp,
  expectHeld,
  followElsewhere,
  graphChangeOf,
  harnessItemSchemas,
  hasGivenUp,
  hasInterrupt,
  hasLostTurn,
  hasMessage,
  hasMissed,
  hasTaken,
  isAborted,
  isAbortedInvocation,
  isContextThread,
  isForNextTurn,
  isHarnessClosing,
  isNewHere,
  isNotRun,
  isParking,
  isQueued,
  isRebuildFailure,
  isResting,
  isResuming,
  isSentAgain,
  isToStop,
  isTurnOf,
  isTurnStopped,
  isTurnUnderWay,
  joinsOpening,
  keepDecision,
  keepForLater,
  LEASE_WAIT_MARGIN_MS,
  lookElsewhere,
  OutputStore,
  openGraphsIn,
  optionsToQueue,
  pathsRefused,
  queuedInvocation,
  queueInterrupt,
  readDecision,
  readPathsItem,
  runAgainSinceInterrupt,
  SessionStoreOps,
  StoredFlows,
  saysAnything,
  sentAfterWaiting,
  setHarnessInternals,
  stopNestedAgent,
  storedMessagesOf,
  takeCopies,
  tellEnded,
  tellGivenUp,
  tellOwed,
  turnsAtClose,
  unreachableGraph,
  wakeKept,
  withdrawInterrupt,
  withoutOvertakenMode,
} from './deps/turns';
import { HarnessLayers } from './harness-layers';
import type { AgentHarnessOpts, DecisionModelCache, WakeTimeListener } from './harness-options';
import {
  harnessGraph,
  resolveCheckpointStore,
  resolveEnvironmentAdapters,
} from './harness-options';
import { createHarnessSpan, recordChannelWarning, resolveTraceExporter } from './harness-tracing';
import { LlmGateway } from './llm-client';
import { RootRuns } from './root-runs';
import type { SpendClient } from './spend';
import { Spend } from './spend';
import { StoredRuns } from './stored-runs';

//#region Types

//#endregion

const DEFAULT_THREAD_ID = DEFAULT_CASSETTE_THREAD_ID;

const TURN_GONE = 'the turn was replaced or dropped as it was decided about';

const ABORTED_TURN = 'the turn was aborted';

function abortedHold(callId: string): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'hold_refused',
    callId,
    reason: ABORTED_TURN,
  });
}

/** The call that a result is for. */
function callIdOf(item: Item): string | undefined {
  return 'callId' in item && typeof item.callId === 'string' ? item.callId : undefined;
}

/** True when `execute()` was handed a list. `Array.isArray` does not narrow a readonly one. */
function isItemList(
  input: Exclude<ExecuteArgument, string>,
): input is ReadonlyArray<Item | DecisionItem> {
  return Array.isArray(input);
}

/**
 * What `execute()` was handed: the decisions in it, and the message left without
 * them, undefined when there were only decisions. Every decision is read before
 * any is acted on, so a list with a malformed one changes nothing.
 */
function readInput(
  threadId: string,
  input: ExecuteArgument,
): {
  decisions: Array<ReadDecision | ReadPathsItem>;
  message: string | Item[] | undefined;
} {
  if (typeof input === 'string') {
    return {
      decisions: [],
      message: input,
    };
  }
  const given = isItemList(input)
    ? input
    : [
        input,
      ];
  const rest: Item[] = [];
  const decisions: Array<ReadDecision | ReadPathsItem> = [];
  for (const item of given) {
    if (isPathsItem(item)) {
      decisions.push(readPathsItem(threadId, item));
      continue;
    }
    if (isDecisionItem(item)) {
      decisions.push(readDecision(threadId, item));
      continue;
    }
    rest.push(item);
  }
  return {
    decisions,
    message: decisions.length > 0 && rest.length === 0 ? undefined : rest,
  };
}

/** Brings back the turn a decision was for. It can wait for a turn to come to rest. */
type ResumeTurn = () => Promise<void>;

/** What came of the decisions in an input. */
interface TakenDecisions {
  /** The thread's turn that a decision was about. Unset when it gave the turn up: nothing goes on. */
  readonly executionId?: string;
  /** The decision had settled a stuck turn before, and was sent again. */
  readonly isAgain?: true;
  /** What became of the last change to an open graph. */
  readonly receipt?: PathsReceipt;
}

/** What came of one decision, and what brings the turn back when it goes on. */
interface DecidedTurn extends TakenDecisions {
  readonly resume?: ResumeTurn;
}

/** Default idle-timeout for a single model call's streaming response. Chosen to be
 *  long enough that slow models aren't falsely aborted, but short enough that a
 *  stalled SSE becomes a visible error rather than a silent hang. */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120e3;

//#region Helpers

/**
 * Pick the right `cwdState` for a new Context.
 *
 * - `cwdInit` explicitly overrides everything (worktree isolation).
 * - Parent snapshot if present (snapshot, not shared reference — child `cd`
 *   does not leak to parent).
 * - Otherwise share the harness `rootCwdState` reference so successive root
 *   contexts see TUI/agent `cd`s carry across runs.
 */
function resolveContextCwdState(
  rootCwdState: CwdState,
  parent: Context | undefined,
  cwdInit: string | undefined,
): CwdState {
  if (cwdInit !== undefined) {
    return {
      cwd: cwdInit,
    };
  }
  if (parent) {
    return snapshotCwdState(parent);
  }
  return rootCwdState;
}

//#region AgentHarness

/**
 * Default agent harness for executing agent steps with built-in channel, context, and trace support.
 * Provides channel store, context layer lifecycle, and trace export with no external dependencies.
 *
 * Messages submitted via `execute()` are enqueued on a per-thread session and
 * processed by a `SessionRunner`. Consumers observe responses via the session-
 * scoped accessors: `getAgentResponse`, `getItemStream`, etc.
 *
 * @public
 */
export class AgentHarness<
  TParams extends Record<string, unknown> = Record<string, unknown>,
  TItem extends CustomItem = never,
> implements AgentHarnessContract<TParams>
{
  readonly config: AgentConfig<TParams>;
  readonly fs: FsAdapter;
  readonly shell: ShellAdapter;
  readonly subprocess: SubprocessAdapter;
  /** Every filesystem, shell and subprocess adapter, by name. */
  readonly adapters: AdapterSets;
  /**
   * Optional durable-execution store. When present, `checkpoint(ctx)` writes
   * a `CheckpointSnapshot`; when absent, it's a no-op.
   * @internal
   */
  readonly checkpointStore?: CheckpointStore;
  /**
   * Append-only step ledger backing resume. Present exactly when durability is on
   * (a `CheckpointStore` is configured or defaulted), so a zero-config harness records
   * nothing.
   * @internal
   */
  readonly stepLedgerStore?: StepLedgerStore;
  /** @internal Cassette replay coordinator, present when `opts.cassette` is enabled (spec 39). */
  readonly cassetteManager?: CassetteManager;
  /**
   * Resolved retention bounds for that ledger. Validated at construction so a bad cap
   * is a loud config error rather than a run that silently records nothing.
   * @internal
   */
  readonly stepLedgerRetention: Required<StepLedgerRetention>;
  /** @internal Context layers configured for this harness. Exposed non-private
   *  so free functions in `runtime/durable/` (checkpoint/restore) can read it
   *  without friend-class gymnastics. Do not access from outside core. */
  readonly _contextLayers?: ContextLayer[];
  /** Provider clients and the model / decision calls made through them. */
  private readonly llm: LlmGateway;
  /**
   * Paid dispatch records, present exactly when durability is on.
   * @internal
   */
  readonly spend?: Spend;
  /** @internal Channel state; read by the checkpoint functions. */
  readonly channelStore: ChannelStore;
  private readonly storedSessions: SessionStoreOps;
  private readonly version?: string;
  private readonly cutOfContext = new WeakMap<Context, TurnCut>();
  /** Who hears when the next wake time changes (`onWakeTimeChange`). */
  private readonly wakeTimeListeners = new Set<WakeTimeListener>();
  /** The wake time listeners last heard; `null` until they have heard one. */
  private announcedWakeTime: number | undefined | null = null;
  /** The announcement in flight, so two never run out of order. */
  private announcing: Promise<void> = Promise.resolve();
  private readonly defaultDeliveryMode: DeliveryMode;
  /** Whether threads keep their streamed output for display (`opts.interactive`). */
  readonly interactive: boolean;
  /** Where display output is kept: the harness's storage, or memory without one. */
  private readonly outputStorage: StorageAdapter;
  /** The display output each thread of an interactive harness records, by thread id. */
  private readonly outputs = new Map<string, OutputStore>();
  /**
   * Forgets in progress, by thread id: a turn of the thread waits for its forget. Each
   * promise settles as its entry is removed, never before, so a waiter that looks again
   * does not find the same one.
   */
  private readonly forgetting = new Map<string, Promise<void>>();
  /** Calls of `execute()`, and wakes nobody else waits for: `waitForIdle()` does. */
  private readonly background = new Set<Promise<void>>();
  /** The last input each thread was given that has not reached the thread's deliveries yet. */
  private readonly preparing = new Map<string, Promise<void>>();
  /** Thread id → what stops recording it. */
  private readonly stopRecording = new Map<string, () => void>();
  /** Threads named by a host-built context's own id, dropped when its run ends. */
  private readonly ownThreads = new Set<string>();
  /** @internal Graceful stops in progress; the interpreter and model loop hold on them. */
  readonly drains = new Drains();
  /** Where binary content is stored: `environment.artifacts`, else an in-memory store. */
  readonly artifacts: ArtifactStore;
  // Connection state lives in a true private field: anything holding `ctx.harness`
  // must not reach the registry or the secret resolver (spec 35 § Gates, § Secrets).
  // Core modules read the registry and verifier through `harnessInternal`.
  readonly #connections: ConnectionGate;
  // The same holds for what keeps the providers themselves: a session holds the options
  // of its turns, a flow the entries its steps list, and `turnOptions` gives them again.
  readonly #sessions = new Map<string, Session>();
  readonly #agentGraph?: Step<ContextData, string, string>;
  /** The flow each turn stores, and how one is built again (spec 23 § Stored flows). */
  readonly #flows: StoredFlows;
  readonly #turnOptionsFor?: (turn: StoredTurn) => ExecuteOptions | Promise<ExecuteOptions>;
  // Both keep what they were built with, the gate included, in true private fields.
  private readonly roots: RootRuns;
  private readonly stored: StoredRuns;
  /** The context layers: their state, their hooks and their caches. */
  private readonly layers: HarnessLayers;

  readonly layerStateStore: LayerStateStore;
  /** Per-harness memoization cache for `recallMode: 'eventual'` layers. */
  readonly recallCache: RecallCache;
  private readonly ownContextRoots = new WeakSet<Context>();
  /** Per-harness pinned anchor output and epoch bookkeeping, keyed by cache lineage. */
  readonly contextCache: ContextCacheStore;
  /**
   * Cache of whether a model id supports the native Decisions API. Pass to
   * another `AgentHarness` via `decisionModelCache` to share capability lookups.
   * @public
   */
  readonly decisionModelCache: DecisionModelCache;
  readonly traceExporter: TraceExporter;
  /**
   * Long-lived shared cwd state. The same reference is seeded into every
   * root Context this harness creates, so successive `run()` calls — and the
   * TUI — observe each other's `cd`s.
   */
  readonly rootCwdState: CwdState;
  /** @internal Item schema registry. Exposed non-private so free functions
   *  in `runtime/durable/` (restore) can parse persisted items. Do not
   *  access from outside core. */
  readonly itemSchemas: ItemSchemaRegistry;

  constructor(opts: AgentHarnessOpts<TParams, TItem>) {
    this.interactive = opts.interactive ?? false;
    const validatedParams = opts.paramsSchema ? opts.paramsSchema.parse(opts.params) : opts.params;
    const environment = opts.environment;
    const storageEnv = environment?.storage && {
      ...environment.storage,
      adapter: environment.storage.adapter && notingFailures(environment.storage.adapter),
    };
    const cassetteConfig: CassetteConfig | undefined =
      opts.cassette === true ? {} : opts.cassette || undefined;

    if (cassetteConfig) {
      if (!storageEnv?.adapter) {
        throw new NoeticConfigError({
          code: 'CASSETTE_STORAGE_REQUIRED',
          message: 'Cassette mode requires environment.storage.adapter.',
          hint: 'Pass a StorageAdapter in environment.storage.adapter (for example createFileStorage({ root }) or createInMemoryStorage()).',
        });
      }
      if (
        opts.durability === true ||
        storageEnv.checkpointStore !== undefined ||
        storageEnv.layerStateStore !== undefined ||
        storageEnv.lease !== undefined ||
        storageEnv.park !== undefined
      ) {
        throw new NoeticConfigError({
          code: 'CASSETTE_DURABILITY_CONFLICT',
          message: 'Cassette mode cannot be combined with explicit durability options.',
          hint: 'Remove durability: true, checkpointStore, layerStateStore, lease, and park when cassette is enabled.',
        });
      }
      this.cassetteManager = new CassetteManager(storageEnv.adapter, cassetteConfig);
    }

    const runtimeStorage = cassetteConfig
      ? createInMemoryStorage()
      : (storageEnv?.adapter ?? createInMemoryStorage());

    this.config = {
      name: opts.name,
      storage: runtimeStorage,
      hooks: opts.hooks,
      params: validatedParams,
      itemSchemas: opts.itemSchemas,
      projection: opts.projection,
      forceAtomicRecall: cassetteConfig ? true : opts.forceAtomicRecall,
      contextCache: opts.contextCache,
      model: opts.model,
      decisionModel: opts.decisionModel,
      emitItemsOnReplay: opts.emitItemsOnReplay,
      approveToolCall: opts.approveToolCall,
      onHeld: opts.onHeld,
      onHeldFailed: opts.onHeldFailed,
      steerWhileHeld: opts.steerWhileHeld,
      now: opts.now,
      killAgentsOnExit: opts.killAgentsOnExit,
    };
    this.outputStorage = this.config.storage ?? createInMemoryStorage();
    const { adapters, artifacts } = resolveEnvironmentAdapters(environment);
    this.adapters = adapters;
    this.fs = adapters.fs.get();
    this.shell = adapters.shell.get();
    this.subprocess = adapters.subprocess.get();
    this.checkpointStore = cassetteConfig
      ? undefined
      : resolveCheckpointStore(storageEnv, opts.durability);
    this.stepLedgerStore = this.checkpointStore
      ? createStepLedgerStore({
          storage: this.config.storage ?? createInMemoryStorage(),
        })
      : undefined;
    this.stepLedgerRetention = resolveStepLedgerRetention(storageEnv?.stepLedgerRetention);
    this.storedSessions = new SessionStoreOps(
      {
        storage: this.config.storage,
        durable: this.checkpointStore !== undefined,
        version: () => this.version,
        ownsTurn: (turn) => this.#flows.ownsTurn(turn),
        restore: (id, opts) => this.restore(id, opts),
        finishedWork: (id, options) => this.stored.finishedWork(id, options),
        dropExecution: (id, isOurs) => this.stored.drop(id, isOurs),
        restartExecution: (id, isOurs, verify) => this.stored.restart(id, isOurs, verify),
        parseItems: (raw) => this.itemSchemas.parseMany(raw),
        layerIds: () => this.layers.ids(),
        start: () => this.start(),
        connections: () => this.#connections,
        wake: (opts) => this.wake(opts),
        now: () => this.now(),
        hasAnswer: (executionId) => heldCallsOf(this).hasAnswer(executionId),
        untaken: (executionId) => heldCallsOf(this).untaken(executionId),
      },
      {
        now: opts.now,
        ...(cassetteConfig ? {} : storageEnv?.lease),
      },
      cassetteConfig ? undefined : storageEnv?.park,
    );
    bindContextRunHost(this, {
      journal: (ensureWake) => this.storedSessions.contextInvocations(ensureWake),
    });
    this.#turnOptionsFor = opts.turnOptions;
    this.spend = this.checkpointStore
      ? this.createSpend(this.config.storage ?? createInMemoryStorage())
      : undefined;
    const { graph, version } = harnessGraph(opts);
    this.#agentGraph = graph;
    this.version = version;
    this.#flows = new StoredFlows(
      this.checkpointStore ? this.config.storage : undefined,
      frameworkCast<Step | undefined>(graph),
      version,
    );
    assertLayerBudgets(opts.contextLayers);
    this._contextLayers = opts.contextLayers;
    this.llm = new LlmGateway({
      harness: this,
      strictCassette: this.cassetteManager?.strict ?? false,
      agentName: opts.name,
      providerConfig: opts.callModelDefaults,
      contextCache: opts.contextCache,
      spend: this.spend,
      callModelOverride: opts._testCallModel,
      decideOverride: opts._testDecide,
      decisionModelCache: opts.decisionModelCache,
      streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    });
    this.decisionModelCache = this.llm.decisionModels;
    this.channelStore = new ChannelStore({
      onWarning: (warning) =>
        recordChannelWarning(warning, this.traceExporter, this.roots.live.values()),
    });
    this.traceExporter = resolveTraceExporter(opts.traceExporter);
    this.layers = new HarnessLayers({
      harness: this,
      configured: opts.contextLayers,
      store: cassetteConfig ? undefined : storageEnv?.layerStateStore,
      hasSession: (threadId) => this.#sessions.has(threadId),
      keepsSessions: () => this.storedSessions.store !== undefined,
      callModelLive: (request) => this.callModelLive(request),
      saveCheckpoint: (ctx) => this.roots.durable.save(ctx),
    });
    setHarnessInternals(this, {
      openGraphProblem: (ctx: Context, parallel: string) => this.openGraphProblem(ctx, parallel),
    });
    this.layerStateStore = this.layers.store;
    this.recallCache = this.layers.recallCache;
    this.contextCache = this.layers.contextCache;
    this.defaultDeliveryMode = opts.defaultDeliveryMode ?? 'next-turn';
    this.itemSchemas = harnessItemSchemas(this.#agentGraph, opts.itemSchemas);
    this.rootCwdState = {
      cwd: opts.initialCwd ?? '/',
    };
    this.artifacts = artifacts;
    this.#connections = new ConnectionGate({
      harness: this,
      connections: opts.connections,
      triggerTurnOn: opts.triggerTurnOn,
      accepted: async (threadId, messageId) => {
        try {
          await accepted(this.#getOrCreateSession(threadId), messageId);
        } finally {
          this.cassetteManager?.markStrictErrorObserved(threadId);
        }
      },
      onSchedule: () => this.announceWakeTimeQuietly(),
      triggerObservation: opts.triggerObservation,
      now: () => this.now(),
      callModel: (request) => this.callModel(request),
      storage: this.config.storage ?? createInMemoryStorage(),
      artifacts: this.artifacts,
      secrets: environment?.secrets,
      subprocess: {
        adapters: adapters.subprocess,
      },
      verifier: opts.verification,
      broadcasters: () =>
        [
          ...this.#sessions.values(),
        ].map((session) => session.runner.broadcaster),
    });
    this.#connections.registerGraphNeeds(
      this.#agentGraph ? frameworkCast<Step>(this.#agentGraph) : undefined,
    );
    this.roots = new RootRuns({
      harness: this,
      agentGraph: this.#agentGraph,
      storage: this.config.storage,
      llm: this.llm,
      layers: this.layers,
      harnessTools: opts.tools ?? [],
      connections: this.#connections,
      storesTurns: () => this.storedSessions.store !== undefined,
      leasesTurns: this.leasesTurns,
      saveOutput: (threadId) => this.saveOutputOfRun(threadId),
      runEnded: (threadId) => this.forgetOwnThread(threadId),
      finishCancelledPark: (ctx) => this.finishCancelledPark(ctx),
    });
    this.stored = this.createStoredRuns();
  }

  /**
   * Connects every connection provider and starts triggers. The first `execute()`
   * or `run()` calls it; call it yourself for a harness that only reacts to
   * triggers. Idempotent; after a start that rejected, it tries again.
   * @public
   */
  async start(): Promise<void> {
    await this.#connections.start();
    // Once started, a scheduled source's next event is known: say when it is.
    if (this.announcedWakeTime === null) {
      await this.announceWakeTime();
    }
  }

  /**
   * Hear when `getNextWakeTime()` changes: a turn parks, resumes or ends, a
   * trigger is added or removed, or a scheduled source's event is read. `listener`
   * gets the new time, or `undefined` when there is nothing to wake for. The first
   * call comes when the harness starts. A host with no process of its own between
   * events sets its alarm from it.
   *
   * The harness waits for the listener before a parking turn answers, and a
   * listener that throws there fails that turn's response: a turn nothing will
   * wake must not look safely parked. Anywhere else a throw is ignored.
   *
   * It does not replace the harness's own timer (`park.autoWake`).
   *
   * @returns a function that stops the listener hearing.
   * @public
   */
  onWakeTimeChange(listener: WakeTimeListener): () => void {
    this.wakeTimeListeners.add(listener);
    return () => {
      this.wakeTimeListeners.delete(listener);
    };
  }

  /** Tell the listeners the next wake time, when it is not the one they last heard. */
  private announceWakeTime(): Promise<void> {
    if (this.wakeTimeListeners.size === 0) {
      return Promise.resolve();
    }
    const run = this.announcing.then(async () => {
      const at = await this.getNextWakeTime();
      if (at === this.announcedWakeTime) {
        return;
      }
      for (const listener of this.wakeTimeListeners) {
        await listener(at);
      }
      this.announcedWakeTime = at;
    });
    this.announcing = run.catch(() => undefined);
    return run;
  }

  /** `announceWakeTime`, where a listener's failure has no turn to land on. */
  private async announceWakeTimeQuietly(): Promise<void> {
    try {
      await this.announceWakeTime();
    } catch {
      // Listener errors outside a parking turn are non-fatal.
    }
  }

  /**
   * Resolves once the harness has nothing in hand: every scheduled event that is
   * due has been read by its trigger, and every turn has finished or parked, those
   * of messages still waiting to run included. A message counts from the call of
   * `execute()`, and so does the turn that a decision or a steer wakes; one kept behind
   * a parked turn does not. A serverless host awaits it after `start()` and `wake()`,
   * before it lets its process go.
   *
   * Do not await it in a turn, a wake time listener or `turnOptions`: turns wait for them.
   * @public
   */
  async waitForIdle(): Promise<void> {
    const releases = this.cassetteManager
      ? [
          ...this.#sessions.values(),
        ].map((session) => session.runner.enterShortfallWait())
      : [];
    try {
      for (;;) {
        await this.#connections.triggers.idle();
        const inHand = [
          ...this.messagesInHand(),
          ...this.background,
        ];
        if (inHand.length === 0) {
          return;
        }
        await Promise.all(inHand);
      }
    } finally {
      for (const release of releases) {
        release();
      }
    }
  }

  /** Work that brings a turn to its runner, which nobody may be waiting for but `waitForIdle()`. */
  private inBackground(work: Promise<unknown>): void {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    this.background.add(settled);
    void settled.then(() => this.background.delete(settled));
  }

  /** One promise per place a thread's messages are in: prepared, delivered, queued or run. */
  private messagesInHand(): Promise<void>[] {
    const inHand = [
      ...this.preparing.values(),
    ];
    for (const { arriving, delivering, runner } of this.#sessions.values()) {
      if (arriving.size > 0 && delivering) {
        inHand.push(delivering);
      }
      // Not its status, which is `idle` for a moment between two turns.
      if (!runner.isIdle()) {
        inHand.push(runner.whenIdle());
      }
    }
    return inHand;
  }

  /**
   * Each connection's state, identity and pool usage; one entry for `name`, or all.
   * @public
   */
  getConnectionStatus(name?: string): ReadonlyArray<ConnectionStatus> {
    return this.#connections.status(name);
  }

  /**
   * Shuts down everything the harness holds open: stops triggers, releases
   * every connection and pool lease, and closes every ACP session, one still
   * opening too. No ACP agent starts after it. Call it when the host is done with
   * the harness; anything left open can keep the process alive. In cassette mode
   * (`spec 39`), waits for in-flight turns to settle (ending the event stream
   * of every thread nothing can still write to, so its readers finish and commit,
   * and abandoning turns still held for a decision without committing them) and,
   * in `strict: true` mode, rethrows `unconsumed_turns` or any unobserved/latched
   * strict replay error. Everything is closed even when one part throws; the
   * first failure is then rethrown. Idempotent.
   * @public
   */
  async close(): Promise<void> {
    this.layers.streams.close();
    if (this.cassetteManager) {
      await this.roots.settleForClose({
        manager: this.cassetteManager,
        interactive: this.interactive,
        sessions: this.#sessions,
      });
    }
    const turns = turnsAtClose(
      this.#sessions.values(),
      this.#connections.registry,
      heldCallsOf(this),
    );
    await closeHarness(this, [
      async () => this.storedSessions.parkWatchers?.stopAll(),
      () => turns.park(),
      async () => {
        // The thread keeps them for another harness.
        for (const { runner } of this.#sessions.values()) {
          const setAside = [
            ...runner.owed,
          ].filter(([, options]) => options);
          runner.letGo(
            setAside.map(([id]) => id),
            'The harness closed before the message had its turn.',
          );
        }
      },
      ...[
        ...this.outputs.values(),
      ].map((output) => () => output.flush()),
      () => this.#connections.close(),
      () => turns.end(),
      () => this.stored.agentsStopped(),
    ]);
    await this.cassetteManager?.verifyStrictClose();
  }

  /**
   * Update the harness-wide root cwd. The TUI calls this in response to a
   * user-issued `! cd`, so the next root Context (and any tool inspecting
   * `harness.rootCwdState.cwd`) observes the new value. Caller is responsible
   * for passing an absolute, validated path.
   */
  setRootCwd(nextCwd: string): void {
    if (nextCwd === this.rootCwdState.cwd) {
      return;
    }
    this.rootCwdState.previousCwd = this.rootCwdState.cwd;
    this.rootCwdState.cwd = nextCwd;
  }

  //#region Session Accessors

  /**
   * Hand the thread a message, a person's decision, or both.
   *
   * A {@link DecisionItem} answers a tool call the thread's turn holds, or settles
   * its stuck turn. It is not written to the conversation, and input that holds
   * nothing else starts no turn: the turn the decision is for goes on.
   *
   * Several decisions in one list are read first, so a malformed one changes
   * nothing, and then taken in order: one the thread's state refuses throws, and
   * those before it stay taken. A turn goes on with the `options` of a decision about it only
   * until it next ends, parks or fails, and one that is running keeps its own: see spec 23
   * § Which options a turn runs with.
   *
   * A {@link PathsItem} changes the paths of an open graph the thread's turn runs: it adds
   * paths, closes the graph, or drops paths that have ended. It resolves a
   * {@link PathsReceipt} once the change is stored, whether the turn runs, here or
   * elsewhere, or is parked. In a list it is read and acted on in order, as a decision is.
   *
   * @throws NoeticConfigError `EMPTY_MESSAGE` for a message with nothing in it: blank
   *   text, a user item with no other content, or an empty list. One whose `messageId`
   *   the thread already has is taken: it resumes or answers that message's turn, or is
   *   dropped while the message still waits or runs.
   * @throws NoeticError `hold_refused` when an answer to a held call cannot be
   *   taken: the thread holds no such call, `argsHash` names other arguments, the
   *   answer is the wrong kind for the hold, the call was already answered
   *   differently, its `output` is not a JSON value, or a `function_call_output`
   *   item names a held call.
   * @throws NoeticError `decision_refused` when a decision does not fit what the
   *   thread is waiting on: no turn is stuck, it carries both an `action` and an
   *   `output`, or its action is the wrong kind for a decision with, or without,
   *   a `callId`.
   * @throws NoeticError `paths_refused` when such a change cannot be made. Its `code` says why.
   * @public
   */
  execute(input: PathsItem, options?: ExecuteOptions): Promise<PathsReceipt>;
  execute(input: ExecuteArgument, options?: ExecuteOptions): Promise<void>;
  async execute(input: ExecuteArgument, options?: ExecuteOptions): Promise<unknown> {
    const taken = this.take(input, options);
    this.inBackground(taken);
    // A promise of the caller's own: `inBackground` handles the failure of `taken`, and one
    // the caller does not handle must still reach the process.
    const receipt = await taken;
    return isPathsItem(input) ? receipt : undefined;
  }

  /** Resolves what became of the last change to an open graph, when `input` has no message. */
  private async take(
    input: ExecuteArgument,
    options: ExecuteOptions | undefined,
  ): Promise<PathsReceipt | undefined> {
    assertLayerBudgets(options?.contextLayers, options?.extraContextLayers);
    const threadId = options?.threadId ?? DEFAULT_THREAD_ID;
    const { decisions, message } = readInput(threadId, input);
    const resumes: ResumeTurn[] = [];
    try {
      if (message === undefined) {
        return (await this.takeDecisions(decisions, options, resumes)).receipt;
      }
      await this.sendInOrder(threadId, message, {
        decisions,
        options,
        resumes,
      });
      return undefined;
    } finally {
      // Waking can wait for a turn: only now that no other message waits for this one.
      for (const resume of resumes) {
        await (message === undefined ? resume() : this.resumeQuietly(resume));
      }
    }
  }

  /**
   * Bring back a turn whose decision came with a message. The message has its place and
   * the turn is marked due, so a failure is not the sender's: sent again, the message
   * would run twice. The next `wake()` finds the turn.
   */
  private async resumeQuietly(resume: ResumeTurn): Promise<void> {
    try {
      await resume();
    } catch {
      // The next wake() finds the turn.
    }
  }

  /**
   * Queue a message after those sent before it, though some wait for storage first.
   * The next one waits until this has its place, so nothing here may wait for a turn:
   * a turn can itself be waiting to send to the thread.
   */
  private async sendInOrder(
    threadId: string,
    message: string | Item[],
    {
      decisions,
      options,
      resumes,
    }: {
      decisions: ReadonlyArray<ReadDecision | ReadPathsItem>;
      options: ExecuteOptions | undefined;
      resumes: ResumeTurn[];
    },
  ): Promise<void> {
    const ahead = this.preparing.get(threadId);
    const prepared = Promise.withResolvers<void>();
    this.preparing.set(threadId, prepared.promise);
    try {
      await ahead;
      // What it is checked against below must be the fresh thread, not the one that goes.
      await this.forgetting.get(threadId);
      const known = await this.findEmpty(threadId, message, options?.messageId);
      await this.refuseResultsForHeldCalls(threadId, message);
      const decided = await this.takeDecisions(decisions, options, resumes);
      if (known === 'in-hand') {
        return;
      }
      // It says nothing new, so it must not stop or steer a turn that runs now.
      const sent =
        known === 'on-record'
          ? {
              ...options,
              deliveryMode: 'next-turn' as const,
            }
          : options;
      // A forget that began meanwhile is waited for here, where the message still counts as sent.
      while (this.forgetting.has(threadId)) {
        await this.forgetting.get(threadId);
      }
      // In line once this returns, so the next message need not wait for the delivery.
      return this.deliverInput(message, sent, decided);
    } finally {
      prepared.resolve();
      if (this.preparing.get(threadId) === prepared.promise) {
        this.preparing.delete(threadId);
      }
    }
  }

  /**
   * Where the thread has the message that one with nothing in it names; undefined for a
   * message with something in it. One in hand is not delivered again: its words must not
   * be replaced. One whose turn is on record goes on, to resume or answer that turn. Any
   * other with nothing in it is refused.
   */
  private async findEmpty(
    threadId: string,
    message: string | Item[],
    messageId: string | undefined,
  ): Promise<'in-hand' | 'on-record' | undefined> {
    if (!isEmptyMessage(message)) {
      return undefined;
    }
    const known = messageId === undefined ? undefined : await this.findMessage(threadId, messageId);
    if (known === undefined) {
      throw new NoeticConfigError({
        code: 'EMPTY_MESSAGE',
        message: 'harness.execute() was given a message with nothing in it.',
        hint: 'Pass text that is not only whitespace, or an item with other content.',
      });
    }
    return known;
  }

  /**
   * Where the thread has the message with this id: in hand (queued, running, or kept
   * for after a parked turn), or taken by a turn on record.
   */
  private async findMessage(
    threadId: string,
    messageId: string,
  ): Promise<'in-hand' | 'on-record' | undefined> {
    const session = this.#sessions.get(threadId);
    // One sent just before this may not have reached the queue yet.
    await session?.delivering;
    if (
      session &&
      hasMessage(session.runner, messageId) &&
      !(await hasLostTurn(session, messageId))
    ) {
      return 'in-hand';
    }
    const record = session?.record ?? this.storedSessions.record(threadId);
    if ((await record?.steers())?.some((kept) => kept.id === messageId)) {
      return 'in-hand';
    }
    const isOnRecord =
      (await record?.turn())?.messageIds.includes(messageId) === true ||
      (await record?.answerFor(messageId)) !== undefined;
    return isOnRecord ? 'on-record' : undefined;
  }

  /**
   * Record decisions in order: one the thread's state refuses throws, and those before
   * it stay taken. What brings their turns back is added to `resumes`, for the caller.
   */
  private async takeDecisions(
    decisions: ReadonlyArray<ReadDecision | ReadPathsItem>,
    options: ExecuteOptions | undefined,
    resumes: ResumeTurn[],
  ): Promise<TakenDecisions> {
    let taken: TakenDecisions = {};
    // Once for all of them: an `abort()` that comes later finds the whole call sent before it.
    await this.refuseIfAborted(options?.threadId ?? DEFAULT_THREAD_ID, decisions);
    for (const decision of decisions) {
      const { resume, ...next } =
        ('change' in decision
          ? await this.changePaths(decision, options)
          : await this.takeDecision(decision, options)) ?? {};
      taken = {
        ...taken,
        ...next,
      };
      if (resume) {
        resumes.push(resume);
      }
    }
    return taken;
  }

  /** @throws NoeticError when the record says that an `abort()` gave up the turn to decide about. */
  private async refuseIfAborted(
    threadId: string,
    decisions: ReadonlyArray<ReadDecision | ReadPathsItem>,
  ): Promise<void> {
    const [first] = decisions.flatMap((decision) => {
      if ('change' in decision) {
        return pathsRefused(
          {
            threadId,
            parallel: decision.change.parallel,
          },
          {
            code: 'not_open',
            reason: ABORTED_TURN,
          },
        );
      }
      return 'answer' in decision && !('executionId' in decision.scope)
        ? abortedHold(decision.answer.callId)
        : [];
    });
    if (first && (await this.isAbortedOnRecord(threadId))) {
      // Another host may have aborted the turn that runs here, which finds out as it looks again.
      const running = this.#sessions.get(threadId)?.runner.context;
      if (running) {
        heldCallsOf(this).notify(rootIdOf(running));
      }
      throw first;
    }
    for (const decision of decisions) {
      if (!('answer' in decision) || !('executionId' in decision.scope)) {
        continue;
      }
      const { callId } = decision.answer;
      const { executionId } = decision.scope;
      if (await this.isAbortedRunOf(executionId, callId, threadId)) {
        heldCallsOf(this).notify(executionId);
        throw abortedHold(callId);
      }
    }
  }

  /**
   * Whether `executionId`, which holds `callId`, is a thread's turn that an `abort()` gave up. A
   * record of an earlier release does not name the thread: then it is the one whose turn runs here,
   * or `asked`.
   */
  private async isAbortedRunOf(
    executionId: string,
    callId: string,
    asked: string = DEFAULT_THREAD_ID,
  ): Promise<boolean> {
    const threadId = await this.threadHolding(executionId, callId);
    return this.isAbortedOnRecord(threadId ?? asked, executionId);
  }

  /** The thread whose turn `executionId`, which holds `callId`, is. */
  private async threadHolding(executionId: string, callId: string): Promise<string | undefined> {
    return (
      (await heldCallsOf(this).threadOf(executionId, callId)) ?? this.threadRunning(executionId)
    );
  }

  /** Whether an `abort()` gave up the thread's turn, or the one on `executionId`. */
  private async isAbortedOnRecord(threadId: string, executionId?: string): Promise<boolean> {
    const turn = (await this.storedSessions.store?.load(threadId))?.turn;
    return isAborted(turn) && (executionId === undefined || turn?.executionId === executionId);
  }

  /**
   * A held call's result comes in a decision. A `function_call_output` for one
   * would go into the conversation and leave the call waiting, so it is refused. So is
   * one for a call that the model was told did not run: it would be a second result.
   */
  private async refuseResultsForHeldCalls(
    threadId: string,
    message: string | Item[],
  ): Promise<void> {
    if (typeof message === 'string') {
      return;
    }
    const outputs = message.filter((item) => item.type === 'function_call_output');
    if (outputs.length === 0) {
      return;
    }
    const held = new Set(
      (
        await this.pending({
          threadId,
        })
      ).map((call) => call.callId),
    );
    for (const item of outputs) {
      if ('callId' in item && typeof item.callId === 'string' && held.has(item.callId)) {
        throw new NoeticErrorImpl({
          kind: 'hold_refused',
          callId: item.callId,
          reason: "a held call's result is given in a decision item, not a function_call_output",
        });
      }
    }
    await this.refuseResultsForCallsNotRun(threadId, outputs);
  }

  private async refuseResultsForCallsNotRun(
    threadId: string,
    outputs: ReadonlyArray<Item>,
  ): Promise<void> {
    const { items = [], turn } = (await this.storedSessions.store?.load(threadId)) ?? {};
    const stored = this.itemSchemas.parseMany([
      ...items,
      ...(turn?.inputItems ?? []),
    ]);
    // An id can come again in a later call, also in the turn that runs: the last one with it counts.
    const wasNotRun = (saved: ReadonlyArray<Item>, id: string | undefined): boolean => {
      const last = saved.findLast((item) => callIdOf(item) === id);
      return last !== undefined && isNotRun(last);
    };
    const refused = outputs.map(callIdOf).filter((id) => wasNotRun(stored, id));
    if (refused.length === 0) {
      return;
    }
    const added = turn ? (await this.stored.finishedWork(turn.executionId)).items : [];
    const callId = refused.find((id) =>
      wasNotRun(
        [
          ...stored,
          ...added,
        ],
        id,
      ),
    );
    if (callId !== undefined) {
      throw new NoeticErrorImpl({
        kind: 'hold_refused',
        callId,
        reason: 'the call was not run and its turn is over, so it takes no result',
      });
    }
  }

  /** Act on one decision: an answer to a held call, or the settling of a stuck turn. */
  private async takeDecision(
    decision: ReadDecision,
    options: ExecuteOptions | undefined,
  ): Promise<DecidedTurn | undefined> {
    if ('answer' in decision) {
      return this.recordAnswer(decision.scope, decision.answer, options);
    }
    return this.settleStuckTurn(decision.threadId, decision.settle, options);
  }

  /** Change the paths of an open graph of the thread's turn, which then goes on. */
  private async changePaths(
    item: ReadPathsItem,
    options: ExecuteOptions | undefined,
  ): Promise<DecidedTurn> {
    const { threadId, change } = item;
    const executionId = await this.turnExecutionId(threadId);
    const place = {
      threadId,
      parallel: change.parallel,
    };
    if (executionId === undefined) {
      throw pathsRefused(place, {
        code: 'not_open',
        reason: 'the thread has no turn',
      });
    }
    const site =
      'add' in change
        ? openGraphsIn(await this.turnGraph(threadId, executionId)).get(change.parallel)
        : undefined;
    const holds = heldCallsOf(this);
    let receipt: PathsReceipt | undefined;
    const { decision, isDue } = await this.accept(threadId, options, {
      executionId,
      decide: async () => {
        const applied = await holds.graphs.apply(
          executionId,
          change.parallel,
          graphChangeOf(item, site, {
            params: this.config.params,
            refusalOf: (step) => this.roots.refusalOf(step),
          }),
        );
        holds.notify(executionId);
        receipt = applied.receipt;
        return applied.decision;
      },
      refusal: () =>
        pathsRefused(place, {
          code: 'not_open',
          reason: TURN_GONE,
        }),
    }).catch((error: unknown) => {
      throw asPathsRefusal(place, error);
    });
    // Paths that were dropped are no reason to resume a turn at rest: what is left of them goes
    // when it next runs. Nor is a change sent again, once the turn has come to rest after it.
    const isOver = !decision || (await this.isSpent(threadId, executionId, decision));
    return {
      executionId,
      receipt,
      ...(!isOver && {
        resume: () => this.resumeDecided(threadId, executionId, isDue),
      }),
    };
  }

  /** Whether `decision` had been accepted before, and the turn has come to rest after a run took it up. */
  private async isSpent(
    threadId: string,
    executionId: string,
    { of, isAgain }: AcceptedDecision,
  ): Promise<boolean> {
    if (!isAgain) {
      return false;
    }
    // The record first: it takes one read, and names all but the odd decision that counts.
    const turn = (await this.storedSessions.store?.load(threadId))?.turn;
    if (turn?.executionId === executionId && turn.decided?.some((decided) => decided.of === of)) {
      return false;
    }
    return !(await heldCallsOf(this).untaken(executionId)).has(of);
  }

  /** The flow the turn on `executionId` runs, or will go on with here. */
  private async turnGraph(threadId: string, executionId: string): Promise<Step | undefined> {
    const session = this.#sessions.get(threadId);
    const running = session?.runner.context;
    if (session?.turnFlow && running && rootIdOf(running) === executionId) {
      return session.turnFlow.graph;
    }
    const turn = (await this.storedSessions.store?.load(threadId))?.turn;
    const flow = turn?.executionId === executionId ? await this.#flows.ofTurn(turn) : undefined;
    return flow && !isRebuildFailure(flow) ? flow.graph : this.#flows.own.graph;
  }

  /** Why nobody could add to the open graph `parallel` of the turn on `ctx`, or close it. */
  private openGraphProblem(ctx: Context, parallel: string): Error | undefined {
    if (this.cassetteManager) {
      return unreachableGraph(parallel, 'a cassette cannot replay what is added to it');
    }
    const threadId = this.heldThreadOf(ctx);
    const session = threadId === undefined ? undefined : this.#sessions.get(threadId);
    return openGraphsIn(session?.turnFlow?.graph).has(parallel)
      ? undefined
      : unreachableGraph(parallel, "it is not in the workflow of a thread's turn");
  }

  /** `decided`: what came of the decisions sent with the message. */
  private deliverInput(
    input: ExecuteInput,
    options?: ExecuteOptions,
    { executionId: decidedFor, isAgain: goesBehind }: TakenDecisions = {},
  ): Promise<void> {
    if (!this.#agentGraph) {
      return Promise.reject(
        new NoeticConfigError({
          code: 'NO_STEP_CONFIGURED',
          message: 'No agentGraph configured on this harness.',
          hint: 'Pass `agentGraph` in constructor options, or use run() directly.',
        }),
      );
    }
    const refusal = this.roots.refusalOf(this.#agentGraph);
    if (refusal) {
      return Promise.reject(refusal);
    }

    const threadId = options?.threadId ?? DEFAULT_THREAD_ID;
    const session = this.#getOrCreateSession(threadId);
    const asked = options?.deliveryMode ?? this.defaultDeliveryMode;
    // An interrupt would throw away the turn its own decision brings back. That turn
    // takes the message at its first boundary instead, once what was decided is done.
    const deliveryMode =
      asked === 'interrupt' && decidedFor !== undefined && !isTurnUnderWay(session)
        ? 'next-item'
        : asked;
    if (
      this.cassetteManager &&
      session.runner.getStatus().kind !== 'idle' &&
      (deliveryMode === 'between-rounds' ||
        deliveryMode === 'next-item' ||
        deliveryMode === 'interrupt')
    ) {
      return Promise.reject(
        replayDivergedError({
          threadId,
          reason: 'steer_unsupported',
        }),
      );
    }
    const id = options?.messageId ?? `msg-${crypto.randomUUID()}`;
    const sent = {
      id,
      input,
      options: options ?? {},
      enqueuedAt: Date.now(),
      decidedFor,
      goesBehind,
      sentAs: countSent(session, id),
    };
    const message = this.noteSent(session, sent, deliveryMode);

    const interrupt: QueuedMessage = {
      ...message,
      // Should its turn be opening when that fails, it goes on: sent once more, it is a copy.
      resent: message.resent?.catch(() => 'first'),
    };
    if (
      (!session.record || !isContextThread(threadId)) &&
      this.interruptInput(session, interrupt)
    ) {
      // Storage has said by then which turn it stops: it is for none that begins after `execute()`.
      const aimed = isInterrupt(message) ? message.stops : undefined;
      return Promise.all([
        message.resent,
        aimed,
      ]).then(
        () => undefined,
        (error: unknown) => {
          // Its sender is told, and has to send it again.
          withdrawInterrupt(session, message);
          session.sent.delete(message.sentAs ?? 0);
          throw error;
        },
      );
    }

    return this.deliver(session, message);
  }

  /**
   * Record what sending the message changes for others, ahead of all that is done with it here.
   * `resent` resolves as `ThreadRecord.sendAgain` does.
   */
  private noteSent(
    session: Session,
    sent: Omit<QueuedPlain, 'deliveryMode' | 'resent'>,
    deliveryMode: DeliveryMode,
  ): QueuedMessage {
    const { id, options } = sent;
    const isInterrupting = deliveryMode === 'interrupt';
    const isHere =
      hasInterrupt(session.runner, id) ||
      [
        ...session.arriving,
      ].some((message) => message.id === id && isInterrupt(message));
    const aim = isInterrupting && !isHere ? this.aim(session, id) : undefined;
    const resent = options.messageId === undefined ? undefined : session.record?.sendAgain(id);
    // Told as the message is delivered.
    resent?.catch(() => undefined);
    if (!isInterrupting) {
      return {
        ...sent,
        deliveryMode,
        resent,
      };
    }
    return {
      ...sent,
      deliveryMode,
      resent,
      stops: aim ?? this.aimAgain(session, id, resent),
    };
  }

  /**
   * What an `interrupt` that this harness has already is to stop as it comes again. A copy stops what
   * the first one was sent for, whatever the thread began since, and can take its place in the queue.
   * One sent after the thread gave it up is new. A message that runs here and was no `interrupt` is a
   * copy as one, and stops nothing.
   */
  private async aimAgain(
    session: Session,
    id: string,
    resent: QueuedMessage['resent'],
  ): Promise<SentAim> {
    const first = session.stops.get(id) ?? NO_AIM;
    const isNew = (await resent?.catch(() => undefined)) === 'first';
    return isNew ? this.aim(session, id) : first;
  }

  /**
   * Give up the turn that the thread has, for the `interrupt` with id `by`, and note which that is.
   * What storage did not take is ended when the turn is replaced.
   */
  private aim(session: Session, by: string): Promise<SentAim> {
    const aim = this.findAim(session, by);
    session.stops.set(by, aim);
    return aim;
  }

  private async findAim(session: Session, by: string): Promise<SentAim> {
    const { ids = [], kept, resumeId, executionId = resumeId } = session.runner.delivery ?? {};
    try {
      const mark = await this.giveUp(session, by);
      const aim = {
        executionId: mark?.executionId ?? executionId,
        isMarked: mark?.executionId !== undefined && mark.isMarked,
        // One that is on record is known by its execution: another can begin with its messages since.
        // What the thread keeps stays kept when the start of its turn ends here, for any host.
        messageIds: [
          ...(executionId === undefined && !kept ? ids : []),
          ...((!mark?.isMarked && mark?.messageIds) || []),
        ],
        isMissed: mark?.isMissed,
      };
      session.aims.set(by, aim);
      return aim;
    } catch {
      return UNKNOWN_AIM;
    }
  }

  /**
   * Record that an abort, or the `interrupt` with id `by`, gives up what `session` runs, or the
   * turn on record. What is ending already was given up, but for a start that only an `interrupt`
   * ends: its messages were to run with that. Resolves which turn on record.
   */
  private async giveUp(session: Session, by?: string): Promise<GivenUpMark | undefined> {
    const { record, runner, givenUp } = session;
    const sentSince = sentAfterWaiting(session);
    const { ids, isInterrupted, resumeId, executionId, decidedFor } = runner.delivery ?? {};
    if (executionId !== undefined || resumeId !== undefined) {
      return record?.giveUp({
        // A wake that waits can find another turn on record, which an `interrupt` replaces too.
        executionId: by === undefined ? (executionId ?? resumeId) : executionId,
        by,
        sentSince,
      });
    }
    const { signal } = runner;
    const isKept = signal?.reason === INTERRUPT_REASON && !givenUp.has(signal);
    if (runner.getStatus().kind === 'aborting' && (by !== undefined || !isKept)) {
      // What opened here ends already. The turn on record does not, unless an `interrupt` replaces it.
      return by === undefined
        ? undefined
        : record?.giveUp({
            by,
            sentSince,
          });
    }
    return record?.giveUp({
      opening: ids,
      isJoined: (turn) => isInterrupted === true && isToStop(session, turn, ids),
      decidedFor,
      by,
      sentSince,
    });
  }

  /**
   * Stop the running turn for an `interrupt`. Returns false when there is none to stop, or the
   * message came again: the runner has it as an interrupt, or a turn answered it, on this host or
   * another. A turn that runs here began on the record, which had that answer.
   */
  private interruptInput(session: Session, message: QueuedMessage): boolean {
    if (message.deliveryMode !== 'interrupt' || session.runner.getStatus().kind !== 'generating') {
      return false;
    }
    if (hasInterrupt(session.runner, message.id) || session.record?.stopsNothing(message.id)) {
      return false;
    }
    queueInterrupt(session, message);
    // Abort kicks the runner via queue subscription after the in-flight turn settles.
    void session.runner.abort(INTERRUPT_REASON, {
      interrupt: message.id,
    });
    return true;
  }

  /**
   * Hand a message to its thread. One at a time per thread: what to do with a
   * message is decided by looking at the thread and then acting, and two
   * deliveries doing that at once would each miss the other.
   */
  private deliver(session: Session, message: QueuedMessage): Promise<void> {
    session.arriving.add(message);
    const turn = (session.delivering ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.deliverOne(session, message))
      .catch((err: unknown) => {
        // Its sender is told, and has to send it again.
        session.sent.delete(message.sentAs ?? 0);
        throw err;
      })
      .finally(() => {
        session.arriving.delete(message);
      });
    session.delivering = turn.then(
      () => undefined,
      () => undefined,
    );
    // Not part of the delivery: waking can wait for a turn, and the next message must not.
    return turn.then(async (wakes) => {
      if (!wakes) {
        return;
      }
      const { threadId } = session.runner;
      const wake = (): Promise<void> =>
        this.wakeFor(
          {
            threadId,
          },
          [
            message,
          ],
        );
      await (message.decidedFor === undefined ? wake() : this.resumeQuietly(wake));
    });
  }

  /**
   * Whether `message` is an `interrupt` that stopped the turn of a message ahead of it, which can
   * have started since `execute()` looked. Queued as a plain message instead, it would let that
   * turn take a later steer, and end it when it parks.
   */
  private async interruptAhead(session: Session, message: QueuedMessage): Promise<boolean> {
    const { record, runner } = session;
    const isRecipient = record !== undefined && isContextThread(runner.threadId);
    if (isRecipient && !(await record.claimPlain())) {
      throw new NoeticConfigError({
        code: 'CONTEXT_INVOCATION_REQUIRED',
        message: 'Recipient input requires a durable invocation.',
        hint: 'Route input through contextInvocations() or a durable channel.',
      });
    }
    return this.stopsAhead(session, message);
  }

  /** The same, at once, for a message that its thread takes. */
  private stopsAhead(session: Session, message: QueuedMessage): boolean {
    const isRecipient = session.record !== undefined && isContextThread(session.runner.threadId);
    const canStopTurn = message.decidedFor === undefined && !this.cassetteManager;
    return (isRecipient || canStopTurn) && this.interruptInput(session, message);
  }

  /** Resolves true when the message was kept for a parked turn it wakes. */
  private async deliverOne(session: Session, delivered: QueuedMessage): Promise<boolean> {
    // While the record still says that it was given up, no turn would take it.
    const resent = await delivered.resent;
    tellGivenUp(session, delivered.id, resent);
    const message = (await hasMissed(delivered))
      ? asMissed(delivered)
      : withoutOvertakenMode(session, delivered);
    if (session.record && isSteer(message)) {
      session.steersSentHere.add(message.id);
    }
    if (await this.interruptAhead(session, message)) {
      return false;
    }
    // First: kept behind a parked turn, a message answered before would run again after it.
    if (await this.answerAgain(session, message)) {
      return false;
    }
    if (await this.deliverToParked(session, message)) {
      return isSteer(message);
    }
    if (await this.inHand(session, message)) {
      return false;
    }
    // The next turn can have started since: with an interrupt before this one, for example.
    if (this.stopsAhead(session, message)) {
      return false;
    }
    const { runner, record } = session;
    if (isSteer(message) && isForNextTurn(session, message, resent !== undefined)) {
      runner.enqueue({
        ...message,
        deliveryMode: 'next-turn',
      });
      return false;
    }
    const steersRunningTurn = runner.getStatus().kind === 'generating' && isSteer(message);
    const stored = steersRunningTurn && record ? this.keepSteer(session, message) : undefined;
    runner.enqueue(
      stored
        ? {
            ...message,
            stored,
            ...(isParking(runner.context) && {
              missedSteps: true,
            }),
          }
        : // Another can have gone ahead of it while the record was read.
          withoutOvertakenMode(session, message),
    );
    if (steersRunningTurn) {
      // A round waiting on a held call offers the steer to the layers at once.
      const running = runner.context;
      if (running) {
        heldCallsOf(this).notify(rootIdOf(running));
      }
      await stored;
    }
    return false;
  }

  /**
   * Put the steer on record, and resolve whether storage has it. When the running turn was given
   * up, on another host say, it takes no more with it: the message waits here for the next turn.
   */
  private async keepSteer(session: Session, message: QueuedMessage): Promise<boolean> {
    const { record, runner } = session;
    if (!record) {
      return false;
    }
    const kept = await record.keepSteer(message);
    if (kept.isGivenUp) {
      dropGivenUp(session, this.config.name, message);
      return false;
    }
    if (kept.mode === 'next-turn') {
      runner.queue.change(
        ({ id, stored }) => id === message.id && stored !== undefined,
        (queued) => asKept(queued, kept),
      );
    }
    return kept.isStored;
  }

  /** With a message owed and nothing under way, the record says first whether another harness ended it. */
  private async responseOf(session: Session): Promise<HarnessResponse> {
    const { runner } = session;
    if (runner.owed.size > 0 && runner.isIdle()) {
      await tellOwed(session).catch(() => undefined);
    }
    return runner.getAgentResponse();
  }

  /** The turn's response. `items` holds final items: standard ones and the graph's declared custom items. */
  getAgentResponse(
    scope?: SessionScope,
  ): Promise<HarnessResponse<Item | CustomItemOf<DeclaredItems<TItem>>>> {
    const threadId = scope?.threadId ?? DEFAULT_THREAD_ID;
    const session = this.#requireSession(scope);
    const pending = this.responseOf(session);
    if (!this.cassetteManager) {
      return frameworkCast(pending);
    }
    const manager = this.cassetteManager;
    return frameworkCast(
      pending.then(
        (res) => {
          manager.markStrictErrorObserved(threadId);
          return res;
        },
        (err) => {
          manager.markStrictErrorObserved(threadId);
          throw err;
        },
      ),
    );
  }

  /**
   * Item snapshots as they stream. A declared custom item streams like a model reply:
   * each event in progress (`isComplete: false`), then its final item, under one `id`.
   */
  getItemStream(
    scope?: SessionScope,
  ): AsyncIterable<StreamingItem | CustomStreamingItem<DeclaredItems<TItem>>> {
    const session = this.#requireSession(scope);
    return frameworkCast(buildItemStream(session.runner.broadcaster, this.itemSchemas));
  }

  /**
   * A thread's display output (spec 08 § Display output): the latest snapshot of
   * every item it streamed, unfinished ones included, read from storage. An
   * `interactive` harness records it; any harness over the same storage reads it.
   * For showing a thread again, never for resuming one.
   *
   * @throws OutputStoreError when storage fails, or holds something else under the key.
   * @public
   */
  getSessionOutput(scope?: SessionScope): Promise<OutputSnapshot[]> {
    return this.outputOf(scope?.threadId ?? DEFAULT_THREAD_ID).read();
  }

  /**
   * Save display snapshots for a thread, each replacing the stored one with its
   * id, and resolve the thread's whole display output. For a protocol adapter
   * that shows a thread in its own item shapes. Model history is untouched.
   *
   * @throws OutputStoreError when `items` are not snapshots (objects with a string
   *   `type`), or storage fails.
   * @public
   */
  saveSessionOutput(items: ReadonlyArray<unknown>, scope: SessionScope): Promise<OutputSnapshot[]> {
    return this.outputOf(scope.threadId ?? DEFAULT_THREAD_ID).write(items);
  }

  /**
   * The thread's one output store: every write for a thread goes through it, so
   * this harness's writes queue behind each other instead of racing.
   */
  private outputOf(threadId: string): OutputStore {
    const known = this.outputs.get(threadId);
    if (known) {
      return known;
    }
    const output = new OutputStore(this.outputStorage, threadId, this.itemSchemas);
    this.outputs.set(threadId, output);
    return output;
  }

  getTextStream(scope?: SessionScope): AsyncIterable<string> {
    const session = this.#requireSession(scope);
    return filterTextStream(session.runner.broadcaster);
  }

  getReasoningStream(scope?: SessionScope): AsyncIterable<string> {
    const session = this.#requireSession(scope);
    return filterReasoningStream(session.runner.broadcaster);
  }

  /** Every event raw, including each declared custom item's `custom_item_event`. */
  getFullStream(
    scope?: SessionScope,
  ): AsyncIterable<StreamEvent | CustomItemStreamEvent<DeclaredItems<TItem>>> {
    const session = this.#requireSession(scope);
    return session.runner.broadcaster;
  }

  /** Observe layer recall and request handoff for one thread. */
  getContextStream(scope?: SessionScope): AsyncIterable<ContextStreamEvent> {
    return this.layers.streams.stream(scope?.threadId ?? DEFAULT_THREAD_ID);
  }

  /** Read the latest observation or render a new, isolated preview. */
  async getCurrentContext(render?: true, scope?: SessionScope): Promise<ContextWindow | undefined> {
    const threadId = scope?.threadId ?? DEFAULT_THREAD_ID;
    if (!render) {
      return this.layers.streams.current(threadId);
    }
    const session = this.#sessions.get(threadId);
    const active =
      session?.runner.context ??
      [
        ...this.roots.live.values(),
      ].find(({ ctx }) => ctx.threadId === threadId)?.ctx;
    const record = session?.record ?? this.storedSessions.record(threadId);
    const ctx =
      active ??
      this.createContext({
        items: [
          ...((await record?.history()) ?? session?.accumulatedItems ?? []),
        ],
        threadId,
        _preview: true,
      });
    return this.layers.preview(ctx, active !== undefined);
  }

  /** @internal Start recording a model-bound context assembly. */
  _observeContext(ctx: Context, stepId: string): ContextObservation | undefined {
    const root = this.roots.live.get(rootIdOf(ctx))?.ctx ?? ctx;
    if (this.ownContextRoots.has(root) && root.threadId === ctx.threadId) {
      this.ownThreads.add(root.threadId);
    }
    return this.layers.streams.begin(ctx, stepId);
  }

  /**
   * Cancel the thread's turn, and settle once it has ended. Rejects when storage fails to end
   * it. The messages queued behind it run next, which this does not wait for. With `drainMs`
   * the turn drains first, and this resolves with the drain's report.
   *
   * Do not await it in the turn it stops (a tool, a step, a layer hook) or in `turnOptions`:
   * it waits for that turn. Call it there without awaiting it.
   * @public
   */
  async abort(scope?: SessionScope & CancelOptions): Promise<DrainReport | undefined> {
    const reason = reasonOfHost(scope?.reason);
    const threadId = scope?.threadId ?? DEFAULT_THREAD_ID;
    // A parked turn lives in storage, so a harness that never ran the thread can
    // still be the one asked to abort it.
    const session =
      this.#sessions.get(threadId) ??
      (this.storedSessions.store ? this.#getOrCreateSession(threadId) : undefined);
    if (!session) {
      return undefined;
    }
    const { runner } = session;
    const ctx = runner.context;
    const draining = ctx && this.drains.stop(ctx);
    if (draining) {
      return draining;
    }
    if (ctx && scope?.drainMs) {
      // The drained turn may end on its own; then the runner has moved on and
      // there is nothing left to abort. A detach during drain must not turn into
      // a permanent cancellation.
      return this.drains.run(ctx, scope.drainMs, async () => {
        if (runner.context === ctx && ctx.abortReason !== TURN_CUT_ABORT) {
          await this.abortTurn(session, reason);
        }
      });
    }
    await this.abortTurn(session, reason);
    return undefined;
  }

  /** Stop the turn that runs or starts here, or end the one at rest. Messages queued behind it go on. */
  private async abortTurn(session: Session, reason: string | undefined): Promise<void> {
    const { runner, givenUp } = session;
    const { signal, delivery, context, sent } = runner;
    session.owedAtAbort = new Set(runner.owed.keys());
    const mark = this.giveUp(session);
    // Told below, unless the turn's start failed first.
    mark.catch(() => undefined);
    let isGone = false;
    try {
      if (!signal || !delivery) {
        isGone = await this.endAborted(session, await mark, {
          sent,
        });
        return;
      }
      // An entry of its own for each call (`hasGivenUp`).
      const turn: GivenUpTurn = {
        ...(givenUp.get(signal) ?? {
          ...delivery,
          sent,
          mark,
          resumeId: context?.id ?? delivery.executionId ?? delivery.resumeId,
        }),
      };
      givenUp.set(signal, turn);
      void mark.then(
        (given) => {
          turn.isStored = given?.isMarked === true && given.executionId !== undefined;
        },
        () => undefined,
      );
      // The queue waits for `end`, so nothing in it may wait for the queue.
      await runner.abort(reason, {
        end: async (hasFailed) => {
          turn.isOver = true;
          givenUp.set(signal, turn);
          takeCopies(
            session,
            {
              executionId: turn.resumeId,
              messageIds: [
                ...turn.ids,
              ],
            },
            turn.sent,
          );
          runAgainSinceInterrupt(session);
          if (hasFailed) {
            return;
          }
          const given = await mark;
          isGone = await this.endAborted(
            session,
            given && {
              ...given,
              executionId: given.executionId ?? turn.resumeId,
            },
            turn,
          );
          givenUp.delete(signal);
        },
      });
    } finally {
      if (isGone) {
        await this.goOnAfterAbort(session);
      }
    }
  }

  /** What was kept behind a dropped turn runs once nothing else does, which the caller does not wait for. */
  private async goOnAfterAbort({ runner }: Session): Promise<void> {
    const goOn = (): Promise<void> => this.goOnAfterPark(runner.threadId);
    if (runner.isIdle()) {
      await goOn();
      return;
    }
    this.inBackground(runner.whenIdle().then(goOn));
  }

  /**
   * End on record the turn that an abort stopped: `aborted`, or whichever is there when
   * nothing ran or was starting. A wake time listener may wait for the queue, so none is
   * told here. Resolves whether no turn is left on record, so that what the thread kept can run:
   * a parked or stuck one is dropped here, by an abort that failed before this one, or by an `interrupt`
   * that was stopped as it opened.
   */
  private async endAborted(
    session: Session,
    mark: GivenUpMark | undefined,
    aborted: GivenUpTurn | Pick<GivenUpTurn, 'sent'>,
  ): Promise<boolean> {
    const { record, runner } = session;
    // A startup abort may have raced a queued replacement, or its own message sent again. Only
    // stop the turn that was given up.
    const turn = await record?.turn();
    if (!turn || turn.executionId !== mark?.executionId) {
      const isGone = record !== undefined && !turn;
      if (isGone) {
        // It can have had a steer of an earlier run, of which only the record tells.
        await tellEnded(session);
      }
      return isGone;
    }
    if ('ids' in aborted) {
      if (!isTurnOf(aborted, turn)) {
        return false;
      }
      aborted.resumeId = turn.executionId;
    }
    takeCopies(session, turn, aborted.sent);
    // When another host was first to go on with it, it is stopped as any turn that runs there.
    if (isResting(turn) && (await this.dropPark(runner.threadId, turn))) {
      return true;
    }
    if (isSentAgain(turn)) {
      return false;
    }
    await this.abortStored(runner.threadId, turn, mark.isMarked);
    // One that was cut here has followers, who are told by the record.
    await tellEnded(session);
    return false;
  }

  /**
   * Cancel a turn an earlier host left cut off. The next wake or delivery ends it; the
   * agents it left running are stopped now, unless a host may still be running it.
   */
  private async abortStored(
    threadId: string,
    { executionId, invocationId }: StoredTurnRecord,
    isMarked: boolean,
  ): Promise<void> {
    const { storedSessions } = this;
    const isInvocation = invocationId !== undefined;
    const isGuarded = storedSessions.leaseOptions?.storage.swapGuarded !== undefined;
    if (isGuarded) {
      await storedSessions.cancelSpawn(threadId, executionId);
    } else {
      storedSessions.cuts?.forget(threadId);
    }
    const isOurs = () => storedSessions.isOurs(threadId);
    const isCancelled = await storedSessions.wasCancelled(threadId, executionId);
    if (isCancelled || !isGuarded) {
      await this.#sessions
        .get(threadId)
        ?.record?.giveUpStored(executionId, isMarked)
        .catch(async (error: unknown) => {
          // Where the cancellation landed, that is what keeps a wake from running the turn. A host
          // that still runs it goes by the record.
          if (!isCancelled || !(await isOurs())) {
            throw error;
          }
        });
    }
    if (isCancelled) {
      await this.stored.stopLeftAgents(executionId, isOurs);
    }
    if (isInvocation) {
      // The host that ran it withdraws it as it ends, but that write can fail.
      await storedSessions.dropAborted(threadId, executionId);
    }
  }

  private async finishCancelledPark(ctx: Context): Promise<void> {
    const turn = await this.#sessions.get(ctx.threadId)?.record?.turn();
    const isDropped =
      turn?.executionId === ctx.id && turn.parked && (await this.dropPark(ctx.threadId, turn));
    if (isDropped) {
      await this.goOnAfterPark(ctx.threadId);
    }
  }

  /** Resolves false when another host has gone on with the turn, which nothing was done to then. */
  private async dropPark(
    threadId: string,
    { executionId, messageIds, takenSteers = [], parked }: StoredTurnRecord,
  ): Promise<boolean> {
    const isDropped = await this.storedSessions
      .dropParked(threadId, executionId)
      .catch(async (error: unknown) => {
        // Storage may have taken the change before its reply was lost.
        const turn = await this.storedSessions.record(threadId)?.turn();
        if (turn?.executionId === executionId) {
          throw error;
        }
        return true;
      });
    if (!isDropped) {
      return false;
    }
    if (!parked) {
      // Whoever followed a stuck turn was told as it got stuck.
      return true;
    }
    this.storedSessions.parkWatchers?.stop(threadId, executionId);
    const session = this.#sessions.get(threadId);
    if (session) {
      // This host tells of them also when the turn parked on another.
      session.runner.owe([
        ...messageIds,
        ...takenSteers,
      ]);
      await tellEnded(session);
    }
    return true;
  }

  /** Run what was kept behind a parked turn that was dropped, and say when to wake next. */
  private async goOnAfterPark(threadId: string): Promise<void> {
    const session = this.#sessions.get(threadId);
    if (session) {
      await wakeKept(session);
    }
    await this.announceWakeTimeQuietly();
  }

  getStatus(scope: ExecutionScope): ExecutionStatus;
  getStatus(scope?: SessionScope): HarnessStatus;
  getStatus(scope?: SessionScope | ExecutionScope): HarnessStatus | ExecutionStatus {
    if (scope && 'executionId' in scope) {
      return this.executionStatus(scope.executionId);
    }
    const threadId = scope?.threadId ?? DEFAULT_THREAD_ID;
    const session = this.#sessions.get(threadId);
    if (!session) {
      return {
        kind: 'idle',
      };
    }
    const status = session.runner.getStatus();
    const ctx = session.runner.context;
    const drain = ctx && this.drains.covering(ctx);
    if (status.kind !== 'generating' || !drain) {
      return status;
    }
    return {
      kind: 'draining',
      turnId: status.turnId,
      deadline: drain.deadline,
    };
  }

  /**
   * A `run()` execution's state, read from its live root context. Only a root
   * context's outermost run registers, so a context nothing runs on reads idle.
   */
  private executionStatus(executionId: string): ExecutionStatus {
    const live = this.roots.live.get(executionId);
    if (!live) {
      return {
        kind: 'idle',
      };
    }
    if (live.ctx.aborted) {
      return {
        kind: 'aborting',
      };
    }
    const drain = this.drains.covering(live.ctx);
    if (drain) {
      return {
        kind: 'draining',
        deadline: drain.deadline,
      };
    }
    return {
      kind: 'generating',
      startedAt: live.startedAt,
    };
  }

  getQueueSize(scope?: SessionScope): number {
    const threadId = scope?.threadId ?? DEFAULT_THREAD_ID;
    const session = this.#sessions.get(threadId);
    return session ? session.runner.queue.size : 0;
  }

  getUsage(scope?: SessionScope): SessionUsage {
    const threadId = scope?.threadId ?? DEFAULT_THREAD_ID;
    const usage = this.#sessions.get(threadId)?.runner.getUsage() ?? {
      inputTokens: 0,
      outputTokens: 0,
    };
    const heldCost = this.spend?.heldFor(threadId) ?? 0;
    return heldCost > 0
      ? {
          ...usage,
          heldCost,
        }
      : usage;
  }

  seedSessionHistory(threadId: string, items: ReadonlyArray<Item>): void {
    const session = this.#getOrCreateSession(threadId);
    if (session.record) {
      // Queued ahead of any turn on this thread, so the next turn reads it back.
      void session.record.seed(items);
      return;
    }
    session.accumulatedItems = [
      ...items,
    ];
    session.responseItems = undefined;
  }

  #getOrCreateSession(threadId: string): Session {
    const existing = this.#sessions.get(threadId);
    if (existing) {
      return existing;
    }
    const record = this.storedSessions.record(threadId);
    const session = createSession(
      {
        agentName: this.config.name,
        graph: this.#agentGraph,
        flows: this.#flows,
        connections: this.#connections,
        createContext: (opts) => this.createContext(opts),
        turnSchemas: (graph, layers, extra) =>
          buildItemSchemaRegistry({
            base: this.itemSchemas,
            graph,
            layers: [
              ...(layers ?? this._contextLayers ?? []),
              ...extra,
            ],
          }),
        start: () => this.start(),
        run: (graph, ctx) => this.roots.runTurn(graph, ctx),
        setTurnTools: (ctx, tools) => this.roots.tools.setForTurn(ctx, tools),
        leaseOptions: this.storedSessions.leaseOptions,
        parkGraceMs: this.storedSessions.parkGraceMs,
        parkWatchers: this.storedSessions.parkWatchers,
        cuts: this.storedSessions.cuts,
        cutOfContext: this.cutOfContext,
        holds: heldCallsOf(this),
        announceWakeTime: () => this.announceWakeTime(),
        announceWakeTimeQuietly: () => this.announceWakeTimeQuietly(),
        disposeNamespaces: (ctx) => this.layers.namespaces.dispose(ctx),
        wakeIfAnswered: (id, executionId) => this.wakeIfAnswered(id, executionId),
        wakeFor: (id, messages) =>
          this.wakeFor(
            {
              threadId: id,
            },
            messages,
          ),
        storedTurnOptions: (id, turn) =>
          this.#storedTurnOptions(
            id,
            turn,
            turn.parked ? undefined : this.storedSessions.cuts?.markOf(id, turn),
          ),
        inBackground: (work) => this.inBackground(work),
        now: () => this.now(),
        isClosing: () => isHarnessClosing(this),
        followElsewhere: (waiting) => this.followElsewhere(waiting),
        cassette: this.cassetteManager,
      },
      threadId,
      record,
    );
    if (this.interactive) {
      const output = this.outputOf(threadId);
      this.stopRecording.set(
        threadId,
        session.runner.broadcaster.observe((event) => output.record(event)),
      );
    }
    this.#sessions.set(threadId, session);
    if (record) {
      record
        .usage()
        .then((usage) => session.runner.seedUsage(usage))
        .catch(() => undefined);
    }
    return session;
  }

  /**
   * Resume turns that are parked or were cut off (spec 23 § Parked turns).
   *
   * With no `threadId`, every stored thread is looked at: a parked turn is resumed
   * once its wake time has come, and a cut-off turn at once. With a `threadId`, that
   * thread's turn is resumed whether or not it is due — the call a host makes when
   * it knows the event a parked turn waits for has arrived. A turn another harness
   * holds, or one already running here, is left alone.
   *
   * `executionId` narrows the wake to one run: the thread's turn in flight, or the
   * invocation it runs next. A caller that may be late names the run it means, so it
   * never starts the one after it.
   *
   * A turn that was cut (spec 23 § Cut turns) is due once its back-off is over.
   *
   * A resumed turn replays what it finished and goes on. `options` are the
   * `execute()` options it runs with; a stored turn keeps none of its own, so
   * without them the harness asks `AgentHarnessOpts.turnOptions`. The options of a
   * decision about it, taken by this harness, go before both until the turn next comes to rest
   * (spec 23 § Which options a turn runs with).
   *
   * Resolves the ids of the threads it resumed. Durable sessions only.
   * @public
   */
  async wake(scope?: {
    threadId?: string;
    executionId?: string;
    options?: ExecuteOptions;
  }): Promise<string[]> {
    await this.#connections.triggers.recover();
    const woken = await this.storedSessions.wake(scope, this.#wakeThreads());
    const ids = scope?.threadId
      ? [
          scope.threadId,
        ]
      : [
          ...this.#sessions.keys(),
        ];
    for (const id of ids) {
      const session = this.#sessions.get(id);
      // Should storage fail here, the next wake looks again.
      await (session && lookElsewhere(session).catch(() => undefined));
    }
    return woken;
  }

  /** With auto-wake on, look now and then what another harness did with what was sent to `session`. */
  private followElsewhere(session: Session): void {
    const { parkWatchers } = this.storedSessions;
    const { threadId } = session.runner;
    if (parkWatchers) {
      followElsewhere(
        session,
        parkWatchers.taskPollMs,
        () => !isHarnessClosing(this) && this.#sessions.get(threadId) === session,
      );
    }
  }

  /** Wake the thread's turn for `causes`, with the options that turn is to run with. */
  private async wakeFor(
    scope: {
      threadId: string;
      executionId?: string;
    },
    causes: ReadonlyArray<TurnCause>,
  ): Promise<void> {
    await this.#connections.triggers.recover();
    await this.storedSessions.wake(scope, {
      ...this.#wakeThreads(),
      options: (threadId, turn, cut) =>
        optionsToQueue({
          session: this.#sessions.get(threadId),
          turn,
          causes,
          ask: () => this.#storedTurnOptions(threadId, turn, cut),
        }),
    });
  }

  #wakeThreads(): Parameters<SessionStoreOps['wake']>[1] {
    return {
      forgetting: (threadId) => this.forgetting.has(threadId),
      current: (threadId) => this.#sessions.get(threadId),
      open: (threadId) => this.#getOrCreateSession(threadId),
      options: async (threadId, turn, cut) => ({
        options: await this.#storedTurnOptions(threadId, turn, cut),
      }),
    };
  }

  /**
   * What the thread's stored record holds (spec 23a § Sessions): whether it has
   * history and the turn it has in flight, cut off or parked. Undefined when the
   * thread has no record, or the harness keeps none. A host that keeps its own
   * copy of the conversation seeds history only when none is stored. Of a turn that
   * runs a graph with `onFailure: 'hold'`, also how each of its paths stands. Of the
   * messages it knows besides those of that turn, how each stands, with the answer it got.
   * @public
   */
  async getStoredThread(threadId: string): Promise<StoredThread | undefined> {
    await this.forgetting.get(threadId);
    // Through the session's own record, when there is one: a seed it queued lands first.
    const record = await (
      this.#sessions.get(threadId)?.record ?? this.storedSessions.record(threadId)
    )?.stored();
    if (!record) {
      return undefined;
    }
    const turn = record.turn;
    const cut = turn && !turn.parked ? this.storedSessions.cuts?.markOf(threadId, turn) : undefined;
    const paths =
      turn && !isAborted(turn) ? await heldCallsOf(this).describePaths(turn.executionId) : [];
    const messages = storedMessagesOf(record);
    return {
      threadId,
      hasHistory: record.items.length > 0,
      ...(turn
        ? {
            turn: await this.storedSessions.storedTurn(threadId, turn, cut),
          }
        : {}),
      ...(paths.length > 0
        ? {
            paths,
          }
        : {}),
      ...(messages.length > 0
        ? {
            messages,
          }
        : {}),
    };
  }

  /** The options a stored turn is woken with when the wake names none: `turnOptions`, or none. */
  async #storedTurnOptions(
    threadId: string,
    turn: StoredTurnRecord,
    cut: StoredTurn['cut'],
  ): Promise<ExecuteOptions> {
    if (!this.#turnOptionsFor) {
      return {};
    }
    const optionsFor = this.#turnOptionsFor;
    return await optionsFor(await this.storedSessions.storedTurn(threadId, turn, cut));
  }

  /**
   * The earliest time the harness has something to do, in epoch ms: a parked turn
   * that needs waking, or the next event of a scheduled source a trigger listens
   * to (`cron()`). Undefined when there is neither. A host with no process of its
   * own between events (a serverless worker) schedules its next `start()` and
   * `wake()` from this.
   * @public
   */
  async getNextWakeTime(): Promise<number | undefined> {
    let earliest = await this.#connections.triggers.nextDue();
    if (!this.storedSessions.store) {
      return earliest;
    }
    const now = this.now();
    for (const threadId of await this.storedSessions.store.threads()) {
      const due = await this.turnDueAt(threadId, now);
      if (due !== undefined) {
        earliest = earliest === undefined ? due : Math.min(earliest, due);
      }
    }
    return earliest;
  }

  /**
   * When a routine `wake()` would have something to do for the thread's turn: a
   * parked turn at its deadline, a turn cut off by a crash at once. Never before
   * another harness's lease on it runs out, since a wake before then does nothing.
   * Undefined for a turn that waits on something other than time, and one that is
   * stuck or stopped. A turn this harness is running is due one lease period from
   * now: the time to come back if the process running it is gone.
   */
  private async turnDueAt(threadId: string, now: number): Promise<number | undefined> {
    const row = await this.storedSessions.store?.load(threadId);
    const turn = row?.turn;
    if (!turn) {
      return this.nextDueAt(threadId, row, now);
    }
    const runner = this.#sessions.get(threadId)?.runner;
    if (isAbortedInvocation(turn) && runner?.isIdle() !== false) {
      return this.wakeAfterLease(threadId, now);
    }
    if (!this.#flows.ownsTurn(turn)) {
      return (turn.invocationId !== undefined || turn.parked) &&
        (await this.storedSessions.wasCancelled(threadId, turn.executionId))
        ? this.wakeAfterLease(threadId, now)
        : undefined;
    }
    if (turn.stuck) {
      return undefined;
    }
    if (isTurnStopped(turn)) {
      return this.behindStoppedDueAt(threadId, row, now);
    }
    if (turn.parked) {
      return this.parkDueAt(threadId, turn, now);
    }
    // A turn with no park on record is cut off, unless it is simply running here.
    // (One that is parked, or cut, may still be closing out in this process: it counts.)
    const closingCut = runner?.context !== undefined && this.cutOfContext.has(runner.context);
    if (runner && runner.getStatus().kind !== 'idle' && !closingCut) {
      // Running here. Should this process die, the turn is cut off, and it can be
      // picked up once the lease it held has run out: that is when to look again.
      // The turn ending, or parking, replaces this time with the real one.
      return this.storedSessions.leaseOptions
        ? now + this.storedSessions.leaseOptions.ttlMs + LEASE_WAIT_MARGIN_MS
        : undefined;
    }
    const cuts = this.storedSessions.cuts;
    const cut = cuts?.markOf(threadId, turn);
    const due = cut && cuts ? cuts.dueAt(cut) : now;
    return this.wakeAfterLease(threadId, due);
  }

  /** When a thread with no turn has something to start. */
  private nextDueAt(
    threadId: string,
    row: Parameters<typeof queuedInvocation>[0],
    now: number,
  ): Promise<number> | undefined {
    if (queuedInvocation(row, this.version)) {
      return this.wakeAfterLease(threadId, now);
    }
    return row?.steers?.length ? this.keptDueAt(threadId, now) : undefined;
  }

  private async parkDueAt(
    threadId: string,
    turn: StoredTurnRecord,
    now: number,
  ): Promise<number | undefined> {
    if (await this.storedSessions.isGivenUp(threadId, turn)) {
      return now;
    }
    if (await this.storedSessions.isAnswered(turn)) {
      return this.wakeAfterLease(threadId, now);
    }
    const until = turn.parked?.until;
    return until === undefined ? undefined : this.wakeAfterLease(threadId, until);
  }

  private keptDueAt(threadId: string, now: number): Promise<number> | undefined {
    if (this.storedSessions.leaseOptions) {
      return this.wakeAfterLease(threadId, now);
    }
  }

  /** When what is kept behind the stopped turn on `row` is to be started, if a wake does that. */
  private async behindStoppedDueAt(
    threadId: string,
    row: Parameters<typeof queuedInvocation>[0],
    now: number,
  ): Promise<number | undefined> {
    if (!row?.turn || !row.steers?.length) {
      return undefined;
    }
    return this.storedSessions.isInTheWay(row, row.turn)
      ? this.keptDueAt(threadId, now)
      : this.cancelledKeptDue(threadId, row.turn.executionId, now);
  }

  private async cancelledKeptDue(
    threadId: string,
    executionId: string,
    now: number,
  ): Promise<number | undefined> {
    return (await this.storedSessions.wasCancelled(threadId, executionId))
      ? this.keptDueAt(threadId, now)
      : undefined;
  }

  private async wakeAfterLease(threadId: string, at: number): Promise<number> {
    const lease = this.storedSessions.leaseOptions;
    const heldUntil = lease ? await heldElsewhereUntil(lease, threadId) : undefined;
    return Math.max(at, heldUntil ?? at);
  }

  /**
   * Stop one nested agent (spec 08 § Nested agents): the agent of a turn
   * running in this process whose `agent_started` said it is `cancellable`,
   * by its scope id. The turn that runs it goes on; the agent reports how it
   * ended with its `agent_status`. False when no running turn here has a
   * nested agent by that id that can be stopped, or it already stopped
   * (its last `agent_status` was `idle`).
   * @public
   */
  async stopAgent(scopeId: string): Promise<boolean> {
    return await stopNestedAgent(this, scopeId);
  }

  /**
   * The tool calls a thread's turn holds for a person (spec 08 § Held tool calls):
   * calls waiting for approval, and calls whose tool left its result open; and, with
   * `reason: 'path'`, the failed paths of its open graphs (spec 03 § Open Graphs). Each
   * carries what a decision needs to answer it.
   * @public
   */
  async pending(scope?: SessionScope | ExecutionScope): Promise<HeldCall[]> {
    const executionId = await this.heldExecutionId(scope);
    if (executionId === undefined) {
      return [];
    }
    if (scope && 'executionId' in scope) {
      const calls = await heldCallsOf(this).unanswered(executionId);
      const [first] = calls;
      return first && (await this.isAbortedRunOf(executionId, first.callId)) ? [] : calls;
    }
    return (await this.isAbortedOnRecord(scope?.threadId ?? DEFAULT_THREAD_ID, executionId))
      ? []
      : heldCallsOf(this).unanswered(executionId);
  }

  /**
   * Answer a held tool call: a decision for one that waits for approval, an output
   * for one that waits for its result. The turn then goes on — at once when it is
   * running here, and by being woken when it is parked.
   *
   * `scope` names the thread, or with `{ executionId }` an execution a host runs
   * itself through `harness.run()`.
   *
   * The first answer wins. The same answer again is a no-op, so a host may retry.
   * Pass the `argsHash` the call was shown with to make sure the answer is for it.
   *
   * @throws NoeticError `hold_refused` when the thread holds no such call,
   *   `argsHash` names different arguments, the answer is the wrong kind for the
   *   hold, or the call was already answered differently.
   * @internal Hosts answer through `execute()` with a `DecisionItem`, which
   *   carries an `executionId` for a call held by a run the host started itself.
   *   This is what that calls.
   */
  async resolveHeld(
    scope: SessionScope | ExecutionScope | undefined,
    answer: HeldResolution & {
      readonly callId: string;
      readonly questionId?: string;
      readonly argsHash?: string;
    },
    options?: ExecuteOptions,
  ): Promise<void> {
    const turn = await this.recordAnswer(scope, answer, options);
    await turn?.resume?.();
  }

  /**
   * Store the answer to a held call. Resolves the thread's turn it was for. Its resume
   * can wait for a turn, so it is not to be called while others wait for the caller.
   */
  private async recordAnswer(
    asked: SessionScope | ExecutionScope | undefined,
    answer: HeldResolution & {
      readonly callId: string;
      readonly questionId?: string;
      readonly argsHash?: string;
    },
    options: ExecuteOptions | undefined,
  ): Promise<DecidedTurn | undefined> {
    const scope = await this.turnScopeOf(asked, answer.callId);
    const executionId = await this.heldExecutionId(scope);
    if (executionId === undefined) {
      throw new NoeticErrorImpl({
        kind: 'hold_refused',
        callId: answer.callId,
        reason:
          options && 'executionId' in options
            ? 'an executionId belongs on the decision, not in the options'
            : 'the thread has no turn holding a call',
      });
    }
    const { callId, questionId, argsHash, ...resolution } = answer;
    const decide = (): Promise<AcceptedDecision | undefined> =>
      heldCallsOf(this).resolve(executionId, {
        callId,
        questionId,
        argsHash,
        resolution,
      });
    // A turn running here was told; a parked one has to be resumed. An execution
    // the host runs itself is the host's to resume.
    if (scope && 'executionId' in scope) {
      await decide();
      return undefined;
    }
    const threadId = scope?.threadId ?? DEFAULT_THREAD_ID;
    const { decision, isDue } = await this.accept(threadId, options, {
      executionId,
      decide,
      refusal: () =>
        new NoeticErrorImpl({
          kind: 'hold_refused',
          callId,
          reason: TURN_GONE,
        }),
    });
    // Sent again once the turn has come to rest after it, it is no reason to resume the turn.
    const isOver = !isDue && decision && (await this.isSpent(threadId, executionId, decision));
    // A message that came with it goes to the thread it was sent to, and that can be another.
    const isOfCaller = threadId === (options?.threadId ?? DEFAULT_THREAD_ID);
    return {
      ...(isOfCaller && {
        executionId,
      }),
      ...(!isOver && {
        resume: () => this.resumeDecided(threadId, executionId, isDue),
      }),
    };
  }

  /**
   * An execution that is a thread's turn is answered as that turn, whichever of the two names
   * it. Any other is a run that the host started, and the host's to go on with.
   */
  private async turnScopeOf(
    scope: SessionScope | ExecutionScope | undefined,
    callId: string,
  ): Promise<SessionScope | ExecutionScope | undefined> {
    if (!scope || !('executionId' in scope)) {
      return scope;
    }
    const { executionId } = scope;
    const threadId = await this.threadHolding(executionId, callId);
    return threadId !== undefined && (await this.turnExecutionId(threadId)) === executionId
      ? {
          threadId,
        }
      : scope;
  }

  /**
   * Store a decision about the thread's turn, and keep the options that came with it. `isDue`:
   * see `markAnswered`. Rejects with `refusal` when the turn was replaced or dropped meanwhile:
   * nothing is to act on the decision then.
   */
  private async accept(
    threadId: string,
    options: ExecuteOptions | undefined,
    {
      executionId,
      decide,
      refusal,
    }: {
      executionId: string;
      decide(): Promise<AcceptedDecision | undefined>;
      refusal(): Error;
    },
  ): Promise<{
    /** Unset when there is nothing for the turn to do, or no telling what it was. */
    decision: AcceptedDecision | undefined;
    isDue: boolean;
  }> {
    const accepting = decide().then(async (decision) => {
      const isDue = await this.markAnswered(threadId, executionId, decision);
      if (isDue === undefined) {
        throw refusal();
      }
      return {
        decision,
        isDue,
      };
    });
    this.keepDecision(
      threadId,
      options,
      accepting.then(({ decision }) => decision?.of),
    );
    return accepting;
  }

  /**
   * Keep the options of a decision that is being stored. From before it is: a turn that opens
   * meanwhile can go by what was decided, so it waits until `of` says what the decision's name is.
   */
  private keepDecision(
    threadId: string,
    options: ExecuteOptions | undefined,
    of: Promise<string | undefined>,
  ): void {
    const named = of.catch(() => undefined);
    if (options && saysAnything(options)) {
      keepDecision(this.#getOrCreateSession(threadId), {
        options,
        of: named,
      });
    }
  }

  private async resumeDecided(
    threadId: string,
    executionId: string,
    isDue: boolean,
  ): Promise<void> {
    if (isDue) {
      await this.announceWakeTimeQuietly();
    }
    await this.wakeAnswered(threadId, executionId);
  }

  /**
   * Store that a turn at rest has an answer to act on. The answer is accepted by then, so
   * it must bring the turn back even if this process is gone before the wake. Resolves true
   * when it did: the turn is due now, which the caller announces. A turn that is running
   * here hears of the answer instead. `decision` goes on the turn's record either way. Resolves
   * undefined when the turn is off the record, and no answer of it is there.
   */
  private async markAnswered(
    threadId: string,
    executionId: string,
    decision?: AcceptedDecision,
  ): Promise<boolean | undefined> {
    const session = this.#sessions.get(threadId);
    const running = session?.runner.context;
    const isDue =
      !(running && !running.aborted) && (await heldCallsOf(this).hasAnswer(executionId));
    if (!isDue && !decision) {
      return false;
    }
    const record = session?.record ?? this.storedSessions.record(threadId);
    const isThere = await record?.readyAfterAnswer(executionId, {
      decision,
      isDue,
    });
    return isThere === false ? undefined : isDue && record !== undefined;
  }

  /**
   * An `onHeld` handler's answer: for the execution that held the call, never for a
   * later turn on the same thread. Wakes the thread's turn when it is that execution.
   * @internal
   */
  async answerHeld(answer: HeldAnswerRequest): Promise<void> {
    if (
      answer.threadId !== undefined &&
      !answer.durableWake &&
      (await this.isAbortedOnRecord(answer.threadId, answer.executionId))
    ) {
      throw abortedHold(answer.callId);
    }
    const decision = await heldCallsOf(this).resolve(answer.executionId, {
      callId: answer.callId,
      questionId: answer.questionId,
      argsHash: answer.argsHash,
      resolution: answer.resolution,
      private: answer.durableWake === true,
    });
    if (answer.threadId === undefined) {
      return;
    }
    if ((await this.turnExecutionId(answer.threadId)) !== answer.executionId) {
      return;
    }
    if (answer.durableWake) {
      const record =
        this.#sessions.get(answer.threadId)?.record ?? this.storedSessions.record(answer.threadId);
      if (!record) {
        throw new NoeticErrorImpl({
          kind: 'hold_refused',
          callId: answer.callId,
          reason: 'durable reply delivery needs a stored caller turn',
        });
      }
      await record.readyAfterAnswer(answer.executionId, {
        decision,
      });
    } else if (await this.markAnswered(answer.threadId, answer.executionId, decision)) {
      await this.announceWakeTimeQuietly();
    }
    await this.wakeAnswered(answer.threadId, answer.executionId);
  }

  /**
   * A thread's turn was answered: resume it if parked, now or once it comes to rest.
   * Only the run that was answered: the thread may have gone on to another meanwhile.
   */
  private async wakeAnswered(threadId: string, executionId: string): Promise<void> {
    const runner = this.#sessions.get(threadId)?.runner;
    const isStarting = runner?.context === undefined && runner?.getStatus().kind === 'generating';
    const wake = (): Promise<void> =>
      this.wakeFor(
        {
          threadId,
          executionId,
        },
        [],
      );
    if (runner?.context === undefined && !isStarting) {
      await wake();
      return;
    }
    // The turn is running here and was told, or is starting and reads the answer. But it
    // may have been parking as the answer landed, too late to hear it: once it has come
    // to rest, look again.
    const before = abortsOf(this.#sessions.get(threadId));
    this.inBackground(
      runner.whenIdle().then(async () => {
        const turn = (await this.storedSessions.store?.load(threadId))?.turn;
        if (hasGivenUp(this.#sessions.get(threadId), turn, before)) {
          return;
        }
        const isDue =
          turn?.answerReady || (turn?.parked && (await heldCallsOf(this).hasAnswer(executionId)));
        if (isDue) {
          await wake();
        }
      }),
    );
  }

  //#region Versions and the trail

  /**
   * The turns that stopped rather than redo a step that had a lasting effect under
   * another flow version (spec 23 § Versions). Each waits for a `DecisionItem`
   * with `continue`, `restart` or `abandon`, passed to `execute()` on its thread.
   * @public
   */
  async listStuckRuns(): Promise<StuckTurn[]> {
    if (!this.storedSessions.store) {
      return [];
    }
    const found: StuckTurn[] = [];
    for (const threadId of await this.storedSessions.store.threads()) {
      const turn = (await this.storedSessions.store.load(threadId))?.turn;
      if (!turn?.stuck) {
        continue;
      }
      found.push({
        threadId,
        executionId: turn.executionId,
        ...turn.stuck,
        ...(turn.rebuild
          ? {
              rebuild: turn.rebuild,
            }
          : {}),
      });
    }
    return found;
  }

  /**
   * Settle a stuck turn (spec 23 § Versions). Resolves what resumes the turn, if it goes on.
   *
   * - `continue`: accept the difference. The turn resumes on this harness's
   *   version, and the step that no longer matches runs again.
   * - `restart`: forget what the turn recorded and run it from the top on this
   *   harness's version. Every step runs again, effects included. The run that takes
   *   the turn up forgets it, so a decision that comes second changes nothing.
   * - `abandon`: drop the turn. Its trail is kept.
   */
  private async settleStuckTurn(
    threadId: string,
    decision: Extract<
      ReadDecision,
      {
        settle: unknown;
      }
    >['settle'],
    options?: ExecuteOptions,
  ): Promise<DecidedTurn> {
    const record = this.storedSessions.record(threadId);
    if (!record) {
      throw new NoeticErrorImpl({
        kind: 'decision_refused',
        threadId,
        action: decision.action,
        reason: 'the thread has no stuck turn',
      });
    }
    const settling = record.settle(decision);
    if (decision.action !== 'abandon') {
      this.keepDecision(
        threadId,
        options,
        settling.then(({ of }) => of),
      );
    }
    const { dropped, executionId, isDue, isAgain } = await settling;
    if (dropped !== undefined) {
      await this.stored.drop(dropped, () => this.storedSessions.isOurs(threadId));
      await this.runKept(threadId, options);
    }
    return {
      executionId,
      isAgain,
      ...(isDue &&
        executionId !== undefined && {
          resume: () => this.wakeAnswered(threadId, executionId),
        }),
    };
  }

  /** Queue what was kept behind a turn that is gone, ahead of any message sent from here on. */
  private async runKept(threadId: string, options: ExecuteOptions | undefined): Promise<void> {
    const session = this.#getOrCreateSession(threadId);
    const run = (): Promise<boolean> =>
      wakeKept(session, {
        call: options,
      });
    if (!(await run())) {
      // The runner may be setting a message aside for the turn that just went.
      this.inBackground(session.runner.whenIdle().then(run));
    }
  }

  /**
   * The tool calls a resume of `executionId` goes on from rather than having the
   * model ask for them again: every call whose request its step ledger holds, in a
   * completed step or a recorded round, read from storage. `settled` says whether
   * the call's result is on record too; an unsettled call runs again on resume (spec
   * 23a § Tool calls in a round). A host that journals tool traffic of its own adds
   * none of these to a restored context, or the model sees them twice. Empty without
   * durable storage.
   * @public
   */
  async recordedToolCalls(executionId: string): Promise<RecordedToolCall[]> {
    return this.stored.toolCalls(executionId);
  }

  /**
   * What a run did, step by step: who ran each step, under which flow version, and
   * the receipt of a step with a lasting effect (spec 23 § The trail). Marks outlive
   * the ledger entries they came from, so the trail of a finished run stays readable.
   *
   * `scope` names an execution, or a thread, whose turns are then listed in order:
   * every turn it began, two reads per turn.
   * @public
   */
  async getAuditTrail(scope: SessionScope | ExecutionScope): Promise<TrailMark[]> {
    return this.stored.trail(async () =>
      'executionId' in scope
        ? [
            scope.executionId,
          ]
        : ((await this.storedSessions.record(scope.threadId ?? DEFAULT_THREAD_ID)?.executions()) ??
          []),
    );
  }

  //#endregion

  //#region Forgetting

  /**
   * Delete everything the harness keeps for a thread or an execution, so a host never
   * builds a storage key itself (spec 23 § Forgetting).
   *
   * A thread's forget covers every execution the thread ran, its context-layer state,
   * display output, record and turn lease. An execution's forget covers what is stored
   * under it and its layer state, and leaves any thread's record alone. Pending spend
   * is settled first: priced through the provider, waiting up to `patienceMs`, else
   * written off at its ceiling (at 0, flagged `unbounded`, when it has none). The trail
   * goes too unless `keepTrail`.
   *
   * A thread's forget holds and renews the thread's lease until it is done, and a
   * message sent to the thread on this harness meanwhile waits for it, then starts
   * the thread afresh.
   *
   * @throws NoeticError `lease_lost` when the thread has a turn running, queued or
   *   being delivered in this harness, is already being forgotten, or the execution
   *   has a run in flight; when another harness still holds the thread's lease after
   *   `waitMs`; or when the lease is lost part way.
   * @throws NoeticError `ledger_write_failed` when a spend record could not be
   *   settled; nothing was deleted.
   * @throws NoeticConfigError `INVALID_FORGET_SCOPE` for a scope with neither id.
   * @public
   */
  async forget(
    scope:
      | {
          threadId: string;
        }
      | ExecutionScope,
    options?: ForgetOptions,
  ): Promise<ForgetReport> {
    if ('executionId' in scope) {
      return this.stored.forgetExecution(scope.executionId, options);
    }
    const threadId = scope.threadId;
    if (typeof threadId !== 'string' || threadId === '') {
      throw new NoeticConfigError({
        code: 'INVALID_FORGET_SCOPE',
        message: 'harness.forget() needs a threadId or an executionId.',
        hint: 'Pass { threadId } to forget a thread, or { executionId } to forget one execution.',
      });
    }
    const running = this.forgetting.get(threadId);
    if (running) {
      throw new NoeticErrorImpl({
        kind: 'lease_lost',
        executionId: threadId,
        term: 0,
        reason: `thread "${threadId}" is already being forgotten`,
      });
    }
    const done = Promise.withResolvers<void>();
    this.forgetting.set(threadId, done.promise);
    try {
      const report = await this.stored.forgetThread(threadId, options);
      await this.cassetteManager?.forget(threadId);
      this.layers.forgetThread(threadId);
      await closeThreadAgents(this, threadId);
      return report;
    } finally {
      this.storedSessions.cuts?.forget(threadId);
      this.forgetting.delete(threadId);
      done.resolve();
      await this.announceWakeTimeQuietly();
    }
  }

  /**
   * Every thread with a record, a turn lease, or display output stored: what
   * `forget({ threadId })` deletes. Sorted; `prefix` narrows to ids that start with it.
   * @public
   */
  async listStoredThreads(options?: ListStoredOptions): Promise<string[]> {
    return this.stored.listThreads(options);
  }

  /**
   * Every execution with anything stored, with what is stored for it. `resumable` is
   * set when a snapshot or ledger entries are: a trail alone is not a checkpoint.
   * Sorted; `prefix` narrows to ids that start with it.
   * @public
   */
  async listStoredExecutions(options?: ListStoredOptions): Promise<StoredExecution[]> {
    return this.stored.listExecutions(options);
  }

  private createStoredRuns(): StoredRuns {
    return new StoredRuns({
      storage: this.config.storage,
      outputStorage: this.outputStorage,
      checkpointStore: this.checkpointStore,
      sessionStore: this.storedSessions.store,
      leaseOptions: this.storedSessions.leaseOptions,
      threadBusy: (threadId) => {
        const session = this.#sessions.get(threadId);
        if (!session) {
          return false;
        }
        return (
          session.lease !== undefined ||
          session.runner.context !== undefined ||
          session.runner.getStatus().kind !== 'idle' ||
          session.runner.queue.size > 0 ||
          session.arriving.size > 0
        );
      },
      executionBusy: (executionId) => this.roots.live.has(executionId),
      closeSpend: async (owns, patienceMs) => (await this.spend?.close(owns, patienceMs)) ?? [],
      settleOutput: async (threadId) => {
        const output = this.outputs.get(threadId);
        this.outputs.delete(threadId);
        await output?.flush().catch(() => undefined);
      },
      dropThread: (threadId) => {
        this.storedSessions.parkWatchers?.stop(threadId);
        const runner = this.#sessions.get(threadId)?.runner;
        runner?.letGo(
          [
            ...runner.owed.keys(),
          ],
          'The thread was forgotten.',
        );
        this.#sessions.delete(threadId);
        this.layers.streams.drop(threadId);
      },
      layerIds: () => this.layers.ids(),
      releaseConnections: (executionId) => this.#connections.registry.releaseRun(executionId),
      subprocess: this.subprocess,
      subprocesses: this.adapters.subprocess,
      flows: this.#flows,
      parseItems: (raw) => this.itemSchemas.parseMany(raw),
      harness: this,
    });
  }

  //#endregion

  //#region Triggers

  /**
   * Add a trigger while the harness runs (spec 35 § Triggers). A trigger written
   * with expressions only is kept in storage, so it is there again after a restart;
   * one with a function or a zod `payload` in it lasts for this process.
   *
   * @throws NoeticConfigError `CONNECTION_INVALID` for an id already in use, a
   *   missing event or an expression that does not parse; `CONNECTION_UNKNOWN` for
   *   an unknown connection.
   * @public
   */
  async addTrigger(trigger: ConnectionTrigger): Promise<void> {
    await this.start();
    await this.#connections.triggers.add(trigger);
    await this.announceWakeTimeQuietly();
  }

  /**
   * Stop and forget a trigger. Resolves false when there is none with that id.
   * @public
   */
  async removeTrigger(id: string): Promise<boolean> {
    // Started first, so a trigger kept from an earlier run is known to be there.
    await this.#connections.start();
    const removed = await this.#connections.triggers.remove(id);
    await this.announceWakeTimeQuietly();
    return removed;
  }

  /**
   * Every trigger the harness has: its own, and those added while it ran.
   * @public
   */
  listTriggers(): ConnectionTrigger[] {
    return this.#connections.triggers.list();
  }

  /**
   * What became of each event a trigger still keeps a record of: `pending`,
   * `delivered`, or `failed`. Payloads are not included.
   * @public
   */
  async getTriggerOutcomes(id: string): Promise<TriggerOutcome[]> {
    await this.start();
    return this.#connections.triggers.outcomes(id);
  }

  /**
   * How each trigger hears from each connection it matches: by the connection's
   * own events, by observing it, or not at all, with the reason (spec 35 §
   * Observed connections). One entry per trigger and connection; empty until
   * the harness has started.
   * @public
   */
  getTriggerStatus(id?: string): TriggerStatus[] {
    return this.#connections.triggers.status(id);
  }

  /**
   * Read every observed connection that is due, within a budget, and hand what
   * changed to the triggers (spec 35 § Observed connections). It is what a host
   * that wakes on a schedule calls on each wake, and the only thing that reads
   * when `triggerObservation.schedule` is `'manual'`. Work the budget cut short
   * is kept, and the next call goes on from there.
   * @public
   */
  async runDueObservations(options?: RunDueObservationsOptions): Promise<RunDueObservationsResult> {
    await this.start();
    const result = await this.#connections.triggers.runDue(options);
    await this.announceWakeTimeQuietly();
    return result;
  }

  /**
   * Deliver again an event whose turn failed, under the same event and message
   * ids. Resolves false when the trigger holds no such event: it was delivered,
   * is being delivered now, or never became a turn.
   * @public
   */
  async replayTriggerEvent(id: string, eventId: string): Promise<boolean> {
    await this.start();
    return this.#connections.triggers.replay(id, eventId);
  }

  //#endregion

  /** Resume a parked turn when one of its held calls already has an answer. */
  private async wakeIfAnswered(threadId: string, executionId: string): Promise<void> {
    if (!(await heldCallsOf(this).hasAnswer(executionId))) {
      return;
    }
    if (await this.markAnswered(threadId, executionId)) {
      await this.announceWakeTimeQuietly();
    }
    // The runner is still closing the parked turn out; let it go idle first.
    await this.#sessions.get(threadId)?.runner.whenIdle();
    const turn = (await this.storedSessions.store?.load(threadId))?.turn;
    if (hasGivenUp(this.#sessions.get(threadId), turn)) {
      return;
    }
    await this.wakeFor(
      {
        threadId,
        executionId,
      },
      [],
    );
  }

  /**
   * A message delivered again after its turn finished (spec 23a § Sessions): a queue
   * that delivers at least once, or a webhook the sender retried. It is answered
   * with the answer that turn gave, and nothing runs. Resolves true when it was.
   */
  private async answerAgain(session: Session, message: QueuedMessage): Promise<boolean> {
    const record = session.record;
    if (!record || session.runner.getStatus().kind !== 'idle' || session.runner.queue.size > 0) {
      return false;
    }
    const text = await record.answerFor(message.id);
    if (text === undefined) {
      return false;
    }
    await answerRecorded({
      session,
      record,
      id: message.id,
      text,
    });
    return true;
  }

  /**
   * A message delivered again while this harness already has it in hand: its turn is
   * running or about to resume, it is queued to run, or its turn finished a moment ago
   * and the runner has not gone idle yet (spec 23a § New or a copy). Queuing it would run the
   * same message as a second turn once the first ends. It is dropped; the caller reads
   * the answer of the turn that has it. Resolves true when it was.
   */
  private async inHand(session: Session, message: QueuedMessage): Promise<boolean> {
    const { runner, record } = session;
    if (runner.getStatus().kind === 'idle' && runner.queue.size === 0) {
      return false;
    }
    const isNew = await isNewHere(session, message, await message.resent);
    expectHeld(runner, message.id);
    if (isNew) {
      // Only another that was sent since can have it in hand. Should one that opens a turn be
      // that, the turn takes this one off the queue (`SessionRunner.claim`).
      return isQueued(runner, message.id);
    }
    if (hasTaken(runner, message.id)) {
      return true;
    }
    if (hasMessage(runner, message.id)) {
      if (!(await hasLostTurn(session, message.id))) {
        return true;
      }
      // One whose turn is gone, or has failed, runs again in its place in the queue. A copy queued
      // here goes: it would run too, once the record keeps this one. An `interrupt` can have come
      // meanwhile.
      runner.queue.take(
        ({ id, stored, deliveryMode }) =>
          id === message.id && stored !== undefined && deliveryMode !== 'interrupt',
      );
      expectHeld(runner, message.id);
      return hasTaken(runner, message.id);
    }
    if (!record) {
      return false;
    }
    const turn = await record.turn();
    // The turn on record may be one an earlier host left cut off, while this runner
    // starts another message that abandons it: then nothing here has this message.
    if (turn?.messageIds.includes(message.id) && isResuming(runner, turn)) {
      return joinsOpening(session, message);
    }
    if ((await record.answerFor(message.id)) === undefined) {
      // A turn that began meanwhile queues what the thread kept, which can be this message.
      expectHeld(runner, message.id);
      return hasMessage(runner, message.id) || hasTaken(runner, message.id);
    }
    // Its turn finished earlier, and another is running now. It is not run again, and it is not left
    // unanswered: it is owed its answer, which the record gives once the thread rests
    // (`turn_replayed` carries it). Should storage fail then, the next look tells.
    runner.expect(message.id);
    runner.owe([
      message.id,
    ]);
    this.inBackground(runner.whenIdle().then(() => tellEnded(session)));
    return true;
  }

  /**
   * A message for a thread whose turn is parked (spec 23 § Parked turns). It must not
   * start a turn of its own: the thread has one in flight, and starting another would
   * abandon it. Resolves true when the message was taken care of here.
   *
   * - `next-turn` waits in storage for the parked turn to end.
   * - A steer wakes the turn (its delivery does), which offers it to the context layers as it would mid-round.
   * - `interrupt` is not handled here: it replaces the turn, as it does a running one.
   */
  private async deliverToParked(session: Session, message: QueuedMessage): Promise<boolean> {
    const { record, runner } = session;
    if (!record) {
      return false;
    }
    if (message.deliveryMode === 'interrupt') {
      return false;
    }
    if (runner.getStatus().kind !== 'idle' || runner.queue.size > 0) {
      return false;
    }
    const turn = await record.turn();
    if (turn && !this.#flows.ownsTurn(turn)) {
      return false;
    }
    // One that was aborted is still to be dropped: nothing waits behind it.
    if (!turn?.parked || turn.stopped || turn.messageIds.includes(message.id)) {
      return false;
    }
    const isKept = await keepForLater({
      session,
      record,
      message,
      behind: turn,
    });
    if (isKept) {
      runner.expect(message.id);
      runner.waitBehind(turn.executionId);
    }
    return isKept;
  }

  /**
   * The thread whose turn `ctx` runs in, or `undefined` for a run the host started
   * itself. Where an `onHeld` answer goes. Bound, for a caller that has the harness behind a proxy.
   * @internal
   */
  readonly heldThreadOf = (ctx: Context): string | undefined => this.threadRunning(rootIdOf(ctx));

  /** @internal See `CheckpointHarnessHandle`. */
  readonly leasesTurns = (): boolean => this.storedSessions.leaseOptions !== undefined;

  /** The thread whose turn runs here as `executionId`, if any does. */
  private threadRunning(executionId: string): string | undefined {
    for (const [threadId, session] of this.#sessions) {
      const running = session.runner.context;
      if (running && rootIdOf(running) === executionId) {
        return threadId;
      }
    }
    return undefined;
  }

  /**
   * Another host's `abort()` shows on the record only, which is all this one can go by.
   * @internal
   */
  async checkNotAborted(ctx: Context): Promise<void> {
    const threadId = this.storedSessions.leaseOptions && this.heldThreadOf(ctx);
    const record = threadId === undefined ? undefined : this.#sessions.get(threadId)?.record;
    await record?.checkGoesOn(rootIdOf(ctx));
  }

  /** The execution whose held calls `scope` names. */
  private heldExecutionId(
    scope: SessionScope | ExecutionScope | undefined,
  ): Promise<string | undefined> {
    if (scope && 'executionId' in scope) {
      return Promise.resolve(scope.executionId);
    }
    return this.turnExecutionId(scope?.threadId ?? DEFAULT_THREAD_ID);
  }

  /** The execution of the thread's turn in flight: running here, or stored. */
  private async turnExecutionId(threadId: string): Promise<string | undefined> {
    const running = this.#sessions.get(threadId)?.runner.context;
    if (running) {
      return rootIdOf(running);
    }
    const turn = (await this.storedSessions.store?.load(threadId))?.turn;
    // One that is to run from the top holds none of its calls any more.
    return turn?.restart ? undefined : turn?.executionId;
  }

  /** The harness clock. */
  private now(): number {
    return this.config.now?.() ?? Date.now();
  }

  #requireSession(scope: SessionScope | undefined): Session {
    const threadId = scope?.threadId ?? DEFAULT_THREAD_ID;
    let session = this.#sessions.get(threadId);
    if (session) {
      return session;
    }
    // Lazily create so consumers can attach stream listeners before the first execute.
    session = this.#getOrCreateSession(threadId);
    return session;
  }

  //#endregion

  //#region callModel

  private callModelLive(request: CallModelRequest): Promise<LLMResponse> {
    return this.llm.callModel(request, {
      itemSchemas: this.itemSchemas,
      harness: this,
      traceExporter: this.traceExporter,
    });
  }

  async callModel(request: CallModelRequest): Promise<LLMResponse> {
    if (this.cassetteManager?.strict && (!request.ctx || !cassetteTurnOf(request.ctx))) {
      throw replayDivergedError({
        threadId: request.ctx?.threadId ?? 'unknown',
        reason: 'live_call_blocked',
      });
    }
    const { ctx, model, instructions, items } = request;
    // A step's own request has its rounds with it.
    const isOwn = request._rounds === undefined && ctx instanceof ContextImpl && ctx.isOwnCode;
    if (!isOwn) {
      return this.callModelLive(request);
    }
    // A message is made with a new id each time the tool's code runs.
    const asked = {
      model,
      instructions,
      items: hashItems(items),
    };
    return ctx.handOut(
      ctx.asModelCall(asked, (lane) =>
        this.callModelLive({
          ...request,
          ctx: lane,
        }),
      ),
    );
  }

  //#endregion

  //#region decide

  async decide(request: DecideRequest): Promise<DecideResponse> {
    if (this.cassetteManager?.strict && (!request._billTo || !cassetteTurnOf(request._billTo))) {
      throw replayDivergedError({
        threadId: request._billTo?.threadId ?? 'unknown',
        reason: 'live_call_blocked',
      });
    }
    return this.llm.decide(request, (r) => this.callModelLive(r));
  }

  /**
   * The approval seam (spec 08 § Held tool calls): the `approveToolCall` approver
   * decides, and with none, or when it answers `hold`, the action is held until
   * a decision answers it. Resolves the settled decision.
   * @public
   */
  approve(request: ApproveRequest): Promise<SteeringDecision> {
    const { ctx } = request;
    const { toolName, toolArgs, callId } = request;
    const ask = async (own?: ContextImpl): Promise<SteeringDecision> => {
      const askedOn = own ?? ctx;
      const { decision } = await awaitApproval({
        harness: this,
        toolName,
        toolArgs,
        callId,
        recordId: holdIdOf(askedOn, callId),
        ctx: askedOn,
        park: request.park,
        keepAnswer: own !== undefined,
      });
      return decision;
    };
    const decision =
      ctx instanceof ContextImpl
        ? ctx.asApproval(
            {
              toolName,
              toolArgs,
              callId,
            },
            ask,
          )
        : ask();
    // Code that is done without its answer waits for nothing: its question fails with nobody to hear.
    decision.catch(() => undefined);
    return decision;
  }

  notifyDecision(layers: ContextLayer[], record: DecisionRecord, ctx: Context): Promise<void> {
    return this.layers.notifyDecision(layers, record, ctx);
  }

  //#endregion

  /**
   * Runs a step — or an array of steps in sequence, each output the next one's
   * input. Every link of an array is type-checked (`ValidStepChain`).
   *
   * @internal How one step runs another (`execCtx.harness.run` inside a step or a
   *   tool), and how a test runs a step on a context it built. A host's way in is
   *   `execute()`.
   */
  run<I, O>(step: Step<ContextData, I, O>, input: I, ctx: Context): Promise<O>;
  run<const T extends StepLike | ReadonlyArray<StepLike>>(
    steps: T & ValidStepChain<T>,
    input: StepsInput<T>,
    ctx: Context,
  ): Promise<StepsOutput<T>>;
  run<I, O>(s: Steps<ContextData, I, O>, input: I, ctx: Context): Promise<O> {
    const work = this.roots.run(s, input, ctx);
    return ctx instanceof ContextImpl ? ctx.handOut(work) : work;
  }

  /**
   * Wait for what a run streamed to be saved. Display output never decides a run:
   * a save that failed is ignored, stays queued for the next flush, and the run's
   * own result or error stands.
   */
  private async saveOutputOfRun(threadId: string): Promise<void> {
    try {
      await this.outputs.get(threadId)?.flush();
    } catch {
      // Display output stays queued for the next flush.
    }
  }

  /**
   * A thread named by a host-built context's own id has no later turns: once its
   * run ends, the harness drops its session and output store. What was saved stays
   * in storage under `output:<ctx.id>`.
   */
  private forgetOwnThread(threadId: string): void {
    // The thread is named by its context's id, so that context's root run is its only one.
    if (!this.ownThreads.delete(threadId) || this.roots.live.has(threadId)) {
      return;
    }
    this.stopRecording.get(threadId)?.();
    this.stopRecording.delete(threadId);
    this.outputs.delete(threadId);
    this.#sessions.delete(threadId);
    this.layers.streams.drop(threadId);
  }

  /**
   * Launches a step — or an array of steps, run in sequence as one background
   * execution — in a fresh child context.
   */
  detachedSpawn<I, O>(
    step: Step<ContextData, I, O>,
    input: I,
    parentCtx: Context,
    overrides?: DetachedSpawnOverrides,
  ): DetachedHandle<O>;
  detachedSpawn<const T extends StepLike | ReadonlyArray<StepLike>>(
    steps: T & ValidStepChain<T>,
    input: StepsInput<T>,
    parentCtx: Context,
    overrides?: DetachedSpawnOverrides,
  ): DetachedHandle<StepsOutput<T>>;
  detachedSpawn<I, O>(
    s: Steps<ContextData, I, O>,
    input: I,
    parentCtx: Context,
    overrides?: DetachedSpawnOverrides,
  ): DetachedHandle<O> {
    /* NOT a checkpoint boundary, despite spec 23 listing one here: a DetachedHandle's
     * settle is only observable via `await()`, and calling it internally would consume
     * the result the caller is holding. The handle manifest is the adapter's own
     * durability surface (`listLive`/`reattach`), so nothing is lost. */
    if (parentCtx instanceof ContextImpl) {
      parentCtx.assertNotLeft();
      parentCtx.assertNotEnded();
    }
    return dispatchStepThroughAdapter(
      this,
      toStep<ContextData, I, O>(s),
      input,
      parentCtx,
      overrides,
    );
  }

  createContext(opts?: {
    parent?: Context;
    /** Charge this context's usage to `parent` as it is spent. Default `true`. */
    rollUpUsage?: boolean;
    items?: Item[];
    state?: unknown;
    threadId?: string;
    resourceId?: string;
    contextLayers?: ContextLayer[];
    /** Additional layers appended AFTER the effective set — never replaces it. */
    extraContextLayers?: ContextLayer[];
    /**
     * Initial cwd for the new context. When set, takes precedence over both
     * the parent snapshot and the harness root cwd — used by worktree
     * isolation to root a child agent at the worktree path.
     */
    cwdInit?: string;
    /** View layers for the connections the turn attaches, after the harness's own. */
    _connectionViews?: ContextLayer[];
    _preview?: true;
    _broadcaster?: EventBroadcaster;
    _cassetteTurn?: CassetteTurnSession;
    _cassetteTainted?: boolean;
    _cassetteCollector?: CassetteToolCollector;
  }): Context {
    const resolved = opts ?? {};
    // `ContextImpl` takes the layers as `layers`, so the option spelling is
    // dropped from `rest` rather than spread through under the wrong name.
    const {
      contextLayers,
      extraContextLayers,
      cwdInit,
      _connectionViews,
      _preview,
      _cassetteTurn,
      _cassetteTainted,
      _cassetteCollector,
      ...rest
    } = resolved;
    if (
      this.cassetteManager &&
      !_preview &&
      !_cassetteCollector &&
      !opts?.parent &&
      !opts?.threadId
    ) {
      throw new NoeticConfigError({
        code: 'CASSETTE_THREAD_ID_REQUIRED',
        message: 'Cassette mode requires a threadId on root contexts.',
        hint: 'Pass { threadId } to harness.createContext() or use harness.execute().',
      });
    }
    assertLayerBudgets(contextLayers, extraContextLayers);
    const configuredLayers = contextLayers ?? this._contextLayers;
    const views = [
      ...this.#connections.views,
      ...(_connectionViews ?? []),
    ];
    const baseLayers =
      views.length > 0
        ? [
            ...(configuredLayers ?? []),
            ...views,
          ]
        : configuredLayers;
    const effectiveLayers =
      extraContextLayers && extraContextLayers.length > 0
        ? [
            ...(baseLayers ?? []),
            ...extraContextLayers,
          ]
        : baseLayers;
    const itemSchemas = buildItemSchemaRegistry({
      base: this.itemSchemas,
      layers: effectiveLayers,
    });
    const inheritedTurn =
      _cassetteTurn ?? (opts?.parent instanceof ContextImpl ? opts.parent.cassetteTurn : undefined);
    /* The execution id is chosen here rather than inside ContextImpl so the ledger
     * can be keyed to it — the ledger's storage keys and `ctx.id` must agree for a
     * later `restore()` to find what this run recorded. */
    const executionId = inheritedTurn
      ? inheritedTurn.idFactory(
          'ctx',
          opts?.parent instanceof ContextImpl ? opts.parent.cassettePath() : '',
        )
      : crypto.randomUUID();
    const ledger =
      !_preview && this.stepLedgerStore
        ? new StepLedger({
            executionId,
            store: this.stepLedgerStore,
            retention: this.stepLedgerRetention,
          })
        : undefined;
    ledger?.runAs(this.version);
    const resolvedThreadId = rest.threadId ?? opts?.parent?.threadId ?? crypto.randomUUID();
    const ctx = new ContextImpl({
      ...rest,
      threadId: resolvedThreadId,
      id: executionId,
      ...(!_preview && this.interactiveThread(resolved, executionId)),
      harness: this.cassetteManager ? wrapHarnessForCassetteTracking(this, resolvedThreadId) : this,
      channelStore: this.channelStore,
      layers: effectiveLayers,
      itemSchemas,
      cwdState: resolveContextCwdState(this.rootCwdState, opts?.parent, cwdInit),
      // Without this `ctx.checkpoint()` is inert, and the boundaries below never
      // persist anything (a no-op when no CheckpointStore is configured).
      checkpointFn: (c) => this.checkpoint(c),
      ledger,
      cassetteTurn: inheritedTurn,
      cassetteCollector: _cassetteCollector,
    });
    const inheritedTaint =
      _cassetteTainted ??
      (opts?.parent instanceof ContextImpl ? opts.parent.cassetteTainted : false);
    if (inheritedTaint) {
      ctx.cassetteTainted = true;
    }
    if (!_preview && !opts?.parent && opts?.threadId === undefined && !opts?._broadcaster) {
      this.ownContextRoots.add(ctx);
    }
    return ctx;
  }

  /**
   * On an interactive harness, a root context a host builds joins its thread: it
   * gets the thread's broadcaster, so `run()` on it streams, and is recorded, like
   * a session turn. A context with no `threadId` is its own thread, named by its id.
   */
  private interactiveThread(
    opts: {
      parent?: Context;
      threadId?: string;
      _broadcaster?: EventBroadcaster;
    },
    executionId: string,
  ): {
    threadId?: string;
    _broadcaster?: EventBroadcaster;
  } {
    if (!this.interactive || opts.parent || opts._broadcaster) {
      return {};
    }
    const threadId = opts.threadId ?? executionId;
    if (opts.threadId === undefined) {
      this.ownThreads.add(threadId);
    }
    return {
      threadId,
      _broadcaster: this.#getOrCreateSession(threadId).runner.broadcaster,
    };
  }

  send<T>(channel: Channel<T>, value: NoInfer<T>, ctx: Context): Promise<void> {
    // Internal sender: back-pressured on full queue channels. The calling
    // context's abort signal rejects a parked send with 'cancelled'.
    const signal = ctx instanceof ContextImpl ? ctx.abortSignal : undefined;
    this.channelStore.claim(channel, rootIdOf(ctx));
    return this.channelStore.send(channel, value, {
      signal,
    });
  }

  recv<T>(
    channel: Channel<T>,
    ctx: Context,
    opts?: {
      timeout?: number;
    },
  ): Promise<T> {
    // Wire the calling context's abort signal so ctx.abort() rejects a
    // pending recv with { kind: 'cancelled' } instead of hanging.
    const signal = ctx instanceof ContextImpl ? ctx.abortSignal : undefined;
    this.channelStore.claim(channel, rootIdOf(ctx));
    return this.channelStore.recv(channel, opts?.timeout, signal);
  }

  tryRecv<T>(channel: Channel<T>, ctx: Context): T | null {
    this.channelStore.claim(channel, rootIdOf(ctx));
    return this.channelStore.tryRecv(channel);
  }

  getChannelHandle<T>(channel: ExternalChannel<T>, executionId: string): ChannelHandle<T> {
    return this.channelStore.getHandle(channel, executionId);
  }

  getChannelStream<T>(channel: ExternalChannel<T>, executionId: string): AsyncIterable<T> {
    return this.channelStore.subscribe(channel, executionId);
  }

  initLayers(layers: ContextLayer[], ctx: Context, storage: StorageAdapter): Promise<void> {
    return this.layers.init(layers, ctx, storage);
  }

  recallLayers(layers: ContextLayer[], input: string, ctx: Context): Promise<RecallLayerOutput[]> {
    return this.layers.recall(layers, input, ctx);
  }

  recallLayersAtomic(
    layers: ContextLayer[],
    input: string,
    ctx: Context,
    budgets: Map<string, number>,
    opts?: RecallOptions,
  ): Promise<RecallLayerOutput[]> {
    return this.layers.recallAtomic(layers, input, {
      ctx,
      budgets,
      opts,
    });
  }

  recallLayersEventual(
    layers: ContextLayer[],
    input: string,
    ctx: Context,
    budgets: Map<string, number>,
    opts?: RecallOptions,
  ): Promise<RecallLayerOutput[]> {
    return this.layers.recallEventual(layers, input, {
      ctx,
      budgets,
      opts,
    });
  }

  /** Render a read-only preview and return its projected items. */
  async previewRequestItems(scope?: SessionScope): Promise<ReadonlyArray<Item>> {
    const preview = await this.getCurrentContext(true, scope);
    return preview?.items ?? [];
  }

  storeLayers(layers: ContextLayer[], response: LLMResponse, ctx: Context): Promise<void> {
    return this.layers.afterResponse(layers, response, ctx);
  }

  disposeLayers(layers: ContextLayer[], ctx: Context): Promise<void> {
    return this.layers.dispose(layers, ctx);
  }

  //#region Checkpoint boundaries

  /**
   * Snapshot the execution state at a checkpoint boundary.
   *
   * Fires at four well-defined points on the happy path:
   *   1. End of every `execute()` that mutated the item log — so a crash
   *      between turns lands on a snapshot that includes the user/assistant
   *      items that actually flowed.
   *   2. After `detachedSpawn()` settles (success or failure) — the parent's
   *      record of running/completed children stays consistent with the
   *      adapter's handle manifest.
   *   3. After an ask-user enqueue — a restart can replay the pending modal
   *      to the TUI.
   *   4. After `runAppendPipeline` — layer state can mutate as items land,
   *      so the snapshot must follow the mutation.
   *
   * Delegates to `captureCheckpoint` / `restoreFromCheckpoint` in
   * `runtime/durable/harness-checkpoints` so the ~140 lines of snapshot
   * logic live beside the other durability machinery.
   */
  async checkpoint(ctx: Context): Promise<void> {
    await this.roots.durable.save(ctx);
  }

  /**
   * Rebuild a `Context` from what a previous run of `executionId` recorded: its
   * checkpoint snapshot, its step-completion ledger, or both. Without a snapshot the
   * context starts empty (no item log or layer state) but keeps the execution id and
   * ledger, so recorded steps replay and the rest run fresh. Returns `null` when
   * neither is recorded — start a fresh execution. Surface a typed
   * `NoeticConfigError(CHECKPOINT_SCHEMA_MISMATCH)` when the snapshot's
   * schema version is unrecognised — the caller is expected to discard the
   * checkpoint via `CheckpointStore.clear()` and start a fresh execution.
   *
   * `opts` is the `createContext`-shaped wiring the host attached to the
   * original context (broadcaster, parent, state, context overrides). A
   * snapshot recovers data, not live objects — pass the same wiring here or
   * the resumed run gets an undecorated context and whatever depended on that
   * wiring (event streaming, mid-turn injection) stops working without
   * failing. Fields the snapshot owns — items, threadId, resourceId, cwd —
   * are not accepted; they always come from the persisted record.
   *
   * Decoration applied *after* construction (`Object.assign`ed fields, abort
   * registration) stays the host's job: apply it to the context this returns,
   * whose `id` is already the original `executionId`.
   *
   * Paid calls the interrupted run left with no settled bill are held on the
   * returned context (`heldCost`) and reconciled in the background.
   */
  async restore(
    executionId: string,
    opts?: RestoreCheckpointOptions & {
      /**
       * Connections the restored run may drive again live although they were
       * replaced since it stopped — the way past `connection_resume_refused` for
       * a connection whose determinism is `unsafe` (spec 35 § Durability).
       * Applies to this restore only; it ends when the run does.
       */
      readonly rerun?: ReadonlyArray<string>;
    },
  ): Promise<Context | null> {
    const { rerun, ...restoreOptions } = opts ?? {};
    const restored = await restoreFromCheckpoint(this, executionId, restoreOptions);
    if (!restored) {
      return null;
    }
    if (restored.fromSnapshot) {
      this.layers.keepRestored(executionId);
    }
    // The restored ledger is a new one: it records under this harness's version too.
    if (restored.ctx instanceof ContextImpl) {
      restored.ctx.ledger?.runAs(this.version);
    }
    await this.spend?.adopt(restored.ctx);
    // Granted only to the context this restore returns: a restore that fails, or a
    // later plain restore of the same id, never inherits it (spec 35 § Durability).
    if (rerun && rerun.length > 0) {
      this.#connections.holdReruns(restored.ctx, rerun);
    }
    return restored.ctx;
  }

  /**
   * Discard everything `restore(executionId)` would have used — the snapshot *and* the
   * step-completion ledger — so the next run of that execution starts clean.
   *
   * Hosts must call this rather than resume when the workflow itself changed. A resumed
   * run replays at the coarsest completed granularity: a parent step that finished
   * replays wholesale, so an edit to one of its children is never noticed and the stale
   * output wins. Divergence detection only catches a changed step *at* a recorded path.
   *
   * Also the right call after a terminal outcome (the execution finished, or the user
   * abandoned it) — `CheckpointStore.clear` alone leaves the ledger's per-step keys
   * behind, and nothing else enumerates them.
   */
  async clearCheckpoint(executionId: string): Promise<void> {
    await this.stored.clear(executionId);
  }

  //#endregion

  //#region Spend

  /**
   * Paid provider calls with no settled bill — cut off by a crash, a cancel, a steer,
   * or a dropped connection — all of them or one execution's, each with its ceiling.
   * A record that no longer reads is listed as `unreadable`, with no ceiling, until
   * written off. A call still in flight in this harness is not listed. Empty without
   * durable storage. See spec 23 § Paid dispatches.
   * @public
   */
  async pendingSpend(executionId?: string): Promise<PendingSpend[]> {
    return (await this.spend?.pending(executionId)) ?? [];
  }

  /**
   * Price pending dispatches through the provider's generation lookup and settle
   * them into usage. The provider prices a call some seconds after it ends, so this
   * keeps asking for up to `patienceMs`. A dispatch with no generation id stays held.
   * Runs on its own after `restore()` and whenever a call is cut off; call it again
   * at any time, for example at boot.
   * @public
   */
  async reconcileSpend(opts?: ReconcileSpendOptions): Promise<SpendSettlement[]> {
    return (await this.spend?.reconcile(opts)) ?? [];
  }

  /**
   * Settle one pending dispatch at `assumedCost`, for a call that can never be priced,
   * unreadable ones included. Resolves `undefined` when no pending dispatch has that id.
   * @public
   */
  async writeOffSpend(
    id: string,
    opts: WriteOffSpendOptions,
  ): Promise<SpendSettlement | undefined> {
    return this.spend?.writeOff(id, opts);
  }

  private createSpend(storage: StorageAdapter): Spend {
    return new Spend({
      agentName: this.config.name,
      log: createSpendLog(storage),
      client: (): SpendClient | undefined => this.llm?.sdkClient,
      liveRoot: (executionId) => this.roots.live.get(executionId)?.ctx,
      chargeSession: (threadId, charge) => this.chargeSession(threadId, charge),
      sessionBroadcaster: (threadId) => this.#sessions.get(threadId)?.runner.broadcaster,
    });
  }

  /** Add a settled bill to a thread's stored session. False when the thread has none. */
  private async chargeSession(threadId: string, charge: UsageCharge): Promise<boolean> {
    if (!(await this.storedSessions.store?.load(threadId))) {
      return false;
    }
    const session = this.#sessions.get(threadId);
    // The live session's own record, when there is one, so the two writes queue in order.
    const record = session?.record ?? this.storedSessions.record(threadId);
    if (!record) {
      return false;
    }
    const spent = {
      inputTokens: charge.inputTokens,
      outputTokens: charge.outputTokens,
      cost: charge.cost ?? 0,
      billedCost: charge.billedCost ?? charge.cost ?? 0,
    };
    await addSpent(record, spent, session);
    return true;
  }

  //#endregion

  /**
   * Cancel an execution: abort `ctx` and every live descendant context, then
   * run the context-layer teardown for each (spec 09, Cancellation).
   *
   * The abort itself fans out top-down and synchronously — `ctx.abort()`
   * cascades into every live fork path and spawn child, so no corner of the
   * tree keeps working while cleanup is in progress. Cleanup then runs
   * bottom-up: a child's `onComplete` / `dispose` fires before its parent's.
   *
   * Aborting a context rejects everything blocked on it (channel `recv`
   * waiters, parked senders) with `{ kind: 'cancelled' }`, stops its in-flight
   * model call and ACP agent turn, and makes the next step boundary throw
   * `cancelled`.
   *
   * Cancellation is cooperative: a layer hook already in flight is allowed to
   * settle (up to its timeout) before that context's teardown, and step code that ignores `ctx.aborted` between `await`s runs to
   * its next boundary. Calling `cancel()` on an already-cancelled context is a
   * no-op.
   *
   * With `{ drainMs }` the cancel is graceful: nothing new starts beneath
   * `ctx`, model calls in flight get up to `drainMs` to finish and be charged,
   * and `{name}:drain_started` / `{name}:drain_finished` report which finished
   * and which were cut off. A second `cancel` during the drain cancels at once.
   * Either call resolves with the drain's report, the same data as
   * `drain_finished`; a cancel with no drain resolves `undefined`.
   */
  async cancel(ctx: Context, options?: string | CancelOptions): Promise<DrainReport | undefined> {
    const { reason: given, drainMs }: CancelOptions =
      typeof options === 'string'
        ? {
            reason: options,
          }
        : (options ?? {});
    const reason = reasonOfHost(given);
    const draining = this.drains.stop(ctx);
    if (draining) {
      return draining;
    }
    if (ctx.aborted) {
      await this.roots.saveCancellation(ctx);
      return undefined;
    }
    if (drainMs) {
      return this.drains.run(ctx, drainMs, () =>
        ctx.abortReason === TURN_CUT_ABORT ? Promise.resolve() : this.roots.cancel(ctx, reason),
      );
    }
    await this.roots.cancel(ctx, reason);
    return undefined;
  }

  /**
   * Detach this process from a running execution so another host can resume it
   * (for example on orderly shutdown or `SIGTERM`).
   *
   * Aborts `ctx` and its child contexts with `turn_cut` without rewriting the
   * reason, persisting a permanent cancellation, or tearing down context layers
   * as aborted. Kept ACP sessions detach cleanly (leaving their agent running
   * for reattachment) and long-running connection tasks are left running rather
   * than cancelled. Idempotent: calling `detach()` on an already-aborted context
   * is a no-op.
   * @public
   */
  detach(ctx: Context): void {
    if (ctx.aborted) {
      return;
    }
    ctx.abort(TURN_CUT_ABORT);
    void this.drains.stop(ctx);
  }

  createSpan(name: string, parent: Span | null): Span {
    return createHarnessSpan(name, parent);
  }

  getLayerState<T>(executionId: string, layerId: string): T | undefined {
    return this.layerStateStore.get(executionId, layerId);
  }

  setLayerState<T>(executionId: string, layerId: string, state: T): void {
    this.layerStateStore.set(executionId, layerId, state);
  }

  beforeToolCall(
    layers: ContextLayer[],
    toolName: string,
    toolArgs: unknown,
    ctx: Context,
    callId?: string,
  ): Promise<SteeringDecision> {
    return decideByLayers(
      {
        harness: this,
        ctx,
        toolName,
        toolArgs,
      },
      (on) =>
        this.layers.beforeToolCall(
          layers,
          {
            toolName,
            toolArgs,
            callId,
          },
          on,
        ),
    );
  }

  afterModelCall(
    layers: ContextLayer[],
    response: LLMResponse,
    ctx: Context,
  ): Promise<SteeringDecision> {
    return this.layers.afterModelCall(layers, response, ctx);
  }

  onSteer(
    layers: ContextLayer[],
    params: Pick<OnSteerParams, 'steer' | 'point' | 'action' | 'pendingCalls'>,
    ctx: Context,
  ): Promise<SteerVerdict> {
    return this.layers.onSteer(layers, params, ctx);
  }

  projectHistory(
    layers: ContextLayer[],
    items: ReadonlyArray<Item>,
    ctx: Context,
  ): Promise<ReadonlyArray<Item>> {
    return this.layers.projectHistory(layers, items, ctx);
  }

  runAppendPipeline(
    layers: ContextLayer[],
    items: Item[],
    ctx: Context,
  ): Promise<{
    items: Item[];
    rerenderRequests: {
      layerId: string;
      slot: number;
      timing: 'immediate' | 'batched';
      scope: 'self' | 'slot-after' | 'all';
    }[];
  }> {
    return this.layers.runAppendPipeline(layers, items, ctx);
  }

  executeRerender(
    requests: {
      layerId: string;
      slot: number;
      timing: 'immediate' | 'batched';
      scope: 'self' | 'slot-after' | 'all';
    }[],
    layers: ContextLayer[],
    ctx: Context,
    budgets: Map<string, number>,
    query?: string,
    opts?: RecallOptions,
  ): Promise<
    {
      layerId: string;
      items: Item[];
      tokenCount: number;
    }[]
  > {
    return this.layers.rerender(requests, layers, {
      ctx,
      budgets,
      query,
      opts,
    });
  }
}

//#endregion
