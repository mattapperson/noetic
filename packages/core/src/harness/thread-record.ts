/**
 * Durable sessions: what lets a new harness pick up a thread that `execute()` drove on
 * an earlier one. See `runtime/durable/session-store` for the stored shape.
 *
 * Storage is the only record. Nothing here is cached between calls: every turn reads
 * the thread's history and in-flight turn from the store, and every change is a
 * read-modify-write of the stored record, so a harness that served the last turn and
 * a harness built a moment ago behave the same.
 */

import type {
  Context,
  ExecuteInput,
  FlowRebuildFailure,
  HarnessResponse,
  Item,
  SessionUsage,
  StorageGuard,
  TokenUsage,
} from '@noetic-tools/types';
import { frameworkCast, isEmptyMessage, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { ContextImpl, takenSteersOf } from '../runtime/context-impl';
import type { CarriedCalls } from '../runtime/durable/carried-calls';
import {
  finishInvocation,
  isAbortedRest,
  isPeer,
  isResting,
  updateInvocation,
} from '../runtime/durable/invocations';
import { TURN_CUT_ABORT } from '../runtime/durable/parking';
import type { SessionRecord, SessionStore, Settling } from '../runtime/durable/session-store';
import type { LedgerFence } from '../runtime/durable/step-ledger';
import { uncancelledGuard } from '../runtime/durable/turn-lease';
import { KeyedQueue } from '../runtime/keyed-queue';
import { withLateResultsTold, withResultsInPlace } from '../runtime/late-results';
import type { AcceptedDecision } from '../runtime/path-records';
import type { Outcome, TurnUsage } from '../runtime/session-runner';
import { afterOutcome, isOfTurn, WAITING } from '../runtime/session-runner';
import { appliedSteersOf, steerInConversation, steerItems } from '../runtime/steer-inbox';
import type { QueuedMessage, QueuedPlain, TurnRestoreOptions } from './deps/runtime';
import { isInterrupt, isSteer, itemsOf } from './deps/runtime';
import type { AllFinishedWork, FinishedOptions, FinishedWork } from './finished-items';

export { isResting };

//#region Types

/** A thread’s turn in flight, as its record stores it. */
export type StoredTurnRecord = NonNullable<Awaited<ReturnType<ThreadRecord['turn']>>>;

/** @internal The harness surface a thread record needs. */
export interface ThreadRecordHost {
  readonly store: SessionStore;
  /**
   * Orders the operations of every record of a thread. A harness hands all of them the
   * same one: storage without `swap` has nothing else to keep two from undoing each other.
   */
  readonly queue?: KeyedQueue;
  /** The flow version this harness runs, when it names one. */
  readonly version?: string;
  restore(executionId: string, opts: TurnRestoreOptions): Promise<Context | null>;
  /** What a run that was cut off had added to the conversation. */
  finishedWork(executionId: string, options?: FinishedOptions): Promise<AllFinishedWork>;
  /**
   * Discard what a turn just taken off the record stored to resume from, and stop the
   * agents it left running. `fence` is the lease it was taken off under, if any.
   */
  dropExecution(executionId: string, fence: LedgerFence | undefined): Promise<void>;
  /** Forget what a turn that is to run from the top recorded. Safe to repeat. */
  restartExecution(executionId: string, fence: LedgerFence | undefined): Promise<void>;
  parseItems(raw: unknown[]): Item[];
  now(): number;
  /** Ids of the context layers this harness keeps durable state for. */
  layerIds?(): ReadonlyArray<string>;
  /** The names of the decisions about the execution that no run has taken up. */
  untaken?(executionId: string): Promise<ReadonlySet<string>>;
}

/** The flow a turn begins on, as its record keeps it. */
export interface TurnFlowRecord {
  /** The version the turn runs under, when its flow has one. */
  readonly version: string | undefined;
  /** The hash of the source stored for the turn, when one is (spec 23 § Stored flows). */
  readonly stored: string | undefined;
  /** Set when the turn could not be put back on the flow it began under. */
  readonly rebuild?: FlowRebuildFailure;
}

/** How many finished turns a thread remembers, to answer a message delivered again. */
const MAX_DONE_TURNS = 20;
/** How many messages that got no answer it remembers. */
const MAX_UNANSWERED = 100;

/** @internal What became of a steer that was to be kept. */
export interface KeptSteer {
  /** How it goes on: as it was sent, or as `next-turn`. */
  readonly mode: QueuedPlain['deliveryMode'];
  readonly isStored: boolean;
  /** The thread gave it up as it was sent, and it runs nowhere. */
  readonly isGivenUp?: boolean;
}

/** What an abort or an `interrupt` gave up (`ThreadRecord.giveUp`). */
export interface GivenUpMark {
  /** The turn on record, if that is it. */
  readonly executionId?: string;
  /** The messages of that turn. */
  readonly messageIds?: ReadonlyArray<string>;
  /** The record says so: storage took it. */
  readonly isMarked: boolean;
  /** The thread keeps the `interrupt`, which was too late for its turn (`QueuedMessage.missed`). */
  readonly isMissed: boolean;
  /**
   * Those of the opening messages that are not given up: they go with the turn on record, or have
   * their answer.
   */
  readonly left: ReadonlyArray<string>;
}

/** What `ThreadRecord.giveUp` is asked to give up. */
interface GiveUpAsk {
  /** The messages of a turn that is not on record yet. */
  readonly opening?: ReadonlyArray<string>;
  /** Whether an `interrupt` that is to stop `turn` is among those already. */
  readonly isJoined?: (turn: StoredTurnRecord) => boolean;
  /** The turn that a decision sent with them was about. It goes on before they do. */
  readonly decidedFor?: string;
  /** Only this turn is meant. */
  readonly executionId?: string;
  /** The id of the `interrupt` that asks. An abort has none. */
  readonly by?: string;
  /** Sent before that, but after an `interrupt` that waits to stop `turn`: these are new. */
  readonly sentSince?: (turn?: StoredTurnRecord) => ReadonlyArray<string>;
}

/** What a decision about a stuck turn is about, and what is left to do for it. */
interface SettledTurn {
  /** The turn that was settled, also once it is over: no message sent with the decision replaces a turn at rest. */
  readonly executionId?: string;
  /** No run has taken it up yet, so it is to be resumed. */
  readonly isDue?: boolean;
  /** The name of the decision. */
  readonly of?: string;
  /** The execution that was abandoned: what it stored goes. */
  readonly dropped?: string;
  /** The decision had been taken before: it is one that was sent again. */
  readonly isAgain?: true;
}

/** What becomes of the messages of a turn that ends with no answer. */
interface TurnEnd {
  /** These steers go with the run, and those its record says it took. */
  taken: ReadonlyArray<string>;
  /** No answer will come for its messages, but for those that are still `toRun`. */
  isGivenUp: boolean;
  toRun?: ReadonlyArray<string>;
}

/** What a turn is to begin with, by which its write is refused or not. */
interface TurnStart {
  readonly executionId: string;
  readonly messageIds: ReadonlyArray<string>;
  /** The turn is a durable invocation. */
  readonly peer: boolean;
  readonly taken: ReadonlyArray<string>;
  readonly kept: true | undefined;
  /** The execution the turn must still be on record under. */
  readonly resumeId: string | undefined;
  readonly areCopies: boolean;
  readonly isAborted: boolean;
}

/** The turn that was on record as the one that is to replace it opened. */
interface Replaced {
  readonly executionId: string;
  /** The delivery saw that a decision has it go on, and replaces it all the same. */
  readonly isDecided: boolean;
  /** What is still to run here, by the time it leaves the record. */
  readonly toRun?: () => ReadonlyArray<string>;
}

/** What a turn opens with (`ThreadRecord.inputOf`). */
export interface OpeningInput {
  readonly messages: ReadonlyArray<QueuedMessage>;
  readonly items: Item[];
  /** Steers that are among the items: the turn it replaces had applied them. */
  readonly steers: ReadonlyArray<string>;
  /** Finished calls that are not: the model steps in children and paths are to go on from them. */
  readonly carriedCalls?: ReadonlyArray<CarriedCalls>;
}

/** How a record write behaves. */
interface CommitOptions {
  /** Write only over a stored record: never create one. */
  onlyIfStored?: boolean;
  guard?: StorageGuard;
  skipRefusedGuard?: boolean;
}

/**
 * What a write makes of the record. What it reads besides is as of that record: a compare-and-set
 * write lands only if the record is still that one.
 */
type RecordChange<T> = (record: SessionRecord) => T | Promise<T>;

/** What the name of a decision that settled a stuck turn begins with. */
const SETTLED = 'settled:';

/**
 * How many decisions the turn's record lists: they leave it only when the turn rests, and a run
 * that goes on for days can hear any number.
 */
const MAX_DECIDED = 200;

/** How many times a compare-and-set write is tried against a record that keeps changing. */
const COMMIT_ATTEMPTS = 8;

const EMPTY_USAGE: SessionUsage = {
  inputTokens: 0,
  outputTokens: 0,
};

//#endregion

//#region ThreadRecord

/** The turn that a message is kept behind, as it was read. */
export type WaitedFor = Pick<StoredTurnRecord, 'executionId' | 'parked' | 'stopped'>;

/**
 * @internal
 * One thread's stored session. Turns call `history` → `resume` → `begin` → `end`; a
 * turn that throws never reaches `end`, so its record stays for a re-delivery of the
 * same messages to resume. Steers sent into a running turn are kept with `keepSteer`
 * until `end`. Operations run one at a time, in call order, so a read
 * never overtakes a write issued before it.
 */
export class ThreadRecord {
  private readonly queue: KeyedQueue;
  /** The lease the turn in flight runs under, when storage can compare-and-set. */
  private fence: LedgerFence | undefined;
  /** The finished calls that the thread had for its next turn when that one's input was read. */
  private carried: SessionRecord['carriedCalls'];
  /**
   * The turn that the one opening here replaces. It leaves the record in the write that begins the
   * new one: if this host dies before that, it is still there.
   */
  private replaced: Replaced | undefined;
  /** The execution that began here last, until its run is over: it gets the steers that are kept here. */
  began: string | undefined;
  /** The last turn that ended here without finishing, and when: its record names the last such end of it. */
  private stoppedHere?: {
    readonly executionId: string;
    readonly at: number;
  };
  /**
   * The messages of the turn that last began here, and the steers it had, that were sent again after
   * the thread gave it up: each is to have a turn of its own.
   */
  sentSince: ReadonlyArray<string> = [];
  /** The steers that the turn which ended here last had taken, and that were given up before it answered. */
  droppedSteers: ReadonlyArray<string> = [];
  /** The `sentAs` of the messages that this harness put on record to wait there, by their id. */
  readonly keptAs = new Map<string, number>();
  /** The record's `keptCount` as each message was sent here, by id. A copy has that of the first one. */
  readonly sentAfter = new Map<string, number>();
  /** The messages that a turn had answered, or an `interrupt` missed its turn with, when the record was last read to change it. */
  private past: ReadonlySet<string> = new Set();

  constructor(
    private readonly host: ThreadRecordHost,
    private readonly threadId: string,
  ) {
    this.queue = host.queue ?? new KeyedQueue();
  }

  /**
   * Run the turn's own writes (`begin`, `end`) under `fence`: a harness that lost
   * the lease does not overwrite the record, and a write that fails stops the turn
   * (spec 23 § One writer per turn, § Fail-stop). `undefined` goes back to best-effort.
   */
  hold(fence: LedgerFence | undefined): void {
    this.fence = fence;
    // An earlier start that did not come to its write replaced nothing.
    this.replaced = undefined;
    this.began = undefined;
  }

  /** The lease term the stored record was last written at, when it was written under one. */
  term(): Promise<number | undefined> {
    return this.run(async () => (await this.load())?.term);
  }

  /** The history the thread's next turn builds on: what storage holds, or none. */
  history(): Promise<Item[]> {
    return this.run(async () => this.host.parseItems((await this.load())?.items ?? []));
  }

  /** The answer `text` that a turn gave, by `saved`, which is what the record holds. */
  replayed(saved: SessionRecord | undefined, text: string): HarnessResponse {
    return {
      items: this.host.parseItems(saved?.responseItems ?? saved?.items ?? []),
      usage: {
        inputTokens: 0,
        outputTokens: 0,
      },
      text,
      replayed: true,
    };
  }

  /** Replace the stored history (`seedSessionHistory`). */
  async seed(items: ReadonlyArray<Item>): Promise<void> {
    await this.run(() =>
      this.write((record) =>
        isPeer(record)
          ? undefined
          : {
              ...record,
              items: [
                ...items,
              ],
              responseItems: undefined,
              // They go with the history that this one takes the place of.
              carriedCalls: undefined,
            },
      ),
    );
  }

  /** Reserve an address for ordinary input before a concurrent peer can take it. */
  claimPlain(): Promise<boolean> {
    return this.run(() => this.commit((record) => (isPeer(record) ? undefined : record)));
  }

  /**
   * The context of the cut-off turn when any of its messages are re-delivered
   * together, with no other messages. An unrelated turn abandons its record:
   * dropped, its checkpoint cleared, and the new messages start a fresh turn.
   */
  resume(
    messageIds: ReadonlyArray<string>,
    opts: TurnRestoreOptions,
    {
      items = [],
      executionId,
      isRestart = false,
      decidedId,
      toRun,
    }: {
      items?: ReadonlyArray<Item>;
      /** What is still to run here, whenever it is asked: replacing a turn does not drop it. */
      toRun?: () => ReadonlyArray<string>;
      /** The turn that a decision had go on already as the delivery looked. */
      decidedId?: string;
      executionId?: string;
      /** The turn was to run from the top already when the caller chose what it runs with. */
      isRestart?: boolean;
    } = {},
  ): Promise<Context | undefined> {
    return this.run(async () => {
      const record = await this.load();
      const turn = record?.turn;
      if (executionId !== undefined && turn?.executionId !== executionId) {
        throw new NoeticErrorImpl({
          kind: 'cancelled',
          reason: ENDED,
        });
      }
      if (!record || !turn) {
        return undefined;
      }
      if (executionId !== undefined && turn.messageIds.some((id) => isDropped(record, id))) {
        // Since the caller chose what it runs with.
        throw givenUp();
      }
      if (isRedelivery(record, messageIds)) {
        if (turn.restart && !isRestart) {
          throw new NoeticErrorImpl({
            kind: 'cancelled',
            reason: RESTARTED,
          });
        }
        if (turn.restart) {
          await this.restartTurn(turn.executionId);
        }
        const parse = (input: unknown[]) =>
          opts._itemSchemas?.parseMany(input) ?? this.host.parseItems(input);
        const input =
          turn.inputItems !== undefined
            ? parse(turn.inputItems)
            : messageIds.length === turn.messageIds.length && items.length > 0
              ? items
              : undefined;
        return (
          (await this.host.restore(turn.executionId, {
            ...opts,
            _baseline: input
              ? {
                  threadId: this.threadId,
                  resourceId: turn.resourceId,
                  namespaceInput: input,
                  responseItems: record.responseItems && [
                    ...parse(record.responseItems),
                    ...input,
                  ],
                  namespaceItems: Object.fromEntries(
                    Object.entries(record.namespaceItems ?? {}).map(([name, saved]) => [
                      name,
                      parse(saved),
                    ]),
                  ),
                  items: [
                    ...parse(record.items),
                    ...input,
                  ],
                }
              : null,
          })) ?? undefined
        );
      }
      if (executionId === undefined) {
        // As the next one begins: should that not come to it, another delivery can go on with this one.
        this.replaced = {
          executionId: turn.executionId,
          isDecided: decidedId === turn.executionId,
          toRun,
        };
      }
      return undefined;
    });
  }

  /**
   * What `messages` open a turn with. When some of them are those of the turn on record, and an
   * `interrupt` among them replaces it, all of that turn's messages are kept: its input goes in
   * their place, then what it had finished. No tool that had finished runs again.
   */
  async inputOf(messages: ReadonlyArray<QueuedMessage>): Promise<OpeningInput> {
    const record = await this.stored();
    const input = await this.openingOf(record, messages);
    return {
      ...input,
      items: toldBehind(withResultsInPlace(input.items, conversationOf(record)), record),
    };
  }

  private async openingOf(
    record: SessionRecord | undefined,
    messages: ReadonlyArray<QueuedMessage>,
  ): Promise<OpeningInput> {
    const turn = record?.turn;
    this.carried = record?.carriedCalls;
    const own = messages.filter(({ id }) => turn?.messageIds.includes(id));
    const at = messages.findIndex((message) => own.includes(message));
    const before = messages.slice(0, Math.max(at, 0));
    const after = messages.slice(before.length).filter((message) => !own.includes(message));
    // One that failed had its messages, unless they come again ahead of the interrupt.
    const isReplaced = after.some(isInterrupt) || (before.some(isInterrupt) && !turn?.stopped);
    const isKept = isReplaced && !turn?.restart;
    const finished =
      turn && isKept && isRedelivery(record, idsOf(own))
        ? await this.host.finishedWork(turn.executionId, {
            carriedCalls: carriedIn(record),
          })
        : undefined;
    if (!turn || !finished) {
      return {
        messages,
        items: itemsOf(messages),
        steers: [],
      };
    }
    const ids = new Set<string | undefined>(
      finished.items.map((item) => ('id' in item ? item.id : undefined)),
    );
    const isHeard = (message: QueuedMessage): boolean =>
      finished.steers.includes(message.id) ||
      steerInConversation(steerItems(message), (id) => ids.has(id));
    // A copy of a steer that the turn had heard is answered with the rest, and not heard again.
    const heard = new Set<QueuedMessage>();
    for (const message of [
      ...before,
      ...after,
    ].filter(isHeard)) {
      if (await isCopy(message)) {
        heard.add(message);
      }
    }
    const isNew = (message: QueuedMessage): boolean => !heard.has(message);
    return {
      messages: [
        ...before,
        ...turn.messageIds.map((id) => own.find((message) => message.id === id) ?? blank(id)),
        ...after,
      ],
      items: [
        ...itemsOf(before.filter(isNew)),
        ...(turn.inputItems ? this.host.parseItems(turn.inputItems) : itemsOf(own)),
        ...finished.items,
        ...itemsOf(after.filter(isNew)),
      ],
      steers: idsOf(this.parseSteers(record.steers).filter(isHeard)),
      carriedCalls: finished.carriedCalls,
    };
  }

  /** What the turn on `ctx` had finished in spawned children and parallel paths. */
  async finishedApart(ctx: Context): Promise<CarriedCalls[]> {
    const record = await this.stored();
    if (record?.turn?.executionId !== ctx.id) {
      return [];
    }
    const { carriedCalls } = await this.host.finishedWork(ctx.id, {
      carriedCalls: carriedIn(record),
      notRun: ctx instanceof ContextImpl ? ctx.ledger?.notRun : undefined,
    });
    return carriedCalls;
  }

  /** What the run that `ctx` resumes had finished, and `ctx` has not put back yet. */
  async notReplayed(ctx: Context): Promise<FinishedWork> {
    if (!(ctx instanceof ContextImpl) || !ctx.ledger?.mayHavePending) {
      return {
        items: [],
        steers: [],
      };
    }
    // An earlier turn can have had the same ids: a call's id need not be unlike those before it.
    const before = (await this.history()).length;
    const has = new Set(placesOf(ctx.itemLog.items.slice(before)));
    const { items, steers } = await this.host.finishedWork(ctx.id);
    const places = placesOf(items);
    return {
      items: items.filter((_item, at) => !has.has(places[at] ?? '')),
      steers,
    };
  }

  /**
   * Do what a `restart` decision asked for. The mark goes only once everything is
   * forgotten: a host that dies part way leaves the next one to do it again.
   */
  private async restartTurn(executionId: string): Promise<void> {
    const { fence } = this;
    await this.host.restartExecution(executionId, fence);
    await this.commit((record) => {
      if (fence && (record.term ?? 0) > fence.term) {
        throw fence.lose(`the thread record was written at term ${record.term}`);
      }
      if (record.turn?.executionId !== executionId) {
        return undefined;
      }
      const { restart: _restart, ...turn } = record.turn;
      return {
        ...record,
        turn,
      };
    });
  }

  /**
   * Whether the turn `executionId`, which runs here, may start something still. Throws `cancelled`
   * when the record says that it was aborted, or has it no more: an abort took it off, and the
   * thread can have gone on since. Throws `lease_lost` when another harness can have the turn, and
   * `ledger_write_failed`, which cuts it, when there is no telling.
   */
  async checkGoesOn(executionId: string): Promise<void> {
    const { fence } = this;
    const record = await this.run(() => this.load()).catch((error: unknown) => {
      throw new NoeticErrorImpl({
        kind: 'ledger_write_failed',
        executionId,
        path: `session:${this.threadId}`,
        cause: error instanceof Error ? error : new Error(String(error)),
      });
    });
    const turn = record?.turn;
    const isOnRecord = turn?.executionId === executionId;
    if (isOnRecord && turn.stopped) {
      throw endedElsewhere();
    }
    if (fence && (record?.term ?? 0) > fence.term) {
      throw fence.lose(`the thread record was written at term ${record?.term}`);
    }
    fence?.assert();
    if (!isOnRecord) {
      throw endedElsewhere();
    }
  }

  /** The turn in flight, when `messageIds` re-deliver its messages: the turn `resume` picks up. */
  redelivered(messageIds: ReadonlyArray<string>): Promise<SessionRecord['turn']> {
    return this.run(async () => {
      const record = await this.load();
      return record && isRedelivery(record, messageIds) ? record.turn : undefined;
    });
  }

  /**
   * Forget the turn in flight and what it recorded: the host aborted it as it was parked or stuck.
   * Resolves false when another host has gone on with the turn, which is then still there.
   */
  drop(executionId: string, fence?: LedgerFence): Promise<boolean> {
    return this.run(() =>
      this.dropTurn(executionId, {
        fence,
        isAtRest: true,
        taken: [],
        isGivenUp: true,
      }),
    );
  }

  /**
   * Remove the exact run whose durable cancellation the runner found on wake, and
   * the steers it had `taken`: they were for that run. Resolves false when it is still there.
   */
  async dropCancelledRun(executionId: string, taken: ReadonlyArray<string> = []): Promise<boolean> {
    const fence = this.fence;
    return this.run(() =>
      this.dropTurn(executionId, {
        fence,
        guard: fence?.writeGuard?.(executionId, true),
        taken,
        isGivenUp: true,
      }),
    );
  }

  /** Remove the exact run that failed, for what is kept behind it. Its own messages can come again. */
  async dropFailedRun(executionId: string): Promise<void> {
    const fence = this.fence;
    await this.run(() =>
      this.dropTurn(executionId, {
        fence,
        guard: fence?.writeGuard?.(executionId),
        taken: [],
        isGivenUp: false,
      }),
    );
  }

  /** Resolves whether the turn is off the record, or the record has another one. */
  private async dropTurn(
    executionId: string,
    {
      fence,
      isAtRest = false,
      guard,
      ...end
    }: TurnEnd & {
      fence?: LedgerFence;
      /** Only while it is parked or stuck. */
      isAtRest?: boolean;
      guard?: StorageGuard;
    },
  ): Promise<boolean> {
    await fence?.verify();
    let dropped = false;
    let isThere = false;
    const change = (current: SessionRecord): SessionRecord | undefined => {
      const turn = current.turn;
      isThere = turn?.executionId === executionId;
      dropped = turn?.executionId === executionId && (!isAtRest || isResting(turn));
      if (!dropped) {
        return undefined;
      }
      if (fence && (current.term ?? 0) > fence.term) {
        throw fence.lose(`the thread record was written at term ${current.term}`);
      }
      return {
        ...withoutEnded(current, end),
        ...(fence && {
          term: fence.term,
        }),
      };
    };
    const saved = await this.commit(change, {
      onlyIfStored: true,
      guard,
      skipRefusedGuard: true,
    });
    if (dropped && saved) {
      await this.clearExecution(executionId, fence);
      return true;
    }
    return !isThere;
  }

  /**
   * Drop what an execution that is off the record left. That it ended stands when this fails: it is
   * still listed for `forget()`, and what waited behind it goes on.
   */
  private async clearExecution(executionId: string, fence: LedgerFence | undefined): Promise<void> {
    await this.host.dropExecution(executionId, fence).catch(() => undefined);
  }

  /**
   * Keep a steer sent into the running turn, so a resumed turn still applies it.
   * A copy of one that a turn has is not kept, nor is one that the thread gave up as it was sent.
   * One that came once the turn on record was given up is for the next turn: storage keeps it as
   * that while a host still runs the turn. Behind one that has stopped nothing would start it, so
   * it waits where it was sent.
   */
  async keepSteer(message: QueuedMessage): Promise<KeptSteer> {
    if (!isSteer(message)) {
      return {
        mode: 'next-turn',
        isStored: false,
      };
    }
    let kept: KeptSteer = {
      mode: message.deliveryMode,
      isStored: false,
    };
    let isGivenUp = false;
    return this.run(async () => {
      const isWritten = await this.write((record) => {
        const { turn } = record;
        isGivenUp = isDropped(record, message.id);
        if (turn?.sentAgain && turn.stopped && !isOfTurn(turn, message.id)) {
          kept = {
            mode: 'next-turn',
            isStored: false,
          };
          return record;
        }
        const next = withQueued(
          record,
          [
            message,
          ],
          this,
        );
        const steer = next.steers?.find(({ id }) => id === message.id);
        kept = {
          mode: steer?.deliveryMode ?? message.deliveryMode,
          isStored: steer !== undefined,
        };
        return next;
      });
      return {
        ...kept,
        isStored: kept.isStored && isWritten,
        ...(isWritten &&
          isGivenUp && {
            isGivenUp,
          }),
      };
    });
  }

  /**
   * Keep a message a parked turn has not taken yet, steer or not: with no process
   * holding the turn, storage is the only queue there is. An `interrupt` is never
   * kept; it replaces the turn. It is kept only while the turn it waits for is on record, and
   * still parked if it was: resolves false otherwise, since nothing would be left to run it.
   * Throws when storage does not take it.
   */
  async keepQueued(message: QueuedMessage, behind: WaitedFor): Promise<boolean> {
    if (message.deliveryMode === 'interrupt') {
      return false;
    }
    const { executionId, parked, stopped } = behind;
    const isThere = ({ turn }: SessionRecord): boolean =>
      turn?.executionId === executionId &&
      (turn.parked !== undefined || !parked) &&
      // Aborted since, it does not go on.
      (turn.stopped === undefined || stopped !== undefined);
    return this.run(() =>
      this.commit(
        (record) =>
          isThere(record)
            ? withQueued(
                record,
                [
                  message,
                ],
                this,
              )
            : undefined,
        parked && this.host.store.swapGuarded
          ? {
              guard: uncancelledGuard(this.threadId, executionId),
              skipRefusedGuard: true,
            }
          : undefined,
      ).catch(async (error: unknown) => {
        // Storage can have taken it before its reply was lost.
        const record = await this.load().catch(() => undefined);
        if (record?.steers?.some(({ id }) => id === message.id)) {
          return true;
        }
        throw error;
      }),
    );
  }

  /**
   * The steers kept for the turn in flight, as queue messages. With `idle`, none while a turn is on
   * record. With `next`, those that a turn which replaces that one finds: it goes with what it took,
   * but for those of them that are `inHand`, which run again. One that is `inHand` has the place that
   * a write from here would give it.
   */
  steers(
    whose?: 'idle' | 'next',
    inHand: ReadonlyArray<QueuedMessage> = [],
  ): Promise<QueuedMessage[]> {
    return this.run(async () => {
      const record = await this.load();
      if (whose === 'idle' && (record?.turn || isPeer(record))) {
        return [];
      }
      const steers =
        record && whose === 'next'
          ? steersWithout(
              record,
              [],
              inHand.map(({ id }) => id),
            )
          : record?.steers;
      return this.parseSteers(steers && withPlacesOf(steers, inHand, this));
    });
  }

  /** What the record holds, to tell whether it changed. */
  async snapshot(): Promise<string> {
    return JSON.stringify(await this.stored()) ?? '';
  }

  private parseSteers(steers: SessionRecord['steers'] = []): QueuedMessage[] {
    return steers.map((steer) => ({
      id: steer.id,
      input: this.parseInput(steer.input),
      deliveryMode: steer.deliveryMode,
      missed: steer.missed,
      // Options carry live objects (layers, state) that storage cannot hold. The
      // harness the message was sent to still has them and puts them back.
      options:
        steer.resourceId === undefined
          ? {}
          : {
              resourceId: steer.resourceId,
            },
      enqueuedAt: steer.enqueuedAt,
    }));
  }

  /**
   * Record the turn about to run on `ctx`, before any of it runs. Kept steers it
   * delivers as input stop being steers: re-delivering the turn re-sends them.
   * Kept steers named in `removed` are removed in the same write (`keptSteers: 'drop'`), but
   * for those that `isWanted` says were sent here again by then.
   * Resolves the messages still kept once it landed: another host can keep one for the
   * turn right up to then, and nothing but this turn is left to take it.
   */
  async begin(
    ctx: Context,
    messageIds: ReadonlyArray<string>,
    flow: TurnFlowRecord,
    {
      removed = [],
      dropped = [],
      isWanted,
      inputItems,
      carriedCalls,
      startedBy,
      resumeId,
      kept,
      taken = [],
      areCopies = false,
      isAborted,
    }: {
      removed?: ReadonlyArray<string>;
      /** Those of `removed` that no turn applied: no answer will come for them. */
      dropped?: ReadonlyArray<string>;
      isWanted?: (id: string) => boolean;
      inputItems?: ReadonlyArray<Item>;
      carriedCalls?: ReadonlyArray<CarriedCalls>;
      /** The message whose options a new turn has. */
      startedBy?: string;
      resumeId?: string;
      /** The turn starts with kept messages only: it replaces no other. */
      kept?: true;
      /** The messages that storage must still keep. */
      taken?: ReadonlyArray<string>;
      /** Its messages were sent before the thread gave them up, if it did. */
      areCopies?: boolean;
      /** Whether the turn was aborted meanwhile: its message may have been sent again since. */
      isAborted?: () => boolean;
    } = {},
  ): Promise<QueuedMessage[]> {
    const peer = ctx instanceof ContextImpl && ctx.invocationId !== undefined;
    const guard = kept || peer ? this.fence?.writeGuard?.(ctx.id) : undefined;
    let left: SessionRecord['steers'];
    const replaced = this.replaced;
    this.replaced = undefined;
    if (ctx instanceof ContextImpl) {
      ctx.ledger?.carry(carriedCalls ?? this.carried ?? []);
    }
    const write = this.updateHeld(
      ctx,
      (stored) => {
        // What this start had read can be out of date: all that it decides stands or falls here.
        // The input of a parked turn that goes on in this one can have steers that it had taken.
        const heard = takenSteersOf(ctx).filter((id) => !stored.turn?.sentAgain?.includes(id));
        const record = this.withoutReplaced(stored, replaced, heard);
        const start = {
          executionId: ctx.id,
          messageIds,
          peer,
          taken,
          kept,
          resumeId,
          areCopies,
          isAborted: isAborted?.() === true,
        };
        const refused = whyNotBegin(record, start) ?? whyNotReplace(stored, start, replaced);
        if (refused !== undefined) {
          throw new NoeticErrorImpl({
            kind: 'cancelled',
            reason: refused,
          });
        }
        const gone = removed.filter((id) => !isWanted?.(id));
        const unanswered = dropped.filter((id) => gone.includes(id));
        const turn = begunTurn(record.turn, {
          ctx,
          messageIds,
          flow,
          // The record can say since that a call was not run.
          inputItems: inputItems && toldBehind(inputItems, record),
          carriedCalls,
          startedBy,
          isCancellable: this.host.store.swapGuarded !== undefined,
          heard,
          dropped: unanswered,
        });
        const sentSince = turn.sentAgain ?? [];
        this.sentSince = sentSince;
        // One of its own that was sent again since the turn was given up waits for a turn after it.
        left = record.steers
          ?.filter(
            ({ id }) => (!messageIds.includes(id) || sentSince.includes(id)) && !gone.includes(id),
          )
          .map((steer) => ({
            ...steer,
            inTurn: ctx.id,
          }));
        if (ctx instanceof ContextImpl) {
          ctx.ledger?.carry(
            carriedIn({
              ...record,
              turn,
            }),
          );
        }
        // A steer that the turn had, given up and sent again since, is new: it is not the turn's now.
        const isNew = (id: string): boolean =>
          record.turn?.sentAgain?.includes(id) === true &&
          !turn.takenSteers?.includes(id) &&
          !left?.some((steer) => steer.id === id);
        return {
          ...withStatus(
            withStatus(record, 'dropped', unanswered),
            'retry',
            record.turn?.takenSteers?.filter(isNew) ?? [],
          ),
          steers: left,
          executions: withExecution(record.executions, ctx.id),
          ...this.withLayers(record),
          turn,
        };
      },
      {
        // Also without a lease: nobody could tell what a turn did that is not on record, and its
        // message sent again would do it once more.
        mustWrite: true,
        guard,
        skipRefusedGuard: true,
      },
    );
    const isBegun = await write.catch(async (error: unknown) => {
      // Storage can have taken it before its reply was lost.
      const turn = isFailedWrite(error) ? await this.turn().catch(() => undefined) : undefined;
      if (turn?.executionId !== ctx.id || resumeId !== undefined) {
        throw error;
      }
      return true;
    });
    this.replaced = isBegun ? replaced : undefined;
    this.began = isBegun ? ctx.id : undefined;
    // One sent again since the turn was given up waits for a turn after it, on record.
    return this.parseSteers(left?.filter(({ id }) => !this.sentSince.includes(id)));
  }

  /** `record` without the turn that the one beginning on it replaces. */
  private withoutReplaced(
    record: SessionRecord,
    replaced: Replaced | undefined,
    heard: ReadonlyArray<string>,
  ): SessionRecord {
    const { turn } = record;
    if (!replaced || turn?.executionId !== replaced.executionId) {
      return record;
    }
    return withoutEnded(record, {
      taken: [],
      // Only an `interrupt` replaces a parked turn. One that failed or was cut runs when its
      // messages come again.
      isGivenUp: turn.parked !== undefined || this.fence?.wasCancelled?.(turn.executionId) === true,
      toRun: [
        ...(replaced.toRun?.() ?? []),
        ...heard,
      ],
    });
  }

  /** Drop what the turn left that the one begun here replaced. */
  async clearReplaced(): Promise<void> {
    const { replaced } = this;
    this.replaced = undefined;
    if (replaced) {
      await this.clearExecution(replaced.executionId, this.fence);
    }
  }

  /**
   * The turn on `ctx` stopped rather than redo a recorded effect under a newer flow
   * version. It stays, marked, until the host settles it. The `unstored` steers that it took are
   * kept with it, as the others are: should it run from the top, it hears them again.
   */
  stick(
    ctx: Context,
    stop: NonNullable<StoredTurnRecord['stuck']>,
    unstored: readonly QueuedMessage[] = [],
  ): Promise<void> {
    const stuck = {
      ...stop,
      questionId: crypto.randomUUID(),
    };
    return this.update(async (record) =>
      record.turn?.executionId === ctx.id
        ? {
            ...withQueued(record, unstored, this),
            turn: {
              ...(await this.withoutDone(record.turn)),
              ...takenBy(ctx, record.turn),
              stuck,
            },
          }
        : record,
    );
  }

  /**
   * Settle a stuck turn. `continue` and `restart` clear the mark so the turn can
   * run; `continue` also lets its next run discard what no longer matches, and
   * `restart` has it forget what the turn recorded. `abandon` forgets the turn.
   * Resolves what was settled, also when it was by this same decision before: a write that
   * failed may have landed.
   * Throws when storage fails: whether the decision was taken is not known then.
   *
   * @throws NoeticError `decision_refused` when no turn is stuck, or not at the stop it names.
   */
  settle(settling: Settling): Promise<SettledTurn> {
    return this.run(async () => {
      let settled: SettledTurn | undefined;
      await this.commit((record) => {
        const { turn } = record;
        // Another host may settle it first: then there is nothing left to settle here.
        const problem = whyNotSettled(record, settling);
        if (problem !== undefined) {
          throw new NoeticErrorImpl({
            kind: 'decision_refused',
            threadId: this.threadId,
            action: settling.action,
            reason: problem,
          });
        }
        if (!turn?.stuck || !isStopOf(turn.stuck, settling)) {
          settled = {
            ...settledBefore(record),
            isAgain: true,
          };
          return undefined;
        }
        const next = this.settledRecord(record, turn, settling.action);
        settled = settledBefore(next);
        return next;
      });
      return settled ?? {};
    });
  }

  /** `record` once its stuck `turn` is settled by `action`. */
  private settledRecord(
    record: SessionRecord,
    turn: StoredTurnRecord,
    action: Settling['action'],
  ): SessionRecord {
    const settled = settledBy(turn, action);
    if (action === 'abandon') {
      return {
        ...withoutTurn(record),
        ...finishInvocation(record, 'withdrawn'),
        // Also those sent again: the host sees them, and this decision is about what is there.
        ...unansweredBy(record, {
          isAll: true,
          isGivenUp: true,
        }),
        steers: steersWithout(record, []),
        settled,
      };
    }
    return {
      ...record,
      turn: this.settledTurn(turn, action),
      settled,
    };
  }

  /** `turn`, no longer stuck, for this harness to resume. */
  private settledTurn(turn: StoredTurnRecord, action: 'continue' | 'restart'): StoredTurnRecord {
    const { stuck, stopped: _stopped, version: _version, decided = [], ...rest } = turn;
    return {
      ...rest,
      // A decision landed: the turn is resumed before anything else runs.
      answerReady: true,
      decided: [
        // To run it from the top gives up what was decided about it before.
        ...(action === 'continue' ? decided : []),
        {
          of: `${SETTLED}${crypto.randomUUID()}`,
          ...(action === 'continue' &&
            stuck && {
              past: {
                path: stuck.path,
                // Only such a stop says why.
                ...(stuck.reason !== undefined && {
                  isOfAction: true as const,
                }),
              },
            }),
        },
      ],
      // The host's choice moves the turn onto this harness's flow.
      ...(this.host.version === undefined
        ? {}
        : {
            version: this.host.version,
          }),
      ...(action === 'continue' && stuck
        ? {
            accept: stuck.path,
            accepted: [
              ...(turn.accepted ?? []),
              ...(typeof turn.accept === 'string'
                ? [
                    turn.accept,
                  ]
                : []),
            ],
          }
        : {
            restart: true as const,
          }),
    };
  }

  /**
   * The turn on `ctx` parked: keep its record, marked with when to wake it. Its
   * checkpoint and ledger stay, since they are what the woken turn resumes from.
   */
  async park(
    ctx: Context,
    {
      until,
      queued,
      isAnswered,
    }: {
      until: number | undefined;
      queued: readonly QueuedMessage[];
      /** An answer landed that the turn has not acted on: a routine wake is to resume it. */
      isAnswered: boolean;
    },
  ): Promise<void> {
    const { fence } = this;
    await this.updateHeld(
      ctx,
      async (record) => {
        if (record.turn?.executionId !== ctx.id || record.turn.stopped) {
          throw endedElsewhere();
        }
        return {
          ...withQueued(record, queued, this),
          ...updateInvocation(record, usageOf(ctx)),
          turn: {
            ...withoutCut(await this.withoutDone(record.turn)),
            ...takenBy(ctx, record.turn),
            ...(isAnswered
              ? {
                  answerReady: true,
                }
              : {}),
            parked:
              until === undefined
                ? {}
                : {
                    until,
                  },
          },
        };
      },
      {
        guard: fence?.writeGuard?.(ctx.id),
        skipRefusedGuard: true,
      },
    ).catch(async (error: unknown) => {
      // Storage can have taken it before its reply was lost.
      const stored = isFailedWrite(error) ? await this.stored().catch(() => undefined) : undefined;
      if (!isParkedBy(stored, ctx, fence)) {
        throw error;
      }
    });
  }

  /**
   * The turn on `ctx` was cut (spec 23 § Cut turns): keep its record, marked with how
   * often and when. Best-effort under the lease. The harness keeps a mark in
   * memory too, in case storage refuses this write. Resolves whether an abort of it is on record:
   * then it is not marked, since nothing runs it again.
   */
  async cut(
    ctx: Context,
    cut: {
      reason: string;
      count: number;
      at: number;
    },
  ): Promise<boolean> {
    let isAborted = false;
    await this.markHeld(ctx, (record) => {
      const { turn } = record;
      isAborted = isStoppedOn(record, ctx);
      return turn?.executionId === ctx.id && !isAborted
        ? {
            ...record,
            ...updateInvocation(record, usageOf(ctx)),
            turn: {
              ...turn,
              ...takenBy(ctx, turn),
              cut,
            },
          }
        : record;
    });
    return isAborted;
  }

  /**
   * What the thread keeps once the turn on `ctx` failed here: also the steers that it took and the
   * record never had, since an earlier turn had them as they came. Its next run may have to hear them
   * again.
   */
  private withTaken(
    record: SessionRecord,
    ctx: Context,
  ): Pick<SessionRecord, 'steers' | 'keptCount'> {
    const isKept = (id: string): boolean =>
      record.steers?.some((steer) => steer.id === id) === true;
    const { steers, keptCount } = withQueued(
      {
        ...record,
        // They came before the turn ended, so they go with it.
        turn: record.turn && {
          ...record.turn,
          sentAgain: undefined,
        },
      },
      appliedSteersOf(ctx).filter(({ id }) => !isKept(id)),
      this,
    );
    return {
      steers,
      keptCount,
    };
  }

  /**
   * The turn on `ctx` is over here. When an abort is on record, of this host or another, the steers
   * go with it that only this host knows it took. Resolves whether one is.
   */
  async endAborted(ctx: Context): Promise<boolean> {
    const turn = await this.turn().catch(() => undefined);
    if (
      !isStoppedOn(
        {
          turn,
        },
        ctx,
      )
    ) {
      return false;
    }
    await this.markHeld(ctx, (record) => withoutTakenSteers(record, ctx));
    return true;
  }

  /** Whether the turn on `record` failed last here, and not as it ran again on another harness. */
  hasFailedHere(record: SessionRecord | undefined): boolean {
    const { executionId, stopped } = record?.turn ?? {};
    return (
      this.stoppedHere !== undefined &&
      this.stoppedHere.executionId === executionId &&
      this.stoppedHere.at === stopped?.at
    );
  }

  /**
   * The turn on `ctx` ended here without finishing. Best-effort: a turn whose mark
   * does not land is simply taken for one that was cut off. Resolves `aborted`
   * when an abort was on record before, and undefined when the mark did not land.
   */
  async stop(ctx: Context, reason: string, at: number): Promise<'stopped' | 'aborted' | undefined> {
    // A cut aborts the turn too, but nobody gave it up.
    const isGivenUp = ctx.aborted && ctx.abortReason !== TURN_CUT_ABORT;
    this.stoppedHere = {
      executionId: ctx.id,
      at,
    };
    let wasStopped = false;
    const isMarked = await this.markHeld(ctx, async (record) => {
      if (record.turn?.executionId !== ctx.id) {
        return record;
      }
      wasStopped = record.turn.stopped !== undefined;
      if (wasStopped) {
        return withoutTakenSteers(record, ctx);
      }
      return {
        ...record,
        ...(isGivenUp
          ? unansweredBy(record, {
              isGivenUp,
              taken: takenSteersOf(ctx),
            })
          : this.withTaken(record, ctx)),
        turn: {
          ...(isGivenUp
            ? withoutDecided(record.turn)
            : withoutAnswer(withoutCut(await this.withoutDone(record.turn)))),
          ...takenBy(ctx, record.turn),
          stopped: {
            at,
            reason: isGivenUp ? ABORTED : reason,
          },
        },
      };
    });
    if (wasStopped) {
      return 'aborted';
    }
    return isMarked ? 'stopped' : undefined;
  }

  /**
   * Give up the turn on record, for an abort or for the `interrupt` with id `by`. An abort also
   * gives up the messages `opening` a turn that is not on record yet. Recorded as it is asked for:
   * a message sent after that is new, however long the turn takes to end (spec 23a § New or a copy). A turn is given
   * up once: what was sent since stays new. With `executionId`, only that turn is meant. An
   * `interrupt` does not stop the turn on record: it goes when the new one replaces it.
   * Resolves the turn on record that is given up, also when storage did not take that. Throws
   * when the record could not be read.
   */
  async giveUp(ask: GiveUpAsk): Promise<GivenUpMark> {
    let meant: StoredTurnRecord | undefined;
    let isRead = false;
    let isNeeded = false;
    let isMissed = false;
    let left: ReadonlyArray<string> = [];
    const isWritten = await this.run(() =>
      this.write((record) => {
        isRead = true;
        // A recipient's thread refuses the message, and a turn may have answered it: it then gives
        // nothing up.
        isMissed = isMissedIn(record, ask.by);
        if (ask.by !== undefined && (isPeer(record) || pastOf(record).includes(ask.by))) {
          return undefined;
        }
        meant = record.turn && isMeantBy(ask, record.turn) ? record.turn : undefined;
        const isStopped = ask.by === undefined && meant !== undefined;
        const opening = openingOf(record, ask, isStopped);
        left = opening.left;
        const { gone } = opening;
        isNeeded = isStopped || gone.length > 0 || (meant && !meant.sentAgain) === true;
        if (!isNeeded) {
          return undefined;
        }
        const next = withoutOpening(record, gone, meant && sentSinceTo(record, ask));
        return isStopped && next.turn ? abortedTurn(next, next.turn, this.host.now()) : next;
      }),
    );
    if (!isRead) {
      throw new Error(`session "${this.threadId}" could not be read to give up its turn`);
    }
    return {
      executionId: meant?.executionId,
      messageIds: meant?.messageIds,
      isMarked: isWritten || !isNeeded,
      isMissed,
      left,
    };
  }

  /**
   * Stop a turn that was given up and that is not running here, unless it was sent again meanwhile
   * or has stopped that way. `isMarked`: the record says that it was given up. Throws when storage
   * does not take it: a wake would run the turn.
   */
  async giveUpStored(executionId: string, isMarked: boolean): Promise<void> {
    await this.run(() =>
      this.commit(
        (record) => {
          const { turn } = record;
          // Begun with a message sent again since, the turn has no mark any more.
          const isBegunAgain = isMarked && turn?.sentAgain === undefined;
          if (
            turn?.executionId !== executionId ||
            turn.parked ||
            isBegunAgain ||
            isSentAgain(turn)
          ) {
            return undefined;
          }
          const isEnded =
            turn.stopped &&
            !turn.answerReady &&
            turn.messageIds.every((id) => !isOfTurn(turn, id) || isDropped(record, id));
          return isEnded ? undefined : abortedTurn(record, turn, this.host.now());
        },
        {
          onlyIfStored: true,
        },
      ),
    );
  }

  private noteSent(messageId: string, { keptCount = 0 }: SessionRecord, isCopy: boolean): void {
    if (!isCopy) {
      this.sentAfter.set(messageId, keptCount);
    }
  }

  /**
   * `messageId` is sent. When the thread had given it up it is new, and neither `dropped` any more
   * nor to end with its turn. Resolves whether it is the first since then. Any other message the
   * thread has is a copy (spec 23a § New or a copy). Throws when storage fails: the message would
   * be taken for a copy, and never run.
   */
  async sendAgain(messageId: string): Promise<'first' | 'again' | undefined> {
    let resent: 'first' | 'again' | undefined;
    await this.run(() =>
      this.commit((record) => {
        const { turn, steers = [], unanswered } = record;
        // What is only kept to run after the turn is not given up with it.
        const ofTurn = steers.filter(({ deliveryMode }) => deliveryMode !== 'next-turn');
        const isInTurn =
          turn?.sentAgain !== undefined &&
          knownToTurn(
            {
              ...record,
              steers: ofTurn,
            },
            [
              messageId,
            ],
          ).length > 0;
        if (!isInTurn && !isDropped(record, messageId)) {
          resent = undefined;
          this.noteSent(messageId, record, this.sentAfter.has(messageId));
          return undefined;
        }
        resent = isInTurn && turn.sentAgain?.includes(messageId) ? 'again' : 'first';
        this.noteSent(messageId, record, resent === 'again');
        return {
          ...record,
          unanswered: unanswered?.filter(({ id }) => id !== messageId),
          // What is kept of it from before is the turn's, which took it: only the new one may stay.
          steers:
            resent === 'first' && turn?.takenSteers?.includes(messageId)
              ? steers.filter(({ id }) => id !== messageId)
              : record.steers,
          ...(isInTurn && {
            turn: {
              ...turn,
              sentAgain: [
                ...new Set([
                  ...(turn.sentAgain ?? []),
                  messageId,
                ]),
              ],
            },
          }),
        };
      }),
    );
    return resent;
  }

  /**
   * The answer a finished turn gave to the message `messageId`, when one of the
   * thread's recent turns delivered it.
   */
  answerFor(messageId: string): Promise<string | undefined> {
    return this.answersFor([
      messageId,
    ]).then((answers) => answers.get(messageId));
  }

  /**
   * Whether an `interrupt` with this id stops nothing: a turn answered it, or it missed its turn. Known
   * at once, from when the record was last read to change it: at least when a turn began here.
   */
  stopsNothing(messageId: string): boolean {
    return this.past.has(messageId);
  }

  answersFor(ids: readonly string[]): Promise<Map<string, string>> {
    return this.run(async () => {
      const done = (await this.load())?.done ?? [];
      const answers = new Map<string, string>();
      for (const id of ids) {
        const turn = done.findLast((row) => messagesOf(row).includes(id));
        if (turn) {
          answers.set(id, turn.text);
        }
      }
      return answers;
    });
  }

  /** Whether the messages are all still kept, with no turn on record: a turn of theirs may begin. */
  keeps(ids: readonly string[]): Promise<boolean> {
    return this.run(async () => {
      const record = await this.load();
      return record !== undefined && !isPeer(record) && !record.turn && keepsAll(record, ids);
    });
  }

  dropKept(ids: ReadonlySet<string>, dropped: ReadonlyArray<string>): Promise<boolean> {
    const guard = this.fence?.writeGuard?.();
    return this.run(() =>
      this.commit(
        (record) =>
          record.turn
            ? undefined
            : {
                ...withStatus(record, 'dropped', dropped),
                steers: record.steers?.filter((message) => !ids.has(message.id)),
              },
        {
          onlyIfStored: true,
          guard,
          skipRefusedGuard: true,
        },
      ),
    );
  }

  /** The executions of every turn the thread began, oldest first, the one in flight last. */
  executions(): Promise<string[]> {
    return this.run(async () => executionsOf(await this.load()));
  }

  /** The stored record, read after every write issued before it. */
  stored(): Promise<SessionRecord | undefined> {
    return this.run(() => this.load());
  }

  /** The turn in flight, cut off or parked, when one is recorded. */
  turn(): Promise<SessionRecord['turn']> {
    return this.run(async () => (await this.load())?.turn);
  }

  /**
   * The turn on `ctx` finished: store the history it left and drop its checkpoint.
   * The kept steers that it took, to apply or to drop, go with it, but for one that is queued
   * again. The rest stay: another harness can keep one that this one never saw, or keep one
   * again that an earlier turn had here.
   */
  async end(
    ctx: Context,
    {
      history,
      queuedIds,
      answer,
      carriedCalls,
    }: {
      history: ReadonlyArray<Item>;
      queuedIds: ReadonlyArray<string>;
      answer?: string;
      /**
       * What the turn finished that `history` has nothing of, for the one that replaces it. Without
       * it, a turn that gives no answer leaves what the thread had.
       */
      carriedCalls?: ReadonlyArray<CarriedCalls>;
    },
  ): Promise<void> {
    const peer = ctx instanceof ContextImpl && ctx.invocationId !== undefined;
    const namespaceItems = namedItemsOf(ctx);
    const responseItems = ctx instanceof ContextImpl ? ctx.responseHistory() : undefined;
    const { fence } = this;
    const guard =
      peer || namespaceItems
        ? this.fence?.writeGuard?.(ctx.id, answer === undefined && ctx.aborted)
        : undefined;
    try {
      await this.updateHeld(
        ctx,
        (record) => {
          if (peer && record.turn?.executionId !== ctx.id) {
            throw (
              this.fence?.lose('another turn replaced this invocation') ??
              new Error('The invocation ended.')
            );
          }
          checkMayAnswer(record, ctx, answer);
          const completedAt = this.host.now();
          this.sentSince = record.turn?.sentAgain ?? [];
          this.droppedSteers = takenSteersOf(ctx).filter((id) => isDropped(record, id));
          return {
            ...withoutTurn(record),
            ...finishInvocation(record, answer === undefined ? 'withdrawn' : 'completed', {
              ...(answer === undefined
                ? {}
                : {
                    text: answer,
                    completedAt,
                  }),
              ...usageOf(ctx),
            }),
            ...this.withLayers(record),
            ...(ctx instanceof ContextImpl && {
              responseItems:
                responseItems && endedWith(responseItems, record.responseItems ?? record.items),
            }),
            ...(namespaceItems && {
              namespaceItems,
            }),
            steers: steersAfter(record, ctx, queuedIds),
            items: endedWith(history, record.items),
            carriedCalls: carriedAfter(record, answer, carriedCalls),
            // The receipt and the end of the turn must land together. Until then
            // duplicate delivery must still be able to replay this turn's ledger.
            ...withReceipt(record, ctx, {
              answer,
              queuedIds,
            }),
            ...(answer === undefined && withdrawnBy(record, ctx, queuedIds)),
          };
        },
        {
          mustWrite: true,
          guard,
          skipRefusedGuard: true,
        },
      );
    } catch (error) {
      // Storage may have committed the compare-and-set before its reply was lost.
      const stored = await this.stored().catch(() => undefined);
      const landed =
        isFailedWrite(error) && answer !== undefined && savedAnswer(stored, ctx.id, answer);
      if (!landed) {
        throw error;
      }
    }
    if (ctx instanceof ContextImpl) {
      await afterOutcome(() => ctx.ledger?.dropPaths());
    }
    // History and the receipt are already committed. A failed cleanup cannot
    // turn that answer into a cut.
    // An interrupted turn, or a path that lost a race, may have left agents running that
    // it had not got back to: they are stopped.
    await this.clearExecution(ctx.id, fence);
  }

  /**
   * Publish a resolved hold to routine wake, even if the last process is gone, unless the turn
   * is not due for it. `decision` is what was just accepted. Resolves false when the turn is off the
   * record and gave no answer: it was replaced or dropped before it could hear.
   */
  readyAfterAnswer(
    executionId: string,
    {
      decision,
      isDue = true,
    }: {
      decision?: AcceptedDecision;
      isDue?: boolean;
    } = {},
  ): Promise<boolean> {
    return this.run(async () => {
      let isThere = true;
      await this.commit(
        async (record) => {
          const { turn, done = [] } = record;
          isThere =
            turn?.executionId === executionId ||
            done.some((finished) => finished.executionId === executionId);
          if (turn?.executionId !== executionId) {
            return undefined;
          }
          const decided = decision && (await this.withDecision(turn, decision));
          // A turn that was given up does not go on for an answer: what comes next is not to wait for it.
          const isReady = isDue && (turn.sentAgain === undefined || isTakenUpAgain(turn));
          return isReady || decided
            ? {
                ...record,
                turn: {
                  ...(decided ?? turn),
                  ...(isReady && {
                    answerReady: true,
                  }),
                },
              }
            : undefined;
        },
        {
          onlyIfStored: true,
        },
      );
      return isThere;
    });
  }

  /**
   * `turn` with `decision`, which was just accepted, or undefined when there is nothing to add. A
   * run that took it up has put it on the record itself (`takeUp`). So one that is neither there
   * nor untaken is over: the turn has rested since, or was restarted.
   */
  private async withDecision(
    turn: StoredTurnRecord,
    { of }: AcceptedDecision,
  ): Promise<StoredTurnRecord | undefined> {
    const next = withDecided(turn, {
      of,
    });
    return next && (await this.untaken(turn.executionId)).has(of) ? next : undefined;
  }

  /** The run of the turn is about to take these decisions up: they count until it rests. */
  takeUp(executionId: string, names: ReadonlyArray<string>): Promise<void> {
    return this.run(async () => {
      await this.commit(
        (record) => {
          const { turn } = record;
          if (turn?.executionId !== executionId) {
            return undefined;
          }
          const next = names.reduce(
            (taken, of) =>
              withDecided(taken, {
                of,
                begun: true,
              }) ?? taken,
            turn,
          );
          return next === turn
            ? undefined
            : {
                ...record,
                turn: next,
              };
        },
        {
          onlyIfStored: true,
        },
      );
    });
  }

  /** The decisions whose options count for the turn, each with whether no run has begun with it. */
  decided(executionId: string): Promise<ReadonlyMap<string, boolean>> {
    return this.run(async () => {
      const turn = (await this.load())?.turn;
      const decided = turn?.executionId === executionId ? (turn.decided ?? []) : [];
      const untaken = decided.length > 0 ? await this.untaken(executionId) : new Set();
      return new Map(
        decided.map(({ of, begun }) => [
          of,
          // One that a live run heard has not begun a run, but was taken up.
          !begun && (of.startsWith(SETTLED) || untaken.has(of)),
        ]),
      );
    });
  }

  /** `turn` as it comes to rest by itself: only what no run has taken up is still decided about it. */
  private async withoutDone({ decided, ...turn }: StoredTurnRecord): Promise<StoredTurnRecord> {
    if (!decided) {
      return turn;
    }
    const untaken = await this.untaken(turn.executionId);
    const left = decided.filter(({ of }) => untaken.has(of));
    return left.length > 0
      ? {
          ...turn,
          decided: left,
        }
      : turn;
  }

  private async untaken(executionId: string): Promise<ReadonlySet<string>> {
    return (await this.host.untaken?.(executionId)) ?? new Set();
  }

  /** Store a terminal failure without copying the handler's private error into its receipt. */
  rejectInvocation(
    executionId: string,
    failure: string | undefined,
    owns: () => boolean,
  ): Promise<boolean> {
    const guard = this.fence?.writeGuard?.(executionId);
    if (!guard) {
      return Promise.resolve(false);
    }
    return this.run(() =>
      this.commit(
        (record) =>
          record.turn?.executionId === executionId && record.turn.invocationId
            ? {
                ...withoutTurn(record),
                ...finishInvocation(record, 'failed', {
                  failure,
                }),
              }
            : undefined,
        {
          onlyIfStored: true,
          guard: {
            ...guard,
            check: (stored) => owns() && guard.check(stored),
          },
          skipRefusedGuard: true,
        },
      ),
    );
  }

  /**
   * Store a terminal failure. Only the error's kind or code goes into the receipt: its
   * message is the handler's own and may be private.
   */
  async endFailedInvocation(
    ctx: Context,
    failure: string | undefined,
  ): Promise<'failed' | 'withdrawn' | undefined> {
    if (!(ctx instanceof ContextImpl) || ctx.invocationId === undefined) {
      return undefined;
    }
    const turn = await this.turn();
    if (!turn?.invocationId || turn.executionId !== ctx.id) {
      return undefined;
    }
    // A cut aborts the turn too, but nobody withdrew it.
    const withdrawn =
      turn.stopped !== undefined || (ctx.aborted && ctx.abortReason !== TURN_CUT_ABORT);
    await this.updateHeld(
      ctx,
      (record) =>
        record.turn?.executionId === ctx.id
          ? {
              ...withoutTurn(record),
              ...finishInvocation(record, withdrawn ? 'withdrawn' : 'failed', {
                ...usageOf(ctx),
                ...(withdrawn
                  ? {}
                  : {
                      failure,
                    }),
              }),
            }
          : record,
      {
        mustWrite: true,
        guard: this.fence?.writeGuard?.(ctx.id, withdrawn),
        skipRefusedGuard: true,
      },
    );
    await this.host.dropExecution(ctx.id, this.fence).catch(() => undefined);
    return withdrawn ? 'withdrawn' : 'failed';
  }

  /** Add what turns spent to the stored totals, and return the totals now stored. Throws when storage fails. */
  addUsage(spent: ReadonlyArray<TurnUsage>): Promise<SessionUsage> {
    return this.run(async () => {
      const usage = spent.reduce<SessionUsage>(addUsage, (await this.load())?.usage ?? EMPTY_USAGE);
      // A record a forget deleted meanwhile stays deleted: a late bill does not bring it back.
      await this.commit(
        (record) => ({
          ...record,
          usage,
        }),
        {
          onlyIfStored: true,
        },
      ).catch(async (error: unknown) => {
        // Storage can have taken it before its reply was lost. Added again, it would count twice.
        const stored = await this.load().catch(() => undefined);
        if (JSON.stringify(stored?.usage) !== JSON.stringify(usage)) {
          throw error;
        }
      });
      return usage;
    });
  }

  /** The stored totals. */
  usage(): Promise<SessionUsage> {
    return this.run(async () => (await this.load())?.usage ?? EMPTY_USAGE);
  }

  private async update(change: RecordChange<SessionRecord>): Promise<void> {
    await this.run(() => this.write(change));
  }

  /**
   * A write the turn itself makes. Under a lease it carries the lease's term and is
   * refused when the record already holds a higher one — another harness took the
   * turn, whatever this one's clock says — and a write that fails throws instead of
   * being ignored (spec 23 § One writer per turn, § Fail-stop). A caller that
   * reports a removal also needs the write to succeed without a lease. Resolves whether it landed.
   */
  private updateHeld(
    ctx: Context,
    change: RecordChange<SessionRecord>,
    opts?: CommitOptions & {
      mustWrite?: boolean;
    },
  ): Promise<boolean> {
    const fence = this.fence;
    if (!fence && !opts?.mustWrite) {
      return this.run(() => this.write(change));
    }
    return this.run(async () => {
      try {
        await fence?.verify();
        const saved = await this.commit(async (record) => {
          if (!fence) {
            return change(record);
          }
          if ((record.term ?? 0) > fence.term) {
            throw fence.lose(`the thread record was written at term ${record.term}`);
          }
          return {
            ...(await change(record)),
            term: fence.term,
          };
        }, opts);
        if (!saved && opts?.guard && opts.skipRefusedGuard) {
          if (!(await this.host.store.allows(uncancelledGuard(this.threadId, ctx.id)))) {
            throw new NoeticErrorImpl({
              kind: 'cancelled',
              reason: 'The turn was cancelled before it could be saved.',
            });
          }
          throw (
            fence?.lose('the lease changed before the turn could be saved') ??
            new Error('The turn write was refused.')
          );
        }
        return saved;
      } catch (error) {
        if (error instanceof NoeticErrorImpl) {
          throw error;
        }
        throw new NoeticErrorImpl({
          kind: 'ledger_write_failed',
          executionId: ctx.id,
          path: `session:${this.threadId}`,
          cause: error instanceof Error ? error : new Error(String(error)),
        });
      }
    });
  }

  /** A cut or stop can be picked up again if its mark cannot be saved. Resolves whether it was. */
  private markHeld(ctx: Context, change: RecordChange<SessionRecord>): Promise<boolean> {
    return this.updateHeld(ctx, change, {
      mustWrite: true,
    }).then(
      () => true,
      () => false,
    );
  }

  /**
   * Read-modify-write the stored record, best-effort. Resolves whether it was
   * written. Call only from inside `run`.
   */
  private async write(
    change: RecordChange<SessionRecord | undefined>,
    opts?: CommitOptions,
  ): Promise<boolean> {
    try {
      return await this.commit(change, opts);
    } catch {
      // Same rule as checkpoints: losing the record costs resumability, not the turn.
      return false;
    }
  }

  /**
   * Apply `change` to what storage holds now. On storage that can compare-and-set
   * the write lands only if nothing else wrote meanwhile, and is tried again on what
   * the other writer left, so two harnesses never overwrite each other's fields.
   */
  private async commit(
    change: RecordChange<SessionRecord | undefined>,
    opts?: CommitOptions,
  ): Promise<boolean> {
    const store = this.host.store;
    for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt += 1) {
      const stored = await store.read(this.threadId);
      if (opts?.onlyIfStored && stored.raw === null) {
        return false;
      }
      this.past = new Set(stored.record && pastOf(stored.record));
      const changed = await change(
        stored.record ?? {
          items: [],
        },
      );
      if (!changed) {
        return false;
      }
      const next = withStopGone(withoutSettled(changed), stored.record);
      if (!store.swap) {
        await store.save(this.threadId, next);
        return true;
      }
      const guard = opts?.guard;
      const saved = guard
        ? await store.swapGuarded?.({
            key: this.threadId,
            prev: stored.raw,
            next,
            guard,
          })
        : await store.swap(this.threadId, stored.raw, next);
      if (saved) {
        return true;
      }
      if (guard && opts?.skipRefusedGuard && !(await store.allows(guard))) {
        return false;
      }
    }
    throw new Error(`session "${this.threadId}" kept changing while it was being written`);
  }

  private parseInput(input: unknown): ExecuteInput {
    if (typeof input === 'string') {
      return input;
    }
    return this.host.parseItems(
      Array.isArray(input)
        ? input
        : [
            input,
          ],
    );
  }

  /** `layers` with the ids of the layers this harness keeps durable state for, when it has any new ones. */
  private withLayers(record: SessionRecord): Pick<SessionRecord, 'layers'> {
    const known = this.host.layerIds?.() ?? [];
    const layers = new Set(record.layers);
    for (const id of known) {
      layers.add(id);
    }
    return layers.size === 0
      ? {}
      : {
          layers: [
            ...layers,
          ],
        };
  }

  private load(): Promise<SessionRecord | undefined> {
    return this.host.store.load(this.threadId);
  }

  private run<T>(op: () => Promise<T>): Promise<T> {
    return this.queue.run(this.threadId, op);
  }
}

function keepsAll(record: SessionRecord, ids: readonly string[]): boolean {
  return ids.every((id) => record.steers?.some((message) => message.id === id));
}

function savedAnswer(
  record: SessionRecord | undefined,
  executionId: string,
  text: string,
): boolean {
  if (record?.turn?.executionId === executionId) {
    return false;
  }
  return Boolean(
    record?.done?.some((done) => done.executionId === executionId && done.text === text) ||
      record?.invocations?.some(
        (row) => row.executionId === executionId && row.status === 'completed' && row.text === text,
      ),
  );
}

function isFailedWrite(error: unknown): boolean {
  return error instanceof NoeticErrorImpl && error.noeticError.kind === 'ledger_write_failed';
}

/** Whether `record` has the turn on `ctx` parked, as the holder of `fence` wrote it. */
function isParkedBy(
  record: SessionRecord | undefined,
  ctx: Context,
  fence: LedgerFence | undefined,
): boolean {
  const { turn, term } = record ?? {};
  return (
    turn?.executionId === ctx.id &&
    turn.parked !== undefined &&
    turn.stopped === undefined &&
    term === fence?.term
  );
}

/**
 * The `items` of a caller as they go behind the conversation of `thread`. A step in a named context
 * is given them too, so a call in one of those has its result here.
 */
export function toldBehind(
  items: ReadonlyArray<Item>,
  thread: Partial<Pick<SessionRecord, 'items' | 'namespaceItems'>> = {},
): Item[] {
  return withLateResultsTold(items, conversationOf(thread));
}

/** All that the thread and its named contexts have said. */
const conversationOf = ({
  items = [],
  namespaceItems = {},
}: Partial<Pick<SessionRecord, 'items' | 'namespaceItems'>> = {}): Item[] =>
  frameworkCast<Item[]>([
    ...Object.values(namespaceItems).flat(),
    ...items,
  ]);

/**
 * The conversation that a turn leaves: what was on record before it, `old`, stays as it is written.
 * Behind that, a second result that a flow added for a call is told in a message.
 */
export function endedWith(items: ReadonlyArray<Item>, { length }: ReadonlyArray<unknown>): Item[] {
  const old = items.slice(0, length);
  return [
    ...old,
    ...withLateResultsTold(items.slice(length), old, {
      isLoneKept: true,
    }),
  ];
}

/**
 * What tells each of a run's `items` from the others: its id, and which one with that id it is. Of a
 * call's result, whose it is: that of the last call before it with the same call id.
 */
function placesOf(items: ReadonlyArray<Item>): string[] {
  const counts = new Map<string, number>();
  const calls = new Map<string, string>();
  return items.map((item) => {
    if (item.type === 'function_call_output') {
      return `=> ${calls.get(item.callId) ?? item.callId}`;
    }
    const id = 'id' in item ? String(item.id) : JSON.stringify(item);
    const count = (counts.get(id) ?? 0) + 1;
    counts.set(id, count);
    const place = `${id}#${count}`;
    if (item.type === 'function_call') {
      calls.set(item.callId, place);
    }
    return place;
  });
}

/** What `ctx` holds in each named context, or undefined when it holds nothing in any. */
function namedItemsOf(ctx: Context): ReturnType<ContextImpl['namespaceItems']> | undefined {
  const items = ctx instanceof ContextImpl ? ctx.namespaceItems() : {};
  return Object.keys(items).length > 0 ? items : undefined;
}

type Unanswered = NonNullable<SessionRecord['unanswered']>[number];

/** `record` with `status` for each of `ids`, in place of the one it had. */
function withStatus(
  record: SessionRecord,
  status: Unanswered['status'],
  ids: ReadonlyArray<string>,
): SessionRecord {
  return {
    ...record,
    unanswered: [
      ...(record.unanswered ?? []).filter(({ id }) => !ids.includes(id)),
      ...[
        ...new Set(ids),
      ].map((id) => ({
        id,
        status,
      })),
    ].slice(-MAX_UNANSWERED),
  };
}

/** Whether a turn that failed had the message, which can be sent again. */
function hasFailed(record: SessionRecord | undefined, messageId: string): boolean {
  const { turn, unanswered = [] } = record ?? {};
  if (turn?.stopped && !isAborted(turn)) {
    const { messageIds, takenSteers = [] } = turn;
    if (messageIds.includes(messageId) || takenSteers.includes(messageId)) {
      return true;
    }
  }
  return unanswered.some(({ id, status }) => id === messageId && status === 'retry');
}

/** Whether the message runs only when it is sent again: its turn failed, and is off the record. */
export function isToBeSentAgain(record: SessionRecord | undefined, messageId: string): boolean {
  const { turn, steers = [], unanswered = [] } = record ?? {};
  return (
    !(turn && isOfTurn(turn, messageId)) &&
    !steers.some(({ id }) => id === messageId) &&
    unanswered.some(({ id, status }) => id === messageId && status === 'retry')
  );
}

export function isDropped(record: SessionRecord | undefined, messageId: string): boolean {
  return (
    record?.unanswered?.some(({ id, status }) => id === messageId && status === 'dropped') === true
  );
}

/**
 * What becomes of the messages of the turn on `record`, of the steers it had taken and of
 * `taken`, when it ends without an answer. Given up, it drops them, but for those sent again
 * since. The others run when they are delivered again.
 */
function unansweredBy(
  record: SessionRecord,
  {
    isGivenUp,
    isAll = false,
    taken = [],
    kept = [],
    toRun = [],
  }: {
    isGivenUp: boolean;
    /** These are still to run, besides those that the turn itself names as sent again since. */
    toRun?: ReadonlyArray<string>;
    /** Also those sent again since. */
    isAll?: boolean;
    taken?: ReadonlyArray<string>;
    /** These go on: they are queued, or in the turn that comes next. */
    kept?: ReadonlyArray<string>;
  },
): Pick<SessionRecord, 'unanswered'> {
  const { messageIds = [], takenSteers = [], sentAgain = [] } = record.turn ?? {};
  const ids = [
    ...messageIds,
    ...takenSteers,
    ...taken,
  ].filter((id) => !kept.includes(id) && !isDropped(record, id));
  const isNew = (id: string): boolean => sentAgain.includes(id) || toRun.includes(id);
  const isLost = (id: string): boolean => isGivenUp && (isAll || !isNew(id));
  const { unanswered } = withStatus(
    withStatus(record, 'dropped', ids.filter(isLost)),
    'retry',
    ids.filter((id) => !isLost(id)),
  );
  return {
    unanswered,
  };
}

/**
 * Whether `messageIds` bring back the turn on `record`. An aborted turn that some message was
 * not sent to again never runs: the others start one of their own.
 */
function isRedelivery(record: SessionRecord, messageIds: ReadonlyArray<string>): boolean {
  const ofTurn = record.turn?.messageIds ?? [];
  return isSameDelivery(ofTurn, messageIds) && !ofTurn.some((id) => isDropped(record, id));
}

/** What becomes of the messages of the turn on `ctx`, which ends without an answer. */
function withdrawnBy(
  record: SessionRecord,
  ctx: Context,
  kept: ReadonlyArray<string>,
): Pick<SessionRecord, 'unanswered'> | undefined {
  return record.turn?.executionId === ctx.id
    ? unansweredBy(record, {
        isGivenUp: true,
        taken: takenSteersOf(ctx),
        kept,
      })
    : undefined;
}

/** Another host may have aborted the turn on `ctx`: then it has no `answer` to give. */
function checkMayAnswer({ turn }: SessionRecord, ctx: Context, answer: string | undefined): void {
  if (answer !== undefined && turn?.executionId === ctx.id && turn.stopped) {
    throw endedElsewhere();
  }
}

/** Why a turn that another host aborted or replaced cannot park, or answer. */
function endedElsewhere(): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'cancelled',
    reason: 'The stored turn was ended elsewhere.',
  });
}

/** The messages that a turn answered and that are not sent again since: any more of them is a copy. */
function answeredIn(record: SessionRecord): string[] {
  const { turn, done = [] } = record;
  return done
    .flatMap(messagesOf)
    .filter((id) => !isDropped(record, id) && !(turn && isOfTurn(turn, id)));
}

/** Whether the message waits as any other, though it was sent as an `interrupt` (`QueuedMessage.missed`). */
function isMissedIn({ steers = [] }: SessionRecord, messageId: string | undefined): boolean {
  return steers.some(({ id, missed }) => id === messageId && missed === true);
}

/** The messages that stop nothing when they come as an `interrupt`: one of them had its turn, or missed that. */
function pastOf(record: SessionRecord): string[] {
  const { steers = [] } = record;
  return [
    ...answeredIn(record),
    ...steers.map(({ id }) => id).filter((id) => isMissedIn(record, id)),
  ];
}

/** Whether `ask` gives up `turn`, which is on record. */
function isMeantBy(
  { opening = [], decidedFor, executionId, by }: GiveUpAsk,
  turn: StoredTurnRecord,
): boolean {
  if (executionId !== undefined && turn.executionId !== executionId) {
    return false;
  }
  if (by !== undefined) {
    return !turn.messageIds.includes(by);
  }
  return (
    opening.length === 0 ||
    turn.executionId === decidedFor ||
    opening.some((id) => turn.messageIds.includes(id))
  );
}

/**
 * Whether the turn on `record` has the message, or has it in its queue as a steer: it can have heard
 * that, which the record says only once the turn rests or ends. One that another host keeps for after
 * the turn is not its own, and a turn that failed answers none.
 */
function isWithTurn({ turn, steers = [] }: SessionRecord, id: string): boolean {
  if (!turn || turn.stopped) {
    return false;
  }
  const mayHear = !turn.parked && !turn.stuck && !turn.sentAgain?.includes(id);
  return (
    isOfTurn(turn, id) ||
    (mayHear &&
      steers.some(
        ({ id: kept, deliveryMode, inTurn }) =>
          kept === id && deliveryMode !== 'next-turn' && inTurn === turn.executionId,
      ))
  );
}

/**
 * What an abort does with each of the opening messages. It is `left` to the record, as a copy of what
 * a turn has answered or of what the turn on record has. Else it is `gone`, given up on its own. One
 * that was sent since is neither. When the abort `isStopping` the turn on record, the turn's own go
 * with that, and what only waits for it is given up here. An `interrupt` does nothing with them: they
 * go into the conversation ahead of it.
 */
function openingOf(
  record: SessionRecord,
  { opening = [], by, sentSince }: GiveUpAsk,
  isStopping: boolean,
): {
  left: string[];
  gone: string[];
} {
  if (by !== undefined) {
    return {
      left: [],
      gone: [],
    };
  }
  const { turn } = record;
  const answered = answeredIn(record);
  const since = sentSince?.() ?? [];
  const isLeft = (id: string): boolean =>
    answered.includes(id) || (!isStopping && isWithTurn(record, id));
  const isStopped = (id: string): boolean => isStopping && turn !== undefined && isOfTurn(turn, id);
  return {
    left: opening.filter(isLeft),
    gone: opening.filter((id) => !isLeft(id) && !isStopped(id) && !since.includes(id)),
  };
}

/** Those of `ids` that the turn on `record` has: as its own, as a steer it took, or kept for it. */
function knownToTurn(
  { turn, steers = [] }: SessionRecord,
  ids: ReadonlyArray<string> = [],
): ReadonlyArray<string> {
  const known = new Set([
    ...(turn?.messageIds ?? []),
    ...(turn?.takenSteers ?? []),
    ...steers.map(({ id }) => id),
  ]);
  return [
    ...new Set(ids),
  ].filter((id) => known.has(id));
}

/**
 * The messages that its turn has and that were sent since it was given up. So are those of a start
 * that an `interrupt` is in already: that was to replace the turn, unless it is the one that began.
 */
function sentSinceTo(
  record: SessionRecord,
  { by, sentSince, opening = [], isJoined }: GiveUpAsk,
): ReadonlyArray<string> {
  const { turn } = record;
  const isOther = opening.some((id) => !turn?.messageIds.includes(id));
  return knownToTurn(record, [
    ...(sentSince?.(turn) ?? []),
    ...(by !== undefined && turn && isJoined?.(turn) && isOther ? opening : []),
  ]);
}

/**
 * `record` with the messages `gone` dropped. With `sentSince`, its turn is given up too, but for
 * those, unless it was before.
 */
function withoutOpening(
  record: SessionRecord,
  gone: ReadonlyArray<string>,
  sentSince: ReadonlyArray<string> | undefined,
): SessionRecord {
  const { turn, steers = [] } = record;
  const sentAgain = turn?.sentAgain ?? sentSince;
  return {
    ...withStatus(record, 'dropped', gone),
    steers: steers.filter(({ id }) => !gone.includes(id)),
    turn: turn && {
      ...turn,
      ...(sentAgain && {
        sentAgain: sentAgain.filter((id) => !gone.includes(id)),
      }),
      // A turn that failed runs again without them.
      ...(turn.takenSteers && {
        takenSteers: turn.takenSteers.filter((id) => !gone.includes(id)),
      }),
    },
  };
}

/** Whether an abort of the turn on `ctx`, which still runs here, is on `record`. */
function isStoppedOn({ turn }: Pick<SessionRecord, 'turn'>, ctx: Context): boolean {
  return turn?.executionId === ctx.id && turn.stopped !== undefined;
}

/** `record` once the aborted turn on `ctx` is over on the host that ran it, which gives up the steers it took. */
function withoutTakenSteers(record: SessionRecord, ctx: Context): SessionRecord {
  const { turn } = record;
  if (!turn || !isStoppedOn(record, ctx)) {
    return record;
  }
  return {
    ...record,
    ...unansweredBy(record, {
      isGivenUp: true,
      taken: takenSteersOf(ctx),
    }),
    turn: {
      ...turn,
      ...takenBy(ctx, turn),
    },
  };
}

const ABORTED = 'aborted';

/**
 * @internal Whether an `abort()` gave `turn` up, as the record has it. Nobody is offered what it
 * asked, and it takes no decision, until its own messages bring it back.
 */
export function isAborted(turn: StoredTurnRecord | undefined): boolean {
  return turn?.stopped?.reason === ABORTED;
}

/** `record` with its `turn` aborted. The turn stays. */
function abortedTurn(record: SessionRecord, turn: StoredTurnRecord, at: number): SessionRecord {
  return {
    ...record,
    ...unansweredBy(record, {
      isGivenUp: true,
    }),
    turn: {
      ...withoutDecided(turn),
      stopped: {
        at,
        reason: ABORTED,
      },
    },
  };
}

/** Whether all of the turn's messages were sent again since it was given up. */
export function isSentAgain({ messageIds, sentAgain }: StoredTurnRecord): boolean {
  return messageIds.every((id) => sentAgain?.includes(id));
}

/** Whether the thread is still to answer the message: a turn that is to go on has it, or it is kept. */
function isAwaited(record: SessionRecord | undefined, id: string): boolean {
  const { turn, steers = [] } = record ?? {};
  if (turn && !turn.stopped && !turn.stuck && isOfTurn(turn, id)) {
    return true;
  }
  // What a failed turn had taken stays kept too, until that is gone.
  return !isWithFailed(record, id) && steers.some((steer) => steer.id === id);
}

/** Whether `id` is a steer that the turn on record had taken when it failed. */
export function isWithFailed(record: SessionRecord | undefined, id: string): boolean {
  const { turn } = record ?? {};
  return (
    turn?.stopped !== undefined &&
    !isAborted(turn) &&
    turn.takenSteers?.includes(id) === true &&
    !isDropped(record, id)
  );
}

/**
 * What has become of the message `id`, by `record`: the one rule for what a harness tells whoever
 * sent it (spec 23a § New or a copy). A turn that is on record waits until it ends or gets stuck. A
 * steer that a failed turn had taken stays with that, and is not to be answered unless one of them is
 * sent again.
 */
export function outcomeOf(record: SessionRecord | undefined, id: string): Outcome {
  const { turn, done = [], invocations = [] } = record ?? {};
  const isInTurn = turn && isOfTurn(turn, id);
  if (!isDropped(record, id) && isAwaited(record, id)) {
    return WAITING;
  }
  const answer = done.findLast((row) => messagesOf(row).includes(id));
  if (answer) {
    return answer;
  }
  // An invocation is its own message, and its receipt has the answer.
  const receipt = invocations.findLast((row) => row.id === id);
  if (receipt?.text !== undefined && receipt.status === 'completed') {
    return {
      text: receipt.text,
    };
  }
  if (isInTurn && turn.stuck && !turn.stopped) {
    return new NoeticErrorImpl({
      kind: 'turn_stuck',
      executionId: turn.executionId,
      ...turn.stuck,
    });
  }
  return hasFailed(record, id) || receipt?.status === 'failed'
    ? new Error('The message got no answer, as its turn failed. It can be sent again.')
    : new NoeticErrorImpl({
        kind: 'cancelled',
        reason: 'The message was given up before it was answered.',
      });
}

/** Whether `turn` failed or was aborted as it ran: its messages resume it, unless storage took it off. */
function isAtStop(turn: StoredTurnRecord | undefined): boolean {
  return turn?.stopped !== undefined && !isResting(turn);
}

/**
 * Whether `turn` was given up, so that `messages` do not go on with it: an abort stopped it as it was
 * parked, or its own were sent since and start over. Not when another's `interrupt` comes with them:
 * that replaces the turn, and they keep what it had finished (`inputOf`). A turn that was stopped as
 * it ran goes on with its messages, on storage that takes no cancellation.
 */
export function isOverFor(
  turn: StoredTurnRecord,
  messages: ReadonlyArray<QueuedMessage>,
  isCancellable: boolean,
): boolean {
  if (isAbortedRest(turn)) {
    return true;
  }
  const isOwn = ({ id }: QueuedMessage): boolean => turn.messageIds.includes(id);
  if (!messages.some((message) => isOwn(message) && turn.sentAgain?.includes(message.id))) {
    return false;
  }
  return isAtStop(turn)
    ? isCancellable
    : !messages.some((message) => isInterrupt(message) && !isOwn(message));
}

/** Whether a turn that was given up goes on all the same, with its messages sent again since. */
function isTakenUpAgain(turn: StoredTurnRecord): boolean {
  return isAtStop(turn) && isSentAgain(turn);
}

/** `record` without the statuses that no longer hold: the message was answered, or is to run. */
function withoutSettled(record: SessionRecord): SessionRecord {
  const { unanswered, ...rest } = record;
  if (!unanswered) {
    return record;
  }
  const answered = new Set((rest.done ?? []).flatMap(messagesOf));
  const underWay = new Set([
    ...(rest.turn?.messageIds ?? []),
    ...(rest.steers ?? []).map(({ id }) => id),
  ]);
  const left = unanswered.filter(
    ({ id, status }) => !answered.has(id) && (status === 'dropped' || !underWay.has(id)),
  );
  return left.length === 0
    ? rest
    : {
        ...rest,
        unanswered: left,
      };
}

/** The messages a finished turn answered: those it delivered, then the steers it took. */
export function messagesOf({
  messageIds,
  steers = [],
}: NonNullable<SessionRecord['done']>[number]): string[] {
  return [
    ...messageIds,
    ...steers,
  ];
}

/** The finished turns `record` remembers, with the one on `ctx` when it answered a message. */
function withReceipt(
  record: SessionRecord,
  ctx: Context,
  {
    answer,
    queuedIds,
  }: {
    answer: string | undefined;
    queuedIds: ReadonlyArray<string>;
  },
): Pick<SessionRecord, 'done' | 'unanswered'> {
  const { turn } = record;
  if (answer === undefined || turn?.executionId !== ctx.id || turn.invocationId) {
    return {};
  }
  // Sent again since the turn was given up, these are new: its answer is not to them. They wait on
  // record for a turn, or run at the harness that they were sent to.
  const { sentAgain = [], messageIds } = turn;
  const takenSteers = takenBy(ctx, turn).takenSteers ?? [];
  const toRun = [
    ...messageIds,
    ...takenSteers,
  ].filter((id) => sentAgain.includes(id) && !record.steers?.some((steer) => steer.id === id));
  // A steer still queued runs as a turn of its own. One given up since has no answer, though the
  // model can have heard it before.
  const steers = takenSteers.filter(
    (id) => !queuedIds.includes(id) && !sentAgain.includes(id) && !isDropped(record, id),
  );
  return {
    ...(toRun.length > 0 && {
      unanswered: withStatus(record, 'retry', toRun).unanswered,
    }),
    done: [
      ...(record.done ?? []).slice(1 - MAX_DONE_TURNS),
      {
        messageIds: messageIds.filter((id) => !sentAgain.includes(id)),
        text: answer,
        ...(steers.length > 0 && {
          steers,
        }),
        executionId: ctx.id,
      },
    ],
  };
}

const KEPT_GONE = 'The saved input was no longer ready to take.';
const RESTARTED = 'The stored turn was told to restart as it was opening.';
const GIVEN_UP = 'The turn was given up before it could begin.';
const ENDED = 'The stored turn ended as it was opening.';
const CHANGED = 'The stored turn changed as another was to replace it.';

/** The turn on record is not as it was read, so that the delivery is to look again. */
export function turnChanged(): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'cancelled',
    reason: CHANGED,
  });
}

/**
 * Whether a turn did not begin because the record changed as it opened: a message it was to start
 * with is gone, or the turn it was to resume is, or that is to run from the top. Or the turn it was to
 * replace goes on. The second and third give up the decisions whose options it was to have.
 */
export function isStale(error: unknown): boolean {
  if (!isNoeticError(error) || error.noeticError.kind !== 'cancelled') {
    return false;
  }
  const { reason } = error.noeticError;
  return reason === KEPT_GONE || reason === RESTARTED || reason === ENDED || reason === CHANGED;
}

/** Why a turn whose messages were given up may not begin. Sent again since, they run after it. */
function whyGivenUp(
  record: SessionRecord,
  {
    executionId,
    messageIds,
    areCopies,
    isAborted,
  }: {
    executionId: string;
    messageIds: ReadonlyArray<string>;
    areCopies: boolean;
    isAborted: boolean;
  },
): string | undefined {
  if (record.turn?.executionId === executionId && isAbortedRest(record.turn)) {
    return GIVEN_UP;
  }
  const { messageIds: ofTurn = [], sentAgain = [] } = record.turn ?? {};
  if (
    areCopies &&
    isSameList(ofTurn, messageIds) &&
    messageIds.some((id) => sentAgain.includes(id))
  ) {
    // What was sent since waits for a turn of its own, and would go with this one.
    return GIVEN_UP;
  }
  const dropped = messageIds.filter((id) => isDropped(record, id)).length;
  if (dropped > 0 && dropped < messageIds.length) {
    // The others are still to run: they open a turn without these.
    return KEPT_GONE;
  }
  return isAborted || dropped > 0 ? GIVEN_UP : undefined;
}

/** What a delivery is refused with when all its messages were given up. */
export function givenUp(): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'cancelled',
    reason: GIVEN_UP,
  });
}

/** Whether a finished turn has answered one of the messages. */
function isAnswered({ done = [] }: SessionRecord, ids: ReadonlyArray<string>): boolean {
  return done.some((turn) => messagesOf(turn).some((id) => ids.includes(id)));
}

/** Why a turn may not begin on `record`, or undefined when it may. */
function whyNotBegin(record: SessionRecord, start: TurnStart): string | undefined {
  if (!start.peer && isPeer(record)) {
    return 'The recipient session requires a durable invocation.';
  }
  // A write that landed and is tried again has taken them already.
  const hasLanded = record.turn?.executionId === start.executionId;
  if (!hasLanded && ((start.kept && record.turn) || !keepsAll(record, start.taken))) {
    return KEPT_GONE;
  }
  if (!hasLanded && isAnswered(record, start.messageIds)) {
    // Since the delivery looked. It looks again, and answers from the record.
    return KEPT_GONE;
  }
  if (!hasLanded && start.resumeId !== undefined && record.turn?.executionId !== start.resumeId) {
    return ENDED;
  }
  const loss = whyGivenUp(record, start);
  if (loss) {
    return loss;
  }
  // Decided after this run had loaded what the turn recorded: the decision's wake runs it.
  if (record.turn?.restart && record.turn.executionId === start.executionId) {
    return 'The stored turn was told to restart as it was resuming.';
  }
  return undefined;
}

/** True for the decision about the stop `stuck`: one that names none is about whichever there is. */
function isStopOf(
  stuck: NonNullable<StoredTurnRecord['stuck']>,
  { questionId }: Settling,
): boolean {
  return questionId === undefined || questionId === stuck.questionId;
}

/** `next`, which says so when the stuck turn of `last` went without a decision: that abandons it. */
function withStopGone(next: SessionRecord, last: SessionRecord | undefined): SessionRecord {
  const turn = last?.turn;
  const isGone = turn?.stuck && next.turn?.executionId !== turn.executionId;
  return isGone && next.settled === last?.settled
    ? {
        ...next,
        settled: settledBy(turn, 'abandon'),
      }
    : next;
}

/** How `turn`, which is stuck, was settled, for its thread's record. */
function settledBy(
  { executionId, stuck }: StoredTurnRecord,
  action: Settling['action'],
): NonNullable<SessionRecord['settled']> {
  return {
    executionId,
    questionId: stuck?.questionId,
    action,
  };
}

/** Why `settling` neither settles the thread's stuck turn nor is the decision that did, sent again. */
function whyNotSettled({ turn, settled }: SessionRecord, settling: Settling): string | undefined {
  if (turn?.stuck && isStopOf(turn.stuck, settling)) {
    return undefined;
  }
  const isNamed = settling.questionId !== undefined;
  if (!settled || (isNamed && settling.questionId !== settled.questionId)) {
    return turn?.stuck || isNamed
      ? 'the turn is not stuck at the stop that its questionId names'
      : 'the thread has no stuck turn';
  }
  return settled.action === settling.action
    ? undefined
    : `the thread has no stuck turn: '${settled.action}' settled it`;
}

/** What the last decision about a stuck turn on `record` was about, and left to do. */
function settledBefore({ turn, settled }: SessionRecord): SettledTurn {
  const executionId = settled?.executionId;
  const isThere = turn !== undefined && turn.executionId === executionId;
  return {
    executionId,
    isDue: isThere && turn.answerReady === true,
    of: isThere ? turn.decided?.findLast(({ of }) => of.startsWith(SETTLED))?.of : undefined,
    dropped: settled?.action === 'abandon' && !isThere ? executionId : undefined,
  };
}

/** `turn` with one more decision on its record, or undefined for one that is there or is given up. */
function withDecided(
  turn: StoredTurnRecord,
  decision: NonNullable<StoredTurnRecord['decided']>[number],
): StoredTurnRecord | undefined {
  const { decided = [], restart } = turn;
  // A turn that is to run from the top gives up what is decided until it does.
  if (restart || decided.some(({ of }) => of === decision.of)) {
    return undefined;
  }
  return {
    ...turn,
    decided: [
      ...decided,
      decision,
    ].slice(-MAX_DECIDED),
  };
}

/** `record` without its turn, which ended with no answer. */
function withoutEnded(record: SessionRecord, end: TurnEnd): SessionRecord {
  return {
    ...withoutTurn(record),
    steers: steersWithout(record, end.taken),
    ...finishInvocation(record, 'withdrawn'),
    ...unansweredBy(record, end),
  };
}

/**
 * Why the turn on record may not make place for the one that starts: a decision has it go on since the
 * delivery looked, or it is one that was not there then. The delivery looks again.
 */
function whyNotReplace(
  { turn }: SessionRecord,
  { executionId, messageIds, resumeId }: Pick<TurnStart, 'executionId' | 'messageIds' | 'resumeId'>,
  replaced: Replaced | undefined,
): string | undefined {
  if (!turn || turn.executionId === executionId || turn.executionId === resumeId) {
    return undefined;
  }
  if (turn.executionId !== replaced?.executionId) {
    // Of two that begin with the same messages, the later takes the place of the other (`begunTurn`).
    return isSameList(turn.messageIds, messageIds) ? undefined : CHANGED;
  }
  return turn.answerReady && !replaced.isDecided ? CHANGED : undefined;
}

/** The finished calls that the turn in `record` goes on from: its own list, which has the thread's. */
function carriedIn({
  turn,
  carriedCalls = [],
}: Pick<SessionRecord, 'turn' | 'carriedCalls'>): ReadonlyArray<CarriedCalls> {
  return turn?.carriedCalls ?? carriedCalls;
}

/** What the thread has of such calls once its turn has ended, which `found` them, if it looked. */
function carriedAfter(
  record: SessionRecord,
  answer: string | undefined,
  found: ReadonlyArray<CarriedCalls> | undefined,
): SessionRecord['carriedCalls'] {
  const left = found ?? (answer === undefined ? record.carriedCalls : undefined);
  return left?.length
    ? [
        ...left,
      ]
    : undefined;
}

/** The record of a turn beginning on `ctx`, keeping what `prior` holds of the same turn. */
function begunTurn(
  prior: SessionRecord['turn'],
  {
    ctx,
    messageIds,
    flow,
    inputItems,
    carriedCalls = [],
    startedBy,
    isCancellable,
    heard,
    dropped,
  }: {
    ctx: Context;
    messageIds: ReadonlyArray<string>;
    flow: TurnFlowRecord;
    inputItems: ReadonlyArray<Item> | undefined;
    carriedCalls: ReadonlyArray<CarriedCalls> | undefined;
    startedBy: string | undefined;
    /** An abort takes the turn off storage for good, whatever its record says. */
    isCancellable: boolean;
    /** The steers that its input has. */
    heard: ReadonlyArray<string>;
    /** Those that go unanswered: an earlier run can have taken one that no model call had yet. */
    dropped: ReadonlyArray<string>;
  },
): NonNullable<SessionRecord['turn']> {
  const same = prior?.executionId === ctx.id ? prior : undefined;
  // Kept until the turn ends: how often it was cut counts toward giving up, and the steers it had
  // taken go with it then. A turn that resumes keeps its execution. On storage without `swap`,
  // another harness can begin one for the same messages once this one has looked. This one then
  // takes its place, under an execution of its own.
  const again = same || (prior && isSameList(prior.messageIds, messageIds)) ? prior : undefined;
  const { cut } = again ?? {};
  // Begun with one that was sent again since, the turn is no longer given up. A run that goes on
  // from anything but a stop, or that storage says was cancelled, has none of them: they wait for
  // a turn of their own.
  const sentAgain =
    (same && (isCancellable || !isAtStop(same))) ||
    !messageIds.some((id) => again?.sentAgain?.includes(id))
      ? again?.sentAgain
      : undefined;
  const takenSteers = [
    ...new Set([
      ...(again?.takenSteers ?? []).filter((id) => sentAgain || !again?.sentAgain?.includes(id)),
      ...heard,
    ]),
  ].filter((id) => !dropped.includes(id));
  const starter = again ? again.startedBy : startedBy;
  const carried = same ? (same.carriedCalls ?? []) : carriedCalls;
  return {
    executionId: ctx.id,
    invocationId: same?.invocationId,
    messageIds: [
      ...messageIds,
    ],
    ...(starter !== undefined &&
      starter !== messageIds[0] && {
        startedBy: starter,
      }),
    inputItems: same
      ? same.inputItems
      : inputItems && [
          ...inputItems,
        ],
    ...(carried.length > 0 && {
      carriedCalls: [
        ...carried,
      ],
    }),
    resourceId: same ? same.resourceId : ctx.resourceId,
    ...(flow.version === undefined
      ? {}
      : {
          version: flow.version,
        }),
    ...(flow.stored === undefined
      ? {}
      : {
          flow: flow.stored,
        }),
    // Kept until the turn ends: why it is not on the flow it began under.
    ...rebuildOf(prior, ctx.id, flow),
    ...(cut === undefined
      ? {}
      : {
          cut,
        }),
    ...(takenSteers.length > 0 && {
      takenSteers,
    }),
    ...(sentAgain && {
      sentAgain,
    }),
    // They count until the turn next comes to rest, and not only as it starts.
    ...(same?.decided && {
      decided: same.decided.map((decision) => ({
        ...decision,
        begun: true as const,
      })),
    }),
    // Kept until the turn ends: a host that dies part way through going on
    // must not find the same step stuck again.
    ...(same?.accept === undefined
      ? {}
      : {
          accept: same.accept,
          accepted: same.accepted,
        }),
  };
}

/** The rebuild failure the turn on `executionId` keeps: the one just found, else the one on record. */
function rebuildOf(
  turn: SessionRecord['turn'],
  executionId: string,
  flow: TurnFlowRecord,
): Pick<NonNullable<SessionRecord['turn']>, 'rebuild'> {
  const rebuild = flow.rebuild ?? (turn?.executionId === executionId ? turn.rebuild : undefined);
  return rebuild
    ? {
        rebuild,
      }
    : {};
}

/** What a run has spent, for its receipt. */
function usageOf(ctx: Context): {
  usage: TokenUsage;
} {
  return {
    usage: {
      ...ctx.tokens,
    },
  };
}

function withoutCut(turn: NonNullable<SessionRecord['turn']>): NonNullable<SessionRecord['turn']> {
  const { cut, ...rest } = turn;
  void cut;
  return rest;
}

/** The turn acted on every answer it had, or can no longer act on one. */
function withoutAnswer(
  turn: NonNullable<SessionRecord['turn']>,
): NonNullable<SessionRecord['turn']> {
  const { answerReady, ...rest } = turn;
  void answerReady;
  return rest;
}

/** The turn is given up, and with it all that was decided about it and not acted on. */
function withoutDecided(turn: StoredTurnRecord): StoredTurnRecord {
  const { decided, ...rest } = withoutAnswer(withoutCut(turn));
  void decided;
  return rest;
}

function withoutTurn(record: SessionRecord): SessionRecord {
  const { turn, ...rest } = record;
  void turn;
  return rest;
}

/** The steers the turn on `ctx` has taken, in this run or an earlier one, for its record. */
function takenBy(
  ctx: Context,
  turn: NonNullable<SessionRecord['turn']>,
): Pick<NonNullable<SessionRecord['turn']>, 'takenSteers'> {
  const takenSteers = [
    ...new Set([
      ...(turn.takenSteers ?? []),
      ...takenSteersOf(ctx),
    ]),
  ];
  return takenSteers.length === 0
    ? {}
    : {
        takenSteers,
      };
}

/** Whether the message was sent here, and not after the thread had given it up. */
export async function isCopy({ resent }: QueuedMessage): Promise<boolean> {
  return resent !== undefined && (await resent) === undefined;
}

/** The kept steers once the turn on `ctx` has finished: without those it took, unless they came again. */
function steersAfter(
  { steers, turn }: SessionRecord,
  ctx: Context,
  queuedIds: ReadonlyArray<string>,
): SessionRecord['steers'] {
  const taken = [
    ...(turn?.takenSteers ?? []),
    ...takenSteersOf(ctx),
  ];
  return withoutHeard(
    {
      steers,
      turn,
    },
    (id) => taken.includes(id),
    queuedIds,
  );
}

/**
 * `steers` without those that the turn `hasHeard`, but for those `toRun`. One that was sent again since
 * that turn was given up is new. A steer would pass for the one that the conversation has by now, so
 * it is for a turn of its own.
 */
function withoutHeard(
  { steers, turn }: Pick<SessionRecord, 'steers' | 'turn'>,
  hasHeard: (id: string) => boolean,
  toRun: ReadonlyArray<string>,
): SessionRecord['steers'] {
  return steers?.flatMap((steer) => {
    if (toRun.includes(steer.id) || !hasHeard(steer.id)) {
      return steer;
    }
    return turn?.sentAgain?.includes(steer.id)
      ? {
          ...steer,
          deliveryMode: 'next-turn' as const,
        }
      : [];
  });
}

/**
 * The kept steers, without those the turn on record had taken: it is being given up. One sent again
 * since the thread gave it up is new, and stays, and so do those `toRun`.
 */
function steersWithout(
  { steers, turn }: SessionRecord,
  taken: ReadonlyArray<string>,
  toRun: ReadonlyArray<string> = [],
): SessionRecord['steers'] {
  return withoutHeard(
    {
      steers,
      turn,
    },
    (id) => taken.includes(id) || turn?.takenSteers?.includes(id) === true,
    toRun,
  );
}

type StoredSteers = NonNullable<SessionRecord['steers']>;

/** What this harness knows of the order of the messages that it was sent. */
type SentHere = Pick<ThreadRecord, 'keptAs' | 'sentAfter' | 'began'>;

/**
 * `kept` with `steer` in its place (spec 23 § A message for a parked thread). A steer is kept as it
 * is sent. A message that was sent here before it, and is kept only now, goes ahead of it. One that
 * another harness kept has its place already, unless that is behind what was sent here after it: it
 * goes ahead of that then, together with what the other harness was sent before it.
 */
function withSteer(
  kept: StoredSteers,
  steer: StoredSteers[number],
  {
    sentAs = Number.POSITIVE_INFINITY,
    keptAs,
  }: {
    sentAs: number | undefined;
    keptAs: Map<string, number>;
  },
): StoredSteers {
  const at = kept.findIndex(({ id }) => id === steer.id);
  const isKeptHere = keptAs.has(steer.id);
  for (const id of keptAs.keys()) {
    if (!kept.some((other) => other.id === id)) {
      keptAs.delete(id);
    }
  }
  const { sentAfter = 0 } = steer;
  // One sent here later can have been sent to another harness before this one: it stays ahead then.
  const isLater = (other: StoredSteers[number]): boolean =>
    (keptAs.get(other.id) ?? 0) > sentAs && (other.sentAfter ?? sentAfter) >= sentAfter;
  const next = kept.findIndex(isLater);
  if (at !== -1 && (isKeptHere || next === -1 || next > at)) {
    return kept.with(at, withFirstSending(steer, kept[at]));
  }
  if (sentAs !== Number.POSITIVE_INFINITY) {
    keptAs.set(steer.id, sentAs);
  }
  if (at === -1) {
    return kept.toSpliced(next === -1 ? kept.length : next, 0, steer);
  }
  const moved = withFirstSending(steer, kept[at]);
  const between = kept.slice(next, at);
  const isAhead = (other: StoredSteers[number]): boolean =>
    !isLater(other) && (other.sentAfter ?? sentAfter) <= sentAfter;
  return [
    ...kept.slice(0, next),
    ...between.filter(isAhead),
    moved,
    ...between.filter((other) => !isAhead(other)),
    ...kept.slice(at + 1),
  ];
}

/** `kept` with each of `messages` that is there where its sending to this harness puts it. */
function withPlacesOf(
  kept: StoredSteers,
  messages: ReadonlyArray<QueuedMessage>,
  { keptAs, sentAfter }: SentHere,
): StoredSteers {
  // Nothing is stored here: the next write has to find what this harness did keep.
  const placedAs = new Map(keptAs);
  let placed = kept;
  for (const { id, sentAs } of messages) {
    const steer = placed.find((other) => other.id === id);
    if (steer && sentAs !== undefined) {
      placed = withSteer(
        placed,
        {
          ...steer,
          sentAfter: sentAfter.get(id),
        },
        {
          sentAs,
          keptAs: placedAs,
        },
      );
    }
  }
  return placed;
}

/** `steer` as it was sent first, here or to the harness that has `kept` it. */
function withFirstSending(
  steer: StoredSteers[number],
  kept: StoredSteers[number] | undefined,
): StoredSteers[number] {
  const sendings = [
    steer.sentAfter,
    kept?.sentAfter,
  ].filter((count) => count !== undefined);
  return sendings.length === 0
    ? steer
    : {
        ...steer,
        sentAfter: Math.min(...sendings),
      };
}

/**
 * `record` with `messages` kept, but for those a turn has or had: one delivered again to a
 * host that was waiting for the thread can have been taken meanwhile. One with nothing in
 * it, as a wake sends to resume a turn, is not kept: it would run as a turn of its own.
 */
function withQueued(
  record: SessionRecord,
  messages: readonly QueuedMessage[],
  { keptAs, sentAfter, began: beganHere }: SentHere,
): SessionRecord {
  if (messages.length === 0) {
    return record;
  }
  let kept = record.steers ?? [];
  const taken = new Set([
    ...(record.done ?? []).flatMap(messagesOf),
  ]);
  const { turn } = record;
  // Not a steer that the turn took: storage may not have it yet, and the turn goes on with it.
  const began = {
    messageIds: turn?.messageIds ?? [],
    sentAgain: turn?.sentAgain,
  };
  const isHere = turn !== undefined && turn.executionId === beganHere;
  // What was sent to a turn goes with it when it is given up. This comes too late for that.
  // A copy of a steer that is kept from before that changes nothing.
  const isLate = ({ id }: QueuedMessage): boolean => {
    const before = kept.find((other) => other.id === id);
    const isKeptSteer = before !== undefined && before.deliveryMode !== 'next-turn';
    return turn?.sentAgain !== undefined && (!isKeptSteer || turn.sentAgain.includes(id));
  };
  for (const message of messages) {
    if (
      message.deliveryMode === 'interrupt' ||
      taken.has(message.id) ||
      isOfTurn(began, message.id) ||
      isDropped(record, message.id) ||
      isEmptyMessage(message.input)
    ) {
      continue;
    }
    const steer = {
      id: message.id,
      input: message.input,
      deliveryMode: isSteer(message) && isLate(message) ? 'next-turn' : message.deliveryMode,
      enqueuedAt: message.enqueuedAt,
      ...(message.missed && {
        missed: message.missed,
      }),
      // The turn that runs here has it in its queue. Else another host's can have.
      inTurn: isHere ? turn?.executionId : kept.find(({ id }) => id === message.id)?.inTurn,
      sentAfter: message.sentAs === undefined ? undefined : sentAfter.get(message.id),
      resourceId: message.options.resourceId,
    };
    kept = withSteer(kept, steer, {
      sentAs: message.sentAs,
      keptAs,
    });
  }
  // One that is kept already does not count again.
  const added = kept.length - (record.steers?.length ?? 0);
  return {
    ...record,
    ...(added > 0 && {
      keptCount: (record.keptCount ?? 0) + added,
    }),
    steers: kept,
  };
}

const idsOf = (messages: ReadonlyArray<QueuedMessage>): string[] => messages.map(({ id }) => id);

/** Stands for a message whose input the record has. */
const blank = (id: string): QueuedMessage => ({
  id,
  input: [],
  deliveryMode: 'next-turn',
  options: {},
  enqueuedAt: Date.now(),
});

/**
 * True when `delivered` is the turn's own messages coming round again. Some of them
 * is enough: a queue redelivers one at a time, and a wake hands them back together.
 */
export function isSameDelivery(
  turn: ReadonlyArray<string>,
  delivered: ReadonlyArray<string>,
): boolean {
  return delivered.length > 0 && delivered.every((id) => turn.includes(id));
}

function isSameList(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function addUsage(total: SessionUsage, spent: TurnUsage): SessionUsage {
  const cost = (total.cost ?? 0) + spent.cost;
  const billedCost = (total.billedCost ?? 0) + spent.billedCost;
  const cachedTokens =
    spent.cachedTokens === undefined
      ? total.cachedTokens
      : (total.cachedTokens ?? 0) + spent.cachedTokens;
  const reasoningTokens =
    spent.reasoningTokens === undefined
      ? total.reasoningTokens
      : (total.reasoningTokens ?? 0) + spent.reasoningTokens;
  return {
    inputTokens: total.inputTokens + spent.inputTokens,
    outputTokens: total.outputTokens + spent.outputTokens,
    ...(cachedTokens !== undefined
      ? {
          cachedTokens,
        }
      : {}),
    ...(reasoningTokens !== undefined
      ? {
          reasoningTokens,
        }
      : {}),
    ...(cost > 0
      ? {
          cost,
        }
      : {}),
    ...(billedCost > 0
      ? {
          billedCost,
        }
      : {}),
  };
}

//#endregion

//#region Executions

/** `executions` with `executionId` added at the end, unless it is already there. */
function withExecution(executions: string[] | undefined, executionId: string): string[] {
  const known = executions ?? [];
  return known.includes(executionId)
    ? known
    : [
        ...known,
        executionId,
      ];
}

/**
 * @internal
 * Every execution a stored record names, oldest first, without repeats: those it
 * began, then remembered finished turns from records written before `executions`
 * was kept, then the turn in flight.
 */
export function executionsOf(record: SessionRecord | undefined): string[] {
  const ids = new Set(record?.executions);
  for (const turn of record?.done ?? []) {
    if (turn.executionId !== undefined) {
      ids.add(turn.executionId);
    }
  }
  if (record?.turn) {
    ids.delete(record.turn.executionId);
    ids.add(record.turn.executionId);
  }
  return [
    ...ids,
  ];
}

//#endregion
