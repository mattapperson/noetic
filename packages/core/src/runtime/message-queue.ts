import type {
  DeliveryMode,
  ExecuteInput,
  ExecuteOptions,
  InputMessageItem,
  Item,
} from '@noetic-tools/types';
import { isEmptyMessage } from '@noetic-tools/types';

//#region Types

/** @internal A message accepted by `AgentHarness.execute()` and held until the
 *  session runner processes it. The effective `DeliveryMode` is resolved at
 *  enqueue time so the runner never has to look at harness defaults again. */
export type QueuedMessage = QueuedInterrupt | QueuedPlain;

/** @internal One that replaces the turn that runs. It always says which: none is stopped for want of that. */
export interface QueuedInterrupt extends QueuedBase {
  readonly deliveryMode: 'interrupt';
  /** The turn that it is to stop. */
  readonly stops: Promise<SentAim>;
}

/** @internal One that steers the turn that runs, or waits behind it. */
export interface QueuedPlain extends QueuedBase {
  readonly deliveryMode: Exclude<DeliveryMode, 'interrupt'>;
}

interface QueuedSteer extends QueuedPlain {
  readonly deliveryMode: 'between-rounds' | 'next-item';
}

interface QueuedBase {
  /** The stored execution selected by wake, even before the runner restores it. */
  readonly resumeId?: string;
  /** With `resumeId`: a decision was to say how the turn runs, so `options` do not. */
  readonly leavesOptions?: true;
  /** The message was read from storage, which owns it until the turn it starts is on record. */
  readonly kept?: true;
  /**
   * The execution that a decision sent with the message was about. That turn goes on
   * before the message, whichever host runs it and whatever became of its mark.
   */
  readonly decidedFor?: string;
  /** The decision sent with it had been taken before: it replaces no turn that is to go on, though a newer one. */
  readonly goesBehind?: true;
  /**
   * Set on a message of a turn that came again with others: those sent after it, which the
   * record keeps meanwhile. Should it start a turn after all, it goes in before them.
   */
  readonly before?: ReadonlyArray<string>;
  /**
   * Set when the thread had given the message up before it was sent: whether it is the `first`
   * since then, or came `again`. Never without storage.
   */
  readonly resent?: Promise<'first' | 'again' | undefined>;
  /**
   * It was sent as an `interrupt`, whose turn was over before it could begin, or which another one
   * overtook. Sent again as that, it is a copy, and stops nothing.
   */
  readonly missed?: true;
  /** Its place among the messages sent to this harness (`SessionRunner.sent`): an abort leaves later ones alone. */
  readonly sentAs?: number;
  /** The interrupt that ended its wait to open, and starts the turn it goes first in. */
  readonly joins?: string;
  /** Of an `interrupt`: the messages whose turn it ended as that was opening. */
  readonly ended?: ReadonlyArray<string>;
  /** For an `interrupt` whose message waited here already: that entry, and the ids of those behind it. */
  readonly replaces?: {
    readonly message: QueuedMessage;
    readonly before: ReadonlyArray<string>;
  };
  readonly id: string;
  readonly input: ExecuteInput;
  readonly options: ExecuteOptions;
  readonly enqueuedAt: number;
  /** For a steer sent into a durable turn: whether the thread's record holds it. */
  readonly stored?: Promise<boolean>;
  /** For a steer sent once the running turn had left its steps to park: none of them was offered it. */
  readonly missedSteps?: true;
}

/** @internal What an `interrupt` is to stop: what the thread had running or on record as it was sent. */
export interface InterruptAim {
  /** The turn on record. */
  readonly executionId?: string;
  /** Storage has it that this turn was given up. Without that mark, it began again since with a message sent after that. */
  readonly isMarked?: boolean;
  /** The messages of the turn that opens here, and of the one on record if storage did not mark that. */
  readonly messageIds: ReadonlyArray<string>;
  /** The thread has the `interrupt` already, and it missed the turn that it was to stop. */
  readonly isMissed?: boolean;
}

/** @internal The aim of an `interrupt` when storage could not be read as it was sent. */
export const UNKNOWN_AIM = 'unknown';

/** @internal What an `interrupt` was found to be sent for. */
export type SentAim = InterruptAim | typeof UNKNOWN_AIM;

/** @internal The aim of an `interrupt` that has no turn to stop. */
export const NO_AIM: InterruptAim = {
  messageIds: [],
};

/** @internal Context field that lets a model call find its session's steers. */
export interface SessionCtxExtension {
  /** Set on a spawned child that takes its parent's steers. */
  _forwardSteers?: boolean;
}

/** @internal Subscription callback fired after any mutation. */
export type QueueChangeListener = (size: number) => void;

//#endregion

//#region Input conversion

/** @internal The log items of `messages`, in order. */
export function itemsOf(messages: ReadonlyArray<QueuedMessage>): Item[] {
  return messages.flatMap(({ input }) => inputToItems(input));
}

/** @internal Convert `execute()` input to log items. An empty string is no input. */
export function inputToItems(input: ExecuteInput): Item[] {
  if (typeof input === 'string') {
    if (input.length === 0) {
      return [];
    }
    const item: InputMessageItem = {
      id: `user-${crypto.randomUUID()}`,
      type: 'message',
      role: 'user',
      status: 'completed',
      content: [
        {
          type: 'input_text',
          text: input,
        },
      ],
    };
    return [
      item,
    ];
  }
  if (Array.isArray(input)) {
    return input;
  }
  return [
    input,
  ];
}

export { INTERRUPT_REASON, reasonOfHost, TURN_CUT_ABORT } from './durable/parking';

/** @internal Whether a queued message is a steer: one meant for the running turn. */
export function isSteer(message: QueuedMessage): message is QueuedSteer {
  return message.deliveryMode === 'between-rounds' || message.deliveryMode === 'next-item';
}

/** @internal Whether a queued message replaces the turn that runs. */
export function isInterrupt(message: QueuedMessage): message is QueuedInterrupt {
  return message.deliveryMode === 'interrupt';
}

/** @internal The `interrupt` `message`, once it has nothing left to stop: it waits as any other does. */
export function asMissed(message: QueuedMessage): QueuedMessage {
  return {
    ...message,
    deliveryMode: 'next-turn',
    missed: true,
  };
}

/** @internal Whether a queued message only names one the thread has, to bring its turn back. */
export function isBlank(message: QueuedMessage | undefined): boolean {
  return message !== undefined && !message.resumeId && isEmptyMessage(message.input);
}

/** Whether a queued message shares its turn with no other that came by itself. */
function hasOwnTurn(message: QueuedMessage): boolean {
  return message.kept === true || message.resumeId !== undefined || isBlank(message);
}

//#endregion

//#region One entry for each message

/**
 * Whether two entries are one message, which a turn takes once. What the record keeps stands beside
 * what was sent here: this harness may never get to run it (spec 23 § A message for a parked
 * thread), and no delivery has both. So does the wake of a turn, which only names its messages.
 */
function isSameEntry(a: QueuedMessage, b: QueuedMessage): boolean {
  return a.id === b.id && a.resumeId === b.resumeId && a.kept === b.kept;
}

/**
 * Which of two sendings of one message stays (spec 23a § New or a copy). The later one is a copy:
 * whoever delivers one that is new takes what the thread had given up off the queue first
 * (`isNewHere`). But an `interrupt` is a real one while the message only waits, whichever came first.
 */
function stayingOf(a: QueuedMessage, b: QueuedMessage): QueuedMessage {
  const at = ({ sentAs = 0 }: QueuedMessage): number => sentAs;
  const later = at(a) > at(b) ? a : b;
  const earlier = later === b ? a : b;
  return isInterrupt(later) && !isInterrupt(earlier) ? later : earlier;
}

/** `messages` with each of them once: the sending that stays, in its place. */
function onceEach(messages: ReadonlyArray<QueuedMessage>): QueuedMessage[] {
  const once: QueuedMessage[] = [];
  for (const message of messages) {
    const at = once.findIndex((other) => isSameEntry(other, message));
    const other = once[at];
    if (other && stayingOf(other, message) === other) {
      continue;
    }
    if (other) {
      once.splice(at, 1);
    }
    once.push(message);
  }
  return once;
}

//#endregion

//#region The order of a delivery

interface DeliveryParts {
  readonly delivered: ReadonlyArray<QueuedMessage>;
  /** What the thread keeps and a turn may take, in the order kept. One that is delivered too is that entry. */
  readonly kept: ReadonlyArray<QueuedMessage>;
  /** Where each of them that was kept here stands among those sent here (`ThreadRecord.keptAs`). */
  readonly keptAs: ReadonlyMap<string, number>;
  /** The messages of the turn on record. */
  readonly ofTurn: ReadonlyArray<string>;
  /** That turn came only after the `interrupt`: nothing was kept for after it by then. */
  readonly isTurnSince?: boolean;
}

interface OrderedDelivery {
  readonly messages: ReadonlyArray<QueuedMessage>;
  /** Delivered, but sent after a kept message that this turn leaves: they wait behind that one. */
  readonly later: ReadonlyArray<QueuedMessage>;
  /** Kept ones that go ahead of an `interrupt` (`keptOpening`), with those that were to open with them. */
  readonly opening: ReadonlyArray<QueuedMessage>;
}

/**
 * Those of `messages` that the thread kept, in the order kept, with the rest among them. Each of
 * the rest goes behind all that was kept, but for what was kept after it was sent: what it names
 * (`QueuedMessage.before`), or what was sent here later, as a steer is on record at once.
 */
function inKeptOrder(
  { kept, keptAs }: Pick<DeliveryParts, 'kept' | 'keptAs'>,
  messages: ReadonlyArray<QueuedMessage>,
): ReadonlyArray<QueuedMessage> {
  const ordered = kept.filter((message) => messages.includes(message));
  for (const message of messages) {
    if (kept.includes(message)) {
      continue;
    }
    const { sentAs = Number.POSITIVE_INFINITY, before } = message;
    const first = kept.find(({ id }) => before?.includes(id));
    const isLater = (other: QueuedMessage): boolean =>
      first ? kept.indexOf(other) >= kept.indexOf(first) : (keptAs.get(other.id) ?? 0) > sentAs;
    const at = ordered.findIndex((other) => kept.includes(other) && isLater(other));
    ordered.splice(at === -1 ? ordered.length : at, 0, message);
  }
  return ordered;
}

/**
 * The kept messages whose turn an `interrupt` that is `delivered` ended as it was opening, with those
 * kept before them, which that turn would have had too. With a turn on record there are none: what
 * was kept is for after that one, which the `interrupt` replaces. But one that came only since does not
 * count (`isTurnSince`): nothing was kept for after it.
 */
function keptOpening({
  delivered,
  kept,
  keptAs,
  ofTurn,
  isTurnSince = false,
}: DeliveryParts): ReadonlyArray<QueuedMessage> {
  if ((ofTurn.length > 0 && !isTurnSince) || !delivered.some(isInterrupt)) {
    return [];
  }
  const waiting = kept.filter((message) => !isInterrupt(message));
  const last = waiting.findLastIndex(
    (message) => !isSteer(message) && delivered.some(({ ended }) => ended?.includes(message.id)),
  );
  if (last === -1) {
    return [];
  }
  // A steer kept after them all still joins the turn as one, unless one that goes ahead was sent after it.
  const lastSent = Math.max(...joinedOf(delivered, kept).map(({ sentAs = 0 }) => sentAs));
  const end = waiting.findLastIndex(({ id }) => (keptAs.get(id) ?? lastSent) < lastSent);
  return waiting.slice(0, Math.max(last, end) + 1);
}

/** Those `delivered` that were to open with the ones whose opening an `interrupt` ended, but for the `kept`. */
function joinedOf(
  delivered: ReadonlyArray<QueuedMessage>,
  kept: ReadonlyArray<QueuedMessage>,
): ReadonlyArray<QueuedMessage> {
  return delivered.filter(
    (message) => message.joins !== undefined && !isInterrupt(message) && !kept.includes(message),
  );
}

/** The `opened` messages, with those sent here that were to open with them, each in its place. */
function withJoined(
  parts: DeliveryParts,
  opened: ReadonlyArray<QueuedMessage>,
  own: ReadonlyArray<QueuedMessage>,
): ReadonlyArray<QueuedMessage> {
  if (opened.length === 0) {
    return [];
  }
  const joined = joinedOf(parts.delivered, parts.kept).filter((message) => !own.includes(message));
  return inKeptOrder(parts, [
    ...opened,
    ...joined,
  ]);
}

/**
 * @internal What a new turn takes of `delivered`, in order. The messages of the turn on record come first:
 * what that turn had finished stands. So do kept ones whose own turn was opening as the `interrupt`
 * came (`QueuedMessage.ended`). It goes ahead of all that waited for the turn it replaces, and leaves
 * what else was kept and not delivered. A turn without one takes that too.
 */
export function orderDelivery(parts: DeliveryParts): OrderedDelivery {
  const { delivered, kept, ofTurn } = parts;
  const interrupts = delivered.filter(isInterrupt);
  const last = delivered.findLastIndex(isInterrupt);
  // One that was sent after the interrupt is new. The queue can have put that ahead of an earlier one.
  const isAhead = ({ sentAs = 0, stored }: QueuedMessage, at: number): boolean =>
    last === -1 || at < last || (!stored && sentAs < (delivered[last]?.sentAs ?? 0));
  const own = delivered.filter(
    (message, at) => !isInterrupt(message) && ofTurn.includes(message.id) && isAhead(message, at),
  );
  const opened = keptOpening(parts).filter((message) => !own.includes(message));
  const opening = withJoined(parts, opened, own);
  const rest = delivered.filter((message) => !own.includes(message) && !opening.includes(message));
  const waiting = kept.filter(
    (message) => !isSteer(message) && !delivered.includes(message) && !opening.includes(message),
  );
  const all = [
    ...rest,
    ...waiting,
  ];
  if (!all.some((message) => kept.includes(message) && !isInterrupt(message))) {
    return {
      messages: [
        ...own,
        ...opening,
        ...rest,
      ],
      later: [],
      opening,
    };
  }
  const ordered = inKeptOrder(
    parts,
    all.filter((message) => !isInterrupt(message)),
  );
  const isLeft = (message: QueuedMessage): boolean =>
    interrupts.length > 0 && waiting.includes(message);
  const firstLeft = ordered.findIndex(isLeft);
  const later =
    firstLeft === -1
      ? []
      : ordered.slice(firstLeft).filter((message) => !isLeft(message) && !isSteer(message));
  return {
    messages: [
      ...own,
      ...opening,
      ...interrupts,
      ...ordered.filter((message) => !isLeft(message) && !later.includes(message)),
    ],
    later,
    opening,
  };
}

//#endregion

//#region MessageQueue

/** @internal Per-thread FIFO of inbox messages with prepend + subscription.
 *
 *  `prepend` is used when an in-flight turn is aborted — the aborting message
 *  is re-inserted at the head so the runner picks it up before any messages
 *  that arrived after the abort. */
export class MessageQueue {
  private readonly items: QueuedMessage[] = [];
  private readonly listeners = new Set<QueueChangeListener>();
  private changeCount = 0;

  /** How often the queue has changed: a caller that looked at it can tell whether to look again. */
  get changes(): number {
    return this.changeCount;
  }

  enqueue(message: QueuedMessage): void {
    this.enqueueAll([
      message,
    ]);
  }

  /** Queue several messages as one arrival, so a listener sees them all at once. */
  enqueueAll(messages: ReadonlyArray<QueuedMessage>): void {
    if (messages.length > 0) {
      this.arrange([
        ...this.items,
        ...messages,
      ]);
    }
  }

  prepend(message: QueuedMessage): void {
    this.arrange([
      message,
      ...this.items,
    ]);
  }

  /**
   * Queue messages kept in storage: ahead of those sent since, behind an interrupt. One that
   * is queued stays where it is, but does not stand in for the wake of its turn. `keptAs` tells which
   * of them were sent here, and when: those go behind what was sent before them and waits here.
   */
  requeue(
    messages: ReadonlyArray<QueuedMessage>,
    keptAs: ReadonlyMap<string, number> = new Map(),
  ): void {
    const missing = messages.filter(
      ({ id, resumeId }) =>
        !this.items.some((queued) => queued.id === id && queued.resumeId === resumeId),
    );
    if (missing.length === 0) {
      return;
    }
    const start = this.items.findIndex(({ deliveryMode }) => deliveryMode !== 'interrupt');
    let at = start === -1 ? this.items.length : start;
    const items = [
      ...this.items,
    ];
    for (const message of missing) {
      const place = keptAs.get(message.id) ?? 0;
      const last = items.findLastIndex(
        (other) => !isInterrupt(other) && (other.sentAs ?? place) < place,
      );
      at = Math.max(at, last + 1);
      items.splice(at, 0, message);
      at += 1;
    }
    this.arrange(items);
  }

  /** Queue a message that was taken, where it stood: ahead of those sent since, behind an interrupt. */
  returnToPlace(message: QueuedMessage): void {
    const { sentAs = 0 } = message;
    const next = this.items.findIndex(
      (other) => !isInterrupt(other) && (other.sentAs ?? Number.POSITIVE_INFINITY) > sentAs,
    );
    this.arrange(this.items.toSpliced(next === -1 ? this.items.length : next, 0, message));
  }

  /**
   * Return messages a turn took and never started with to the head of the queue, in their
   * order. One that is queued again meanwhile takes its own earlier place.
   */
  putBack(messages: ReadonlyArray<QueuedMessage>): void {
    const first = messages.map((message) => ({
      ...(this.items.find((again) => isSameEntry(again, message)) ?? message),
      joins: message.joins,
      ended: message.ended,
    }));
    this.arrange([
      ...first,
      ...this.items,
    ]);
  }

  drainAll(count = this.items.length): QueuedMessage[] {
    if (this.items.length === 0) {
      return [];
    }
    const drained = this.items.splice(0, count);
    this.notify();
    return drained;
  }

  /** Remove and return the messages `match` accepts, keeping the rest in order. */
  take(match: (message: QueuedMessage) => boolean): QueuedMessage[] {
    const taken: QueuedMessage[] = [];
    for (let i = 0; i < this.items.length; ) {
      const message = this.items[i];
      if (message && match(message)) {
        taken.push(message);
        this.items.splice(i, 1);
        continue;
      }
      i++;
    }
    if (taken.length > 0) {
      this.notify();
    }
    return taken;
  }

  /** Change the messages that `match` accepts, each in its place. */
  change(
    match: (message: QueuedMessage) => boolean,
    changed: (message: QueuedMessage) => QueuedMessage,
  ): void {
    if (!this.items.some(match)) {
      return;
    }
    this.arrange(this.items.map((message) => (match(message) ? changed(message) : message)));
  }

  peekAll(): ReadonlyArray<QueuedMessage> {
    return this.items;
  }

  get size(): number {
    return this.items.length;
  }

  subscribe(listener: QueueChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Put each `interrupt` ahead of what has a turn to itself, which it would wait for: what storage
   * kept, a wake, and a message that only names one. One sent with a decision lets that turn go on.
   */
  private liftInterrupts(): void {
    for (const [i, interrupt] of this.items.entries()) {
      if (!isInterrupt(interrupt)) {
        continue;
      }
      const at = this.items.findIndex(
        (queued, before) =>
          before < i &&
          hasOwnTurn(queued) &&
          (queued.resumeId === undefined || queued.resumeId !== interrupt.decidedFor),
      );
      if (at !== -1) {
        this.items.splice(i, 1);
        this.items.splice(at, 0, interrupt);
      }
    }
  }

  /** Have the queue hold `messages`: the one way in, so that no message is in it twice. */
  private arrange(messages: ReadonlyArray<QueuedMessage>): void {
    this.items.splice(0, this.items.length, ...onceEach(messages));
    this.liftInterrupts();
    this.notify();
  }

  private notify(): void {
    this.changeCount += 1;
    const size = this.items.length;
    for (const listener of this.listeners) {
      listener(size);
    }
  }
}

//#endregion
