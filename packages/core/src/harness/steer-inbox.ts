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
import type { MessageQueue, QueuedMessage, SessionCtxExtension } from '../runtime/message-queue';
import { inputToItems, isSteer } from '../runtime/message-queue';
import { laneBase } from './deps/runtime';

//#region Types

/** @internal Steers taken off the queue, waiting for the next model call. */
export interface StagedSteers {
  messageIds: string[];
  items: Item[];
  /** A layer asked for recall to run again once these are applied. */
  recall: boolean;
}

interface SteerInboxOpts {
  queue: MessageQueue;
  ctx: Context;
  layers: ContextLayer[];
  harness: AgentHarnessContract;
  emit: (eventType: string, data: Record<string, unknown>) => void;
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
  /** Steers already reported as waiting on tool calls, so each is reported once. */
  private readonly reportedPending = new Set<string>();

  constructor(private readonly opts: SteerInboxOpts) {}

  hasQueued(): boolean {
    return this.opts.queue.peekAll().some(isSteer);
  }

  hasStaged(): boolean {
    return this.staged.messageIds.length > 0;
  }

  /**
   * Offer every queued steer at `point`. Returns `true` when at least one was
   * staged by this offer.
   */
  async offer(
    point: SteerPoint,
    pendingCalls: ReadonlyArray<FunctionCallItem> = [],
  ): Promise<boolean> {
    let stagedAny = false;
    for (const message of this.opts.queue.peekAll().filter(isSteer)) {
      const items = steerItems(message);
      // A resumed turn re-queues the steers its last run kept; the ones that run
      // already applied come back with the replayed rounds and steps.
      if (steerInConversation(items, this.opts.inConversation)) {
        this.opts.queue.take((queued) => queued === message);
        continue;
      }
      const verdict = await this.judge(message, items, point, pendingCalls);
      if (verdict.action === SteerAction.Defer) {
        this.reportPending(message, point, pendingCalls);
        continue;
      }
      // A sibling call may have taken it while the layers were judging.
      if (this.opts.queue.take((queued) => queued === message).length === 0) {
        continue;
      }
      if (verdict.action === SteerAction.Drop) {
        this.opts.emit('steer_dropped', {
          messageId: message.id,
          point,
        });
        continue;
      }
      await this.stage(message.id, verdict.items, verdict.recall === true);
      stagedAny = true;
    }
    return stagedAny;
  }

  /** Hand over the staged steers and clear them. */
  takeStaged(): StagedSteers {
    const staged = this.staged;
    this.staged = {
      messageIds: [],
      items: [],
      recall: false,
    };
    return staged;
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
  private async stage(messageId: string, items: Item[], recall: boolean): Promise<void> {
    const piped =
      this.opts.layers.length > 0
        ? (await this.opts.harness.runAppendPipeline(this.opts.layers, items, this.opts.ctx)).items
        : items;
    this.staged.messageIds.push(messageId);
    this.staged.items.push(...piped);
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

/** @internal Lets the model calls of `ctx` take the steers its session queues. */
export function bindSessionQueue(ctx: Context, queue: MessageQueue): void {
  SESSION_QUEUES.set(laneBase(ctx), queue);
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
