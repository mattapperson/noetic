import type {
  Context,
  HarnessResponse,
  HarnessStatus,
  HeldCall,
  Item,
  SessionUsage,
  TurnCut,
} from '@noetic-tools/types';
import { isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { emitFrameworkEvent } from './broadcaster-utils';
import { ContextImpl } from './context-impl';
import { replayDivergedError } from './durable/cassette-policy';
import { EventBroadcaster } from './event-broadcaster';
import type { QueuedMessage } from './message-queue';
import { isSteer, MessageQueue } from './message-queue';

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

/** Build the context and return the inputs that passed the durable delivery checks. */
type CreateContextFn = (
  messages: ReadonlyArray<QueuedMessage>,
  opts?: {
    cassetteTaint?: boolean;
  },
) => Promise<
  | {
      ctx: Context;
      messages: ReadonlyArray<QueuedMessage>;
      items: ReadonlyArray<Item>;
    }
  | undefined
>;

/** @internal What one turn spent: its context's usage at the end, less at the start. */
export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  cost: number;
  billedCost: number;
}

export type ParkResult =
  | {
      kind: 'waiting';
    }
  | {
      kind: 'cancelled';
    }
  | {
      kind: 'failed';
    }
  | {
      kind: 'completed';
      text: string;
    };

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
  readonly saveAbort?: () => Promise<void> | undefined;
  readonly parkEnd?: (ctx: Context) => Promise<ParkResult>;
  /**
   * Called once per turn, success or not, with what the turn spent. A durable host
   * writes it to storage and hands the stored totals back through `seedUsage`.
   */
  readonly onTurnUsage?: (usage: TurnUsage) => Promise<void>;
  /** The tool calls the turn on `ctx` holds for a person, for a parked response. */
  readonly heldCalls?: (ctx: Context) => Promise<ReadonlyArray<HeldCall>>;
  /** The cut the turn on `ctx` ended with, when it was cut rather than failed (spec 23 § Cut turns). */
  readonly cutOf?: (ctx: Context) => TurnCut | undefined;
  /** Cassette replay hooks for deadline-free `messageCount` coalescing (spec 39). */
  readonly cassette?: CassetteHooks;
}

interface TurnAbort {
  controller: AbortController;
  requested?: true;
  saved?: Promise<void>;
  failed?: {
    error: unknown;
  };
}

//#endregion

//#region SessionRunner

/**
 * @internal
 *
 * Per-thread runner. Works through the MessageQueue and drives turns on the shared
 * session broadcaster. Emits `turn_started` / `turn_completed` /
 * `inbox_injected` framework events so consumers can correlate queued
 * messages with the turn that delivered them.
 *
 * Abort semantics: when `abort()` is called, the current AbortController is
 * fired (cancelling the in-flight LLM call) and a flag is set so the runner
 * does NOT auto-restart from the queue until the caller re-kicks. For the
 * ESC-restart UX, callers typically enqueue the new message first, then
 * abort — the new message is the head of the queue when the runner wakes.
 */
export class SessionRunner {
  readonly threadId: string;
  readonly broadcaster = new EventBroadcaster();
  readonly queue = new MessageQueue();

  private readonly agentName: string;
  private readonly runTurn: RunTurnFn;
  private readonly createContext: CreateContextFn;
  private readonly saveAbort?: SessionRunnerOpts['saveAbort'];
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
  private readonly cassette?: CassetteHooks;
  private messageWaitWake?: (reason: 'enqueue' | 'shortfall') => void;
  private shortfallWaiters = 0;
  private turnAbort?: TurnAbort;
  private currentCtx?: Context;
  private starting = false;
  private loopPromise?: Promise<void>;
  /** The message ids of the turn being started or run, set before anything is awaited. */
  private currentDelivery: {
    ids: readonly string[];
    resumeId?: string;
  } = {
    ids: [],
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
    this.parkEnd = opts.parkEnd;
    this.onTurnUsage = opts.onTurnUsage;
    this.heldCalls = opts.heldCalls;
    this.cutOf = opts.cutOf;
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

  /** Queue a message. A steer that arrives mid-turn is announced first, so
   *  `steer_accepted` always precedes the `inbox_injected` that applies it. */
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
    this.queue.enqueue(message);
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
    if (this.status.kind === 'idle' && this.queue.size === 0) {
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
   * Answer whoever is waiting with a response no turn of this runner produced: the
   * recorded answer to a message that was delivered again.
   */
  answerWith(response: HarnessResponse, messageId: string): void {
    this.lastResponse = response;
    this.lastError = undefined;
    emitFrameworkEvent({
      broadcaster: this.broadcaster,
      agentName: this.agentName,
      eventType: 'turn_replayed',
      data: {
        messageIds: [
          messageId,
        ],
        // Nothing streams for a replayed turn: its answer is here for those who post it.
        text: response.text,
      },
    });
    this.resolveWaiters(response);
  }

  /** The abort signal of the turn in flight, from before its context is built. */
  get signal(): AbortSignal | undefined {
    return this.turnAbort?.controller.signal;
  }

  /** Cancel the in-flight turn. Does NOT re-kick — callers that want restart
   *  behaviour should enqueue a message before/after calling abort. */
  async abort(
    reason?: string,
    opts?: {
      interrupt: true;
    },
  ): Promise<void> {
    if (this.status.kind !== 'generating' && this.status.kind !== 'aborting') {
      return;
    }
    const abort = this.turnAbort;
    if (abort && !opts?.interrupt) {
      abort.requested = true;
      this.savePendingAbort();
    }
    if (this.status.kind === 'generating') {
      this.status = {
        kind: 'aborting',
        turnId: this.status.turnId,
      };
      this.currentCtx?.abort(reason);
      abort?.controller.abort(reason);
    }
    await this.loopPromise?.catch(() => {
      // The abort surfaces as a rejection; we swallow it here because callers
      // observe it via the broadcaster / lastError, not the abort() return.
    });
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
      await this.runOneTurn(messages, cassetteTaint);
    }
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
   * another host has them): no turn starts, and once none is queued behind them,
   * whoever is waiting gets what the last one came to.
   */
  private setAside(): void {
    this.turnAbort = undefined;
    this.status = {
      kind: 'idle',
    };
    if (this.queue.size > 0) {
      return;
    }
    if (this.lastError) {
      this.rejectWaiters(this.lastError);
      return;
    }
    if (this.lastResponse) {
      this.resolveWaiters(this.lastResponse);
    }
  }

  private async runOneTurn(messages: QueuedMessage[], cassetteTaint = false): Promise<void> {
    const turnId = crypto.randomUUID();
    const startedAt = Date.now();
    this.currentDelivery = {
      ids: messages.map((message) => message.id),
      resumeId: messages[0]?.resumeId,
    };
    this.status = {
      kind: 'generating',
      startedAt,
      turnId,
    };

    const controller = new AbortController();
    const abort: TurnAbort = {
      controller,
    };
    this.turnAbort = abort;
    let prepared: Awaited<ReturnType<CreateContextFn>>;
    try {
      prepared = await this.createContext(
        messages,
        cassetteTaint
          ? {
              cassetteTaint: true,
            }
          : undefined,
      );
      if (prepared === undefined) {
        this.setAside();
        return;
      }
    } catch (err: unknown) {
      const leaseWaitEnded = isNoeticError(err) && err.noeticError.kind === 'cancelled';
      if (abort.requested && !abort.saved && this.saveAbort && !leaseWaitEnded) {
        abort.failed = {
          error: err,
        };
      }
      this.failBeforeStart(turnId, err);
      return;
    }
    const { ctx, items } = prepared;
    this.currentCtx = ctx;
    this.savePendingAbort();
    // A resumed turn's context already carries what the cut-off attempt spent; only
    // the increase belongs to this turn.
    const start = usageOf(ctx);

    this.startTurn(
      turnId,
      prepared.messages.map((message) => message.id),
      items,
    );

    const turn: TurnContext = {
      turnId,
      session: this,
    };

    try {
      const text = await this.runTurn(ctx, turn, controller.signal).finally(() =>
        this.settleUsage(start, ctx),
      );
      const cut = this.cutOf?.(ctx);
      if (cut) {
        this.answerCut(turnId, startedAt, ctx, cut);
        return;
      }
      const response = await this.responseFor(ctx, text, abort);
      if (response.parked && this.parkEnd && abort.requested) {
        throw cancelledPark(controller.signal);
      }
      this.answerTurn({
        ctx,
        response,
        turnId,
        startedAt,
      });
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.lastError = error;
      // A turn that parked and then failed once woken did not end parked: stop
      // answering with the parked response.
      if (this.lastResponse?.parked) {
        this.lastResponse = undefined;
      }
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
      this.rejectWaiters(error);
    } finally {
      this.currentCtx = undefined;
      this.turnAbort = undefined;
      this.status = {
        kind: 'idle',
      };
    }
  }

  private startTurn(turnId: string, messageIds: string[], items: readonly Item[]): void {
    emitFrameworkEvent({
      broadcaster: this.broadcaster,
      agentName: this.agentName,
      eventType: 'turn_started',
      data: {
        turnId,
        messageIds: messageIds,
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

  private answerTurn({
    ctx,
    response,
    turnId,
    startedAt,
  }: {
    ctx: Context;
    response: HarnessResponse;
    turnId: string;
    startedAt: number;
  }): void {
    const wakeAt = response.parked
      ? (response.parked.wakeAt ?? Number.POSITIVE_INFINITY)
      : undefined;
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

  private async responseFor(
    ctx: Context,
    text: string,
    abort: TurnAbort,
  ): Promise<HarnessResponse> {
    const response = buildResponse(text, ctx);
    const wakeAt = parkedUntilOf(ctx);
    if (wakeAt === undefined) {
      return response;
    }
    const held = (await this.heldCalls?.(ctx)) ?? [];
    const saved = await this.parkEnd?.(ctx);
    if (saved?.kind === 'completed') {
      // The receipt keeps the answer. The session history may now contain later turns.
      return {
        ...response,
        text: saved.text,
        replayed: true,
      };
    }
    if (saved?.kind === 'cancelled') {
      throw cancelledPark(abort.controller.signal);
    }
    if (saved?.kind === 'failed') {
      throw new Error('The resumed turn failed.');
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
    await this.onTurnUsage?.(spent);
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

  /** A turn whose context could not be built: report it like any other failed turn. */
  private failBeforeStart(turnId: string, err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    this.lastError = error;
    emitFrameworkEvent({
      broadcaster: this.broadcaster,
      agentName: this.agentName,
      eventType: 'turn_aborted',
      data: {
        turnId,
        reason: error.message,
        errorKind: isNoeticError(error) ? error.noeticError.kind : undefined,
      },
    });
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
 * a wake delivers to one. Undefined takes all.
 */
function deliveryLimit(
  queued: ReadonlyArray<QueuedMessage>,
  first: QueuedMessage | undefined,
  recorded: number | undefined,
): number | undefined {
  const next = queued.findIndex(
    (message) => message.resumeId !== first?.resumeId || message.kept !== first?.kept,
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

/** When the turn on `ctx` parked until, or undefined when it ran to its end. */
function parkedUntilOf(ctx: Context): number | undefined {
  return ctx instanceof ContextImpl ? ctx.ledger?.parking.parkedUntil : undefined;
}

function cancelledPark(signal: AbortSignal): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'cancelled',
    reason: typeof signal.reason === 'string' ? signal.reason : 'The turn was cancelled.',
  });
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
