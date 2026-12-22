import type { ContextData, ContextLayer, RecallCache } from '@noetic-tools/context';
import {
  buildContextData,
  createScopedStorage,
  layerStateId,
  resolveScopeKey,
} from '@noetic-tools/context';
import type {
  AgentHarnessContract,
  Channel,
  Context,
  CwdState,
  FsAdapter,
  Item,
  ItemLog,
  ItemSchemaRegistry,
  LastLayerUsage,
  ScopedStorage,
  Span,
  StepMeta,
  StorageAdapter,
  StorageGuard,
  StreamEvent,
  TokenUsage,
  Tool,
} from '@noetic-tools/types';
import {
  defaultItemSchemaRegistry,
  frameworkCast,
  ItemSchema,
  NoeticConfigError,
} from '@noetic-tools/types';
import type { CheckpointSnapshot, FrontierFrame } from '../types/checkpoint';
import { rootOf } from '../util/root-context';
import type { ChannelStore } from './channel-store';
import type { CassetteToolCollector, CassetteTurnSession } from './durable/cassette-policy';
import type { StepLedger, StepLedgerEntry } from './durable/step-ledger';
import { hashStepInput } from './durable/step-ledger';
import { leaseKey } from './durable/turn-lease';
import type { EventBroadcaster } from './event-broadcaster';
import { completeItemId, markDeferredItem } from './event-broadcaster';
import { customItemGates } from './item-gates';
import { ItemLogImpl } from './item-log-impl';

export interface NamespaceCommit {
  seq: number;
  layers: NonNullable<CheckpointSnapshot['layerNamespaces']>[string];
  storage?: Record<string, unknown>;
  targets?: Array<
    [
      layer: string,
      scope: string,
    ]
  >;
}

/** Records from the same step can only remove scoped state as their scopes close. */
export function mergeNamespaceCommit(
  prior: NamespaceCommit | undefined,
  next: NamespaceCommit,
): NamespaceCommit {
  if (!prior || prior.seq < next.seq) {
    return next;
  }
  if (prior.seq > next.seq) {
    return prior;
  }
  const kept = new Set(next.layers.map(([id]) => id));
  const layers = prior.layers.filter(([id]) => kept.has(id));
  return layers.length === prior.layers.length
    ? prior
    : {
        ...prior,
        layers,
        targets: prior.targets?.filter(([id]) => kept.has(id)),
      };
}

const EMPTY_CONTEXT: ContextData = Object.freeze({});

class NoopSpan implements Span {
  readonly traceId = crypto.randomUUID();
  readonly spanId = crypto.randomUUID();
  readonly parentSpanId = null;
  setAttribute(_key: string, _value: string | number | boolean): void {}
  addEvent(_name: string, _attributes?: Record<string, string | number | boolean>): void {}
  end(): void {}
}

/**
 * @internal
 * Id of the root execution `ctx` runs under — the id `run()` opens and
 * closes channel scopes with (spec 06).
 */
export function rootIdOf(ctx: Context): string {
  let node: Context = ctx;
  while (node.parent) {
    node = node.parent;
  }
  return node.id;
}

/**
 * @internal
 * The cancellation tree rooted at `ctx`, in pre-order (a parent before its
 * children). Reverse it to walk deepest-first. Only framework contexts track
 * children, so a foreign `Context` implementation yields just itself.
 */
export function collectContextTree(ctx: Context): Context[] {
  const tree: Context[] = [
    ctx,
  ];
  if (!(ctx instanceof ContextImpl)) {
    return tree;
  }
  for (const child of ctx.children) {
    tree.push(...collectContextTree(child));
  }
  return tree;
}

export class ContextImpl implements Context<ContextData> {
  readonly id: string;
  stepCount = 0;
  tokens: TokenUsage = {
    input: 0,
    output: 0,
    total: 0,
  };
  cost = 0;
  billedCost = 0;
  heldCost = 0;
  state: unknown;
  readonly parent: Context<ContextData> | null;
  readonly usageParent: Context<ContextData> | null;
  readonly depth: number;
  readonly span: Span;
  readonly threadId: string;
  readonly resourceId?: string;
  readonly itemLog: ItemLog;
  /** The same log, typed for `rebase`. */
  private readonly log: ItemLogImpl;
  /** Custom item types `allowItemTypes` has accepted. Shared by every lane. */
  private readonly _customItemTypes = new Set<string>();
  lastStepMeta: StepMeta | null = null;
  lastLayerUsage: LastLayerUsage | undefined = undefined;
  readonly harness: AgentHarnessContract;
  readonly layers?: ContextLayer[];
  unifiedTools?: ReadonlyArray<Tool>;
  itemSchemas?: ItemSchemaRegistry;
  readonly cwdState: CwdState;

  /** @internal Event broadcaster for streaming — not part of public Context interface. */
  readonly _broadcaster?: EventBroadcaster;

  private readonly _createdAt: number;
  /**
   * Shared channel store for cross-context communication. Inherited by
   * `inParallel` / `spawn` children so channels published by a sibling are visible
   * to peers — see `executeInParallel` and `executeSpawn` in the interpreter
   * and `interpreter/execute-control.ts`.
   * @internal
   */
  readonly channelStore?: ChannelStore;
  private _checkpointFn?: (ctx: Context) => Promise<void>;
  private _completionValue?: unknown;
  private _completed = false;
  private _aborted = false;
  private _abortReason?: string;
  /**
   * Per-context abort fan-out. `abort()` fires it so operations blocked on
   * this context (channel `recv` waiters, parked back-pressure senders)
   * reject promptly with `{ kind: 'cancelled' }` instead of hanging until
   * their timeout (spec 09, Cancellation item 2). Each inParallel/spawn child
   * constructs its own ContextImpl and therefore its own controller —
   * aborting a child never rejects the parent's waiters, while aborting a
   * parent DOES cascade down to every live child (see `_children`).
   */
  private readonly _abortController = new AbortController();
  /**
   * Live child contexts (inParallel paths, spawn children) registered for the abort
   * cascade. A child adds itself at construction and removes itself via
   * `detachFromParent()` when its execution settles, so a long-lived parent
   * driving a loop of spawns does not accumulate finished children.
   * @internal
   */
  private readonly _children = new Set<ContextImpl>();
  private _contextData?: ContextData;
  /**
   * Steps in flight on this context, in dispatch order. `enterStep` adds a frame and
   * `leaveStep` removes that same frame, so concurrent dispatches can settle in any
   * order without disturbing each other. The checkpoint writer serialises this set as
   * the execution frontier.
   * @internal
   */
  private readonly _inFlight = new Set<FrontierFrame>();

  /**
   * Execution path node of the step whose lane this is. On the context itself it is
   * the prefix its steps hang under: empty on a root context, the parent's path plus
   * a discriminator on an inParallel/spawn child, so a path stays unique across the
   * whole step tree. A lane (see `enterStep`) reads its own step's node here instead.
   * Each node counts the dispatches beneath it, so a loop body re-entered on each
   * iteration gets `#0`, `#1`, … instead of colliding on one path.
   * @internal
   */
  private readonly _node: PathNode;

  /**
   * Nodes on this context holding dispatch counts, so a run baseline can list every
   * live count. Shared by every lane.
   * @internal
   */
  private readonly _counted = new Set<PathNode>();

  /**
   * Dispatch counts restored from a checkpoint, keyed `<parent path>/<step id>`, not
   * yet taken by a dispatch. A dispatch moves its count into its parent node; until
   * this empties, each dispatch builds its parent's path to look its count up.
   * @internal
   */
  private readonly _restored = new Map<string, number>();

  /**
   * Completion ledger for the execution this context belongs to. Shared by reference
   * with inParallel/spawn children — one execution, one ledger.
   * @internal
   */
  readonly ledger?: StepLedger;
  /** Turn input copied into each named log when first used. */
  namespaceInput: readonly Item[] = [];
  private readonly logs = new Map<string, ItemLogImpl>();
  private readonly namespaceWriters = new Map<string, Promise<void>>();
  private readonly scopedLayerUsers = new Map<string, number>();
  isolateNamespaces: boolean;
  namespaceStorage?: StorageAdapter;
  namespaceRecallCache?: RecallCache;
  readonly namespaceCommits = new Map<string, NamespaceCommit>();
  savedChildNamespaces?: CheckpointSnapshot['childNamespaces'];
  private readonly fed = new Set<string>();
  private presentation?: Item[];
  private namedHistory?: Map<string, Item>;
  private hiddenHistory?: Set<Item>;

  readonly layerNamespaces = new Map<
    string,
    {
      layers: Map<string, ContextLayer | undefined>;
      ready?: Promise<void>;
      initialized?: boolean;
      baselinePending?: boolean;
      view?: ContextImpl;
    }
  >();

  get contextNamespace(): string | undefined {
    return this._lane?.namespace;
  }

  /** The accepted invocation this session turn is delivering, if any. */
  invocationId?: string;

  /**
   * The dispatch this view belongs to. Undefined on the context itself; a lane (see
   * `enterStep`) reads its own here.
   * @internal
   */
  private readonly _lane?: Lane;

  /**
   * The item log and dispatch counts as they stood when the outermost run on this
   * context began. A checkpoint persists these rather than the live values, because a
   * resumed run starts that run over: its recorded steps replay and re-append their
   * items, so the log must not already hold them. Unset between runs, and kept after a
   * run that failed — that run is what a resume repeats.
   * @internal
   */
  /** @internal Active cassette turn session, shared with child contexts by reference (spec 39). */
  cassetteTurn?: CassetteTurnSession;
  /** @internal True once this context has diverged and transitioned to live execution (spec 39). */
  cassetteTainted = false;
  /** @internal Per-call collector inherited by suppressed nested runs inside `tool.execute` (spec 39). */
  readonly cassetteCollector?: CassetteToolCollector;
  private _baseline?: RunBaseline;

  constructor(opts: {
    harness: AgentHarnessContract;
    parent?: Context;
    isolateNamespaces?: boolean;
    /** Charge this context's usage to `parent` as it is spent. Default `true`. */
    rollUpUsage?: boolean;
    items?: Item[];
    state?: unknown;
    threadId?: string;
    resourceId?: string;
    span?: Span;
    channelStore?: ChannelStore;
    checkpointFn?: (ctx: Context) => Promise<void>;
    /** Path node this context's steps hang under (inParallel/spawn children inherit one; see `branchPath`). */
    path?: PathNode;
    /** The execution's completion ledger, shared with children by reference. */
    ledger?: StepLedger;
    /** Active cassette turn session, inherited from `parent` when omitted. */
    cassetteTurn?: CassetteTurnSession;
    /** Per-call cassette collector, inherited from `parent` when omitted. */
    cassetteCollector?: CassetteToolCollector;
    layers?: ContextLayer[];
    unifiedTools?: ReadonlyArray<Tool>;
    itemSchemas?: ItemSchemaRegistry;
    cwdState?: CwdState;
    _broadcaster?: EventBroadcaster;
    /**
     * Pre-chosen context id. When set, the ContextImpl adopts this id instead
     * of generating a fresh UUID. Used by `executeSpawn` so the child's
     * `ctx.id` matches the `executionId` keyed into the layer-state store —
     * otherwise writes via `ctx.context[layerId].state` land on one id while
     * spawn's `onReturn` reads from another, silently losing the update.
     */
    id?: string;
  }) {
    const parentImpl = opts.parent instanceof ContextImpl ? opts.parent : null;
    this.cassetteTurn = opts.cassetteTurn ?? parentImpl?.cassetteTurn;
    this.cassetteCollector = opts.cassetteCollector ?? parentImpl?.cassetteCollector;
    this.cassetteTainted = parentImpl?.cassetteTainted ?? false;
    this.id =
      opts.id ??
      (this.cassetteTurn && !this.cassetteCollector
        ? this.cassetteTurn.idFactory('ctx', opts.path?.toString() ?? '')
        : crypto.randomUUID());
    this._createdAt = Date.now();
    this.harness = opts.harness;
    this.state = opts.state ?? {};
    this.parent = opts.parent ?? null;
    this.isolateNamespaces = opts.isolateNamespaces ?? false;
    this.usageParent = opts.rollUpUsage === false ? null : this.parent;
    this.depth = this.parent ? this.parent.depth + 1 : 0;
    this.span = opts.span ?? new NoopSpan();
    this.threadId = opts.threadId ?? crypto.randomUUID();
    this.resourceId = opts.resourceId;
    this.channelStore = opts.channelStore;
    this._checkpointFn = opts.checkpointFn;
    this._node = opts.path ?? new PathNode(undefined, '');
    this.ledger = opts.ledger;
    this.layers = opts.layers;
    this.unifiedTools = opts.unifiedTools;
    this.itemSchemas = opts.itemSchemas ?? defaultItemSchemaRegistry;
    this.cwdState = opts.cwdState ?? {
      cwd: process.cwd(),
    };
    this._broadcaster = opts._broadcaster;

    const log = new ItemLogImpl(this.itemSchemas, (item) => this.presentation?.push(item));
    if (opts.items) {
      for (const item of opts.items) {
        log.append(item);
      }
    }
    this.namespaceInput = opts.items ?? [];
    this.itemLog = log;
    this.log = log;

    // Join the parent's abort cascade last, so the child is fully constructed
    // before an already-aborted parent aborts it.
    if (this.parent instanceof ContextImpl) {
      this.parent.adoptChild(this);
    }
  }

  /**
   * @internal
   * Register `child` for the abort cascade. A child constructed under an
   * already-aborted parent is aborted immediately — otherwise a spawn issued
   * in the window between `abort()` and the interpreter noticing would run a
   * whole sub-agent that nothing can stop.
   */
  private adoptChild(child: ContextImpl): void {
    if (this._aborted) {
      child.abort(this._abortReason ?? 'parent context aborted');
      return;
    }
    this._children.add(child);
  }

  /**
   * @internal
   * Leave the parent's abort cascade. Called by the interpreter when a spawn
   * child or inParallel path settles — a finished child has nothing left to cancel,
   * and holding it would leak for the remaining life of the parent.
   */
  detachFromParent(): void {
    if (this.parent instanceof ContextImpl) {
      this.parent._children.delete(this);
    }
  }

  /**
   * @internal
   * Live child contexts, in registration order. Consumed by
   * `AgentHarness.cancel` to walk the execution tree depth-first.
   */
  get children(): ReadonlyArray<ContextImpl> {
    return [
      ...this._children,
    ];
  }

  get elapsed(): number {
    return Date.now() - this._createdAt;
  }

  get aborted(): boolean {
    return this._aborted;
  }

  get fs(): FsAdapter {
    return this.harness.fs;
  }

  get shell(): AgentHarnessContract['shell'] {
    return this.harness.shell;
  }

  get subprocess(): AgentHarnessContract['subprocess'] {
    return this.harness.subprocess;
  }

  get adapters(): AgentHarnessContract['adapters'] {
    return this.harness.adapters;
  }

  get contentNow(): (() => number) | undefined {
    return this.cassetteTurn?.contentNow;
  }

  get contentTzOffsetMinutes(): number | undefined {
    return this.cassetteTurn?.tzOffsetMinutes;
  }

  get memoizeEmbed(): Context['memoizeEmbed'] {
    const turn = this.cassetteTurn;
    if (!turn) {
      return undefined;
    }
    return (texts, embed) => turn.manager.memoizeEmbed(turn, texts, embed);
  }

  get context(): ContextData {
    if (this.contextNamespace !== undefined || this._lane?.harnessFacade !== undefined) {
      return this.layers ? buildContextData(this.layers, this) : EMPTY_CONTEXT;
    }
    if (!this._contextData) {
      this._contextData = this.layers ? buildContextData(this.layers, this) : EMPTY_CONTEXT;
    }
    return this._contextData;
  }

  recv<T>(
    ch: Channel<T>,
    opts?: {
      timeout?: number;
    },
  ): Promise<T> {
    if (!this.channelStore) {
      return Promise.reject(new Error('No channel store configured'));
    }
    this.channelStore.claim(ch, rootIdOf(this));
    return this.channelStore.recv(ch, opts?.timeout, this._abortController.signal);
  }

  send<T>(ch: Channel<T>, value: NoInfer<T>): Promise<void> {
    if (!this.channelStore) {
      return Promise.reject(new Error('No channel store configured'));
    }
    // Internal sender: back-pressured on full queue channels (default 30s →
    // channel_timeout); aborting this context rejects a parked send with
    // 'cancelled' via the shared abort signal.
    this.channelStore.claim(ch, rootIdOf(this));
    return this.channelStore.send(ch, value, {
      signal: this._abortController.signal,
    });
  }

  tryRecv<T>(ch: Channel<T>): T | null {
    if (!this.channelStore) {
      throw new Error('No channel store configured');
    }
    this.channelStore.claim(ch, rootIdOf(this));
    return this.channelStore.tryRecv(ch);
  }

  async checkpoint(): Promise<void> {
    if (this._checkpointFn) {
      await this._checkpointFn(this);
    }
  }

  complete<T>(value: T): void {
    this._completed = true;
    this._completionValue = value;
  }

  get completed(): boolean {
    return this._completed;
  }

  get completionValue(): unknown {
    return this._completionValue;
  }

  get abortReason(): string | undefined {
    return this._abortReason;
  }

  abort(reason?: string): void {
    if (this._aborted) {
      // Idempotent (spec 09): the first abort owns the reason, and the signal
      // has already fired — re-firing it would be a no-op anyway.
      return;
    }
    this._aborted = true;
    this._abortReason = reason;
    // Reject everything blocked on this context (channel recv waiters,
    // parked back-pressure senders) with { kind: 'cancelled' }.
    this._abortController.abort(reason ?? 'context aborted');
    // Cascade to live children (inParallel paths, spawn children). The registry is
    // cleared first so a child's own `detachFromParent()` during its unwind
    // cannot mutate the set we are iterating.
    const children = [
      ...this._children,
    ];
    this._children.clear();
    for (const child of children) {
      child.abort(reason ?? 'parent context aborted');
    }
  }

  /**
   * @internal
   * Abort signal scoped to this context. Channel operations register on it
   * so `abort()` rejects them promptly. Not part of the public Context
   * interface.
   */
  get abortSignal(): AbortSignal {
    return this._abortController.signal;
  }

  /**
   * @internal
   * Register `frame` as in flight and return the lane its step runs on: a view of
   * this context that shares everything except its execution path and the record of
   * items appended through it. `execute()` hands the lane to the step, so steps the
   * step dispatches hang under its path no matter how other dispatches on this context
   * interleave. The occurrence ordinal is taken here, at dispatch, never at settle.
   */
  enterStep(frame: FrontierFrame, kind?: string, namespace?: string): ContextImpl {
    const parent = this._node;
    parent.noteChild();
    const occurrence = parent.counts.get(frame.stepId) ?? this.takeRestored(parent, frame.stepId);
    parent.counts.set(frame.stepId, occurrence + 1);
    this._counted.add(parent);
    this._inFlight.add(frame);
    const outer =
      this.parent instanceof ContextImpl && this.parent.threadId === this.threadId
        ? this.parent
        : undefined;
    const enclosing = outer?._lane?.appended;
    return laneOf(this, {
      node: new PathNode(parent, `/${frame.stepId}#${occurrence}`, namespace !== undefined),
      parent,
      occurrence,
      slot: parent.nextSlot++,
      stepId: frame.stepId,
      kind,
      namespace,
      inputHash: this.ledger ? hashStepInput(frame.input) : undefined,
      recorded: true,
      ...(this._lane?.propagateHarnessFacade && {
        harnessFacade: this._lane.harnessFacade,
        propagateHarnessFacade: true,
      }),
      cassetteCollector: this._lane?.cassetteCollector ?? this.cassetteCollector,
      boundaryOrdinals: new Map(),
      appended: new AppendRecord(
        this._lane?.appended,
        this.isolateNamespaces ? undefined : enclosing,
        this.isolateNamespaces && this.ledger && outer?.ledger === this.ledger
          ? enclosing
          : undefined,
      ),
    });
  }

  /** @internal Reset per-attempt boundary ordinals before a step retry (spec 39). */
  resetBoundaryOrdinals(): void {
    if (this._lane) {
      this._lane.boundaryOrdinals?.clear();
    } else {
      this._rootBoundaryOrdinals.clear();
    }
  }

  /** @internal Synchronous per-lane ordinal counter for `decide#` / `layer:...#` (resets per dispatch attempt). */
  nextBoundaryOrdinal(prefix: string): number {
    if (this._lane) {
      let map = this._lane.boundaryOrdinals;
      if (!map) {
        map = new Map();
        this._lane.boundaryOrdinals = map;
      }
      const n = map.get(prefix) ?? 0;
      map.set(prefix, n + 1);
      return n;
    }
    const n = this._rootBoundaryOrdinals.get(prefix) ?? 0;
    this._rootBoundaryOrdinals.set(prefix, n + 1);
    return n;
  }

  private readonly _rootBoundaryOrdinals = new Map<string, number>();

  /**
   * @internal
   * Per-call forwarding lane view for `tool.execute`: holds only `harnessFacade` and
   * `cassetteCollector` as own fields and forwards every read/write of mutable `Lane`
   * fields to the underlying round lane.
   */
  enterToolView(facade: AgentHarnessContract, collector: CassetteToolCollector): ContextImpl {
    const baseLane = this._lane;
    const forwardingLane: Lane = baseLane
      ? new Proxy(baseLane, {
          get(target, prop, receiver) {
            if (prop === 'harnessFacade') {
              return facade;
            }
            if (prop === 'propagateHarnessFacade') {
              return undefined;
            }
            if (prop === 'cassetteCollector') {
              return collector;
            }
            return Reflect.get(target, prop, receiver);
          },
          set(target, prop, value, receiver) {
            return Reflect.set(target, prop, value, receiver);
          },
        })
      : {
          node: this._node,
          parent: this._node,
          occurrence: 0,
          slot: 0,
          stepId: '',
          inputHash: undefined,
          recorded: true,
          harnessFacade: facade,
          cassetteCollector: collector,
          appended: new AppendRecord(),
        };
    return laneOf(this, forwardingLane);
  }

  /** @internal Forwarding lane carrying `collector` (and optional layer-capture facade) for suppressed nested calls. */
  enterSuppressedLane(
    collector: CassetteToolCollector,
    harnessFacade?: Context['harness'],
  ): ContextImpl {
    const baseLane = this._lane;
    const propagate: true | undefined = harnessFacade !== undefined ? true : undefined;
    const forwardingLane: Lane = baseLane
      ? new Proxy(baseLane, {
          get(target, prop, receiver) {
            if (prop === 'harnessFacade') {
              return harnessFacade;
            }
            if (prop === 'propagateHarnessFacade') {
              return propagate;
            }
            if (prop === 'cassetteCollector') {
              return collector;
            }
            return Reflect.get(target, prop, receiver);
          },
          set(target, prop, value, receiver) {
            return Reflect.set(target, prop, value, receiver);
          },
        })
      : {
          node: this._node,
          parent: this._node,
          occurrence: 0,
          slot: 0,
          stepId: '',
          inputHash: undefined,
          recorded: true,
          harnessFacade,
          propagateHarnessFacade: propagate,
          cassetteCollector: collector,
          appended: new AppendRecord(),
        };
    return laneOf(this, forwardingLane);
  }

  /**
   * @internal
   * Mark this lane's step as kept out of the ledger (`durable: false`, `schedule`, a
   * failed `replayKey`), so nothing running inside it records under its identity.
   */
  skipLedger(): void {
    if (this._lane) {
      this._lane.recorded = false;
    }
  }

  /**
   * @internal
   * The dispatch this lane belongs to, or undefined on the context itself and on a
   * lane kept out of the ledger. Lets code running inside a step (the model loop's
   * rounds) record under the step's identity.
   */
  currentDispatch():
    | {
        path: string;
        stepId: string;
        inputHash: string | undefined;
      }
    | undefined {
    const lane = this._lane;
    return lane?.recorded
      ? {
          path: lane.node.path,
          stepId: lane.stepId,
          inputHash: lane.inputHash,
        }
      : undefined;
  }

  /** The step whose native or ACP handler is running on this lane. */
  currentKind(): string | undefined {
    return this._lane?.kind;
  }

  /** The dispatch's place among its parent's children, independent of step id. */
  dispatchSlot(): string | undefined {
    const lane = this._lane;
    return lane ? `${lane.parent.path}/wait-child:${lane.slot}` : undefined;
  }

  /**
   * @internal
   * The execution path of the step this lane belongs to — the ledger key identifying
   * this exact dispatch. Stable across a replay given the same control flow, which is
   * what lets a resumed run line recorded outputs up with the steps that produced them.
   */
  currentPath(): string {
    return this._node.path;
  }

  /** Keep step IDs with path punctuation distinct from actual branch boundaries. */
  dispatchPath(): readonly string[] {
    return this._node.segments();
  }

  /** Use the exact live writer and cancellation path in a storage-side check. */
  writerGuard(): StorageGuard {
    const executionId = rootIdOf(this);
    const path = this.dispatchPath();
    return {
      key: leaseKey(this.threadId),
      check: (stored) =>
        !this.aborted && this.ledger?.ownsWriter(stored, executionId, path) === true,
    };
  }

  namedWriterGuard(): StorageGuard | undefined {
    return this.contextNamespace === undefined ? undefined : this.writerGuard();
  }

  ownsLayerState(): boolean {
    const lane = this._lane;
    return lane?.draft !== undefined && !lane.sealed && !this.aborted;
  }

  layerStorage(id: string): ScopedStorage | undefined {
    const lane = this._lane;
    const name = lane?.namespace;
    const owner = this.namespaceOwner();
    const layer = this.layers?.find((layer) => layer.id === id);
    const { storage: backing } = frameworkCast<{
      storage?: StorageAdapter;
    }>(this.harness.config);
    const storage = owner.namespaceStorage ?? backing;
    if (
      name === undefined ||
      !layer ||
      !storage?.swapGuarded ||
      !this.ownsLayerState() ||
      this.ledger?.writerTerm === undefined
    ) {
      return undefined;
    }
    return createScopedStorage(storage, id, {
      key: resolveScopeKey(this.baseLayer(layer).scope, {
        executionId: this.id,
        layerStateId: layerStateId(this),
        threadId: this.threadId,
        resourceId: this.resourceId,
      }),
      namespace: name,
      guard: this.layerWriterGuard(() => this.ownsLayerState()),
    });
  }

  layerWriterGuard(open: () => boolean = () => true): StorageGuard {
    const writer = this.writerGuard();
    if (this.namespaceOwner().isolateNamespaces) {
      // Private rows reach durable storage only through the fenced step receipt.
      return {
        key: writer.key,
        check: () => open() && !this.aborted,
      };
    }
    return {
      key: writer.key,
      check: (value) => open() && writer.check(value),
    };
  }

  /** Mark a child sent through an adapter, where it may run outside this context. */
  noteChildDispatch(): void {
    this._node.noteChild();
  }

  /** Whether retrying this lane would dispatch a subtree again. */
  hasChildDispatch(): boolean {
    return this._node.hasChild;
  }

  /**
   * @internal
   * A path node under this lane's path, for an inParallel/spawn child context to hang
   * its steps under. The child's path string is built only if something reads it.
   */
  branchPath(segment: string, namespaceBoundary = false): PathNode {
    return new PathNode(this._node, segment, false, namespaceBoundary);
  }

  /**
   * @internal
   * Items appended to the item log through this lane, including by steps it
   * dispatched on the same context. Empty on the context itself.
   */
  itemNamespaces(): NonNullable<StepLedgerEntry['itemNamespaces']> {
    return this._lane?.appended.namespaces ?? [];
  }

  namespaceStates(): ReadonlyMap<string, NamespaceCommit> | undefined {
    return this._lane?.appended.states;
  }

  namespaceStateMissing(): boolean {
    return this._lane?.appended.missingState === true;
  }

  skipNamespaceState(): void {
    this._lane?.appended.miss();
  }

  carryNamespace(name: string, commit: NamespaceCommit): void {
    this._lane?.appended.carry(name, commit);
  }

  closeNamespaceLayers(name: string, ids: ReadonlySet<string>): void {
    const prior = this.namespaceOwner().namespaceCommits.get(name);
    if (prior) {
      this._lane?.appended.stage(name, {
        ...prior,
        layers: prior.layers.filter(([id]) => !ids.has(id)),
        targets: prior.targets?.filter(([id]) => !ids.has(id)),
      });
    }
  }

  namespaceOwner(): ContextImpl {
    let owner = laneTargets.get(this) ?? this;
    while (
      !owner.isolateNamespaces &&
      owner.parent instanceof ContextImpl &&
      owner.parent.threadId === this.threadId
    ) {
      owner = laneTargets.get(owner.parent) ?? owner.parent;
    }
    return owner;
  }

  namespacePath(): string | undefined {
    const owner = this.namespaceOwner();
    return owner.isolateNamespaces ? JSON.stringify(owner.dispatchPath()) : undefined;
  }

  get namespaceBoundaryId(): string | undefined {
    const owner = this.namespaceOwner();
    if (!owner.isolateNamespaces) {
      return undefined;
    }
    return owner.ledger?.writerTerm === undefined
      ? owner.id
      : JSON.stringify([
          rootIdOf(owner),
          owner.dispatchPath(),
        ]);
  }

  get hasNamedContext(): boolean {
    return this.logs.size > 0 || this.layerNamespaces.size > 0;
  }

  /** The inline child checkpoints to the execution whose ledger it shares. */
  checkpointOwner(): ContextImpl {
    let owner = laneTargets.get(this) ?? this;
    while (
      this.ledger &&
      owner.parent instanceof ContextImpl &&
      owner.parent.ledger === this.ledger
    ) {
      owner = laneTargets.get(owner.parent) ?? owner.parent;
    }
    return owner;
  }

  /** Serialize writers of a named log and its layer state. Nested steps cannot wait on a writer. */
  async writeNamespace<T>(name: string, run: () => Promise<T>): Promise<T> {
    if (this.cassetteCollector && !this.cassetteCollector.settled) {
      this.cassetteCollector.nonReplayable = true;
    }
    const writers = this.namespaceOwner().namespaceWriters;
    const prior = writers.get(name);
    if (prior && this._node.insideNamespace()) {
      throw new NoeticConfigError({
        code: 'WORKFLOW_VALIDATION_FAILED',
        message: `A nested step cannot wait for context '${name}'.`,
        hint: 'Run the named step after its caller finishes.',
      });
    }
    const { promise: done, resolve } = Promise.withResolvers<void>();
    const tail = prior ? prior.then(() => done) : done;
    writers.set(name, tail);
    try {
      await prior;
      return await run();
    } finally {
      resolve();
      if (writers.get(name) === tail) {
        writers.delete(name);
      }
    }
  }

  pendingNamespace(name: string): Promise<void> | undefined {
    return this.namespaceOwner().namespaceWriters.get(name);
  }

  /** Keep named layer state while a scope using that name is open. */
  holdScopedLayers(
    layers: readonly ContextLayer[],
    prior: readonly ContextLayer[],
  ): {
    lineages: ReadonlySet<string>;
    release(): Map<string, Set<string>>;
  } {
    const users = this.namespaceOwner().scopedLayerUsers;
    const scope = {
      layers,
      prior,
      names: new Set<string>(),
      lineages: new Set<string>(),
    };
    this._node.layerScope = scope;
    return {
      lineages: scope.lineages,
      release: () => {
        this._node.layerScope = undefined;
        const done = new Map<string, Set<string>>();
        for (const name of scope.names) {
          const ids = new Set<string>();
          for (const { id } of layers) {
            const key = scopedLayerKey(name, id);
            const count = users.get(key) ?? 0;
            if (count <= 1) {
              users.delete(key);
              ids.add(id);
            } else {
              users.set(key, count - 1);
            }
          }
          if (ids.size) {
            done.set(name, ids);
          }
        }
        return done;
      },
    };
  }

  useScopedLayers(name: string): void {
    if (this.cassetteCollector && !this.cassetteCollector.settled) {
      this.cassetteCollector.nonReplayable = true;
    }
    const users = this.namespaceOwner().scopedLayerUsers;
    for (const scope of this._node.layerScopes()) {
      if (scope.names.has(name)) {
        continue;
      }
      scope.names.add(name);
      for (const { id } of scope.layers) {
        const key = scopedLayerKey(name, id);
        users.set(key, (users.get(key) ?? 0) + 1);
      }
    }
  }

  noteScopedLineage(key: string): void {
    for (const scope of this._node.layerScopes()) {
      scope.lineages.add(key);
    }
  }

  baseLayer(layer: ContextLayer): ContextLayer {
    let base = layer;
    for (const scope of this._node.layerScopes()) {
      base = scope.prior.find(({ id }) => id === layer.id) ?? base;
    }
    return base;
  }

  scopedLayerCount(name: string, id: string): number {
    return this.namespaceOwner().scopedLayerUsers.get(scopedLayerKey(name, id)) ?? 0;
  }

  setNamespaceLayers(layers: ContextLayer[]): void {
    if (this._lane) {
      this._lane.layers = layers;
    }
  }

  logFor(namespace: string | undefined): ItemLogImpl {
    if (namespace === undefined) {
      return this.log;
    }
    const owner = this.namespaceOwner();
    owner.presentation ??= [
      ...owner.log.items,
    ];
    let log = owner.logs.get(namespace);
    if (!log) {
      log = new ItemLogImpl(this.itemSchemas, (item) => owner.presentation?.push(item), true);
      owner.logs.set(namespace, log);
    }
    if (!owner.fed.has(namespace)) {
      owner.fed.add(namespace);
      log.replace([
        ...log.items,
        ...owner.namespaceInput,
      ]);
    }
    return log;
  }

  responseItems(): readonly Item[] {
    return this.presentation ? Object.freeze(this.responseHistory() ?? []) : this.itemLog.items;
  }

  responseHistory(): Item[] | undefined {
    return this.presentation?.filter((item) => !this.hiddenHistory?.has(item));
  }

  loadResponseHistory(items: readonly Item[] | undefined): void {
    this.presentation = items && [
      ...items,
    ];
    this.hiddenHistory?.clear();
  }

  namespaceItems(): Record<string, Item[]> {
    return Object.fromEntries(
      [
        ...this.logs,
      ].map(([name, log]) => [
        `:${name}`,
        [
          ...log.items,
        ],
      ]),
    );
  }

  loadNamespaceItems(items: Record<string, Item[]>): void {
    this.logs.clear();
    this.fed.clear();
    this.namedHistory?.clear();
    for (const [key, saved] of Object.entries(items)) {
      const log = new ItemLogImpl(this.itemSchemas, (item) => this.presentation?.push(item), true);
      log.replace(saved);
      this.logs.set(key.slice(1), log);
    }
  }

  appendToLog(item: Item, namespace: string | undefined, emitted = false): void {
    const lane = this._lane;
    if (namespace !== undefined && lane?.namespace === namespace && !this.ownsLayerState()) {
      return;
    }
    const log =
      lane?.namespace === namespace
        ? (lane?.draft ?? this.logFor(namespace))
        : this.logFor(namespace);
    log.useSchemas(this.itemSchemas ?? defaultItemSchemaRegistry);
    log.append(item);
    const saved = log.items[log.items.length - 1];
    lane?.appended.add(saved, namespace);
    if (emitted) {
      lane?.appended.markEmitted(saved, namespace);
    }
  }

  /** A branch may finish the turn before a losing sibling's hooks return. */
  stageNamedItems(): void {
    const lane = this._lane;
    if (lane?.namespace === undefined) {
      return;
    }
    lane.draft = new ItemLogImpl(this.itemSchemas, undefined, true);
    lane.appended.hold(lane.namespace);
  }

  closeNamedItems(): void {
    if (this._lane) {
      this._lane.draft = undefined;
      this._lane.events = undefined;
    }
  }

  /** Progress stays live. A named writer publishes completion only on acceptance. */
  emitFromWriter(sink: EventBroadcaster, event: StreamEvent): void {
    const final =
      event.source === 'sdk'
        ? event.type.endsWith('.done') ||
          event.type === 'response.completed' ||
          event.type === 'response.incomplete' ||
          event.type === 'response.failed'
        : event.type.endsWith(':item_appended') || event.type.endsWith(':decision_completed');
    if (!final) {
      sink.emit(event);
    } else if (this._lane && this.ownsLayerState()) {
      this._lane.events ??= [];
      this._lane.events.push({
        sink,
        event,
      });
    }
  }

  /** A rejected model attempt can drop its completions without touching earlier work. */
  discardCompletions(): (() => void) | undefined {
    const lane = this._lane;
    if (lane?.namespace === undefined) {
      return undefined;
    }
    const from = lane.events?.length ?? 0;
    return () => {
      if (lane.events) {
        lane.events.length = from;
      }
    };
  }

  /** Save the point to which a retry may discard speculative named items. */
  markNamedItems(): () => void {
    const lane = this._lane;
    const draft = lane?.draft;
    const name = lane?.namespace;
    const end = draft?.items.length ?? 0;
    const from = lane?.appended.items.length ?? 0;
    const discard = this.discardCompletions();
    return () => {
      if (name !== undefined && draft && lane) {
        draft.truncate(end);
        lane.appended.dropSince(name, from);
        discard?.();
      }
    };
  }

  sealNamedState(): void {
    const lane = this._lane;
    if (lane?.draft) {
      lane.sealed = true;
      const events = lane.events ?? [];
      const ready = new Set(events.map(({ event }) => completeItemId(event)));
      for (const item of lane.appended.items) {
        if ('id' in item && typeof item.id === 'string' && ready.delete(item.id)) {
          lane.appended.markEmitted(item, lane.namespace);
        }
      }
      if (lane.kind === 'acp-agent') {
        // The ACP bridge gives streamed items their own display IDs.
        for (const { event } of events) {
          const id = completeItemId(event);
          if (id !== undefined && ready.delete(id)) {
            const item = ItemSchema.safeParse(event.data.item);
            if (item.success) {
              lane.appended.addDisplay(id, item.data);
            }
          }
        }
      }
    }
  }

  acceptNamedItems(): void {
    const lane = this._lane;
    if (!lane?.draft) {
      return;
    }
    const items = new Map(lane.appended.display);
    for (const [index, item] of lane.appended.items.entries()) {
      const named = lane.appended.namespaces[index];
      if (named && named[0] === lane.namespace) {
        const saved = this.putNamedHistory(named, item);
        if ('id' in saved && typeof saved.id === 'string') {
          items.set(saved.id, saved);
        }
      }
    }
    lane.draft = undefined;
    lane.appended.release();
    const events = lane.events;
    lane.events = undefined;
    for (const { sink, event } of events ?? []) {
      if (event.source === 'sdk') {
        const id = completeItemId(event);
        markDeferredItem(event, id === undefined ? undefined : items.get(id));
      }
      sink.emit(event);
    }
  }

  displayItems(): Item[] | undefined {
    const items = this._lane?.appended.display;
    return (
      items && [
        ...items.values(),
      ]
    );
  }

  carryDisplay(item: Item): void {
    if ('id' in item && typeof item.id === 'string') {
      this._lane?.appended.addDisplay(item.id, item);
    }
  }

  /** Keep one copy of the item even when several ledger receipts carry it. */
  putNamedHistory(
    [name, id]: [
      string,
      string,
    ],
    item: Item,
    hidden = false,
  ): Item {
    const owner = this.namespaceOwner();
    owner.namedHistory ??= new Map();
    let saved = owner.namedHistory.get(id);
    if (!saved) {
      const log = this.logFor(name);
      log.useSchemas(this.itemSchemas ?? defaultItemSchemaRegistry);
      log.append(item);
      saved = log.items[log.items.length - 1];
      owner.namedHistory.set(id, saved);
      if (hidden) {
        owner.hiddenHistory ??= new Set();
        owner.hiddenHistory.add(saved);
      }
    }
    if (!hidden) {
      owner.hiddenHistory?.delete(saved);
    }
    return saved;
  }

  replayNamedItem(
    named: [
      string,
      string,
    ],
    item: Item,
    emitted: boolean,
  ): void {
    const saved = this.putNamedHistory(named, item);
    this._lane?.appended.add(saved, named[0], named[1]);
    if (emitted) {
      this._lane?.appended.markEmitted(saved, named[0]);
    }
  }

  appendedItems(): Item[] {
    return [
      ...(this._lane?.appended.items ?? []),
    ];
  }

  /**
   * @internal
   * Indices into `appendedItems()` of the items appended through `appendEmitted`, which
   * a replay streams again under the harness's `emitItemsOnReplay`.
   */
  emittedIndices(): number[] {
    const record = this._lane?.appended;
    if (!record) {
      return [];
    }
    return record.items.flatMap((item, i) =>
      record.emitted.has(item)
        ? [
            i,
          ]
        : [],
    );
  }

  /**
   * @internal
   * Accept the final items of these custom item types in this context's log from now
   * on (spec 34). Contexts created from this one afterwards inherit the wider registry,
   * and a lane widens the context it views. A checkpoint records the types, so a
   * restore can accept a stored log that holds them before any step runs.
   */
  allowItemTypes(types: ReadonlyArray<string>): void {
    const added = types.filter((type) => !this._customItemTypes.has(type));
    if (added.length === 0) {
      return;
    }
    for (const type of added) {
      this._customItemTypes.add(type);
    }
    this.extendItemSchemas({
      items: customItemGates(added),
    });
  }

  extendItemSchemas(extensions: ItemSchemaRegistry['extensions']): void {
    const registry = (this.itemSchemas ?? defaultItemSchemaRegistry).extend(extensions);
    this.itemSchemas = registry;
    this.log.useSchemas(registry);
  }

  /** @internal The custom item types this context accepts, for a checkpoint to record. */
  customItemTypes(): string[] {
    return [
      ...this._customItemTypes,
    ];
  }

  /**
   * @internal
   * Append an item a step emitted (`step.emitItems`), marking it in this lane's record
   * and every record above it, so the ledger entry that holds it knows to stream it
   * again on replay.
   */
  appendEmitted(item: Item): void {
    this.itemLog.append(item);
    const items = this.itemLog.items;
    this._lane?.appended.markEmitted(items[items.length - 1], this.contextNamespace);
  }

  /**
   * @internal
   * Drop `frame` from the in-flight set. Called when its step resolves, success or
   * failure.
   */
  leaveStep(frame: FrontierFrame): void {
    this._inFlight.delete(frame);
    // Nothing dispatches under a finished step's path again, so the counts beneath it
    // are dead weight. Its own count lives in its parent node and stays: the next
    // dispatch of the same step id needs it.
    const lane = this._lane;
    if (lane) {
      lane.node.counts.clear();
      this._counted.delete(lane.node);
    }
  }

  /**
   * @internal
   * Give back this lane's ordinal after its step failed, so a retry runs at the same
   * path. A resumed run never sees the failed attempt — nothing records a failure — so
   * without this a retry would take the next ordinal and every later dispatch would sit
   * one position past where the resume looks for it. Only the latest dispatch of a key
   * can give its ordinal back; once a later one has taken the next, the ordinal stays.
   */
  releaseDispatch(): void {
    const lane = this._lane;
    if (!lane || lane.parent.counts.get(lane.stepId) !== lane.occurrence + 1) {
      return;
    }
    lane.parent.counts.set(lane.stepId, lane.occurrence);
    lane.node.counts.clear();
    this._counted.delete(lane.node);
    if (this._restored.size === 0) {
      return;
    }
    const beneath = `${lane.node.path}/`;
    for (const key of [
      ...this._restored.keys(),
    ]) {
      if (key.startsWith(beneath)) {
        this._restored.delete(key);
      }
    }
  }

  /**
   * @internal
   * Mark the start of the outermost run on this context. See `_baseline`.
   */
  beginRun(): void {
    this._baseline = {
      items: [
        ...this.itemLog.items,
      ],
      occurrences: this.liveCounts(),
      namespaceItems: this.namespaceItems(),
      responseItems: this.responseHistory(),
    };
  }

  /**
   * @internal
   * Mark a run as finished, so checkpoints record the live log and counts again.
   */
  endRun(): void {
    this._baseline = undefined;
  }

  /**
   * @internal
   * What a checkpoint persists for the item log and dispatch counts — see `_baseline`.
   */
  runBaseline(): RunBaseline {
    return (
      this._baseline ?? {
        items: [
          ...this.itemLog.items,
        ],
        occurrences: this.liveCounts(),
        namespaceItems: this.namespaceItems(),
        responseItems: this.responseHistory(),
      }
    );
  }

  /**
   * @internal
   * Whether a run on this context began and never finished — it failed, or is in
   * flight. A run starting now repeats it.
   */
  hasUnfinishedRun(): boolean {
    return this._baseline !== undefined;
  }

  /**
   * @internal
   * Stand the context back at a stored run baseline: the item log and dispatch counts
   * a checkpoint recorded. For a run retried in place, which must see what a resume on
   * a new harness would — not the items and counts its failed attempt left in memory.
   */
  rebase(baseline: RunBaseline): void {
    this.log.replace(baseline.items);
    this.loadNamespaceItems(baseline.namespaceItems ?? {});
    this.loadResponseHistory(baseline.responseItems);
    for (const node of this._counted) {
      node.counts.clear();
    }
    this._counted.clear();
    this._restored.clear();
    this.restoreOccurrences(baseline.occurrences);
  }

  /**
   * @internal
   * Seed the dispatch counts a restored run starts from, so a resumed context numbers
   * its dispatches where the recorded run did rather than from zero.
   */
  restoreOccurrences(occurrences: Record<string, number>): void {
    for (const [key, count] of Object.entries(occurrences)) {
      this._restored.set(key, count);
    }
  }

  /**
   * Every live dispatch count, keyed `<parent path>/<step id>` — the form checkpoints
   * persist and `restoreOccurrences` reads back.
   */
  private liveCounts(): Record<string, number> {
    const counts: Record<string, number> = Object.fromEntries(this._restored);
    for (const node of this._counted) {
      for (const [stepId, count] of node.counts) {
        counts[`${node.path}/${stepId}`] = count;
      }
    }
    return counts;
  }

  /** The restored count for `stepId` under `parent`, consumed on first use; 0 when none. */
  private takeRestored(parent: PathNode, stepId: string): number {
    if (this._restored.size === 0) {
      return 0;
    }
    const key = `${parent.path}/${stepId}`;
    const count = this._restored.get(key);
    if (count === undefined) {
      return 0;
    }
    this._restored.delete(key);
    return count;
  }

  /**
   * @internal
   * Return a defensive copy of the current frontier. Consumed by the
   * checkpoint writer — see `AgentHarness.checkpoint`.
   */
  serialiseFrontier(): FrontierFrame[] {
    return [
      ...this._inFlight,
    ].map((frame) => ({
      stepId: frame.stepId,
      input: frame.input,
      state: frame.state,
    }));
  }
}

//#region Lanes

/** @internal Item log and dispatch counts at the start of a run — see `ContextImpl._baseline`. */
export interface RunBaseline {
  responseItems?: Item[];
  namespaceItems?: Record<string, Item[]>;
  items: Item[];
  occurrences: Record<string, number>;
}

/**
 * @internal
 * One point in the execution path tree: a context's root, or one dispatch. It
 * holds the dispatch counts for steps directly beneath it, keyed by step id, and
 * builds its path string only when something reads it. Deep recursion makes
 * paths long — each level adds a segment and its ids grow — so building every
 * dispatch's path eagerly cost time cubic in depth even when no ledger read it.
 */
export class PathNode {
  /** Dispatches beneath this path, by step id; the count is the next ordinal. */
  readonly counts = new Map<string, number>();
  private text?: string;
  hasChild = false;
  nextSlot = 0;
  layerScope?: LayerScope;

  constructor(
    private readonly parent: PathNode | undefined,
    private readonly segment: string,
    private readonly named = false,
    private readonly namespaceBoundary = false,
  ) {}

  insideNamespace(): boolean {
    for (
      let node: PathNode | undefined = this;
      node && !node.namespaceBoundary;
      node = node.parent
    ) {
      if (node.named) {
        return true;
      }
    }
    return false;
  }

  *layerScopes(): Iterable<LayerScope> {
    for (
      let node: PathNode | undefined = this;
      node && !node.namespaceBoundary;
      node = node.parent
    ) {
      if (node.layerScope) {
        yield node.layerScope;
      }
    }
  }

  noteChild(): void {
    for (let node: PathNode | undefined = this; node && !node.hasChild; node = node.parent) {
      node.hasChild = true;
    }
  }

  /** The full path: the parent's path plus this node's segment. Built once, on first read. */
  get path(): string {
    if (this.text === undefined) {
      this.text = (this.parent?.path ?? '') + this.segment;
    }
    return this.text;
  }

  segments(): string[] {
    const segments: string[] = [];
    for (let node: PathNode | undefined = this; node; node = node.parent) {
      if (node.segment) {
        segments.push(node.segment);
      }
    }
    return segments.reverse();
  }
}

interface LayerScope {
  layers: readonly ContextLayer[];
  prior: readonly ContextLayer[];
  names: Set<string>;
  lineages: Set<string>;
}

function scopedLayerKey(name: string, id: string): string {
  return JSON.stringify([
    name,
    id,
  ]);
}

/** One dispatch's view data. */
interface Lane {
  /** Execution path node: `<parent path>/<step id>#<ordinal>`. */
  node: PathNode;
  /** The node whose count this dispatch took its ordinal from. */
  parent: PathNode;
  occurrence: number;
  slot: number;
  stepId: string;
  kind?: string;
  namespace?: string;
  draft?: ItemLogImpl;
  events?: Array<{
    sink: EventBroadcaster;
    event: StreamEvent;
  }>;
  sealed?: true;
  layers?: ContextLayer[];
  /** `hashStepInput` of the step's input, taken only when the context has a ledger. */
  inputHash: string | undefined;
  /** False once the interpreter keeps this step out of the ledger — see `skipLedger`. */
  recorded: boolean;
  /** Per-call facade (non-inherited for tool views; inherited when `propagateHarnessFacade` is true). */
  harnessFacade?: AgentHarnessContract;
  /** True for transparent suppressed-lane layer-capture facades that must propagate across `enterStep`. */
  propagateHarnessFacade?: true;
  /** Per-call collector inherited across suppressed nested runs inside `tool.execute`. */
  cassetteCollector?: CassetteToolCollector;
  /** Per-attempt synchronous ordinal counters for `decide#` / `layer:...#`. */
  boundaryOrdinals?: Map<string, number>;
  appended: AppendRecord;
}

/**
 * Items appended through one lane. Each record also feeds its parent lane's, so a
 * composite step's record holds everything appended beneath it on the same context.
 */
class AppendRecord {
  readonly items: Item[] = [];
  /** The items among `items` a step emitted through `emitItems`. */
  readonly emitted = new Set<Item>();
  readonly namespaces: NonNullable<StepLedgerEntry['itemNamespaces']> = [];
  display?: Map<string, Item>;
  states?: Map<string, NamespaceCommit>;
  missingState = false;
  private held?: string;

  constructor(
    private readonly parent?: AppendRecord,
    private readonly namedParent?: AppendRecord,
    private readonly displayParent?: AppendRecord,
  ) {}

  private upstream(namespace?: string): AppendRecord | undefined {
    return this.parent ?? (namespace === undefined ? undefined : this.namedParent);
  }

  hold(name: string): void {
    this.held = name;
  }

  dropSince(name: string, start: number): void {
    for (let index = this.items.length - 1; index >= start; index--) {
      if (this.namespaces[index]?.[0] === name) {
        this.emitted.delete(this.items[index]);
        this.items.splice(index, 1);
        this.namespaces.splice(index, 1);
      }
    }
  }

  release(): void {
    const name = this.held;
    if (name === undefined) {
      return;
    }
    const parent = this.upstream(name);
    this.held = undefined;
    for (const [index, item] of this.items.entries()) {
      const named = this.namespaces[index];
      if (named?.[0] === name) {
        parent?.add(item, name, named[1]);
        if (this.emitted.has(item)) {
          this.forwardEmitted(item, name);
        }
      }
    }
    for (const [id, item] of this.display ?? []) {
      (parent ?? this.displayParent)?.addDisplay(id, item);
    }
  }

  addDisplay(id: string, item: Item): void {
    this.display ??= new Map();
    this.display.set(id, item);
    if (this.held === undefined) {
      (this.parent ?? this.namedParent ?? this.displayParent)?.addDisplay(id, item);
    }
  }

  miss(): void {
    if (!this.missingState) {
      this.missingState = true;
      (this.parent ?? this.namedParent)?.miss();
    }
  }

  stage(name: string, commit: NamespaceCommit): void {
    this.states ??= new Map();
    this.states.set(name, mergeNamespaceCommit(this.states.get(name), commit));
  }

  carry(name: string, commit: NamespaceCommit): void {
    this.stage(name, commit);
    this.upstream(name)?.carry(name, commit);
  }

  add(item: Item, namespace?: string, id?: string): void {
    const named =
      namespace === undefined
        ? null
        : ([
            namespace,
            id ?? crypto.randomUUID(),
          ] as const);
    this.items.push(item);
    this.namespaces.push(
      named && [
        named[0],
        named[1],
      ],
    );
    if (this.held === undefined || this.held !== namespace) {
      this.upstream(namespace)?.add(item, namespace, named?.[1]);
    }
  }

  markEmitted(item: Item, namespace?: string): void {
    this.emitted.add(item);
    if (this.held === undefined || this.held !== namespace) {
      this.forwardEmitted(item, namespace);
    }
  }

  private forwardEmitted(item: Item, namespace?: string): void {
    const parent = this.upstream(namespace);
    if (parent) {
      parent.markEmitted(item, namespace);
    } else if (
      namespace !== undefined &&
      this.displayParent &&
      'id' in item &&
      typeof item.id === 'string'
    ) {
      this.displayParent.addDisplay(item.id, item);
    }
  }
}

/** The context each lane views, so `laneOf` never stacks a proxy on a proxy. */
const laneTargets = new WeakMap<ContextImpl, ContextImpl>();

/** @internal The run's root context itself, one object for every lane that views it. */
export function liveRootOf(ctx: Context): Context {
  const root = rootOf(ctx);
  return root instanceof ContextImpl ? (laneTargets.get(root) ?? root) : root;
}

/**
 * A view of `ctx` that reads `lane` as its dispatch and forwards every other read and
 * write to the context itself, so state, usage, abort, and the in-flight set stay
 * shared. Its item log tracks each append for the ledger. Named writes wait in
 * the lane until the step commits. A Proxy rather than a subclass: steps assign `ctx.state` and friends
 * directly, and a copy would keep those writes to itself.
 */
function laneOf(ctx: ContextImpl, lane: Lane): ContextImpl {
  const target = laneTargets.get(ctx) ?? ctx;
  const itemLog: ItemLog = {
    get items() {
      const items = target.logFor(lane.namespace).items;
      return lane.draft?.items.length
        ? [
            ...items,
            ...lane.draft.items,
          ]
        : items;
    },
    append(item: Item) {
      view.appendToLog(item, lane.namespace);
    },
  };
  const view = new Proxy(target, {
    get(base, prop, receiver) {
      if (prop === '_node') {
        return lane.node;
      }
      if (prop === '_lane') {
        return lane;
      }
      if (prop === 'itemLog') {
        return itemLog;
      }
      if (prop === 'layers' && lane.layers) {
        return lane.layers;
      }
      if (prop === 'harness' && lane.harnessFacade) {
        return lane.harnessFacade;
      }
      if (prop === 'cassetteCollector') {
        return lane.cassetteCollector ?? base.cassetteCollector;
      }
      return Reflect.get(base, prop, receiver);
    },
    set(base, prop, value) {
      return Reflect.set(base, prop, value);
    },
  });
  laneTargets.set(view, target);
  return view;
}

/**
 * @internal
 * The context a lane views, or `ctx` itself when it is not a lane. For per-execution
 * caches keyed by context identity, which every lane of one context must share.
 */
export function laneBase(ctx: Context<ContextData>): Context<ContextData> {
  return ctx instanceof ContextImpl ? (laneTargets.get(ctx) ?? ctx) : ctx;
}

//#endregion
