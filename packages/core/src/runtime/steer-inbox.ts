import type {
  AgentHarnessContract,
  Context,
  ContextLayer,
  DeliveryMode,
  FunctionCallItem,
  HeldSteerPolicy,
  InputMessageItem,
  Item,
  SteerVerdict,
} from '@noetic-tools/types';
import { frameworkCast, SteerAction, SteerPoint } from '@noetic-tools/types';
import { ContextImpl, laneBase } from './context-impl';
import { withLateResultsTold } from './late-results';
import type { MessageQueue, QueuedMessage, SessionCtxExtension } from './message-queue';
import { inputToItems, isSteer } from './message-queue';

//#region Types

/** @internal Steers taken off the queue, waiting for the next model call. */
export interface StagedSteers {
  messageIds: string[];
  items: Item[];
  /** A layer asked for recall to run again once these are applied. */
  recall: boolean;
}

interface AppliedSteer {
  readonly message: QueuedMessage;
  /** What joins the conversation: the steer's items as the layers left them. */
  items: ReadonlyArray<Item>;
}

interface SteerInboxOpts {
  queue: MessageQueue;
  ctx: Context;
  layers: ContextLayer[];
  harness: AgentHarnessContract;
  emit: (eventType: string, data: Record<string, unknown>) => void;
  /** Told of each steer that the call took, to apply or drop it. */
  onTaken?: (messageId: string) => void;
  /** Whether an item with this id is already in the conversation. */
  inConversation: (itemId: string) => boolean;
}

//#endregion

//#region Public API

/**
 * @internal Open the steer inbox for a model call, or `undefined` when the call
 * runs outside a session. A context inherits its parent's session only when it
 * was spawned with `steers: 'forward'`; parallel paths and other spawns hold
 * steers until control returns to the session's own context.
 */
export function openSteerInbox(
  opts: Omit<SteerInboxOpts, 'queue' | 'ctx'> & {
    ctx: Context | undefined;
  },
): SteerInbox | undefined {
  const { ctx } = opts;
  if (!ctx) {
    return undefined;
  }
  const queue = findSessionQueue(ctx);
  if (!queue) {
    return undefined;
  }
  return new SteerInbox({
    ...opts,
    ctx,
    queue,
  });
}

/** @internal A call's hold on the steers of the turn it runs in. */
interface SteerHold {
  /** Whether the steers are this call's to take. */
  readonly mayTake: boolean;
  release(): void;
}

/**
 * @internal Claim the steers of the turn `ctx` runs in until released, or
 * `undefined` outside a session. An agent (`alone`) takes them only when no call
 * further out runs it, and nothing that runs inside it takes any.
 */
export function holdSteers(ctx: Context | undefined, alone = false): SteerHold | undefined {
  const queue = ctx && findSessionQueue(ctx);
  if (!queue) {
    return undefined;
  }
  const holds = HELD_QUEUES.get(queue) ?? new Set();
  HELD_QUEUES.set(queue, holds);
  const mayTake = alone
    ? holds.size === 0
    : ![
        ...holds,
      ].some((outer) => outer.alone);
  const hold = {
    alone,
  };
  holds.add(hold);
  return {
    mayTake,
    release: () => {
      holds.delete(hold);
    },
  };
}

/**
 * @internal Take the steers a replayed step or round had applied off the queue of its
 * session. A step above it that records in this run names them too.
 */
export function dropReplayedSteers(ctx: Context, messageIds: ReadonlyArray<string>): void {
  for (const messageId of messageIds) {
    noteSteer(ctx, messageId);
  }
  for (let current: Context | null = ctx; current; current = current.parent) {
    SESSION_QUEUES.get(laneBase(current))?.take(
      (message) => isSteer(message) && messageIds.includes(message.id),
    );
  }
}

/**
 * @internal The steers a running model call can take. The call offers queued
 * steers to the context layers at each steer point; those the layers apply are
 * staged and handed over before the next model call.
 */
export class SteerInbox {
  private staged: StagedSteers = {
    messageIds: [],
    items: [],
    recall: false,
  };
  /** The messages that `staged` holds. */
  private stagedMessages: QueuedMessage[] = [];
  /** Steers already reported as waiting on tool calls, so each is reported once. */
  private readonly reportedPending = new Set<string>();

  constructor(private readonly opts: SteerInboxOpts) {}

  subscribe(listener: () => void): () => void {
    return this.opts.queue.subscribe(listener);
  }

  /** See `MessageQueue.changes`. */
  get changes(): number {
    return this.opts.queue.changes;
  }

  hasQueued(): boolean {
    return this.queued().length > 0;
  }

  hasStaged(): boolean {
    return this.staged.messageIds.length > 0;
  }

  /**
   * Whether a steer that stopped the stream skips `pendingCalls`, which are now held. It is
   * applied already, but the model hears it only once the round ends: like a queued one, it
   * is put to the layers, whose `apply` skips the calls.
   */
  async skipsHeld(pendingCalls: ReadonlyArray<FunctionCallItem>): Promise<boolean> {
    for (const message of this.stagedMessages) {
      await message.stored?.catch(() => undefined);
      const items = steerItems(message);
      const { action } = await this.judge(message, items, SteerPoint.Held, pendingCalls);
      if (action === SteerAction.Apply) {
        return true;
      }
    }
    return false;
  }

  /**
   * Offer every queued steer at `point`. Returns `true` when at least one was
   * staged by this offer. The thread's record comes first: a call that is held stays open
   * until a host that takes the turn up can find the steer that skips it, and the record can
   * say that the turn was given up, so that the steer is for the next one.
   */
  async offer(
    point: SteerPoint,
    pendingCalls: ReadonlyArray<FunctionCallItem> = [],
  ): Promise<boolean> {
    let stagedAny = false;
    for (const message of this.queued()) {
      await message.stored?.catch(() => undefined);
      if (!this.queued().includes(message)) {
        continue;
      }
      const verdict = await this.admit(message, point, pendingCalls);
      // A sibling call may have taken it while the layers were judging.
      const applied = verdict && this.apply(message, verdict.items);
      if (!applied) {
        continue;
      }
      applied.items = await this.pipe(verdict.items);
      this.stage(applied, verdict.recall === true);
      stagedAny = true;
    }
    return stagedAny;
  }

  /**
   * Hand the queued steers the layers apply to `deliver`, one at a time and in
   * order, until it refuses one. A steer stays queued until it is delivered, so
   * a turn that ends first still keeps it: `record` puts it in the conversation
   * in the same tick it leaves the queue, or returns `false` to leave it there.
   * Resolves `false` when one was refused.
   */
  async forward({
    deliver,
    record,
  }: {
    deliver(messageId: string, items: Item[]): Promise<boolean>;
    record(messageId: string, items: Item[]): boolean;
  }): Promise<boolean> {
    const offered = new Set<string>();
    for (;;) {
      const message = this.queued().find((queued) => !offered.has(queued.id));
      if (!message) {
        return true;
      }
      offered.add(message.id);
      // A host that dies after sending it must find it in storage. The record can also say that
      // the turn was given up: then the steer is for the next one.
      await message.stored?.catch(() => undefined);
      if (!this.queued().includes(message)) {
        continue;
      }
      const verdict = await this.admit(message, SteerPoint.BeforeRound, []);
      if (!verdict) {
        continue;
      }
      if (!(await deliver(message.id, verdict.items))) {
        return false;
      }
      const items = await this.pipe(verdict.items);
      if (!record(message.id, items)) {
        return false;
      }
      this.apply(message, items);
      this.noteTaken(message.id);
    }
  }

  /** Hand over the staged steers, which join `conversation`, and clear them. */
  takeStaged(conversation: ReadonlyArray<Item> = []): StagedSteers {
    const { staged } = this;
    for (const messageId of staged.messageIds) {
      this.noteTaken(messageId);
    }
    this.staged = {
      messageIds: [],
      items: [],
      recall: false,
    };
    this.stagedMessages = [];
    return {
      ...staged,
      items: withLateResultsTold(staged.items, conversation),
    };
  }

  /** Queue the staged steers again, each in its place, as the turn is given up: the model never heard them. */
  returnStaged(): void {
    const messages = this.stagedMessages;
    this.stagedMessages = [];
    this.staged = {
      messageIds: [],
      items: [],
      recall: false,
    };
    const { queue } = this.opts;
    const applied = APPLIED_STEERS.get(queue);
    for (const message of messages) {
      const at = applied?.findIndex((steer) => steer.message === message) ?? -1;
      if (at !== -1) {
        applied?.splice(at, 1);
      }
      queue.returnToPlace(message);
    }
  }

  /**
   * The queued steers this call may be offered. One that a step still to be
   * replayed took is left for that step's record.
   */
  private queued(): QueuedMessage[] {
    const steers = this.opts.queue.peekAll().filter(isSteer);
    const { ctx } = this.opts;
    if (steers.length === 0 || !(ctx instanceof ContextImpl) || !ctx.ledger) {
      return steers;
    }
    const applied = ctx.ledger.appliedSteers();
    return steers.filter((message) => !applied.has(message.id));
  }

  /** Take a steer that is applied, unless it is gone. A retry may put it back. */
  private apply(message: QueuedMessage, items: Item[]): AppliedSteer | undefined {
    if (!this.take(message)) {
      return undefined;
    }
    const applied = {
      message,
      items,
    };
    APPLIED_STEERS.get(this.opts.queue)?.push(applied);
    return applied;
  }

  private noteTaken(messageId: string): void {
    noteSteer(this.opts.ctx, messageId);
    this.opts.onTaken?.(messageId);
  }

  private take(message: QueuedMessage): boolean {
    return this.opts.queue.take((queued) => queued === message).length > 0;
  }

  /** The layers' verdict on a steer that is to be applied now; undefined for any other. */
  private async admit(
    message: QueuedMessage,
    point: SteerPoint,
    pendingCalls: ReadonlyArray<FunctionCallItem>,
  ): Promise<SteerVerdict | undefined> {
    const items = steerItems(message);
    // It was sent twice, or the turn is resumed: that re-queues the steers its last run
    // kept, and those that run applied come back with the replayed rounds and steps.
    if (
      hasTakenSteer(this.opts.ctx, message.id) ||
      steerInConversation(items, this.opts.inConversation)
    ) {
      this.take(message);
      this.noteTaken(message.id);
      return undefined;
    }
    const verdict = await this.judge(message, items, point, pendingCalls);
    if (this.opts.ctx.aborted) {
      // The turn is over: it can no longer take the steer, or drop it.
      return undefined;
    }
    if (verdict.action === SteerAction.Defer) {
      this.reportPending(message, point, pendingCalls);
      return undefined;
    }
    if (verdict.action !== SteerAction.Drop) {
      return verdict;
    }
    if (this.take(message)) {
      this.noteTaken(message.id);
      this.opts.emit('steer_dropped', {
        messageId: message.id,
        point,
      });
    }
    return undefined;
  }

  private async judge(
    message: QueuedMessage,
    items: Item[],
    point: SteerPoint,
    pendingCalls: ReadonlyArray<FunctionCallItem>,
  ): Promise<SteerVerdict> {
    const action = defaultAction(
      point,
      message.deliveryMode,
      this.opts.harness.config.steerWhileHeld,
    );
    const { harness, layers } = this.opts;
    if (!harness.onSteer || !layers.some((layer) => layer.hooks.onSteer)) {
      return {
        action,
        items,
      };
    }
    return harness.onSteer(
      layers,
      {
        steer: {
          id: message.id,
          items,
        },
        point,
        action,
        pendingCalls,
      },
      this.opts.ctx,
    );
  }

  /** Steers are user input, so they pass through `onItemAppend` like any other.
   *  Re-render requests are ignored: recall does not run again mid-call. */
  private async pipe(items: Item[]): Promise<Item[]> {
    const { layers, harness, ctx } = this.opts;
    return layers.length > 0 ? (await harness.runAppendPipeline(layers, items, ctx)).items : items;
  }

  private stage({ message, items }: AppliedSteer, recall: boolean): void {
    this.stagedMessages.push(message);
    this.staged.messageIds.push(message.id);
    this.staged.items.push(...items);
    this.staged.recall ||= recall;
  }

  private reportPending(
    message: QueuedMessage,
    point: SteerPoint,
    pendingCalls: ReadonlyArray<FunctionCallItem>,
  ): void {
    if (point !== SteerPoint.BeforeToolCall || this.reportedPending.has(message.id)) {
      return;
    }
    this.reportedPending.add(message.id);
    this.opts.emit('steer_pending', {
      messageId: message.id,
      waitingOn: pendingCalls.map((call) => call.callId),
    });
  }
}

//#endregion

/** @internal Whether the turn `ctx` runs in took a steer with this message id, to apply or drop it. */
export function hasTakenSteer(ctx: Context, messageId: string): boolean {
  const queue = findSessionQueue(ctx);
  const applied = queue && APPLIED_STEERS.get(queue);
  return (
    applied?.some(({ message }) => message.id === messageId) === true ||
    (ctx instanceof ContextImpl && ctx.ledger?.takenSteers().includes(messageId) === true)
  );
}

/** @internal The steers that the turn `ctx` runs in applied, in order. */
export function appliedSteersOf(ctx: Context): QueuedMessage[] {
  const queue = findSessionQueue(ctx);
  return (queue && APPLIED_STEERS.get(queue))?.map(({ message }) => message) ?? [];
}

/** @internal Whether every item of a steer is already in the conversation. */
export function steerInConversation(
  items: ReadonlyArray<Item>,
  hasItem: (id: string) => boolean,
): boolean {
  return (
    items.length > 0 &&
    items.every((item) => 'id' in item && item.id !== undefined && hasItem(item.id))
  );
}

//#region Helpers

/**
 * A steer's items. Text gets an id from the message id rather than a random one,
 * so a resumed turn can tell the steer is already in the conversation.
 */
export function steerItems(message: QueuedMessage): Item[] {
  if (typeof message.input !== 'string') {
    return inputToItems(message.input);
  }
  if (message.input.length === 0) {
    return [];
  }
  const item: InputMessageItem = {
    id: `steer-${message.id}`,
    type: 'message',
    role: 'user',
    status: 'completed',
    content: [
      {
        type: 'input_text',
        text: message.input,
      },
    ],
  };
  return [
    item,
  ];
}

/**
 * The queue each turn's context takes steers from. Kept off the context: a queued
 * message holds the connections it attaches, which `ctx` must not lead to (spec 35 § Gates).
 */
const SESSION_QUEUES = new WeakMap<Context, MessageQueue>();

/** The calls running on each queue's turn that hold its steers. */
const HELD_QUEUES = new WeakMap<
  MessageQueue,
  Set<{
    readonly alone: boolean;
  }>
>();

/** The steers each queue's running turn applied, in order. */
const APPLIED_STEERS = new WeakMap<MessageQueue, AppliedSteer[]>();

/**
 * @internal Mark the steers applied so far on the turn `ctx` runs in. The returned
 * function readies the turn for another attempt: it puts those applied since back at
 * the head of the queue, but for any that joined the log of `ctx`, where the next
 * attempt finds it.
 */
export function markAppliedSteers(ctx: Context): () => void {
  const queue = findSessionQueue(ctx);
  const applied = queue && APPLIED_STEERS.get(queue);
  if (!queue || !applied) {
    return () => undefined;
  }
  const start = applied.length;
  return () => {
    const logged = new Set(ctx.itemLog.items.map((item) => ('id' in item ? item.id : undefined)));
    const isLogged = ({ items }: AppliedSteer): boolean =>
      steerInConversation(items, (id) => logged.has(id));
    const since = applied.splice(start);
    applied.push(...since.filter(isLogged));
    for (const { message } of since.filter((steer) => !isLogged(steer)).reverse()) {
      if (ctx instanceof ContextImpl) {
        ctx.ledger?.forgetSteer(message.id);
      }
      queue.prepend(message);
    }
  };
}

/**
 * @internal Has the record of the step `ctx` runs name a steer that was applied or dropped:
 * a spawned child's log, where it went, does not come back when the spawn is replayed.
 */
export function noteSteer(ctx: Context, messageId: string): void {
  if (ctx instanceof ContextImpl) {
    ctx.ledger?.noteSteer(ctx.currentDispatch()?.path ?? ctx.currentPath() ?? '', messageId);
  }
}

/** @internal Lets the model calls of `ctx` take the steers its session queues. */
export function bindSessionQueue(ctx: Context, queue: MessageQueue): void {
  SESSION_QUEUES.set(laneBase(ctx), queue);
  APPLIED_STEERS.set(queue, []);
}

function findSessionQueue(ctx: Context): MessageQueue | undefined {
  for (let current: Context | null = ctx; current; current = current.parent) {
    const queue = SESSION_QUEUES.get(laneBase(current));
    if (queue) {
      return queue;
    }
    if (!frameworkCast<SessionCtxExtension>(current)._forwardSteers) {
      return undefined;
    }
  }
  return undefined;
}

/** What each delivery mode does at each point before any layer has a say. */
function defaultAction(
  point: SteerPoint,
  mode: DeliveryMode,
  whileHeld: HeldSteerPolicy = 'apply',
): SteerAction {
  // At a round stuck on held calls there is no boundary to reach: the harness says
  // whether a steer skips them or waits behind them.
  if (point === SteerPoint.Held) {
    return whileHeld === 'defer' ? SteerAction.Defer : SteerAction.Apply;
  }
  // At a round boundary a steer lands.
  if (point === SteerPoint.BeforeRound) {
    return SteerAction.Apply;
  }
  if (point === SteerPoint.ItemDone && mode === 'next-item') {
    return SteerAction.Apply;
  }
  return SteerAction.Defer;
}

//#endregion
