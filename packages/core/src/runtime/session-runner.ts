import type {
  Context,
  ExecuteOptions,
  HarnessResponse,
  HarnessStatus,
  HeldCall,
  Item,
  SessionUsage,
  TurnCut,
} from '@noetic-tools/types';
import { isEmptyMessage, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { emitFrameworkEvent } from './broadcaster-utils';
import { ContextImpl, takenSteersOf } from './context-impl';
import { replayDivergedError } from './durable/cassette-policy';
import { EventBroadcaster } from './event-broadcaster';
import type { QueuedMessage } from './message-queue';
import { isBlank, isInterrupt, isSteer, MessageQueue } from './message-queue';
import { appliedSteersOf } from './steer-inbox';

//#region Types

/** @internal Callback the harness supplies to run a single turn against a
 *  prepared context. The runner invokes this once per turn; it returns the
 *  final text as a string and must append any produced items to `ctx.itemLog`. */
export type RunTurnFn = (ctx: Context, turn: TurnContext, signal: AbortSignal) => Promise<string>;

/** @internal Everything the harness needs to stamp the current turn. */
export interface TurnContext {
  readonly turnId: string;
  readonly session: SessionRunner;
}

/** No turn began here for the messages, and the thread is still to answer one of them. */
export const WAITING = 'waiting';

interface Opened {
  readonly ctx: Context;
  readonly messages: ReadonlyArray<QueuedMessage>;
  readonly items: ReadonlyArray<Item>;
}

/** Build the context and return the inputs that passed the durable delivery checks. */
type CreateContextFn = (
  messages: ReadonlyArray<QueuedMessage>,
  opts?: {
    cassetteTaint?: boolean;
  },
) => Promise<Opened | typeof WAITING | undefined>;

/** @internal What one turn spent: its context's usage at the end, less at the start. */
export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  cost: number;
  billedCost: number;
}

/** What has become of a message: its answer, or why it got none. */
export type Outcome =
  | typeof WAITING
  | {
      readonly text: string;
    }
  | Error;

interface CassetteHooks {
  readonly strict: boolean;
  peekRecordedMessageCount: (firstMessageId?: string) => Promise<number | null>;
  onShortfallError: (err: NoeticErrorImpl) => void;
}

export interface SessionRunnerOpts {
  readonly threadId: string;
  readonly agentName: string;
  readonly runTurn: RunTurnFn;
  readonly createContext: CreateContextFn;
  /** Whether turns are on record, which then says whether an aborted one was answered. */
  readonly isRecorded?: boolean;
  /** Another harness may be the one to answer what was sent here, from now on. */
  readonly onWaiting?: () => void;
  readonly saveAbort?: () => Promise<void> | undefined;
  /**
   * An abort ended the start of a turn with `messages`. Resolves true when some of them still go with a
   * turn elsewhere, or the start `hasTold` whoever waits what came of some, and all of them are seen to.
   */
  readonly leaveCopies?: (
    messages: ReadonlyArray<QueuedMessage>,
    hasTold: boolean,
  ) => Promise<boolean>;
  readonly parkEnd?: (ctx: Context) => Promise<Outcome>;
  /**
   * Called once per turn, success or not, with what the turn spent. A durable host
   * writes it to storage and hands the stored totals back through `seedUsage`.
   */
  readonly onTurnUsage?: (usage: TurnUsage) => Promise<void>;
  /** The tool calls the turn on `ctx` holds for a person, for a parked response. */
  readonly heldCalls?: (ctx: Context) => Promise<ReadonlyArray<HeldCall>>;
  /** The cut the turn on `ctx` ended with, when it was cut rather than failed (spec 23 § Cut turns). */
  readonly cutOf?: (ctx: Context) => TurnCut | undefined;
  /** The steers that the turn which ended last had taken, and that were given up before it answered. */
  readonly droppedSteers?: () => ReadonlyArray<string>;
  /** Cassette replay hooks for deadline-free `messageCount` coalescing (spec 39). */
  readonly cassette?: CassetteHooks;
}

interface TurnAbort {
  controller: AbortController;
  requested?: true;
  /**
   * Ends the aborted turn on record, unless its start failed for another reason (`hasFailed`) and
   * `leaveCopies` did not see to its messages.
   */
  end?: (hasFailed: boolean) => Promise<void>;
  /** Settles once the turn is over here and `end` has run, whatever is queued behind it. */
  readonly over: PromiseWithResolvers<void>;
  /** The `interrupt` message that ended the turn. It starts the next one, unless it was refused since. */
  interrupted?: string;
  saved?: Promise<void>;
  failed?: {
    error: unknown;
  };
}

//#endregion

//#region SessionRunner

/** `outcomes` with the messages that came to the same together: those of one turn did. */
function alike(outcomes: ReadonlyMap<string, HarnessResponse | Error>): Iterable<
  [
    string[],
    HarnessResponse | Error,
  ]
> {
  const groups = new Map<
    string,
    [
      string[],
      HarnessResponse | Error,
    ]
  >();
  for (const [id, outcome] of outcomes) {
    const key = outcome instanceof Error ? `error ${outcome.message}` : `answer ${outcome.text}`;
    const [ids] = groups.get(key) ?? [
      [],
    ];
    // Set anew, so that the last one comes last.
    groups.delete(key);
    groups.set(key, [
      [
        ...ids,
        id,
      ],
      outcome,
    ]);
  }
  return groups.values();
}

/** The messages that a turn has: its own and the steers it took, and which were sent again since. */
interface TurnMessages {
  readonly messageIds: ReadonlyArray<string>;
  readonly takenSteers?: ReadonlyArray<string>;
  readonly sentAgain?: ReadonlyArray<string>;
}

/**
 * Whether the message `id` belongs to a turn, as one that it began with or a steer that it took: a
 * copy that comes goes with it, however it is sent. One that was sent again after the turn was given
 * up is new (spec 23a § New or a copy).
 */
export function isOfTurn(
  { messageIds, takenSteers, sentAgain }: TurnMessages,
  id: string,
): boolean {
  const isIn = messageIds.includes(id) || takenSteers?.includes(id) === true;
  return isIn && !sentAgain?.includes(id);
}

/**
 * @internal
 *
 * Per-thread runner. Works through the MessageQueue and drives turns on the shared
 * session broadcaster. Emits `turn_started` / `turn_completed` /
 * `inbox_injected` framework events so consumers can correlate queued
 * messages with the turn that delivered them.
 *
 * Abort semantics: when `abort()` is called, the current AbortController is
 * fired (cancelling the in-flight LLM call). It settles once that turn is over
 * and ended on record; the runner goes on with the queue behind it. An
 * interrupt that finds the turn still opening puts the turn's messages back
 * ahead of itself.
 */
export class SessionRunner {
  readonly threadId: string;
  readonly broadcaster = new EventBroadcaster();
  readonly queue = new MessageQueue();

  private readonly agentName: string;
  private readonly runTurn: RunTurnFn;
  private readonly createContext: CreateContextFn;
  private readonly saveAbort?: SessionRunnerOpts['saveAbort'];
  private readonly leaveCopies?: SessionRunnerOpts['leaveCopies'];
  private readonly parkEnd?: SessionRunnerOpts['parkEnd'];

  private status: HarnessStatus = {
    kind: 'idle',
  };
  /** Cumulative token/cost accounting across every turn this session has run,
   *  including turns that failed or were aborted after partial model work. */
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  /** `undefined` until some turn reports a cache figure, so a provider that
   *  explicitly reported 0 cached tokens stays distinguishable from a provider
   *  that reports nothing about caching at all (see `SessionUsage`). */
  private totalCachedTokens: number | undefined;
  /** `undefined` until some turn reports a reasoning figure, as for the cache. */
  private totalReasoningTokens: number | undefined;
  private totalCost = 0;
  private totalBilledCost = 0;
  private readonly onTurnUsage?: (usage: TurnUsage) => Promise<void>;
  private readonly heldCalls?: (ctx: Context) => Promise<ReadonlyArray<HeldCall>>;
  private readonly cutOf?: (ctx: Context) => TurnCut | undefined;
  private readonly droppedSteers?: () => ReadonlyArray<string>;
  private readonly isRecorded: boolean;
  private readonly onWaiting?: () => void;
  private readonly cassette?: CassetteHooks;
  private messageWaitWake?: (reason: 'enqueue' | 'shortfall') => void;
  private shortfallWaiters = 0;
  private turnAbort?: TurnAbort;
  private currentCtx?: Context;
  /** How many messages were sent to this harness. */
  sent = 0;
  /** What `sent` was when the turn was told to stop, until it is over here and ended on record. */
  private endingAt?: number;
  private starting = false;
  /** The thread is still to answer a message that was set aside here, and no turn has begun since. */
  private isWaiting = false;
  private loopPromise?: Promise<void>;
  /** The message ids of the turn being started or run, set before anything is awaited. */
  private currentDelivery: Pick<QueuedMessage, 'resumeId' | 'kept'> & {
    ids: readonly string[];
    /** Those of its messages that the thread's record was to keep, until its turn is on record. */
    stored?: readonly QueuedMessage[];
    /** Its turn, once that is on record. */
    executionId?: string;
    /** The turn that a decision sent with one of its messages was about. */
    decidedFor?: string;
    /** One of them is an interrupt, which others that waited can have joined. */
    isInterrupted?: boolean;
  } = {
    ids: [],
  };
  /**
   * The messages sent here that no turn here has, and that are not answered yet: those of a turn that
   * came to rest here, and those set aside, with their options, which storage cannot hold.
   */
  readonly owed = new Map<string, ExecuteOptions | undefined>();
  /** Every message sent here whose sender was not told yet what became of it. */
  private readonly awaited = new Set<string>();
  /** The messages that whoever sent them here was told to have no answer, and that did not come since. */
  private readonly told = new Set<string>();
  /** Those of `owed` whose sender was `told` before, and hears of them again only if they are answered. */
  private readonly oweAnswer = new Set<string>();
  /** The turn that parked or was cut here last, until the record says that it is over. */
  private restingTurn?: {
    readonly executionId: string;
    readonly messageIds: readonly string[];
  };
  private lastResponse?: HarnessResponse;
  private lastError?: Error;
  private readonly responseWaiters: Array<{
    resolve: (r: HarnessResponse) => void;
    reject: (e: Error) => void;
  }> = [];

  constructor(opts: SessionRunnerOpts) {
    this.threadId = opts.threadId;
    this.agentName = opts.agentName;
    this.runTurn = opts.runTurn;
    this.createContext = opts.createContext;
    this.saveAbort = opts.saveAbort;
    this.leaveCopies = opts.leaveCopies;
    this.parkEnd = opts.parkEnd;
    this.onTurnUsage = opts.onTurnUsage;
    this.heldCalls = opts.heldCalls;
    this.cutOf = opts.cutOf;
    this.droppedSteers = opts.droppedSteers;
    this.isRecorded = opts.isRecorded === true;
    this.onWaiting = opts.onWaiting;
    this.cassette = opts.cassette;

    this.queue.subscribe(() => {
      if (this.messageWaitWake) {
        this.messageWaitWake('enqueue');
      }
      this.kick();
    });
  }

  getStatus(): HarnessStatus {
    return this.status;
  }

  /** The running turn's context, if a turn is running. */
  get context(): Context | undefined {
    return this.currentCtx;
  }

  get delivery(): typeof this.currentDelivery | undefined {
    return this.status.kind === 'idle' ? undefined : this.currentDelivery;
  }

  /** Queue a message. A steer that arrives mid-turn is announced first, so `steer_accepted`
   *  always precedes the `inbox_injected` that applies it. */
  enqueue(message: QueuedMessage): void {
    if (this.status.kind === 'generating' && isSteer(message)) {
      emitFrameworkEvent({
        broadcaster: this.broadcaster,
        agentName: this.agentName,
        eventType: 'steer_accepted',
        data: {
          messageId: message.id,
          turnId: this.status.turnId,
          deliveryMode: message.deliveryMode,
        },
      });
    }
    this.expect(message.id);
    this.queue.enqueue(message);
  }

  /**
   * Whether `message`, which waits here, is a copy of what `turn` has and goes with it (spec 23a
   * § New or a copy). One that was sent after the turn was given up is not: the record says so
   * (`sentAgain`), or it was sent since the turn here began to end, or after an `interrupt` that
   * waits here to replace the turn. Nor is an `interrupt`: the turn it cancels does not answer it.
   */
  isCopy(message: QueuedMessage, turn: TurnMessages): boolean {
    return (
      message.deliveryMode !== 'interrupt' &&
      isOfTurn(turn, message.id) &&
      !this.isAfterEnding(message) &&
      this.interruptBefore(message, turn.messageIds) === undefined
    );
  }

  /**
   * The turn being started is on record, and from here on its messages are this runner's: copies of
   * them leave the queue. A queued wake of another turn leaves too: that turn is gone, and the wake
   * is not the messages whose ids it has.
   */
  claim(
    executionId: string,
    messageIds: ReadonlyArray<string>,
    sentAgain?: ReadonlyArray<string>,
  ): void {
    this.currentDelivery = {
      ...this.currentDelivery,
      ids: messageIds,
      stored: undefined,
      executionId,
    };
    this.queue.take(
      (message) =>
        (message.resumeId !== undefined && message.resumeId !== executionId) ||
        this.isCopy(message, {
          messageIds,
          sentAgain,
        }),
    );
    // One of them that is new does not steer the turn that has it already: it runs after that.
    this.queue.change(
      (message) => isSteer(message) && messageIds.includes(message.id),
      (message) => ({
        ...message,
        deliveryMode: 'next-turn',
      }),
    );
  }

  /**
   * The place of the last `interrupt` that was sent before `message` and still waits here, but for
   * those of `ownIds`. What was sent since it is not for the turn that it is to replace.
   */
  interruptBefore(
    { id: ownId, sentAs = 0 }: Pick<QueuedMessage, 'id' | 'sentAs'>,
    ownIds: ReadonlyArray<string> = [],
  ): number | undefined {
    return this.queue
      .peekAll()
      .filter(
        ({ id, deliveryMode }) =>
          deliveryMode === 'interrupt' && id !== ownId && !ownIds.includes(id),
      )
      .map((interrupt) => interrupt.sentAs ?? sentAs)
      .filter((at) => at < sentAs)
      .toSorted((a, b) => a - b)
      .at(-1);
  }

  /**
   * What stays queued here as the turn of `ownIds` comes to rest, and is not kept in storage for
   * after it: an `interrupt`, which starts the turn that replaces it, and what was sent after one. A
   * turn woken on another host would take that, or the record would take it for a copy.
   */
  staysQueued(ownIds: ReadonlyArray<string>): ReadonlySet<QueuedMessage> {
    const turn = {
      messageIds: ownIds,
    };
    return new Set(
      this.queue
        .peekAll()
        .filter(
          (message) =>
            message.deliveryMode === 'interrupt' ||
            this.interruptBefore(message, ownIds) !== undefined ||
            (ownIds.includes(message.id) && !this.isCopy(message, turn)),
        ),
    );
  }

  /**
   * Up to which place among those sent here the thread had given up what it had of `message` as this
   * was sent: all of it, as the record says (`resent`), or what came before an `interrupt` that
   * waits here. Without a record, what came before the turn here began to end. Undefined when it is
   * a copy of whatever the thread has.
   */
  givenUpTo(
    message: Pick<QueuedMessage, 'id' | 'sentAs'>,
    resent: Awaited<QueuedMessage['resent']>,
  ): number | undefined {
    if (resent === 'first') {
      return Number.POSITIVE_INFINITY;
    }
    return (
      this.interruptBefore(message) ??
      (!this.isRecorded && this.isAfterEnding(message) ? this.endingAt : undefined)
    );
  }

  /** Whether an `abort()` gave up what runs or starts here now. */
  isAbortAsked(): boolean {
    return this.turnAbort?.requested === true;
  }

  /** Whether the message was sent after the turn that is ending here was given up. */
  isAfterEnding({ sentAs = 0 }: Pick<QueuedMessage, 'sentAs'>): boolean {
    return this.endingAt !== undefined && sentAs > this.endingAt;
  }

  /** True while the turn being started or run took the message with this id. */
  isRunning(messageId: string): boolean {
    return this.status.kind !== 'idle' && this.currentDelivery.ids.includes(messageId);
  }

  /** Resolves once the queue loop has gone idle: no turn running or closing out. */
  async whenIdle(): Promise<void> {
    const release = this.enterShortfallWait();
    try {
      while (this.loopPromise) {
        await this.loopPromise.catch(() => undefined);
      }
    } finally {
      release();
    }
  }

  /** True only when no queue loop is running and no messages remain queued. */
  isIdle(): boolean {
    return this.loopPromise === undefined && this.queue.size === 0;
  }

  /** Register an active idle/close waiter so any current or subsequent `messageCount` wait triggers shortfall immediately. */
  enterShortfallWait(): () => void {
    this.shortfallWaiters += 1;
    this.notifyShortfall();
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.shortfallWaiters = Math.max(0, this.shortfallWaiters - 1);
    };
  }

  /** Wake a cassette `messageCount` wait if fewer messages than recorded arrived. */
  notifyShortfall(): void {
    if (this.messageWaitWake) {
      const wake = this.messageWaitWake;
      this.messageWaitWake = undefined;
      wake('shortfall');
    }
  }

  /** Cumulative token usage and cost across all turns this session has run. */
  getUsage(): SessionUsage {
    return {
      inputTokens: this.totalInputTokens,
      outputTokens: this.totalOutputTokens,
      cachedTokens: this.totalCachedTokens,
      reasoningTokens: this.totalReasoningTokens,
      cost: this.totalCost > 0 ? this.totalCost : undefined,
      billedCost: this.totalBilledCost > 0 ? this.totalBilledCost : undefined,
    };
  }

  /** What the last turn here came to: what whoever asks for a response now gets. */
  get lastOutcome(): HarnessResponse | Error | undefined {
    return this.lastError ?? this.lastResponse;
  }

  /** Replace the totals with ones a durable host read back from storage. */
  seedUsage(usage: SessionUsage): void {
    this.totalInputTokens = usage.inputTokens;
    this.totalOutputTokens = usage.outputTokens;
    this.totalCachedTokens = usage.cachedTokens;
    this.totalReasoningTokens = usage.reasoningTokens;
    this.totalCost = usage.cost ?? 0;
    this.totalBilledCost = usage.billedCost ?? 0;
  }

  /** Resolves once the queue has been drained and the runner is idle with a
   *  response available. If nothing has run yet, waits for the first turn.
   *
   *  The cached `lastError` is only surfaced when the session is genuinely
   *  idle with no pending work. If a new turn is running or a message is
   *  queued, the caller is asking about the NEXT response — we must wait
   *  for that turn rather than reject with the stale error. */
  getAgentResponse(): Promise<HarnessResponse> {
    if (!this.turnAbort && this.queue.size === 0) {
      if (this.lastError) {
        return Promise.reject(this.lastError);
      }
      if (this.lastResponse) {
        return Promise.resolve(this.lastResponse);
      }
    }
    return new Promise<HarnessResponse>((resolve, reject) => {
      this.responseWaiters.push({
        resolve,
        reject,
      });
      this.notifyShortfall();
    });
  }

  /**
   * Messages delivered here had `answers` on record, by id. What an earlier turn came to is no answer
   * to whoever waits for them.
   */
  answerWith(answers: ReadonlyMap<string, HarnessResponse>): void {
    this.lastResponse = undefined;
    this.lastError = undefined;
    this.tell(answers);
    // What runs next can be what others sent, which the thread kept: nobody here waits for that.
    const isLast =
      this.currentDelivery.ids.length === 0 &&
      this.queue.peekAll().every(({ kept, resumeId }) => kept || resumeId !== undefined);
    if (isLast && this.lastResponse) {
      this.resolveWaiters(this.lastResponse);
    }
  }

  /** The abort signal of the turn in flight, from before its context is built. */
  get signal(): AbortSignal | undefined {
    return this.turnAbort?.controller.signal;
  }

  /** Cancel the in-flight turn, and no other: messages queued behind it still run, and are not
   *  waited for. `end` runs once the turn has stopped, before the next queued message can find
   *  it on record. */
  async abort(
    reason?: string,
    opts?: {
      /** The id of the `interrupt` message it is for. */
      interrupt?: string;
      end?: TurnAbort['end'];
    },
  ): Promise<void> {
    if (this.status.kind !== 'generating' && this.status.kind !== 'aborting') {
      return;
    }
    const abort = this.turnAbort;
    if (abort && !opts?.interrupt) {
      abort.requested = true;
      abort.end ??= opts?.end;
      this.savePendingAbort();
    }
    if (this.status.kind === 'generating') {
      if (abort && opts?.interrupt) {
        abort.interrupted = opts.interrupt;
      }
      this.status = {
        kind: 'aborting',
        turnId: this.status.turnId,
      };
      this.endingAt = this.sent;
      this.currentCtx?.abort(reason);
      abort?.controller.abort(reason);
    }
    // How the turn ended is told by the broadcaster and `lastError`, not here.
    await abort?.over.promise;
    if (!this.turnAbort && this.queue.size === 0) {
      // The loop is on its way out: the runner is idle when this settles.
      await this.loopPromise?.catch(() => undefined);
    }
    if (opts?.interrupt) {
      return;
    }
    if (abort?.saved) {
      await abort.saved;
    }
    if (abort?.failed) {
      throw abort.failed.error;
    }
  }

  /** Save an abort requested before the runner knew which execution it would resume. */
  savePendingAbort(): void {
    const abort = this.turnAbort;
    if (abort?.requested && !abort.saved) {
      abort.saved = this.saveAbort?.();
      // abort() reports the write error after the turn unwinds.
      void abort.saved?.catch(() => {});
    }
  }

  /** Start the queue loop if not already running. Safe to call many times. */
  kick(): void {
    if (this.starting || this.loopPromise) {
      return;
    }
    if (this.queue.size === 0) {
      return;
    }
    this.starting = true;
    this.loopPromise = this.runQueue().finally(() => {
      this.loopPromise = undefined;
      // If messages arrived during finally, run again.
      if (this.queue.size > 0) {
        this.kick();
      }
    });
    this.starting = false;
  }

  private async runQueue(): Promise<void> {
    while (this.queue.size > 0) {
      let queued = this.queue.peekAll();
      const first = queued[0];
      let cassetteTaint = false;
      let drainCount: number | undefined;

      if (this.cassette && first) {
        const recordedCount = await this.cassette.peekRecordedMessageCount(first.options.messageId);
        if (recordedCount !== null) {
          if (recordedCount > 1 && this.queue.size < recordedCount) {
            // If a caller is already waiting on a response, idle, or close, treat it as an immediate shortfall.
            let shortfall = this.responseWaiters.length > 0 || this.shortfallWaiters > 0;
            while (!shortfall && this.queue.size < recordedCount) {
              const reason = await this.nextQueueChange();
              this.messageWaitWake = undefined;
              shortfall = reason === 'shortfall';
            }
            if (shortfall && this.queue.size < recordedCount) {
              if (this.cassette.strict) {
                this.refuseShortfall(this.cassette, recordedCount);
                return;
              }
              cassetteTaint = true;
            }
          }
          if (!cassetteTaint) {
            drainCount = Math.min(recordedCount, this.queue.size);
          }
        }
        queued = this.queue.peekAll();
      }

      const messages = this.queue.drainAll(deliveryLimit(queued, first, drainCount));
      const abort: TurnAbort = {
        controller: new AbortController(),
        over: Promise.withResolvers(),
      };
      await this.runOneTurn(messages, abort, cassetteTaint);
      await abort.end?.(abort.failed !== undefined).catch((error: unknown) => {
        abort.failed ??= {
          error,
        };
      });
      this.endingAt = undefined;
      abort.over.resolve();
    }
    this.oweGone(() => false);
    this.settleWaiters();
  }

  /**
   * Nothing is queued: whoever still waits gets what the last turn came to. When none did, they
   * are told that their message was let go of: nothing else is sure to settle them. But while the
   * thread is still to answer one, they wait for the turn that does, as whoever asks later. With none
   * left to be told of, an error that came since is what they hear.
   */
  private settleWaiters(): void {
    if (
      this.lastError &&
      [
        ...this.owed.keys(),
      ].every((id) => this.oweAnswer.has(id))
    ) {
      this.isWaiting = false;
    }
    if (this.isWaiting) {
      this.lastError = undefined;
    }
    if (this.lastError) {
      this.rejectWaiters(this.lastError);
      return;
    }
    if (this.lastResponse) {
      this.resolveWaiters(this.lastResponse);
      return;
    }
    if (this.isWaiting) {
      return;
    }
    this.lastError = new NoeticErrorImpl({
      kind: 'cancelled',
      reason: 'No turn began here for the message.',
    });
    this.rejectWaiters(this.lastError);
  }

  /**
   * This harness gives up the messages: a turn being started leaves them out. Sent again, they are new.
   * `isWaiting`: others that came with them are still to be answered.
   */
  letGo(messageIds: readonly string[], reason: string, isWaiting?: boolean): void {
    const error = new NoeticErrorImpl({
      kind: 'cancelled',
      reason,
    });
    this.tell(
      new Map(
        messageIds.map((id) => [
          id,
          error,
        ]),
      ),
      isWaiting,
    );
  }

  /**
   * What became of messages that no turn here answers. Whoever waits hears the last answer among them,
   * or else the last error, but not while others are still to be answered (`isWaiting`). The answer or
   * error of a turn that ended here since stands.
   */
  tell(outcomes: ReadonlyMap<string, HarnessResponse | Error>, isWaiting = false): void {
    if (outcomes.size === 0) {
      return;
    }
    if (this.restingTurn?.messageIds.some((id) => outcomes.has(id))) {
      this.restingTurn = undefined;
      if (isAtRest(this.lastResponse)) {
        this.lastResponse = undefined;
      }
    }
    let answer: HarnessResponse | undefined;
    let error: Error | undefined;
    for (const [ids, outcome] of alike(outcomes)) {
      if (outcome instanceof Error) {
        error = outcome;
        this.tellEnded(ids, outcome);
      } else {
        answer = outcome;
        this.tellReplayed(ids, outcome.text);
      }
    }
    this.isWaiting = isWaiting;
    if (!isWaiting && !this.lastResponse && !this.lastError) {
      this.lastResponse = answer;
      this.lastError = answer ? undefined : error;
    }
    // While anything runs or is queued here, that is what they wait for.
    if (this.isIdle()) {
      this.settleWaiters();
    }
  }

  /**
   * A message sent here was set aside behind the turn `executionId`, if storage can say which. What
   * an earlier turn came to is no answer to it. That the turn it waits for parked or was cut here is.
   */
  waitBehind(executionId: string | undefined): void {
    this.isWaiting = true;
    const isBehindOwn =
      isAtRest(this.lastResponse) &&
      (executionId === undefined || executionId === this.restingTurn?.executionId);
    if (!isBehindOwn) {
      this.lastResponse = undefined;
      this.lastError = undefined;
    }
    this.onWaiting?.();
  }

  /** Whoever sent the messages is told here what becomes of them, by the record. */
  owe(messageIds: ReadonlyArray<string>): void {
    for (const id of messageIds) {
      this.owed.set(id, this.owed.get(id));
      this.oweAnswer.delete(id);
    }
    this.onWaiting?.();
  }

  /**
   * The same, for messages whose sender can have been told already that one got no answer: they are
   * told only of an answer then.
   */
  oweOutcome(messageIds: ReadonlyArray<string>): void {
    const told = messageIds.filter(
      (id) => this.told.has(id) && (this.oweAnswer.has(id) || !this.owed.has(id)),
    );
    this.owe(messageIds);
    for (const id of told) {
      this.oweAnswer.add(id);
    }
  }

  /**
   * The record tells of every message sent here that nothing here has any more (`isHere`): the
   * thread kept it, or another harness took, answered or gave it up.
   */
  oweGone(isHere: (messageId: string) => boolean): void {
    const gone = [
      ...this.awaited,
    ].filter((id) => !isHere(id));
    if (gone.length > 0) {
      this.oweOutcome(gone);
    }
  }

  /** The turn being started is not to tell of the messages: the record does. */
  leaveToRecord(messageIds: ReadonlyArray<string>): void {
    this.leave(messageIds);
    this.oweOutcome(messageIds);
  }

  /** The message was sent here, or sent again: whoever sent it is to be told, once more then. */
  expect(messageId: string): void {
    this.renew(messageId);
    // Without a record, only the turns here can say what becomes of it.
    if (this.isRecorded) {
      this.awaited.add(messageId);
    }
  }

  /** What was told of the message before is no longer what became of it. */
  private renew(messageId: string): void {
    this.told.delete(messageId);
    this.oweAnswer.delete(messageId);
  }

  /** Whether anyone reads the thread's events here, or awaits a response. */
  isFollowed(): boolean {
    return this.responseWaiters.length > 0 || this.broadcaster.hasConsumers;
  }

  /** Resolves when a message is queued, or when no more should be waited for. */
  private nextQueueChange(): Promise<'enqueue' | 'shortfall'> {
    return new Promise((resolve) => {
      this.messageWaitWake = resolve;
    });
  }

  /** Strict replay: drop the queued messages and fail the turn that recorded more of them. */
  private refuseShortfall(cassette: CassetteHooks, recordedCount: number): void {
    const actual = this.queue.size;
    this.queue.drainAll();
    const err = replayDivergedError({
      threadId: this.threadId,
      reason: 'request_changed',
      diff: {
        expected: {
          messageCount: recordedCount,
        },
        actual: {
          messageCount: actual,
        },
      },
    });
    cassette.onShortfallError(err);
    this.failBeforeStart(crypto.randomUUID(), err);
  }

  /**
   * The host set the messages aside (the thread's turn is parked or stuck, or
   * another host has them): no turn starts.
   */
  private setAside(): void {
    this.turnAbort = undefined;
    this.status = {
      kind: 'idle',
    };
  }

  /**
   * The thread kept the messages just as an interrupt was to end their opening. The turn they were kept
   * behind can be off the record before the interrupt begins: they go ahead of it then.
   */
  private noteSetAside(messages: ReadonlyArray<QueuedMessage>, { interrupted }: TurnAbort): void {
    const sent = messages.filter(({ resumeId }) => resumeId === undefined);
    if (interrupted !== undefined && sent.length > 0) {
      this.noteEnded(sent, interrupted);
    }
  }

  /** The interrupt ended the opening of `messages`: it is to say so once it starts a turn. */
  private noteEnded(messages: ReadonlyArray<QueuedMessage>, interruptId: string | undefined): void {
    this.queue.change(
      (queued) => isInterrupt(queued) && queued.id === interruptId,
      (queued) => ({
        ...queued,
        ended: [
          ...(queued.ended ?? []),
          ...messages.map(({ id }) => id),
        ],
      }),
    );
  }

  /**
   * An interrupt ended the wait for the thread's lease before the turn had begun. Messages
   * lead the turn the interrupt starts, which runs with the interrupt's options. The
   * record still holds kept ones, and that turn takes them from there: the interrupt says which.
   */
  private rejoinQueue(
    messages: ReadonlyArray<QueuedMessage>,
    interrupt: QueuedMessage | undefined,
  ): void {
    this.noteEnded(messages, interrupt?.id);
    this.turnAbort = undefined;
    this.status = {
      kind: 'idle',
    };
    if (messages[0]?.kept) {
      this.queue.requeue(messages);
      return;
    }
    this.queue.putBack(
      messages.map((message) => ({
        ...message,
        joins: interrupt?.id,
      })),
    );
  }

  /**
   * `keptSteers` is about the steers on record, not about the turn that did not open. The
   * interrupt starts the next one, so it takes the policy over unless it has its own.
   */
  private passOnKeptSteers(messages: ReadonlyArray<QueuedMessage>, interrupt: QueuedMessage): void {
    const keptSteers = messages.find(({ options }) => options.keptSteers)?.options.keptSteers;
    if (!keptSteers || interrupt.options.keptSteers) {
      return;
    }
    this.queue.change(
      (message) => message === interrupt,
      (message) => ({
        ...message,
        options: {
          ...message.options,
          keptSteers,
        },
      }),
    );
  }

  /**
   * The `interrupt` ended a wake. The messages of the turn that it is to replace can go along with it
   * and be answered, or be dropped: they are told of by the record, once its turn begins.
   */
  private leaveToInterrupt(interrupt: QueuedMessage | undefined): boolean {
    const { ids, resumeId } = this.currentDelivery;
    if (!interrupt || resumeId === undefined) {
      return false;
    }
    this.oweOutcome(ids);
    return true;
  }

  /**
   * Those of `messages` that went back to the queue still run: a turn that failed to open tells nothing
   * of them. Nor of one that was only named to resume its turn, and that waits here as sent again.
   */
  private exceptQueued(messages: ReadonlyArray<QueuedMessage>): void {
    const queued = this.queue.peekAll();
    const isBack = (id: string): boolean =>
      messages.some(
        (message) =>
          message.id === id &&
          queued.some(
            (other) =>
              other.id === id &&
              other.sentAs !== undefined &&
              (other.sentAs === message.sentAs || message.resumeId !== undefined),
          ),
      );
    this.currentDelivery = {
      ...this.currentDelivery,
      ids: this.currentDelivery.ids.filter((id) => !isBack(id)),
    };
  }

  /** The turn did not open: an interrupt has what it was to run, or it failed. */
  private endOpening(
    turnId: string,
    messages: ReadonlyArray<QueuedMessage>,
    abort: TurnAbort,
    err: unknown,
  ): void {
    const leaseWaitEnded = isNoeticError(err) && err.noeticError.kind === 'cancelled';
    if (leaseWaitEnded && abort.interrupted !== undefined && !abort.requested) {
      // One that was refused since is gone, and another's message can be first in its place.
      const interrupt = this.queue
        .peekAll()
        .find((message) => isInterrupt(message) && message.id === abort.interrupted);
      if (interrupt) {
        this.passOnKeptSteers(messages, interrupt);
      }
      const { ids } = this.currentDelivery;
      // A message with nothing in it stands for a turn on record, which the interrupt replaces.
      const waiting = messages.filter(
        ({ id, input }) => ids.includes(id) && (!interrupt || !isEmptyMessage(input)),
      );
      if (waiting.length > 0) {
        this.rejoinQueue(waiting, interrupt);
        return;
      }
      if (this.leaveToInterrupt(interrupt)) {
        return;
      }
    }
    if (abort.requested && !abort.saved && this.saveAbort && !leaseWaitEnded) {
      abort.failed = {
        error: err,
      };
    }
    this.exceptQueued(messages);
    this.failBeforeStart(turnId, err);
  }

  /**
   * Whether an abort ended the start of a turn with `messages`, and `leaveCopies` saw to them. So it
   * does when that start failed for another reason just then. `before` is what whoever waits would have
   * been given as the start began.
   */
  private async isLeftToCopies(
    messages: ReadonlyArray<QueuedMessage>,
    { requested }: TurnAbort,
    before: HarnessResponse | Error | undefined,
  ): Promise<boolean> {
    if (!requested || messages[0]?.resumeId !== undefined) {
      return false;
    }
    return (await this.leaveCopies?.(messages, this.lastOutcome !== before)) === true;
  }

  private async runOneTurn(
    messages: QueuedMessage[],
    abort: TurnAbort,
    cassetteTaint: boolean,
  ): Promise<void> {
    const turnId = crypto.randomUUID();
    const startedAt = Date.now();
    this.currentDelivery = {
      ids: messages.map((message) => message.id),
      isInterrupted: messages.some(isInterrupt),
      resumeId: messages[0]?.resumeId,
      kept: messages[0]?.kept,
      stored: messages.filter((message) => message.stored),
      decidedFor: messages.find((message) => message.decidedFor)?.decidedFor,
    };
    this.status = {
      kind: 'generating',
      startedAt,
      turnId,
    };

    this.turnAbort = abort;
    const before = this.lastOutcome;
    let prepared: Opened;
    try {
      const opened = await this.createContext(
        messages,
        cassetteTaint
          ? {
              cassetteTaint: true,
            }
          : undefined,
      );
      if (opened === undefined || opened === WAITING) {
        if (!abort.requested) {
          this.isWaiting = opened === WAITING;
          if (this.isWaiting) {
            this.onWaiting?.();
          }
          this.noteSetAside(messages, abort);
          this.setAside();
          return;
        }
        throw cancelledBy(abort.controller.signal);
      }
      prepared = opened;
    } catch (err: unknown) {
      if (await this.isLeftToCopies(messages, abort, before)) {
        this.setAside();
        return;
      }
      this.endOpening(turnId, messages, abort, err);
      return;
    }
    const { ctx, items } = prepared;
    this.isWaiting = false;
    for (const { id, resumeId } of prepared.messages) {
      if (resumeId === undefined) {
        this.renew(id);
      }
    }
    this.currentCtx = ctx;
    this.savePendingAbort();
    this.restingTurn = undefined;
    // A resumed turn's context already carries what the cut-off attempt spent; only
    // the increase belongs to this turn.
    const start = usageOf(ctx);

    // One message can resume a turn that has others: whoever sent those here again hears of them too.
    // It is named first, as consumers have the sender of the first one show the reply.
    const { executionId, ids } = this.currentDelivery;
    const messageIds = [
      ...new Set([
        ...prepared.messages.map((message) => message.id),
        ...(executionId ? ids : []),
      ]),
    ];
    this.startTurn(turnId, messageIds, items);

    const turn: TurnContext = {
      turnId,
      session: this,
    };

    try {
      const text = await this.runTurn(ctx, turn, abort.controller.signal).finally(() =>
        this.settleUsage(start, ctx),
      );
      const cut = this.cutOf?.(ctx);
      if (cut) {
        this.rest(ctx, messageIds);
        this.answerCut(turnId, startedAt, ctx, cut);
        return;
      }
      const response = await this.responseFor(ctx, text);
      this.refuseAborted(abort, response);
      this.settleSteers(takenSteersOf(ctx));
      this.answerTurn({
        ctx,
        messageIds,
        response,
        turnId,
        startedAt,
      });
    } catch (err: unknown) {
      const error = turnErrorOf(err, ctx, abort);
      this.lastError = error;
      // A turn that came to rest and then failed once woken did not end at rest: stop
      // answering with the response from then.
      if (isAtRest(this.lastResponse)) {
        this.lastResponse = undefined;
      }
      this.haveTold(messageIds);
      this.tellAborted(turnId, error);
      this.tellSteersEnded(ctx, error);
      this.rejectWaiters(error);
    } finally {
      this.currentCtx = undefined;
      this.turnAbort = undefined;
      this.status = {
        kind: 'idle',
      };
    }
  }

  /** On record, a turn that was given up ends with no answer. Nothing else says that it was. */
  private refuseAborted({ requested, controller }: TurnAbort, { parked }: HarnessResponse): void {
    if (requested && (parked || !this.isRecorded)) {
      throw cancelledBy(controller.signal);
    }
  }

  private startTurn(turnId: string, messageIds: readonly string[], items: readonly Item[]): void {
    this.settled(messageIds);
    emitFrameworkEvent({
      broadcaster: this.broadcaster,
      agentName: this.agentName,
      eventType: 'turn_started',
      data: {
        turnId,
        messageIds,
      },
    });
    // Input items never appear in the SDK stream — item_appended is what
    // carries them into getItemStream (and any other log-faithful consumer).
    for (const item of items) {
      emitFrameworkEvent({
        broadcaster: this.broadcaster,
        agentName: this.agentName,
        eventType: 'item_appended',
        data: {
          item,
        },
      });
    }
  }

  /** Whoever sent the messages here is told what becomes of them, or is about to be. */
  private settled(messageIds: ReadonlyArray<string>): void {
    for (const id of messageIds) {
      this.awaited.delete(id);
      this.owed.delete(id);
      this.oweAnswer.delete(id);
    }
  }

  /**
   * The turn has answered the steers it had `taken`. Had it failed, they could still run. Of one that was given
   * up meanwhile, whoever sent it here is told so by the record.
   */
  private settleSteers(taken: ReadonlyArray<string>): void {
    const dropped = this.droppedSteers?.() ?? [];
    const isOwed = (id: string): boolean => this.awaited.has(id) || this.owed.has(id);
    this.settled(taken.filter((id) => !dropped.includes(id)));
    this.oweOutcome(taken.filter((id) => dropped.includes(id) && isOwed(id)));
  }

  /** The messages are told of on their own: the turn being started is not to tell of them again. */
  private leave(messageIds: ReadonlyArray<string>): void {
    this.settled(messageIds);
    this.currentDelivery = {
      ...this.currentDelivery,
      ids: this.currentDelivery.ids.filter((id) => !messageIds.includes(id)),
    };
  }

  private haveTold(messageIds: ReadonlyArray<string>): void {
    for (const id of messageIds) {
      this.awaited.delete(id);
      this.told.add(id);
    }
  }

  /** Without a record, nothing else says what became of the steers that a turn heard and did not answer. */
  private tellSteersEnded(ctx: Context, error: Error): void {
    if (this.isRecorded) {
      return;
    }
    const heard = appliedSteersOf(ctx).map(({ id }) => id);
    const gone = heard.filter((id) => !this.queue.peekAll().some((message) => message.id === id));
    this.tellEnded(gone, error);
  }

  /** Messages of no turn that ends here got no answer. */
  private tellEnded(messageIds: readonly string[], error: Error): void {
    const untold = messageIds.filter((id) => !this.oweAnswer.has(id));
    this.leave(messageIds);
    if (untold.length === 0) {
      return;
    }
    this.haveTold(untold);
    const turnId = crypto.randomUUID();
    this.startTurn(turnId, untold, []);
    this.tellAborted(turnId, error);
  }

  private tellReplayed(messageIds: readonly string[], text: string): void {
    this.leave(messageIds);
    emitFrameworkEvent({
      broadcaster: this.broadcaster,
      agentName: this.agentName,
      eventType: 'turn_replayed',
      data: {
        messageIds,
        // Nothing streams for a replayed turn: its answer is here for those who post it.
        text,
      },
    });
  }

  private tellAborted(turnId: string, error: Error): void {
    emitFrameworkEvent({
      broadcaster: this.broadcaster,
      agentName: this.agentName,
      eventType: 'turn_aborted',
      data: {
        turnId,
        reason: error.message,
        // The typed kind ('cancelled', 'model_refused', …) so consumers can
        // classify the abort without parsing the human-readable message.
        errorKind: isNoeticError(error) ? error.noeticError.kind : undefined,
      },
    });
  }

  /** The turn on `ctx` parked or was cut: from here on, another harness can be the one to end it. */
  private rest(ctx: Context, messageIds: readonly string[]): void {
    this.restingTurn = {
      executionId: ctx.id,
      messageIds: [
        ...messageIds,
        ...takenSteersOf(ctx),
      ],
    };
    this.oweOutcome(this.restingTurn.messageIds);
  }

  private answerTurn({
    ctx,
    messageIds,
    response,
    turnId,
    startedAt,
  }: {
    ctx: Context;
    messageIds: readonly string[];
    response: HarnessResponse;
    turnId: string;
    startedAt: number;
  }): void {
    const wakeAt = response.parked
      ? (response.parked.wakeAt ?? Number.POSITIVE_INFINITY)
      : undefined;
    if (response.parked) {
      this.rest(ctx, messageIds);
    }
    this.lastResponse = response;
    this.lastError = undefined;
    emitFrameworkEvent({
      broadcaster: this.broadcaster,
      agentName: this.agentName,
      eventType: response.parked ? 'turn_parked' : 'turn_completed',
      data: {
        turnId,
        durationMs: Date.now() - startedAt,
        // Why the turn's last step stopped, when it said: a cap is how a
        // host tells a truncated answer from a complete one.
        ...(ctx.lastStepMeta?.stopReason === undefined
          ? {}
          : {
              stopReason: ctx.lastStepMeta.stopReason,
            }),
        ...(wakeAt === undefined
          ? {}
          : {
              wakeAt,
            }),
      },
    });
    // Only resolve waiters when the queue is fully drained; otherwise let
    // the next turn's completion surface the final response. This matches
    // `getAgentResponse`'s contract: "once the session has finished
    // processing its queue".
    if (this.queue.size === 0) {
      this.resolveWaiters(response);
    }
  }

  private async responseFor(ctx: Context, text: string): Promise<HarnessResponse> {
    const response = buildResponse(text, ctx);
    const wakeAt = parkedUntilOf(ctx);
    if (wakeAt === undefined) {
      return response;
    }
    const held = (await afterOutcome(() => this.heldCalls?.(ctx))) ?? [];
    const saved = await afterOutcome(() => this.parkEnd?.(ctx));
    if (saved instanceof Error) {
      throw saved;
    }
    if (saved !== undefined && saved !== WAITING) {
      // The receipt keeps the answer. The session history may now contain later turns.
      return {
        ...response,
        text: saved.text,
        replayed: true,
      };
    }
    return {
      ...response,
      ...(held.length > 0
        ? {
            held,
          }
        : {}),
      // A turn parked on a held call alone has no time to wake at.
      parked: Number.isFinite(wakeAt)
        ? {
            wakeAt,
          }
        : {},
    };
  }

  /**
   * Add what the turn spent to the session's totals, before anyone waiting on the turn
   * hears it settled — so `getUsage()` after `getAgentResponse()` includes it.
   */
  private async settleUsage(start: TurnUsage, ctx: Context): Promise<void> {
    const spent = usageSince(start, ctx);
    this.totalInputTokens += spent.inputTokens;
    this.totalOutputTokens += spent.outputTokens;
    // Only ever leave `undefined` behind when NO turn reported a figure —
    // a turn that reported 0 must surface as 0, not "unreported".
    if (spent.cachedTokens !== undefined) {
      this.totalCachedTokens = (this.totalCachedTokens ?? 0) + spent.cachedTokens;
    }
    if (spent.reasoningTokens !== undefined) {
      this.totalReasoningTokens = (this.totalReasoningTokens ?? 0) + spent.reasoningTokens;
    }
    this.totalCost += spent.cost;
    this.totalBilledCost += spent.billedCost;
    await afterOutcome(() => this.onTurnUsage?.(spent));
  }

  /**
   * The turn was cut: it has not ended, and a later wake runs it again. Its response
   * says so, with the items so far, and `turn_cut` stands in for `turn_aborted`.
   */
  private answerCut(turnId: string, startedAt: number, ctx: Context, cut: TurnCut): void {
    const response: HarnessResponse = {
      ...buildResponse('', ctx),
      cut,
    };
    this.lastResponse = response;
    this.lastError = undefined;
    emitFrameworkEvent({
      broadcaster: this.broadcaster,
      agentName: this.agentName,
      eventType: 'turn_cut',
      data: {
        turnId,
        durationMs: Date.now() - startedAt,
        reason: cut.reason,
        attempt: cut.attempt,
        wakeAt: cut.wakeAt,
      },
    });
    if (this.queue.size === 0) {
      this.resolveWaiters(response);
    }
  }

  /**
   * Whom it concerns that no turn began here. A wake stands for a turn on record: who is `owed` an
   * answer by that, or for a message that was set aside, is told what the record says of it instead,
   * and who was told is not told again.
   */
  private untold(): readonly string[] {
    const { ids, resumeId } = this.currentDelivery;
    return resumeId === undefined
      ? ids
      : ids.filter((id) => !this.owed.has(id) && !this.told.has(id));
  }

  /**
   * A turn whose context could not be built: report it like any other failed turn. It is said to
   * start first: that is what tells who follows the events whose messages it had.
   */
  private failBeforeStart(turnId: string, err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    this.lastError = error;
    this.startTurn(turnId, this.untold(), []);
    this.tellAborted(turnId, error);
    this.rejectWaiters(error);
    this.turnAbort = undefined;
    this.status = {
      kind: 'idle',
    };
  }

  private resolveWaiters(response: HarnessResponse): void {
    const pending = this.responseWaiters.splice(0, this.responseWaiters.length);
    for (const w of pending) {
      w.resolve(response);
    }
  }

  private rejectWaiters(err: Error): void {
    const pending = this.responseWaiters.splice(0, this.responseWaiters.length);
    for (const w of pending) {
      w.reject(err);
    }
  }
}

//#endregion

//#region buildResponse

/**
 * How many messages from the head of the queue the next turn takes: no more than a
 * replayed turn recorded, and only those for the stored execution `first` names, since
 * a wake delivers to one. A message with nothing in it is taken alone: it only
 * brings back its turn. Undefined takes all.
 */
function deliveryLimit(
  queued: ReadonlyArray<QueuedMessage>,
  first: QueuedMessage | undefined,
  recorded: number | undefined,
): number | undefined {
  const next = queued.findIndex(
    (message, at) =>
      message.resumeId !== first?.resumeId ||
      message.kept !== first?.kept ||
      (at > 0 && (isBlank(message) || isBlank(first))),
  );
  if (next === -1) {
    return recorded;
  }
  return recorded === undefined ? next : Math.min(recorded, next);
}

function usageOf(ctx: Context): TurnUsage {
  return {
    inputTokens: ctx.tokens.input,
    outputTokens: ctx.tokens.output,
    cachedTokens: ctx.tokens.cached,
    reasoningTokens: ctx.tokens.reasoning,
    cost: ctx.cost,
    billedCost: ctx.billedCost,
  };
}

function usageSince(start: TurnUsage, ctx: Context): TurnUsage {
  const now = usageOf(ctx);
  return {
    inputTokens: now.inputTokens - start.inputTokens,
    outputTokens: now.outputTokens - start.outputTokens,
    cachedTokens:
      now.cachedTokens === undefined ? undefined : now.cachedTokens - (start.cachedTokens ?? 0),
    reasoningTokens:
      now.reasoningTokens === undefined
        ? undefined
        : now.reasoningTokens - (start.reasoningTokens ?? 0),
    cost: now.cost - start.cost,
    billedCost: now.billedCost - start.billedCost,
  };
}

/** Whether the turn that `response` is about has not ended: it parked, or was cut. */
function isAtRest(response: HarnessResponse | undefined): boolean {
  return response?.parked !== undefined || response?.cut !== undefined;
}

/** When the turn on `ctx` parked until, or undefined when it ran to its end. */
function parkedUntilOf(ctx: Context): number | undefined {
  return ctx instanceof ContextImpl ? ctx.ledger?.parking.parkedUntil : undefined;
}

/**
 * @internal
 * The one rule for what follows a turn that has come to rest (spec 23a § Sessions). Do `work` once the record says what became of the turn, or that could not be written and the turn
 * failed for it. Whatever `work` throws is ignored and changes nothing that whoever waits for the
 * turn, or follows its events, is told. Resolves undefined then.
 */
export async function afterOutcome<T>(work: () => Promise<T> | undefined): Promise<T | undefined> {
  try {
    return await work();
  } catch {
    return undefined;
  }
}

function cancelledBy(signal: AbortSignal): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'cancelled',
    reason: typeof signal.reason === 'string' ? signal.reason : 'The turn was cancelled.',
  });
}

/**
 * What a turn that threw `err` ended with. Whatever its flow threw once `abort()` had stopped it,
 * the turn was cancelled; what it threw before that is why it failed.
 */
function turnErrorOf(err: unknown, ctx: Context, abort: TurnAbort): Error {
  if (abort.requested && ctx instanceof ContextImpl && ctx.thrownOnceAborted === err) {
    return cancelledBy(abort.controller.signal);
  }
  return err instanceof Error ? err : new Error(String(err));
}

function buildResponse(text: string, ctx: Context): HarnessResponse {
  return {
    items: ctx instanceof ContextImpl ? ctx.responseItems() : ctx.itemLog.items,
    usage: {
      inputTokens: ctx.tokens.input,
      outputTokens: ctx.tokens.output,
      // Passed through verbatim: `ctx.tokens.cached` is already
      // undefined-unless-reported, so collapsing a reported 0 to `undefined`
      // here would re-erase the distinction between "nothing was cached" and
      // "this provider says nothing about caching". Matches `SessionUsage`.
      cachedTokens: ctx.tokens.cached,
      reasoningTokens: ctx.tokens.reasoning,
    },
    cost: ctx.cost > 0 ? ctx.cost : undefined,
    billedCost: ctx.billedCost > 0 ? ctx.billedCost : undefined,
    heldCost: ctx.heldCost > 0 ? ctx.heldCost : undefined,
    text,
    lastLayerUsage: ctx.lastLayerUsage,
  };
}

//#endregion
