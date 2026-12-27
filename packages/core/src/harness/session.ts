import {
  frameworkCast,
  isNoeticError,
  NoeticConfigError,
  NoeticErrorImpl,
} from '@noetic-tools/types';
import { ZodError } from 'zod';
import { turnEndingIn } from '../interpreter/turn-ending';
import { emitFrameworkEvent } from '../runtime/broadcaster-utils';
import { PARK_REASON } from '../runtime/durable/parking';
import type { HeldCalls } from '../runtime/held-calls';
import {
  callsBehind,
  mayWriteHolds,
  noteMissedAnswers,
  sleep,
  takeUpAnswers,
} from '../runtime/held-calls';
import type { Outcome, TurnUsage } from '../runtime/session-runner';
import { afterOutcome, isOfTurn, SessionRunner, WAITING } from '../runtime/session-runner';
import {
  appliedSteersOf,
  bindSessionQueue,
  hasTakenSteer,
  noteSteer,
  steerInConversation,
  steerItems,
} from '../runtime/steer-inbox';
import type { ConnectionGate } from './connection-gate';
import type {
  CassetteManager,
  CassetteTurnSession,
  InterruptAim,
  QueuedMessage,
  SentAim,
  TurnLeaseOptions,
} from './deps/runtime';
import {
  asMissed,
  ContextImpl,
  heldElsewhereUntil,
  INTERRUPT_REASON,
  isBeforeBegin,
  isBlank,
  isInterrupt,
  isSteer,
  isStorageFailure,
  itemsOf,
  ledgerWriteFailed,
  orderDelivery,
  rootIdOf,
  storedCancellation,
  TurnLease,
  takenSteersOf,
  UNKNOWN_AIM,
} from './deps/runtime';
import type {
  Context,
  ContextData,
  ContextLayer,
  ExecuteOptions,
  FlowRebuildFailure,
  HarnessResponse,
  Item,
  ItemSchemaRegistry,
  KeptSteers,
  Step,
  Tool,
  TurnCut,
} from './deps/types';
import { savedItemIds } from './model-rounds';
import type { ParkWatchers } from './park-watchers';
import type { StoredFlows, TurnFlow } from './stored-flows';
import { isRebuildFailure } from './stored-flows';
import type {
  GivenUpMark,
  KeptSteer,
  OpeningInput,
  StoredTurnRecord,
  ThreadRecord,
  WaitedFor,
} from './thread-record';
import {
  endedWith,
  givenUp,
  isCopy,
  isDropped,
  isOverFor,
  isResting,
  isSameDelivery,
  isStale,
  isToBeSentAgain,
  isWithFailed,
  messagesOf,
  outcomeOf,
  toldBehind,
  turnChanged,
} from './thread-record';
import type { TurnCuts } from './turn-cuts';

//#region Session types and queue

/** A delivery that is to open a turn. */
export interface Opening {
  /** The messages it is to open one with, or did. */
  readonly ids: ReadonlyArray<string>;
  /** What was sent here again as the delivery waited to resume the turn that has it. */
  readonly joined: Set<QueuedMessage>;
  readonly isOpened: boolean;
}

export interface Session {
  /** The delivery in progress on this thread, which the next one waits behind. */
  delivering?: Promise<void>;
  readonly runner: SessionRunner;
  /** The thread's history between turns. Used only when durability is off. */
  accumulatedItems: Item[];
  namespaceItems?: Record<string, Item[]>;
  responseItems?: Item[];
  /** The thread's stored session, when durability is on — then the only record. */
  readonly record?: ThreadRecord;
  /** The lease the turn in flight runs under, when storage can compare-and-set. */
  lease?: TurnLease;
  /** Deliveries handed to the session that have not reached its queue yet. */
  readonly arriving: Set<QueuedMessage>;
  /** The ids of the messages sent here since nothing was in hand, by their `sentAs`. */
  readonly sent: Map<number, string>;
  /** What each `interrupt` sent here since nothing was in hand is to stop, by its id, once that is known. */
  readonly aims: Map<string, InterruptAim>;
  /** The same, from when each of them is sent: a copy is for what the first one is for. */
  readonly stops: Map<string, Promise<SentAim>>;
  /** The `sentAs` of the last `interrupt` that stopped a turn here, ahead of what was still arriving. */
  interruptedAt?: number;
  /**
   * The `execute()` options of the turn in flight, to resume it with if it parks: never those of
   * a decision about it. Unset when only its host can tell.
   */
  turnOptions?: ExecuteOptions;
  /** Accepted decisions, the last one last. Those that no longer count are dropped (`decisionsOn`). */
  decisions: ReadonlyArray<TurnDecision>;
  /** The last lease term that this harness had, or knew the thread's record to have. */
  term?: number;
  /** The execution that `turnOptions` are of. */
  turnExecutionId?: string;
  /** What the record held each time that a delivery found it changed as its turn was to begin. */
  looks?: ReadonlyArray<string>;
  /** The turn on record that a decision had go on, as the delivery that opens looked at it. */
  decidedId?: string;
  /**
   * The turns that an abort stopped here and that can still be on record, by the signal of their
   * run. They are forgotten once a turn begins or goes on, here or on another harness.
   */
  readonly givenUp: Map<AbortSignal, GivenUpTurn>;
  /** Stops putting on the record what the run in flight takes up (`HeldCalls.recorders`). */
  stopRecording?: () => void;
  /** The flow the turn in flight runs: the harness's, or the stored one it began under. */
  turnFlow?: TurnFlow;
  /** The message ids of the turn in flight: what its cuts are counted by. */
  turnMessageIds?: ReadonlyArray<string>;
  /**
   * The steers sent here that the record can still hold, by message id. Whoever sent one is there,
   * so `keptSteers: 'drop'` spares it, also when its turn is run from the top and has not heard it.
   */
  readonly steersSentHere: Set<string>;
  /**
   * Messages of the start that an `interrupt` ends here, sent again after that `interrupt`. They go
   * with that start, in its place, unless an `abort()` gives it up: then they are to run (spec 23a
   * § New or a copy).
   */
  againSinceInterrupt: readonly QueuedMessage[];
  /** Those that were owed as `abort()` was called here last, and did not come here since. */
  owedAtAbort: Set<string>;
  /** The delivery that opens a turn here, or opened the last one. Unset once none came of it. */
  opening?: Opening;
  /** What turns here spent that the stored totals do not have yet. */
  readonly owedUsage: TurnUsage[];
}

/** What an `abort()` stopped: the delivery that started its turn, or was bringing it back. */
export interface GivenUpTurn
  extends Pick<NonNullable<SessionRunner['delivery']>, 'ids' | 'isInterrupted'> {
  /** The execution of the turn, once known. */
  resumeId?: string;
  /** What `SessionRunner.sent` was as `abort()` was called. */
  readonly sent: number;
  /** What the record says of that. */
  readonly mark: Promise<GivenUpMark | undefined>;
  /** The record says that the turn was aborted, so that it is over whatever storage does next. */
  isStored?: boolean;
  /** The abort is over. The turn is still here, so it could not be ended, and `abort()` threw. */
  isOver?: true;
}

/** Keep `message` in storage for after the thread's waiting turn, with its options. Resolves false when it is not kept. */
export async function keepForLater({
  session,
  record,
  message,
  behind,
}: {
  session: Session;
  record: ThreadRecord;
  message: QueuedMessage;
  /** The turn it waits for, which must still be there. */
  behind: WaitedFor;
}): Promise<boolean> {
  const kept = await record.keepQueued(message, behind);
  if (kept) {
    session.runner.owed.set(message.id, message.options);
  }
  return kept;
}

/**
 * Keep queued messages behind the cut turn. An interrupt still starts a replacement. When storage
 * refuses one, or the turn is not to go on, it and those behind it stay queued. The runner opens a
 * turn with them next: that sets them aside behind the cut one, replaces it, or tells whoever waits
 * that storage failed.
 */
async function keepQueuedMessages(
  session: Session,
  record: ThreadRecord,
  executionId: string,
): Promise<void> {
  const { queue } = session.runner;
  const staying = session.runner.staysQueued(session.turnMessageIds ?? []);
  // Each stays in the queue until storage has it: what comes meanwhile goes by what waits here.
  for (const waiting of queue.peekAll().filter((message) => !staying.has(message))) {
    const isKept = await keepForLater({
      session,
      record,
      message: waiting,
      behind: {
        executionId,
      },
    }).catch(() => false);
    if (!isKept) {
      return;
    }
    queue.take((message) => message === waiting);
  }
}

/** Whether an `abort()` here gave up the turn that is ending. */
function isAborted({ givenUp, runner }: Session): boolean {
  return runner.signal !== undefined && givenUp.has(runner.signal);
}

/** Whether the record is known to say so. */
function isAbortStored({ givenUp, runner }: Session): boolean {
  return runner.signal !== undefined && givenUp.get(runner.signal)?.isStored === true;
}

/** The steers that the turn on `ctx` took and that storage never had: a run from the top does not find them. */
async function unstoredSteersOf(ctx: Context): Promise<QueuedMessage[]> {
  const applied = appliedSteersOf(ctx);
  const stored = await Promise.all(applied.map((message) => message.stored));
  return applied.filter((_, at) => !stored[at]);
}

/** Queue again the unstored steers of the cut turn on `ctx`: no other run of it finds them. */
async function requeueUnstoredSteers({ runner }: Session, ctx: Context): Promise<void> {
  const unstored = await unstoredSteersOf(ctx);
  if (ctx instanceof ContextImpl) {
    for (const { id } of unstored) {
      // It has an answer of its own to come: that of the cut turn is not for it.
      ctx.ledger?.forgetSteer(id);
    }
  }
  runner.queue.requeue(unstored);
}

/** Where a turn's tools come from, besides the harness's own. */
export interface TurnTools {
  /** The flow the turn runs: its steps' tools are offered. */
  readonly graph: Step | undefined;
  /** The turn's own (`ExecuteOptions.tools`). */
  readonly turn: ReadonlyArray<Tool>;
  /** Those of the connections the turn attached. */
  readonly connections: ReadonlyArray<Tool>;
}

interface SessionHost {
  agentName: string;
  graph: Step<ContextData, string, string> | undefined;
  flows: StoredFlows;
  connections: ConnectionGate;
  createContext(opts: {
    threadId: string;
    items: Item[];
    resourceId?: string;
    state?: unknown;
    contextLayers?: ExecuteOptions['contextLayers'];
    extraContextLayers?: ExecuteOptions['extraContextLayers'];
    _connectionViews: ReturnType<ConnectionGate['turnViews']>['layers'];
    _broadcaster: SessionRunner['broadcaster'];
    _cassetteTurn?: CassetteTurnSession;
    _cassetteTainted?: boolean;
  }): Context;
  cassette?: CassetteManager;
  turnSchemas(
    graph: Step | undefined,
    layers: readonly ContextLayer[] | undefined,
    extra: readonly ContextLayer[],
  ): ItemSchemaRegistry;
  start(): Promise<void>;
  run(graph: Step<ContextData, string, string>, ctx: Context): Promise<string>;
  setTurnTools(ctx: Context, tools: TurnTools): void;
  leaseOptions: TurnLeaseOptions | undefined;
  parkGraceMs: number | undefined;
  parkWatchers: ParkWatchers | undefined;
  cuts: TurnCuts | undefined;
  cutOfContext: WeakMap<Context, TurnCut>;
  holds: HeldCalls;
  announceWakeTime(): Promise<void>;
  announceWakeTimeQuietly(): Promise<void>;
  disposeNamespaces(ctx: Context): Promise<void>;
  wakeIfAnswered(threadId: string, executionId: string): Promise<void>;
  /** Wake the thread's turn for messages it is kept waiting by. */
  wakeFor(threadId: string, messages: ReadonlyArray<TurnCause>): Promise<unknown>;
  /** Has `waitForIdle()` wait for `work`, whose failure is nobody's to handle. */
  inBackground(work: Promise<unknown>): void;
  /** What the host's `turnOptions` gives for a stored turn. */
  storedTurnOptions(threadId: string, turn: StoredTurnRecord): Promise<ExecuteOptions>;
  now(): number;
  /** Whether `close()` has begun. */
  isClosing(): boolean;
  /** What was sent to the session can end on another harness from now on. */
  followElsewhere(session: Session): void;
}

//#endregion

//#region Session wiring

export function createSession(
  host: SessionHost,
  threadId: string,
  record: ThreadRecord | undefined,
): Session {
  const guarded = host.leaseOptions?.storage.swapGuarded ? host.leaseOptions : undefined;
  const session: Session = {
    accumulatedItems: [],
    arriving: new Set(),
    decisions: [],
    givenUp: new Map(),
    steersSentHere: new Set(),
    againSinceInterrupt: [],
    owedAtAbort: new Set(),
    sent: new Map(),
    aims: new Map(),
    stops: new Map(),
    owedUsage: [],
    record,
    runner: new SessionRunner({
      threadId,
      agentName: host.agentName,
      isRecorded: record !== undefined,
      onWaiting: () => host.followElsewhere(session),
      saveAbort: guarded
        ? () => {
            const ctx = session.runner.context;
            return ctx instanceof ContextImpl ? ctx.ledger?.cancelSpawn() : cancelOpening(session);
          }
        : undefined,
      leaveCopies: (messages, hasTold) => leaveCopies(session, messages, hasTold),
      parkEnd: guarded
        ? (ctx) =>
            endPark({
              host,
              session,
              ctx,
              lease: guarded,
            })
        : undefined,
      createContext: async (delivered, opts) => {
        startOpening(session, delivered);
        try {
          const opened = await openTurn({
            host,
            session,
            delivered,
            cassetteTaint: opts?.cassetteTaint,
          });
          session.looks = undefined;
          const joined = [
            ...(session.opening?.joined ?? []),
          ].map(({ id }) => id);
          await endOpening(session, opened?.messages);
          // Whoever waits is told nothing while storage cannot say.
          if (!opened) {
            return tellOwed(session, delivered).catch(() => waitFor(session, delivered));
          }
          // Those that came here to resume the turn are named first, as whoever sent them shows it.
          return {
            ...opened,
            messages: opened.messages.toSorted(
              (a, b) => Number(joined.includes(b.id)) - Number(joined.includes(a.id)),
            ),
          };
        } catch (error: unknown) {
          // The lease is free again: an abort that came until now counts.
          if (isStale(error) && (await opensAgain(session, delivered))) {
            return undefined;
          }
          session.looks = undefined;
          rejoinInterrupt(session);
          if (isLeaseLost(error) && (await isLeftElsewhere(session, delivered))) {
            await host.announceWakeTimeQuietly();
            return WAITING;
          }
          return afterStorageFailed(host, session, {
            delivered,
            error,
          });
        }
      },
      cassette: host.cassette
        ? {
            strict: host.cassette.strict,
            peekRecordedMessageCount: (firstMessageId) =>
              host.cassette!.peekRecordedMessageCount(threadId, firstMessageId),
            onShortfallError: (err) => {
              host.cassette!.closeTurn(threadId, 'failed', err);
            },
          }
        : undefined,
      runTurn: async (ctx, _turn, signal) => {
        let isCancelled = false;
        try {
          return await runTurn({
            host,
            session,
            ctx,
            signal,
          });
        } catch (error) {
          isCancelled = isNoeticError(error) && error.noeticError.kind === 'cancelled';
          throw error;
        } finally {
          // When this fails, the mark of the cancellation stands, and whoever opens the thread next
          // clears the turn.
          await afterOutcome(() =>
            isCancelled ? closeCancelledTurn(host, session, ctx) : undefined,
          );
          await afterOutcome(() => host.disposeNamespaces(ctx));
          if (ctx instanceof ContextImpl) {
            // Without a lease nothing else keeps late work of this run off the record of the next.
            ctx.ledger?.retire();
          }
          await afterOutcome(() => releaseLease(host, session));
          // An answer that landed while this harness still held the lease could not
          // wake the turn. Now that it is free, do that.
          if (parkedUntil(ctx) !== undefined) {
            // Should this fail, the answer is stored, and the next `wake()` finds it.
            host.inBackground(host.wakeIfAnswered(threadId, ctx.id));
          }
        }
      },
      cutOf: (ctx) => host.cutOfContext.get(ctx),
      droppedSteers: () => record?.droppedSteers ?? [],
      heldCalls: (ctx) => host.holds.unanswered(rootIdOf(ctx)),
      // Stored totals are the session's usage; the runner only mirrors them.
      onTurnUsage: record ? (spent) => addSpent(record, spent, session) : undefined,
    }),
  };

  return session;
}

/** Add what was spent to the thread's stored totals. What storage does not take is added with the next. */
export async function addSpent(
  record: ThreadRecord,
  spent: TurnUsage,
  session?: Session,
): Promise<void> {
  // Taken by this call alone: another bill can come while storage is asked.
  const owed = [
    ...(session?.owedUsage.splice(0) ?? []),
    spent,
  ];
  const usage = await afterOutcome(() => record.addUsage(owed));
  if (usage) {
    session?.runner.seedUsage(usage);
    return;
  }
  session?.owedUsage.unshift(...owed);
}

/** Read the exact turn before reporting a park that another runner could have woken or cancelled. */
async function endPark({
  host,
  session,
  ctx,
  lease,
}: {
  host: SessionHost;
  session: Session;
  ctx: Context;
  lease: TurnLeaseOptions;
}): Promise<Outcome> {
  const { record, turnMessageIds = [] } = session;
  const { threadId } = ctx;
  const cancelled = await storedCancellation(lease, threadId, ctx.id);
  const stored = await record?.stored();
  const outcomes = turnMessageIds.map((id) => outcomeOf(stored, id));
  // One that was sent again since is not of this turn any more. While others are, they wait with it:
  // an `interrupt` that has the one can still bring the turn back whole.
  const saved = outcomes.includes(WAITING) ? WAITING : (outcomes[0] ?? WAITING);
  if (!cancelled || (saved !== WAITING && !(saved instanceof Error))) {
    return saved;
  }
  await record?.drop(ctx.id);
  host.parkWatchers?.stop(threadId, ctx.id);
  await wakeKept(session, {
    ending: ctx,
  });
  await host.announceWakeTimeQuietly();
  return givenUp();
}

/** Take the writer lease before claiming saved inputs or restoring the exact wake. */
async function openTurn({
  host,
  session,
  delivered,
  cassetteTaint,
}: {
  host: SessionHost;
  session: Session;
  delivered: readonly QueuedMessage[];
  cassetteTaint?: boolean;
}) {
  const { record, runner } = session;
  const { threadId } = runner;
  const above = host.leaseOptions && (await record?.term());
  noteTerm(session, above);
  const lease =
    record && host.leaseOptions
      ? await TurnLease.take(host.leaseOptions, threadId, {
          signal: runner.signal,
          above,
        })
      : undefined;
  // Opening can take longer than the lease lasts: a restarted turn is cleared first.
  lease?.keep();
  record?.hold(lease);
  session.lease = lease;
  let opened = false;
  let stored: StoredTurnRecord | undefined;
  let watchAgain: (() => void) | undefined;
  try {
    if (!(await isStillKept(record, delivered))) {
      return undefined;
    }
    const resumeId = delivered[0]?.resumeId;
    const unanswered =
      record && resumeId === undefined
        ? await freshDelivery({
            session,
            record,
            messages: delivered,
            agentName: host.agentName,
          })
        : delivered;
    const fresh = await withoutOthersSteers(session, unanswered);
    if (fresh.length === 0 || (await isTurnGone(record, fresh))) {
      if (resumeId !== undefined) {
        waitOnRecord(session, delivered, resumeId);
      }
      return undefined;
    }
    if (resumeId !== undefined) {
      stored = await pinnedTurn(session, resumeId);
      if (!stored) {
        // Another host went on with it: whoever waits here is told what the record says of it.
        waitOnRecord(session, delivered, resumeId);
        return undefined;
      }
    }
    const starting =
      record && !fresh[0]?.kept
        ? await setAside({
            host,
            session,
            record,
            messages: fresh,
          })
        : fresh;
    if (starting.length === 0) {
      return undefined;
    }
    await keepCutTurn({
      host,
      record,
      messages: starting,
    });
    const { messages: own, taken, later, startedBy } = await turnInput(session, starting);
    const { messages, items, steers, carriedCalls }: OpeningInput = record
      ? await record.inputOf(own)
      : {
          messages: own,
          items: toldBehind(itemsOf(own), {
            items: session.accumulatedItems,
            namespaceItems: session.namespaceItems,
          }),
          steers: [],
        };
    // The turn is starting or resuming here: nothing needs to watch over it.
    watchAgain = host.parkWatchers?.pause(threadId);
    const ctx = await buildTurnContext({
      host,
      session,
      items,
      carriedCalls,
      messages,
      taken,
      later,
      startedBy,
      lease,
      stored,
      heard: steers,
      cassetteTaint,
    });
    opened = true;
    return {
      ctx,
      items,
      messages,
    };
  } catch (error) {
    await rejectInvalidInvocation({
      host,
      record,
      turn: stored,
      error,
    });
    throw error;
  } finally {
    if (!opened) {
      await releaseLease(host, session);
      watchAgain?.();
    }
  }
}

/**
 * Tell whoever waits here what has become of each message that this harness owes an answer for, by the
 * record. One that waits in the queue here is not looked at: it has a turn of its own to come.
 * Resolves `WAITING` when the thread is still to answer one of them, or of `delivered`, for which
 * no turn began here.
 */
export async function tellOwed(
  session: Session,
  delivered: readonly QueuedMessage[] = [],
): Promise<typeof WAITING | undefined> {
  const { record, runner } = session;
  if (!record) {
    return undefined;
  }
  const { owed } = runner;
  runner.oweGone((id) => isStillHere(session, delivered, id));
  const ids = [
    ...owed.keys(),
  ];
  if (ids.length + delivered.length === 0) {
    return undefined;
  }
  const stored = await record.stored();
  const told = new Map<string, HarnessResponse | Error>();
  // What another host kept, and nobody here sent, keeps nobody here waiting.
  let isWaiting = delivered.some(
    ({ id, resumeId }) =>
      (owed.has(id) || resumeId !== undefined) && outcomeOf(stored, id) === WAITING,
  );
  // A turn that is on record here has its messages, though another host may have one run again after it.
  // Nor is one looked up that was sent here since, and is to open a turn: its delivery tells of it.
  const isInTurn = (id: string): boolean =>
    runner.isRunning(id) &&
    (runner.delivery?.executionId !== undefined || !isStillOnRecord(runner.delivery)) &&
    !delivered.some((message) => message.id === id);
  // Another look can have told of some meanwhile.
  const isToTell = (id: string): boolean =>
    owed.has(id) && !isQueuedHere(session, id) && !isInTurn(id);
  for (const id of ids.filter(isToTell)) {
    // The turn that failed here can still go on elsewhere, and answer the steers that it had taken.
    // Whoever waits has its error, or what came here since.
    if (
      runner.lastOutcome !== undefined &&
      record.hasFailedHere(stored) &&
      isWithFailed(stored, id)
    ) {
      continue;
    }
    const outcome = outcomeOf(stored, id);
    if (outcome === WAITING) {
      isWaiting = true;
      continue;
    }
    told.set(id, outcome instanceof Error ? outcome : record.replayed(stored, outcome.text));
  }
  runner.tell(told, isWaiting);
  // The turn that failed with these can still run again: an answer that it gives them then is told too.
  runner.oweOutcome(
    [
      ...told.keys(),
    ].filter((id) => isWithFailed(stored, id)),
  );
  return isWaiting ? waitFor(session, delivered, stored?.turn) : undefined;
}

/**
 * A message comes here with an `id` that was sent before. When an `abort()` here gave up what was sent
 * then (`resent`), whoever sent that is told now, as the id stands for the new one from here on. After
 * an `interrupt` the new one answers for both.
 */
export function tellGivenUp(
  { owedAtAbort, runner }: Session,
  id: string,
  resent: Awaited<QueuedMessage['resent']>,
): void {
  const isAborted = owedAtAbort.delete(id) && resent !== undefined;
  if (!isAborted || !runner.owed.has(id) || hasBegun(runner, id)) {
    return;
  }
  runner.letGo(
    [
      id,
    ],
    'The message was given up before it was answered.',
  );
}

/** Whether the message is in a turn that has begun here: that tells what becomes of it. */
function hasBegun(runner: SessionRunner, id: string): boolean {
  return (
    runner.isRunning(id) &&
    (runner.context !== undefined || runner.delivery?.executionId !== undefined)
  );
}

/** Whether a message sent here is queued, or in a delivery or a turn, but for `delivered`, which is over. */
function isStillHere(session: Session, delivered: readonly QueuedMessage[], id: string): boolean {
  const { opening, runner } = session;
  const isDelivered = delivered.some((message) => message.id === id);
  return (
    isQueuedHere(session, id) ||
    hasTaken(runner, id) ||
    (runner.isRunning(id) && !isDelivered) ||
    [
      ...(opening?.joined ?? []),
    ].some((message) => message.id === id)
  );
}

/** `tellOwed` once a turn was ended here. No other look may be to come, so one failed read is made up for. */
export async function tellEnded(session: Session): Promise<void> {
  await tellOwed(session)
    .catch(() => tellOwed(session))
    .catch(() => undefined);
}

/** The thread is still to answer one of the messages, once `turn` is over if that is known. */
function waitFor(
  { runner }: Session,
  delivered: readonly QueuedMessage[],
  turn?: StoredTurnRecord,
): typeof WAITING {
  // A wake of what others sent changes nothing for whoever waits here.
  if (delivered.some(({ id }) => runner.owed.has(id))) {
    runner.waitBehind(turn?.executionId);
  }
  return WAITING;
}

/** How often a delivery looks at a record that keeps changing as its turn is to begin. */
const MAX_LOOKS = 20;

/**
 * Queue the messages sent here again when the record changed as their turn opened. Not when it is as
 * it was the last time, or after `MAX_LOOKS`: looking again would then never end, and whoever sent
 * them is told.
 */
async function opensAgain(session: Session, delivered: readonly QueuedMessage[]): Promise<boolean> {
  const { runner, record, looks = [] } = session;
  if (delivered[0]?.kept || runner.signal?.aborted) {
    return false;
  }
  const look = await record?.snapshot().catch(() => undefined);
  if (look === undefined || look === looks.at(-1) || looks.length >= MAX_LOOKS) {
    return false;
  }
  session.looks = [
    ...looks,
    look,
  ];
  runner.queue.requeue(delivered);
  return true;
}

/**
 * A turn that `close()` cut off is for another host to go on with, so a message queued
 * behind it does not abandon it as it would on a harness that stays: it is refused, and can
 * be delivered again. An `interrupt` was sent to replace the turn, and still does.
 */
async function keepCutTurn({
  host,
  record,
  messages,
}: {
  host: SessionHost;
  record: ThreadRecord | undefined;
  messages: readonly QueuedMessage[];
}): Promise<void> {
  if (!host.isClosing() || messages.some(({ deliveryMode }) => deliveryMode === 'interrupt')) {
    return;
  }
  const turn = await record?.turn();
  if (
    turn &&
    !isSameDelivery(
      turn.messageIds,
      messages.map((message) => message.id),
    )
  ) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: 'The harness closed before the message had its turn.',
    });
  }
}

/** End an invocation whose setup can never succeed, so no wake tries it again. */
async function rejectInvalidInvocation({
  host,
  record,
  turn,
  error,
}: {
  host: SessionHost;
  record: ThreadRecord | undefined;
  turn: StoredTurnRecord | undefined;
  error: unknown;
}): Promise<void> {
  if (!turn?.invocationId || !invalidSetup(error)) {
    return;
  }
  if (
    await record?.rejectInvocation(turn.executionId, failureOf(error), () =>
      host.flows.ownsTurn(turn),
    )
  ) {
    await host.announceWakeTimeQuietly();
  }
}

/** What a receipt says of a failure: the error's kind or code, never its message. */
function failureOf(error: unknown): string | undefined {
  if (error instanceof NoeticConfigError) {
    return error.code;
  }
  return isNoeticError(error) ? error.noeticError.kind : undefined;
}

function invalidSetup(error: unknown): boolean {
  if (error instanceof NoeticConfigError) {
    return error.code !== 'CONTEXT_ENTRY_UNAVAILABLE' && error.code !== 'CONTEXT_REVISION_MISMATCH';
  }
  return (
    error instanceof ZodError ||
    (isNoeticError(error) && error.noeticError.kind === 'item_schema_mismatch')
  );
}

/** Whether a delivery of kept messages may begin. `begin` checks it as it writes: here it ends quietly. */
async function isStillKept(
  record: ThreadRecord | undefined,
  messages: readonly QueuedMessage[],
): Promise<boolean> {
  return !messages[0]?.kept || (await record?.keeps(messages.map(({ id }) => id))) === true;
}

/**
 * Who owns a message that the record holds, in its turn or kept for later (spec 23 § A
 * message for a parked thread): the record does, whoever has read it, until a delivery of
 * it has its turn on record under the lease (`SessionRunner.claim`). Before that another
 * host can still end that turn, or take the message.
 */
function isStillOnRecord(
  from: SessionRunner['delivery'] | Pick<QueuedMessage, 'resumeId' | 'kept'>,
): boolean {
  if (!from || ('executionId' in from && from.executionId !== undefined)) {
    return false;
  }
  return from.resumeId !== undefined || from.kept === true;
}

/** Whether the message waits in the queue of `runner`, as one of its own. */
export function isQueued(runner: SessionRunner, id: string): boolean {
  return runner.queue.peekAll().some((queued) => queued.id === id && !isStillOnRecord(queued));
}

/**
 * Whether `runner` owns the message: it is queued there, or in the turn it runs or is
 * starting, which is known before the turn's record is written and with no storage at all.
 */
export function hasMessage(runner: SessionRunner, id: string): boolean {
  return isQueued(runner, id) || (runner.isRunning(id) && !isStillOnRecord(runner.delivery));
}

/**
 * Whether the turn that runs here, or that the thread has on record, has the message. A delivery
 * that still waits to start one is no turn: an `interrupt` that ends the wait gives nothing up.
 */
async function isInTurn({ runner, record }: Session, id: string): Promise<boolean> {
  if (hasBegun(runner, id) || hasTaken(runner, id)) {
    return true;
  }
  const turn = await record?.turn();
  return turn?.messageIds.includes(id) === true || turn?.takenSteers?.includes(id) === true;
}

/**
 * Whether `message` was sent after the thread gave it up, as the record says (`resent`), or after
 * the turn that has it here was given up, or an `interrupt` that waits to give that up. It then
 * takes the place of the copies in the queue that were sent before that. The `interrupt` gives up
 * only what the turn that it stops has: another message that waits here keeps its place.
 */
export async function isNewHere(
  session: Session,
  message: QueuedMessage,
  resent: Awaited<QueuedMessage['resent']>,
): Promise<boolean> {
  const { runner } = session;
  const { id: ownId } = message;
  const before = runner.givenUpTo(message, resent);
  if (before === undefined) {
    return resent !== undefined || runner.isAfterEnding(message);
  }
  const isCopy = resent === undefined && !(await isInTurn(session, ownId));
  // Sent after an `interrupt`, it is not for the start that an `abort()` gives up meanwhile.
  if (isCopy && !runner.isAbortAsked()) {
    session.againSinceInterrupt = [
      ...session.againSinceInterrupt,
      message,
    ];
    return false;
  }
  runner.queue.take(
    ({ id, resumeId, sentAs = 0 }) => id === ownId && resumeId === undefined && sentAs < before,
  );
  return true;
}

/** Whether the turn that `runner` runs took the message as a steer: a copy of it goes with that turn. */
export function hasTaken({ context }: SessionRunner, id: string): boolean {
  return context !== undefined && hasTakenSteer(context, id);
}

/**
 * Whoever sent the message here is to be told, when the turn that `runner` runs took it or it is
 * queued there. Either can have it from the record.
 */
export function expectHeld(runner: SessionRunner, id: string): void {
  if (hasTaken(runner, id) || isQueued(runner, id)) {
    runner.expect(id);
  }
}

/**
 * Whether a steer that is no copy was sent for a turn that is over, or, when it `isResent` or was
 * sent since that turn was given up here, for one that had taken it before. It runs after that turn,
 * which would take it for a copy.
 */
export function isForNextTurn(
  { runner }: Session,
  message: QueuedMessage,
  isResent: boolean,
): boolean {
  const isNew = isResent || runner.isAfterEnding(message);
  return (
    runner.isRunning(message.id) ||
    (isNew && runner.context !== undefined && hasTakenSteer(runner.context, message.id))
  );
}

/** Whether the thread has `message` already as an `interrupt` that missed the turn it was to stop. */
export async function hasMissed(message: QueuedMessage): Promise<boolean> {
  const aim = isInterrupt(message) ? await message.stops : UNKNOWN_AIM;
  return aim !== UNKNOWN_AIM && aim.isMissed === true;
}

/** Whether the thread had no turn on record as the `interrupt` that `stops` this was sent. */
async function hadNoTurn(stops: Promise<SentAim>): Promise<boolean> {
  const aim = await stops;
  return aim !== UNKNOWN_AIM && aim.executionId === undefined;
}

/** Whether `runner` has the message as the interrupt it was: come again, that stops nothing. */
export function hasInterrupt(runner: SessionRunner, id: string): boolean {
  return (
    runner.isRunning(id) ||
    runner.queue
      .peekAll()
      .some((queued) => queued.id === id && (isInterrupt(queued) || queued.missed))
  );
}

/**
 * Whether what this runner has of the message runs nothing any more, though no turn answered it
 * (spec 23a § New or a copy). Either its turn, which the runner has yet to finish with, ended
 * without an answer: it failed, or another host aborted, replaced or dropped it. Or the runner
 * only waits to run a copy of what the record kept, and another host's turn took that
 * (`withoutOthersSteers`).
 */
export async function hasLostTurn(session: Session, id: string): Promise<boolean> {
  const { runner, record } = session;
  const { delivery } = runner;
  const waiting = waitingCopies(runner, id);
  if (!record || (waiting.length === 0 && delivery?.executionId === undefined)) {
    return false;
  }
  if (!(await Promise.all(waiting.map(({ stored }) => stored))).every(Boolean)) {
    return false;
  }
  const { turn, steers } = (await record.stored()) ?? {};
  const hasAnswer = (await record.answerFor(id)) !== undefined;
  // The runner went on meanwhile, so what was read is not about what it has now: the turn on
  // record can be the very one it was starting with the message.
  const now = waitingCopies(runner, id);
  if (
    runner.delivery !== delivery ||
    now.length !== waiting.length ||
    now.some((message) => !waiting.includes(message))
  ) {
    return !hasMessage(runner, id) || hasLostTurn(session, id);
  }
  if (waiting.length === 0 && turn?.messageIds.includes(id)) {
    return turn.stopped !== undefined;
  }
  const isOnRecord =
    turn?.takenSteers?.includes(id) || steers?.some((steer) => steer.id === id) === true;
  return !isOnRecord && !hasAnswer;
}

/** The copies of the message that `runner` has yet to start a turn with. */
function waitingCopies({ queue, delivery }: SessionRunner, id: string): QueuedMessage[] {
  const queued = queue.peekAll().filter((message) => message.id === id);
  return queued.length > 0 ? queued : (delivery?.stored ?? []).filter((m) => m.id === id);
}

/**
 * Whether the delivery that `runner` is starting resumes `turn`, as recorded, with all its
 * messages. Kept ones resume none, nor do copies of them: they start a turn, or nothing.
 */
export function isResuming(runner: SessionRunner, turn: StoredTurnRecord): boolean {
  const { delivery } = runner;
  if (!delivery || delivery.kept) {
    return false;
  }
  const copies = new Set(delivery.stored?.map(({ id }) => id));
  return (
    isSameDelivery(turn.messageIds, delivery.ids) && delivery.ids.some((id) => !copies.has(id))
  );
}

/**
 * The turn that a wake chose. Undefined when it is over by now, or got stuck on another harness:
 * what it does next is the host's to say then.
 */
async function pinnedTurn(
  session: Session,
  resumeId: string,
): Promise<StoredTurnRecord | undefined> {
  const stored = await session.record?.turn();
  if (stored?.executionId !== resumeId || stored.stuck) {
    return undefined;
  }
  session.lease?.bind(stored.executionId);
  session.runner.savePendingAbort();
  return stored;
}

/** No turn began here for `delivered`: whoever waits is told what the record says of them. */
function waitOnRecord(
  { runner }: Session,
  delivered: readonly QueuedMessage[],
  executionId: string | undefined,
): void {
  runner.oweOutcome(delivered.map(({ id }) => id));
  runner.waitBehind(executionId);
}

/**
 * Mark the turn that opens here as cancelled. One that is not on record yet needs no mark, when the
 * lease has that of the turn it replaces: should it begin all the same, `abort()` ends it here.
 */
function cancelOpening({ lease, record }: Session): Promise<void> | undefined {
  return lease?.cancel()?.catch(async (error: unknown) => {
    if (!isBeforeBegin(error)) {
      throw error;
    }
    const turn = await record?.turn();
    if (turn && turn.executionId === lease.executionId) {
      await lease.cancel();
    }
  });
}

/**
 * An `abort()` ended the start of a turn with `messages`. Those that are copies of what the turn of
 * another host has, or has answered, go with that turn, so the record tells of them. The others are
 * told now, but for any that the start had told of before. Resolves false when there are no copies and
 * whoever waits was given nothing by that start (`hasTold`): all is as for any that was aborted then.
 */
async function leaveCopies(
  session: Session,
  messages: ReadonlyArray<QueuedMessage>,
  hasTold: boolean,
): Promise<boolean> {
  const { givenUp, runner } = session;
  const aborted = runner.signal && givenUp.get(runner.signal);
  // When storage could not say, `abort()` tells its caller so.
  const { left = [] } = (await aborted?.mark.catch(() => undefined)) ?? {};
  const untold = messages.filter(({ id }) => runner.isRunning(id));
  const copies = untold.filter(({ id }) => left.includes(id));
  if (copies.length === 0 && !hasTold) {
    return false;
  }
  runner.leaveToRecord(copies.map(({ id }) => id));
  // What an earlier start came to is no answer to these.
  waitFor(session, copies);
  // An answer that is there by now is what whoever waits hears, and not that the others have none.
  const state = await tellOwed(session, copies).catch(() => WAITING);
  runner.letGo(
    untold.filter((message) => !copies.includes(message)).map(({ id }) => id),
    'The message was given up before it had its turn.',
    state === WAITING,
  );
  return true;
}

/** An `abort()` gave up the start that an `interrupt` was ending. What came again since that runs. */
export function runAgainSinceInterrupt(session: Session): void {
  const { againSinceInterrupt, runner } = session;
  session.againSinceInterrupt = [];
  for (const message of againSinceInterrupt.filter(({ id }) => !isQueued(runner, id))) {
    runner.enqueue(message);
  }
}

/** `delivered` is to open a turn. One that looks at the record again keeps what joined it before. */
function startOpening(session: Session, delivered: readonly QueuedMessage[]): void {
  const ids = delivered.map(({ id }) => id);
  const { opening, runner } = session;
  if (opening && !opening.isOpened && isSameDelivery(opening.ids, ids)) {
    return;
  }
  session.againSinceInterrupt = [];
  session.opening = {
    ids,
    joined: new Set(),
    isOpened: false,
  };
  // Another delivery came ahead of one that was to look again: what joined that comes by itself.
  if (opening && !opening.isOpened) {
    runner.queue.requeue([
      ...opening.joined,
    ]);
  }
}

/**
 * Leave `message` to the delivery that opens a turn here, which is to resume the turn that has it.
 * False when that delivery is over by now, and opened no turn with it: then nothing here has it.
 */
export function joinsOpening({ opening, runner }: Session, message: QueuedMessage): boolean {
  if (!opening) {
    return false;
  }
  if (opening.isOpened) {
    return opening.ids.includes(message.id);
  }
  opening.joined.add(message);
  runner.expect(message.id);
  return true;
}

/**
 * The delivery is over: it opened a turn with `opened`, or none. What joined it and is not in that
 * turn is told of by the record. But when the turn that had it failed, and another has replaced that,
 * it runs by itself (spec 23a § Sessions).
 */
async function endOpening(
  session: Session,
  opened: readonly QueuedMessage[] | undefined,
): Promise<void> {
  const { opening, record, runner } = session;
  const ids = opened?.map(({ id }) => id) ?? [];
  const leftOut = (): QueuedMessage[] =>
    [
      ...(opening?.joined ?? []),
    ].filter(({ id }) => !ids.includes(id));
  // A turn that has begun goes on whatever storage says of the others: they are told of later.
  const stored =
    leftOut().length > 0
      ? await record?.stored().catch((error: unknown) => {
          if (!opened) {
            throw error;
          }
          return undefined;
        })
      : undefined;
  if (!opened && runner.signal?.aborted) {
    rejoinInterrupt(session);
    return;
  }
  // From here on nothing joins it: no wait may come between this and the last look at what did.
  const joined = leftOut();
  session.opening = opened && {
    ids,
    joined: new Set(),
    isOpened: true,
  };
  runner.queue.requeue(joined.filter(({ id }) => isToBeSentAgain(stored, id)));
}

/**
 * The delivery ended without a turn. An `interrupt` that ended it spares what joined it: that goes
 * ahead of it, as it does when no wake waits (spec 23a § New or a copy).
 */
function rejoinInterrupt(session: Session): void {
  const { givenUp, opening, runner } = session;
  const { queue, signal } = runner;
  const messages = [
    ...(opening?.joined ?? []),
  ];
  session.opening = undefined;
  if (messages.length === 0 || signal?.reason !== INTERRUPT_REASON || givenUp.has(signal)) {
    return;
  }
  const interrupt = queue.peekAll().find(isInterrupt);
  runner.owe(messages.map(({ id }) => id));
  queue.putBack(
    messages.map((message) => ({
      ...message,
      joins: interrupt?.id,
    })),
  );
}

/** The messages whose turn was opened a second time, since storage failed with it on record. */
const openedAgain = new WeakSet<QueuedMessage>();

/**
 * Storage failed as a turn opened with `delivered`. While the record has them, they still run, so
 * nobody is told that they failed: a later wake runs what came from the record, and what was sent
 * here goes on at once, with the turn that storage took before its reply was lost. Throws `error`
 * when the record has them not, or it was not storage.
 */
async function afterStorageFailed(
  host: SessionHost,
  session: Session,
  {
    delivered,
    error,
  }: {
    delivered: readonly QueuedMessage[];
    error: unknown;
  },
): Promise<typeof WAITING | undefined> {
  const { record, runner } = session;
  if (!record || !host.leaseOptions || runner.signal?.aborted || !isStorageFailure(error)) {
    throw error;
  }
  const [first] = delivered;
  const cameFromRecord = first?.resumeId !== undefined || first?.kept === true;
  const isOnRecord = await record.stored().then(
    (stored) => delivered.some(({ id }) => outcomeOf(stored, id) === WAITING),
    () => cameFromRecord,
  );
  if (!isOnRecord || (!cameFromRecord && delivered.some((message) => openedAgain.has(message)))) {
    throw error;
  }
  if (!cameFromRecord) {
    for (const message of delivered) {
      openedAgain.add(message);
    }
    runner.queue.requeue(delivered);
    return undefined;
  }
  waitOnRecord(session, delivered, first?.resumeId);
  await host.announceWakeTimeQuietly();
  return WAITING;
}

/**
 * Another harness kept the lease for longer than this one waits. Whoever sent messages that the
 * record has is told of them by that, whenever it is. Resolves whether it has all of `delivered`.
 */
async function isLeftElsewhere(
  session: Session,
  delivered: readonly QueuedMessage[],
): Promise<boolean> {
  const { record, runner } = session;
  // With a wake of what others sent, whoever asked for that hears that this host could not have it.
  if (!delivered.some(({ id, sentAs }) => sentAs !== undefined || runner.owed.has(id))) {
    return false;
  }
  const stored = await record?.stored().catch(() => undefined);
  if (!stored || runner.signal?.aborted) {
    return false;
  }
  const isOnRecord = ({ id }: QueuedMessage): boolean => {
    const outcome = outcomeOf(stored, id);
    return outcome === WAITING || !(outcome instanceof Error);
  };
  const left = delivered.filter(isOnRecord);
  runner.leaveToRecord(left.map(({ id }) => id));
  if (left.length < delivered.length) {
    return false;
  }
  runner.waitBehind(stored.turn?.executionId);
  return true;
}

/** The arrival that resumes `turn`: all its message ids at once. */
export function resumeMessages(turn: StoredTurnRecord, options: QueuedOptions): QueuedMessage[] {
  return turn.messageIds.map((id) => ({
    id,
    input: [],
    deliveryMode: 'next-turn',
    ...options,
    resumeId: turn.executionId,
    enqueuedAt: Date.now(),
  }));
}

/** What starts a turn or brings one back. */
export type TurnCause = Pick<QueuedMessage, 'id' | 'options' | 'resumeId' | 'leavesOptions'>;

/** The options that came with a decision about a turn. */
export interface TurnDecision {
  readonly options: ExecuteOptions;
  /** Its name on the turn's record, which has it for as long as they count. Unset if refused. */
  readonly of: Promise<string | undefined>;
}

/** The message that started `turn`. */
export function starterOf(turn: StoredTurnRecord): string | undefined {
  return turn.startedBy ?? turn.messageIds[0];
}

/** Whether `cause` is the message that started `turn`, come again, and not another's with its id. */
function isStarter({ id, options }: TurnCause, turn: StoredTurnRecord): boolean {
  const isOthers =
    options.resourceId !== undefined &&
    turn.resourceId !== undefined &&
    options.resourceId !== turn.resourceId;
  return id === starterOf(turn) && !isOthers;
}

/** Whether `options` that come with a decision have any effect on how its turn goes on. */
export function saysAnything(options: ExecuteOptions): boolean {
  return options.keptSteers !== undefined || saysHowToRun(options);
}

/** Whether `options` say how a turn runs, and not only which thread, person and message they are for. */
function saysHowToRun(options: ExecuteOptions): boolean {
  const { state, tools, connections, contextLayers, extraContextLayers } = options;
  return [
    state,
    tools,
    connections,
    contextLayers,
    extraContextLayers,
  ].some((option) => option !== undefined);
}

/**
 * The options a turn runs with (spec 23 § Which options a turn runs with). This is the one
 * place that decides it, as the turn opens. A new turn has those of the message that starts it.
 * A stored one, `turn`, has those of the last decision that still counts; and else those that
 * `optionsToQueue` says, which are its `own`: they are what it goes on with after that.
 */
export async function turnOptionsFor(
  choice: OptionsChoice & {
    /** The message that starts a new turn. */
    startedBy: string | undefined;
  },
): Promise<{
  options: ExecuteOptions;
  /** Unset when they are still to be asked for. */
  own: ExecuteOptions | undefined;
}> {
  const { session, turn, causes, startedBy } = choice;
  if (!turn) {
    const options = causes.find(({ id }) => id === startedBy)?.options ?? {};
    // One still on record is replaced. What was decided of the steers there outlives it.
    const replaced = session?.decisions.length ? await session.record?.turn() : undefined;
    const says = replaced && untakenPolicy(await decisionsOn(session, replaced));
    return {
      options: withKeptSteers(options, options.keptSteers ? undefined : says),
      own: withoutKeptSteers(options),
    };
  }
  const { options: own, leavesOptions } = await optionsToQueue({
    ...choice,
    turn,
  });
  const decisions = await decisionsOn(session, turn);
  const decided = decisions.findLast(({ options }) => saysHowToRun(options));
  return {
    options: withKeptSteers(
      withKeptSteers(withoutKeptSteers(decided?.options ?? own), own),
      untakenPolicy(decisions),
    ),
    own: leavesOptions ? undefined : withoutKeptSteers(own),
  };
}

/** What a queued resume says of its options. */
export type QueuedOptions = Pick<QueuedMessage, 'options' | 'leavesOptions'>;

interface OptionsChoice {
  session: Session | undefined;
  turn: StoredTurnRecord | undefined;
  causes: ReadonlyArray<TurnCause>;
  ask: (turn: StoredTurnRecord) => Promise<ExecuteOptions>;
}

/**
 * The options that a stored turn has with no decision that counts: those its wake chose, or those
 * of the message that started it come again; and else those it ran with here, or that the host
 * gives for it. Never those of another message. When a decision says how it runs, the host is
 * not asked. But on another harness the turn can come to rest before it opens here, so the
 * choice is then left open.
 */
export async function optionsToQueue({
  session,
  turn,
  causes,
  ask,
}: OptionsChoice & {
  turn: StoredTurnRecord;
}): Promise<QueuedOptions> {
  const ranWith = session?.turnExecutionId === turn.executionId ? session.turnOptions : undefined;
  const says = causes.find((cause) => cause.options.keptSteers !== undefined)?.options;
  const known = ownCause(turn, causes)?.options ?? ranWith;
  const decisions = known ? [] : await decisionsOn(session, turn);
  if (!known && decisions.some(({ options }) => saysHowToRun(options))) {
    return {
      options: withKeptSteers({}, says),
      leavesOptions: true,
    };
  }
  return {
    options: withKeptSteers(known ?? (await ask(turn)), says),
  };
}

/** The wake that chose the options of `turn`, or the message that started it, come again. */
function ownCause(turn: StoredTurnRecord, causes: ReadonlyArray<TurnCause>): TurnCause | undefined {
  const [first] = causes;
  return first?.resumeId === undefined || first.leavesOptions
    ? causes.find((cause) => isStarter(cause, turn) && saysHowToRun(cause.options))
    : first;
}

/** Keep the options of an accepted decision. */
export function keepDecision(session: Pick<Session, 'decisions'>, decision: TurnDecision): void {
  session.decisions = [
    ...session.decisions,
    decision,
  ];
}

interface CountingDecision extends TurnDecision {
  /** No run has taken it up. */
  readonly isUntaken: boolean;
}

/** The last options to say what becomes of kept steers. Those that came once a run had taken the decision up are not for it to drop. */
function untakenPolicy(decisions: ReadonlyArray<CountingDecision>): ExecuteOptions | undefined {
  return decisions.findLast(
    ({ options, isUntaken }) => isUntaken && options.keptSteers !== undefined,
  )?.options;
}

/** The decisions about `turn` whose options count, as its record says, the last one last. */
async function decisionsOn(
  session: Session | undefined,
  turn: StoredTurnRecord,
): Promise<ReadonlyArray<CountingDecision>> {
  const kept = session?.decisions ?? [];
  if (!session || kept.length === 0) {
    return [];
  }
  const names = await Promise.all(kept.map(({ of }) => of));
  const counting = (await session.record?.decided(turn.executionId)) ?? new Map<string, boolean>();
  const over = new Set(kept.filter((_, at) => !counting.has(names[at] ?? '')));
  session.decisions = session.decisions.filter((decision) => !over.has(decision));
  return kept.flatMap((decision, at) =>
    over.has(decision)
      ? []
      : [
          {
            ...decision,
            isUntaken: counting.get(names[at] ?? '') === true,
          },
        ],
  );
}

/** What `options` say of the turn itself, which it keeps for its later runs. */
function withoutKeptSteers({ keptSteers: _once, ...options }: ExecuteOptions): ExecuteOptions {
  return options;
}

/** `keptSteers` is about the steers that the record keeps, not about a turn: it holds whoever says it. */
function withKeptSteers(options: ExecuteOptions, from: ExecuteOptions | undefined): ExecuteOptions {
  return from?.keptSteers === undefined
    ? options
    : {
        ...options,
        keptSteers: from.keptSteers,
      };
}

/**
 * Queue what the record keeps, once no turn is on it: that one was cancelled, abandoned or lost.
 * Each has its own options. Those of `call`, which brought this about, are for that turn.
 */
export async function wakeKept(
  session: Session,
  {
    ending,
    call,
  }: {
    ending?: Context;
    call?: ExecuteOptions;
  } = {},
): Promise<boolean> {
  const { runner, record } = session;
  const ready = () =>
    (runner.getStatus().kind === 'idle' || (runner.context === ending && ending !== undefined)) &&
    runner.queue.size === 0;
  if (!record || !ready()) {
    return false;
  }
  const messages = await record.steers('idle');
  if (messages.length === 0 || !ready()) {
    return false;
  }
  runner.queue.enqueueAll(
    messages.map((message) => ({
      ...message,
      kept: true,
      options: withKeptSteers(runner.owed.get(message.id) ?? message.options, call),
    })),
  );
  return true;
}

/** Answer a retry with the result that its finished turn left in the session. */
export async function answerRecorded({
  session,
  record,
  id,
  text,
}: {
  session: Session;
  record: ThreadRecord;
  id: string;
  text: string;
}): Promise<void> {
  const saved = await record.stored();
  session.runner.answerWith(
    new Map([
      [
        id,
        record.replayed(saved, text),
      ],
    ]),
  );
}

/**
 * Take the steers off the queue that never were on record, and that another host's turn answered
 * since: the turn that opens would take them a second time. The turn that one was given up with does
 * not count: its receipt does not name what was sent again (`withReceipt`).
 */
async function leaveAnswered({ record, runner }: Session): Promise<void> {
  const { queue } = runner;
  const isWaiting = (message: QueuedMessage): boolean => isSteer(message) && !message.stored;
  if (!record || !queue.peekAll().some(isWaiting)) {
    return;
  }
  const { done = [] } = (await record.stored()) ?? {};
  const answered = new Set(done.flatMap(messagesOf));
  queue.take((message) => isWaiting(message) && answered.has(message.id));
}

/**
 * `messages` without the stored steers that are no longer this delivery's to run,
 * which are taken off the queue behind it as well. One gone from the record was
 * applied, by a harness that replaced this one (spec 23 § Cut turns). One the turn
 * on record had taken stays with that turn, as does one delivered here while a
 * replaced harness's turn is unfinished: resuming it puts them back. One that is the
 * input of the turn on record is run here when an interrupt delivered with it,
 * or ahead of it, replaces that turn, which would take it along.
 */
async function withoutOthersSteers(
  session: Session,
  messages: readonly QueuedMessage[],
): Promise<readonly QueuedMessage[]> {
  const { record, lease } = session;
  const { queue } = session.runner;
  await leaveAnswered(session);
  const waiting = queue.peekAll().filter((message) => message.stored);
  if (!record || (waiting.length === 0 && !messages.some((message) => message.stored))) {
    return messages;
  }
  const saved = await record.stored();
  if (!saved) {
    return messages;
  }
  const { turn } = saved;
  const replaced = messagesReplaced(session, turn, messages);
  const sentAfter = waitingFor(replaced, waiting, messages);
  for (const message of waiting.filter(({ id }) => !replaced.includes(id))) {
    if (await isLeftToRecord(message, saved)) {
      queue.take((queued) => queued === message);
      keepOptions(session, message, saved);
    }
  }
  const isCutShort = lease !== undefined && isUnfinished(turn);
  const ours: QueuedMessage[] = [];
  for (const message of messages) {
    if (!replaced.includes(message.id) && (await isLeftToRecord(message, saved, isCutShort))) {
      keepOptions(session, message, saved);
      continue;
    }
    ours.push(message);
  }
  return [
    ...ours,
    ...sentAfter,
  ];
}

/**
 * Those of the turn that is `replaced` which are not among `messages`, but are `waiting` in the queue.
 * They stay there until the turn is on record, which claims them.
 */
function waitingFor(
  replaced: readonly string[],
  waiting: readonly QueuedMessage[],
  messages: readonly QueuedMessage[],
): QueuedMessage[] {
  // The queue can have what was sent here beside what the record kept: the turn takes one.
  const isFirst = ({ id }: QueuedMessage, at: number): boolean =>
    waiting.findIndex((other) => other.id === id) === at;
  const isDelivered = ({ id }: QueuedMessage): boolean =>
    messages.some((message) => message.id === id);
  return waiting
    .filter(
      (message, at) =>
        replaced.includes(message.id) && isFirst(message, at) && !isDelivered(message),
    )
    .map((message) => ({
      ...message,
      // It comes as one that was sent here: the delivery is not one of kept messages only.
      kept: undefined,
    }));
}

/** The turn that takes `message` back from the record runs it with the options it was sent with. */
function keepOptions(
  { runner }: Session,
  { id, options, sentAs }: QueuedMessage,
  { steers, turn }: SavedSession,
): void {
  if (sentAs === undefined && !runner.owed.has(id)) {
    return;
  }
  if (turn?.takenSteers?.includes(id) || steers?.some((steer) => steer.id === id)) {
    runner.owed.set(id, options);
  }
}

/** A thread's record as read. */
type SavedSession = NonNullable<Awaited<ReturnType<ThreadRecord['stored']>>>;

/** Whether a turn on record was cut off, with nothing to say it stopped or waits. */
function isUnfinished(turn: StoredTurnRecord | undefined): boolean {
  return turn !== undefined && !turn.stopped && !turn.parked && !turn.stuck;
}

/** Whether one of `messages` is an `interrupt` that is not one of the turn's own, come again. */
function hasNewInterrupt(
  messages: readonly QueuedMessage[],
  { messageIds, sentAgain }: StoredTurnRecord,
): boolean {
  const own = {
    messageIds,
    sentAgain,
  };
  return messages.some((message) => isInterrupt(message) && !isOfTurn(own, message.id));
}

/**
 * The messages of the turn on record that are still to run here, since an `interrupt` in `messages`
 * replaces it. Those of one that was aborted go with it. One that failed had its messages, and any
 * had the steers it took: of those, only what was sent after the `interrupt` runs.
 */
function messagesReplaced(
  session: Session,
  turn: StoredTurnRecord | undefined,
  messages: readonly QueuedMessage[],
): readonly string[] {
  const isAborted = (stored: StoredTurnRecord): boolean =>
    session.lease?.wasCancelled(stored.executionId) === true ||
    [
      ...session.givenUp.values(),
    ].some((aborted) => isTurnOf(aborted, stored));
  if (!turn || isAborted(turn) || !hasNewInterrupt(messages, turn)) {
    return [];
  }
  const since = sentSince(session, messages);
  return [
    ...turn.messageIds.filter((id) => !turn.stopped || since.includes(id)),
    ...(turn.takenSteers?.filter((id) => since.includes(id)) ?? []),
  ];
}

/**
 * `messages` as they come to the `turn` on record. An `interrupt` that was sent for another one, which
 * is over by now, does not stop this: it waits behind it.
 */
async function withoutMissedMode(
  turn: StoredTurnRecord,
  messages: ReadonlyArray<QueuedMessage>,
): Promise<ReadonlyArray<QueuedMessage>> {
  return Promise.all(
    messages.map(async (message) =>
      isInterrupt(message) && !isOfTurn(turn, message.id) && !isMeantFor(await message.stops, turn)
        ? asMissed(message)
        : message,
    ),
  );
}

/**
 * Whether an `interrupt` that is to stop `aim` stops the `turn` on record. One that the thread gave
 * up is over in any case, whoever asked. Its mark goes with it through every resume and restart, until
 * one of its messages that was sent again since begins it again: then it is that message's turn.
 */
function isMeantFor(aim: SentAim, turn: StoredTurnRecord): boolean {
  return (
    aim === UNKNOWN_AIM ||
    turn.sentAgain !== undefined ||
    (turn.executionId === aim.executionId && !aim.isMarked) ||
    // With another message beside those, it is not the turn that this was sent for.
    (turn.messageIds.length > 0 && turn.messageIds.every((id) => aim.messageIds.includes(id)))
  );
}

/** Whether an `interrupt` of the turn's own came again, and none that is to replace it. */
function isInterruptAgain(messages: readonly QueuedMessage[], turn: StoredTurnRecord): boolean {
  return messages.some(isInterrupt) && !hasNewInterrupt(messages, turn);
}

/** Whether storage took `message` and it is gone from there, or stays with the turn there. */
async function isLeftToRecord(
  message: QueuedMessage,
  saved: SavedSession,
  isWithTurn = false,
): Promise<boolean> {
  const { steers, turn, done, unanswered } = saved;
  if (!(await message.stored)) {
    // A copy of one that a turn had is not kept. That turn can have finished since. Storage can
    // also have taken it before its reply was lost, and another harness have dropped it from there.
    return (
      isDropped(saved, message.id) ||
      done?.some((finished) => messagesOf(finished).includes(message.id)) === true
    );
  }
  // The turn that took it is gone without an answer. One that was sent here runs: this copy is all
  // there is of it. One that was only read from the thread runs when it is sent again.
  if (unanswered?.some(({ id, status }) => id === message.id && status === 'retry')) {
    return message.sentAs === undefined;
  }
  const isKept = steers?.some((steer) => steer.id === message.id) === true;
  // Sent again to steer a turn that did not begin, a message brings back its own, or starts one.
  const isStarter = turn?.messageIds.includes(message.id) === true;
  const isTaken = turn?.takenSteers?.includes(message.id) === true;
  return !isKept || (isWithTurn && !isStarter) || isTaken;
}

/** Whether the message is one with nothing in it, and the turn it was to bring back is off the record. */
async function isTurnGone(
  record: ThreadRecord | undefined,
  messages: readonly QueuedMessage[],
): Promise<boolean> {
  const [first] = messages;
  return (
    first !== undefined &&
    isBlank(first) &&
    (await record?.redelivered([
      first.id,
    ])) === undefined
  );
}

/** Whether the message waits in the queue here as one that was sent to this harness. */
function isQueuedHere({ runner, arriving }: Session, id: string): boolean {
  return [
    ...arriving,
    ...runner.queue.peekAll(),
  ].some((message) => message.id === id && !message.kept);
}

/**
 * What becomes of the messages that the record holds, each list in the order kept. This is the
 * one place that decides it. `copies` are messages in hand: where one of them was kept too,
 * its content and options stand.
 */
async function sortKept({
  session,
  record,
  copies = [],
  keptSteers,
  isNext = false,
}: {
  session: Session;
  record: ThreadRecord;
  copies?: readonly QueuedMessage[];
  keptSteers?: KeptSteers;
  /** They are for a turn that replaces the one on record, if there is one. */
  isNext?: boolean;
}): Promise<{
  /** A turn may take them. */
  ready: QueuedMessage[];
  /** A finished turn had them. An older version could keep one that came again after that. */
  answered: QueuedMessage[];
  /** They have nothing in them, or are steers that nobody here waits for. */
  dropped: QueuedMessage[];
}> {
  const kept = await record.steers(isNext ? 'next' : undefined, copies);
  const answers = await record.answersFor(kept.map(({ id }) => id));
  const hasSender = (id: string): boolean =>
    session.runner.owed.has(id) ||
    session.steersSentHere.has(id) ||
    copies.some((message) => message.id === id && !message.kept) ||
    isQueuedHere(session, id);
  const ready: QueuedMessage[] = [];
  const answered: QueuedMessage[] = [];
  const dropped: QueuedMessage[] = [];
  for (const stored of withKeptOptions(session, kept)) {
    const message = copies.find(({ id }) => id === stored.id) ?? stored;
    if (answers.has(message.id)) {
      answered.push(message);
      continue;
    }
    const policy = keptSteers ?? message.options.keptSteers;
    const isUnwanted = policy === 'drop' && isSteer(message) && !hasSender(message.id);
    if (isBlank(message) || isUnwanted) {
      dropped.push(message);
      continue;
    }
    ready.push(message);
  }
  return {
    ready,
    answered,
    dropped,
  };
}

/** The messages of a kept delivery that a turn may take. The others leave the record. */
async function takeKept({
  session,
  record,
  agentName,
  messages,
}: {
  session: Session;
  record: ThreadRecord;
  agentName: string;
  messages: readonly QueuedMessage[];
}): Promise<readonly QueuedMessage[]> {
  const { ready, answered, dropped } = await sortKept({
    session,
    record,
    copies: messages,
  });
  const gone = [
    ...answered,
    ...dropped,
  ];
  if (
    gone.length > 0 &&
    !(await record.dropKept(
      new Set(gone.map(({ id }) => id)),
      dropped.map(({ id }) => id),
    ))
  ) {
    return [];
  }
  for (const message of dropped) {
    tellSteerDropped(session, message, {
      agentName,
      reason: 'kept_steers',
    });
  }
  return ready.filter((message) => messages.includes(message));
}

/** A queued message may have been answered elsewhere while this runner waited for its lease, or by the turn before. */
async function freshDelivery({
  session,
  record,
  messages,
  agentName,
}: {
  session: Session;
  record: ThreadRecord;
  messages: readonly QueuedMessage[];
  agentName: string;
}): Promise<readonly QueuedMessage[]> {
  const answers = await record.answersFor(messages.map((message) => message.id));
  const saved = await record.stored();
  const owed = messages.filter(({ id }) => !isDropped(saved, id));
  const isKept = messages[0]?.kept === true;
  if (owed.length === 0 && !isKept) {
    // Refused before others that the thread kept join them: those are still to run.
    throw givenUp();
  }
  if (!isKept) {
    const gone = messages.filter((message) => !owed.includes(message)).map(({ id }) => id);
    session.runner.letGo(
      gone.filter((id) => !isQueued(session.runner, id)),
      'The message was given up before it had its turn.',
    );
    if (answers.size > 0) {
      session.runner.answerWith(
        new Map(
          [
            ...answers,
          ].map(([id, text]) => [
            id,
            record.replayed(saved, text),
          ]),
        ),
      );
    }
  }
  return isKept
    ? await takeKept({
        session,
        record,
        agentName,
        messages: owed.length > 0 ? owed : messages,
      })
    : owed.filter((message) => !answers.has(message.id));
}
//#endregion

//#region Turn lifecycle

/**
 * Take the copies of steers that the turn heard and that came again as `next-turn` messages off the
 * queue. One can also be new, sent since the turn was given up: it stays, also when storage cannot say.
 */
async function takeHeardCopies(
  { record, runner }: Session,
  isHeard: (message: QueuedMessage) => boolean,
): Promise<void> {
  if (!runner.queue.peekAll().some(isHeard)) {
    return;
  }
  const turn = await record?.turn().catch(() => undefined);
  if (record && !turn) {
    return;
  }
  runner.queue.take(
    (message) =>
      isHeard(message) &&
      runner.isCopy(message, {
        messageIds: [
          message.id,
        ],
        sentAgain: turn?.sentAgain,
      }),
  );
}

/** Keep the answer and conversation for redelivery and the next turn. */
async function keepHistory({
  host,
  session,
  ctx,
  answer,
  carriedCalls,
}: {
  host: SessionHost;
  session: Session;
  ctx: Context;
  answer?: string;
  carriedCalls?: OpeningInput['carriedCalls'];
}): Promise<void> {
  const { record } = session;
  const { threadId, queue } = session.runner;
  // A steer can be sent twice, and a resumed turn re-queues those its last run kept. One
  // that this turn took must not run again as the next.
  const applied = new Set(ctx.itemLog.items.map((item) => ('id' in item ? item.id : undefined)));
  const isHeard = (message: QueuedMessage): boolean =>
    hasTakenSteer(ctx, message.id) ||
    steerInConversation(steerItems(message), (id) => applied.has(id));
  queue.take((message) => isSteer(message) && isHeard(message));
  await takeHeardCopies(session, isHeard);
  if (record) {
    await record.end(ctx, {
      history: ctx.itemLog.items,
      queuedIds: queue.peekAll().map((message) => message.id),
      answer,
      carriedCalls,
    });
    host.cuts?.forget(threadId);
    return;
  }
  if (ctx instanceof ContextImpl) {
    session.namespaceItems = ctx.namespaceItems();
    const shown = ctx.responseHistory();
    session.responseItems =
      shown && endedWith(shown, session.responseItems ?? session.accumulatedItems);
  }
  session.accumulatedItems = endedWith(ctx.itemLog.items, session.accumulatedItems);
}

/** What a turn's context is built from. */
interface TurnSetup {
  host: SessionHost;
  session: Session;
  items: ReadonlyArray<Item>;
  messages: ReadonlyArray<QueuedMessage>;
  options: ExecuteOptions;
  /** The turn on record the messages are for. */
  turn: StoredTurnRecord | undefined;
  graph: Step | undefined;
  views: ReturnType<ConnectionGate['turnViews']>;
}

/** The context of the cut-off turn the messages belong to, or undefined when they start a new one. */
function resumeTurn(
  { host, session, items, messages, options, turn, graph, views }: TurnSetup,
  record: ThreadRecord | undefined,
): Promise<Context | undefined> | undefined {
  const { contextLayers, extraContextLayers } = options;
  const isInvocation = turn?.invocationId !== undefined;
  const itemSchemas = isInvocation
    ? host.turnSchemas(graph, contextLayers, [
        ...(extraContextLayers ?? []),
        ...views.layers,
      ])
    : undefined;
  return record?.resume(
    messages.map((message) => message.id),
    {
      state: options.state,
      contextLayers,
      ...(isInvocation
        ? {
            extraContextLayers,
            _connectionViews: views.layers,
          }
        : {}),
      _broadcaster: session.runner.broadcaster,
      _itemSchemas: itemSchemas,
    },
    {
      items,
      executionId: turn?.executionId,
      isRestart: turn?.restart,
      decidedId: session.decidedId,
      toRun: () => toRunHere(session, messages),
    },
  );
}

/** Count one more message sent to `session`. Returns its place among them. */
export function countSent(session: Session, messageId: string): number {
  const { runner, sent } = session;
  if (runner.isIdle() && session.arriving.size === 0) {
    sent.clear();
    session.aims.clear();
    session.stops.clear();
    session.record?.sentAfter.clear();
  }
  runner.sent += 1;
  sent.set(runner.sent, messageId);
  return runner.sent;
}

/**
 * The messages that wait here, or are on their way, and were sent after an `interrupt` that does
 * too. They are not for the turn that this is to replace, also when nothing marked that one: with a
 * `turn`, those sent after one that is to stop it.
 */
export function sentAfterWaiting(
  session: Session,
): (turn?: StoredTurnRecord) => ReadonlyArray<string> {
  const { runner, arriving, againSinceInterrupt } = session;
  const waiting = [
    ...runner.queue.peekAll(),
    ...arriving,
    ...againSinceInterrupt,
  ];
  return (turn) => {
    const interrupts = waiting.filter(
      (message) =>
        isInterrupt(message) &&
        (!turn ||
          isToStop(session, turn, [
            message.id,
          ])),
    );
    return waiting
      .filter(({ id, sentAs = 0 }) =>
        interrupts.some(
          (interrupt) => interrupt.id !== id && (interrupt.sentAs ?? sentAs) < sentAs,
        ),
      )
      .map(({ id }) => id);
  };
}

/** Whether an `interrupt` among the messages `ids` is to stop `turn`, as far as that is known yet. */
export function isToStop(
  { aims }: Session,
  turn: StoredTurnRecord,
  ids: ReadonlyArray<string> = [],
): boolean {
  const known = ids.flatMap((id) => aims.get(id) ?? []);
  return known.length === 0 || known.some((aim) => isMeantFor(aim, turn));
}

/**
 * Queue the interrupt `message` ahead of all that waits here, also itself, sent before to wait its
 * turn. An `interrupt` that was sent before it gives up nothing any more (`withoutOvertakenMode`).
 */
export function queueInterrupt(session: Session, message: QueuedMessage): void {
  const { queue } = session.runner;
  session.interruptedAt = message.sentAs;
  const waiting = queue.drainAll().map((queued) => withoutOvertakenMode(session, queued));
  const at = waiting.findIndex(({ id, resumeId }) => id === message.id && resumeId === undefined);
  const replaced = waiting[at];
  queue.enqueueAll([
    {
      ...message,
      ...(replaced && {
        replaces: {
          message: replaced,
          before: waiting.slice(at + 1).map(({ id }) => id),
        },
      }),
    },
    ...waiting.filter(({ id, resumeId }) => id !== message.id || resumeId !== undefined),
  ]);
}

/**
 * Take an interrupt that storage refused off the queue. Its sender is told. What it had taken the
 * place of was accepted before, and waits as it did.
 */
export function withdrawInterrupt({ runner: { queue } }: Session, { sentAs }: QueuedMessage): void {
  const waiting = queue.drainAll();
  const refused = waiting.find((queued) => queued.sentAs === sentAs);
  const left = waiting.filter((queued) => queued !== refused);
  const { message, before = [] } = refused?.replaces ?? {};
  const at = left.findIndex(({ id }) => before.includes(id));
  queue.enqueueAll(message ? left.toSpliced(at === -1 ? left.length : at, 0, message) : left);
}

/**
 * `message` as it is to wait here. An `interrupt` that another one, sent after it, went ahead of
 * has nothing left to stop: that one did, and what it starts was sent later.
 */
export function withoutOvertakenMode(
  { interruptedAt = 0 }: Session,
  message: QueuedMessage,
): QueuedMessage {
  const isOvertaken = isInterrupt(message) && (message.sentAs ?? 0) < interruptedAt;
  return isOvertaken ? asMissed(message) : message;
}

/**
 * The messages sent here after the `interrupt` among `messages`, if there is one, wherever they
 * have come to: also one still on its way to the queue, or that an older copy there stands for.
 */
function sentSince({ sent }: Session, messages: readonly QueuedMessage[]): string[] {
  const { sentAs } = messages.find(isInterrupt) ?? {};
  return sentAs === undefined
    ? []
    : [
        ...sent,
      ].flatMap(([at, id]) => (at > sentAs ? id : []));
}

/**
 * What is to run here, and so does not go with a turn that is replaced: the `messages` that open
 * a turn, and those sent since (`sentSince`). The turn can have begun after the `interrupt` was
 * sent, with one that the thread had kept.
 */
function toRunHere(session: Session, messages: readonly QueuedMessage[]): string[] {
  return [
    ...messages.map(({ id }) => id),
    ...sentSince(session, messages),
  ];
}

async function openCassetteTurn(
  cassette: CassetteManager,
  {
    threadId,
    messages,
    taint,
  }: {
    threadId: string;
    messages: ReadonlyArray<QueuedMessage>;
    taint: boolean | undefined;
  },
): Promise<CassetteTurnSession> {
  let turn: CassetteTurnSession;
  try {
    turn = await cassette.openTurn({
      threadId,
      firstMessageId: messages[0]?.options.messageId,
      messageCount: messages.length,
    });
  } catch (err) {
    if (cassette.strict && err instanceof NoeticErrorImpl) {
      cassette.recordStrictError(threadId, err);
    }
    throw err;
  }
  if (taint) {
    turn.diverged = true;
    turn.dirty = true;
    turn.messageCount = messages.length;
  }
  return turn;
}

function createTurnContext(
  { host, session, items, options, views }: TurnSetup,
  {
    history,
    cassetteTurn,
    cassetteTaint,
  }: {
    history: ReadonlyArray<Item>;
    cassetteTurn: CassetteTurnSession | undefined;
    cassetteTaint: boolean | undefined;
  },
): Context {
  return host.createContext({
    items: [
      ...history,
      ...items,
    ],
    threadId: session.runner.threadId,
    resourceId: options.resourceId,
    state: options.state,
    contextLayers: options.contextLayers,
    extraContextLayers: options.extraContextLayers,
    _connectionViews: views.layers,
    _broadcaster: session.runner.broadcaster,
    _cassetteTurn: cassetteTurn,
    _cassetteTainted: cassetteTaint,
  });
}

/** Tell the thread its recording, when it has one, was made for other messages. */
function emitDeliveryDiverged(
  { host, session, messages }: TurnSetup,
  recorded: CassetteTurnSession['recorded'],
): void {
  if (!recorded) {
    return;
  }
  const { broadcaster, threadId } = session.runner;
  broadcaster.emit({
    source: 'framework',
    type: `${host.agentName}:step_diverged`,
    data: {
      threadId,
      reason: 'request_changed',
      diff: {
        expected: {
          messageCount: recorded.messageCount,
        },
        actual: {
          messageCount: messages.length,
        },
      },
    },
  });
}

/** Give a new turn's context the response history and named contexts the thread has so far. */
function loadThreadItems(
  { session, items }: TurnSetup,
  ctx: ContextImpl,
  stored: Awaited<ReturnType<ThreadRecord['stored']>>,
): void {
  const parse = (saved: unknown[]): Item[] =>
    ctx.itemSchemas?.parseMany(saved) ?? frameworkCast<Item[]>(saved);
  const history = stored?.responseItems ? parse(stored.responseItems) : session.responseItems;
  ctx.loadResponseHistory(
    history && [
      ...history,
      ...items,
    ],
  );
  const named = stored?.namespaceItems;
  ctx.loadNamespaceItems(
    named
      ? Object.fromEntries(
          Object.entries(named).map(([name, saved]) => [
            name,
            parse(saved),
          ]),
        )
      : (session.namespaceItems ?? {}),
  );
}

/** Name the flow version and invocation the turn on `ctx` records under. */
function identifyRun({ host, turn }: TurnSetup, ctx: Context, version: string | undefined): void {
  if (!(ctx instanceof ContextImpl)) {
    return;
  }
  // A context is made to record under the harness's version. This turn's flow is older.
  if (version !== host.flows.own.version) {
    ctx.ledger?.runAs(version);
  }
  ctx.invocationId = turn?.invocationId;
}

function noteOnRecord(ctx: Context): void {
  if (ctx instanceof ContextImpl && ctx.ledger) {
    ctx.ledger.isOnRecord = true;
  }
}

/** Ahead of the turn's beginning, which takes the stop off its record. */
async function noteSentAgain(
  { holds }: Pick<SessionHost, 'holds'>,
  ctx: Context,
  turn: StoredTurnRecord | undefined,
): Promise<void> {
  if (turn?.stopped && turn.executionId === ctx.id) {
    await holds.noteSentAgain(ctx.id, () => mayWriteHolds(ctx));
  }
}

/** The run is of a turn on record. A stuck one the host chose to go on with may discard what no longer matches. */
function acceptVersionLoss(
  ctx: Context,
  turn: Pick<StoredTurnRecord, 'accept' | 'accepted' | 'decided'> | undefined,
): void {
  if (!turn || !(ctx instanceof ContextImpl) || !ctx.ledger) {
    return;
  }
  ctx.ledger.isOfTurn = true;
  const { accept, accepted = [], decided = [] } = turn;
  ctx.ledger.goOnPast(
    decided.flatMap(({ of, past }) =>
      past === undefined
        ? []
        : [
            {
              of,
              ...past,
            },
          ],
    ),
  );
  if (accept) {
    ctx.ledger.acceptVersionLoss(
      typeof accept === 'string'
        ? [
            ...accepted,
            accept,
          ]
        : undefined,
    );
  }
}

/** The messages a turn starts with. */
interface TurnInput {
  readonly messages: ReadonlyArray<QueuedMessage>;
  /** Those of them that the record keeps, and must still keep as the turn begins. */
  readonly taken: ReadonlyArray<string>;
  /** Delivered with them, and queued again once the turn has begun. */
  readonly later: ReadonlyArray<QueuedMessage>;
  /** The one of them that starts the turn, whose options it has. */
  readonly startedBy: string | undefined;
}

async function buildTurnContext({
  host,
  session,
  items,
  carriedCalls,
  messages,
  taken,
  later,
  startedBy,
  lease,
  stored,
  heard,
  cassetteTaint,
}: TurnInput & {
  host: SessionHost;
  session: Session;
  items: ReadonlyArray<Item>;
  carriedCalls: OpeningInput['carriedCalls'];
  lease: TurnLease | undefined;
  stored?: StoredTurnRecord;
  /** The steers that its input has already, as it goes on with what a turn before it had. */
  heard: ReadonlyArray<string>;
  cassetteTaint?: boolean;
}): Promise<Context> {
  const { record } = session;
  const { threadId } = session.runner;
  const kept = messages[0]?.kept;
  const previous = kept ? undefined : record;
  const delivered = messages.map((m) => m.id);
  const turn = stored ?? (await previous?.redelivered(delivered));
  const { options, own } = await turnOptionsFor({
    session,
    turn,
    causes: messages,
    startedBy,
    ask: (asked) => host.storedTurnOptions(threadId, asked),
  });
  // Until then the turn that was here before can still be the thread's, with its own.
  const hasBegun = (ctx: Context): void => {
    session.turnOptions = own;
    session.turnExecutionId = ctx.id;
  };
  if (turn) {
    lease?.bind(turn.executionId);
    session.runner.savePendingAbort();
  }
  const messageIds = turn?.messageIds ?? delivered;
  session.turnMessageIds = messageIds;
  const flow = await turnFlow({
    host,
    session,
    turn,
  });
  session.turnFlow = flow;
  const { graph } = flow;
  const views = host.connections.turnViews(options.connections, graph);
  const setup: TurnSetup = {
    host,
    session,
    items,
    messages,
    options,
    turn,
    graph,
    views,
  };
  // A re-delivery of a cut-off turn's messages picks that turn up where it died.
  const resumed = await resumeTurn(setup, previous);
  if (turn && !resumed) {
    throw new Error(`The input for turn '${turn.executionId}' could not be recovered.`);
  }
  const cassetteTurn = host.cassette
    ? await openCassetteTurn(host.cassette, {
        threadId,
        messages,
        taint: cassetteTaint,
      })
    : undefined;
  try {
    const ctx =
      resumed ??
      createTurnContext(setup, {
        history: record ? await record.history() : session.accumulatedItems,
        cassetteTurn,
        cassetteTaint,
      });
    if (cassetteTaint) {
      emitDeliveryDiverged(setup, cassetteTurn?.recorded ?? null);
    }
    identifyRun(setup, ctx, flow.version);
    for (const id of heard) {
      noteSteer(ctx, id);
    }
    if (!resumed && ctx instanceof ContextImpl) {
      ctx.namespaceInput = items;
      loadThreadItems(setup, ctx, await record?.stored());
    }
    bindLease(ctx, lease, host);
    recordTaking(session, ctx, host);
    if (lease?.cancelled) {
      // It ends here, and copies of its messages that came again before that go with it.
      // One can have been sent again since the turn was read.
      session.runner.claim(ctx.id, messageIds, (await record?.turn())?.sentAgain);
      hasBegun(ctx);
      return ctx;
    }
    // A resumed context was made without the turn's view layers.
    if (!resumed || turn?.invocationId !== undefined) {
      views.bind(ctx);
    }
    bindSessionQueue(ctx, session.runner.queue);
    await host.start();
    const connectionTools = await host.connections.openTurn(ctx, options.connections, graph);
    host.setTurnTools(ctx, {
      graph,
      turn: options.tools ?? [],
      connections: connectionTools,
    });
    const stored = await record?.turn();
    acceptVersionLoss(ctx, stored);
    await noteSentAgain(host, ctx, stored);
    if (record) {
      await beginStoredTurn({
        host,
        session,
        record,
        ctx,
        messageIds,
        inputItems: items,
        carriedCalls,
        flow,
        keptSteers: options.keptSteers,
        resumeId: turn?.executionId,
        queued: kept,
        taken,
        later,
        startedBy,
        areCopies: await areCopies(messages),
      });
      noteOnRecord(ctx);
      hasBegun(ctx);
      // A turn on record can be cut off from here on. A host that sleeps between
      // requests has to know when to come back and look (see `turnDueAt`).
      if (host.leaseOptions) {
        await host.announceWakeTimeQuietly();
      }
      return ctx;
    }
    hasBegun(ctx);
    return ctx;
  } catch (error) {
    if (cassetteTurn) {
      host.cassette?.closeTurn(threadId, 'failed');
    }
    throw error;
  }
}

/** The flow a turn begins on. */
interface BegunFlow extends TurnFlow {
  /** Set when the turn stored the flow it began under and it could not be rebuilt. */
  readonly failure?: FlowRebuildFailure;
}

/**
 * Keep the source of `flow` under the turn's execution (spec 23 § Stored flows),
 * unless the turn's record says it is there. A turn that moved to a flow with no
 * source leaves none behind. Resolves the hash of what is stored for the turn.
 */
async function storeTurnFlow({
  host,
  record,
  ctx,
  flow,
}: {
  host: SessionHost;
  record: ThreadRecord;
  ctx: Context;
  flow: BegunFlow;
}): Promise<string | undefined> {
  const prior = await record.turn();
  const held = prior?.executionId === ctx.id ? prior : undefined;
  const { stored } = flow;
  if (!stored) {
    if (held?.flow !== undefined) {
      await host.flows.drop(ctx.id);
    }
    return undefined;
  }
  if (held?.flow === stored.hash && held.version === stored.version) {
    return stored.hash;
  }
  return (await host.flows.keep(ctx.id, stored)) ? stored.hash : undefined;
}

/**
 * The flow the delivery runs (spec 23 § Versions). A new turn
 * runs the harness's. A turn on record that began under another version runs the
 * flow it stored, rebuilt here; when it stored none, or it cannot be rebuilt, the
 * turn moves to the harness's flow, and a failed rebuild is told as
 * `flow_rebuild_failed`.
 */
async function turnFlow({
  host,
  session,
  turn,
}: {
  host: SessionHost;
  session: Session;
  turn: StoredTurnRecord | undefined;
}): Promise<BegunFlow> {
  const { own } = host.flows;
  const { threadId } = session.runner;
  if (turn?.invocationId !== undefined && turn.version !== own.version) {
    throw new NoeticConfigError({
      code: 'CONTEXT_REVISION_MISMATCH',
      message: 'The context invocation is pinned to another flow revision.',
      hint: 'Wake the invocation with a harness built for the saved revision.',
    });
  }
  if (!turn) {
    return own;
  }
  const rebuilt = await host.flows.ofTurn(turn);
  if (isRebuildFailure(rebuilt)) {
    emitFrameworkEvent({
      broadcaster: session.runner.broadcaster,
      agentName: host.agentName,
      eventType: 'flow_rebuild_failed',
      data: {
        threadId,
        executionId: turn.executionId,
        ...rebuilt,
      },
    });
    return {
      ...own,
      failure: rebuilt,
    };
  }
  return rebuilt;
}

/**
 * A host on another release may have a path that this one's flow lacks, and nothing here knows
 * when that path is due. While one could go on, the turn is tried again every so often.
 */
async function lookAgainForPaths(host: SessionHost, ctx: Context): Promise<void> {
  const ledger = ctx instanceof ContextImpl ? ctx.ledger : undefined;
  if (!ledger) {
    return;
  }
  if (await host.holds.paths.isLeftUndone(rootIdOf(ctx), (at) => ledger.keepsResultOf(at))) {
    ledger.parking.lookAgain();
  }
}

/** Save the park and queued messages before letting the host wake the turn. */
async function closeOutPark(host: SessionHost, session: Session, ctx: Context): Promise<boolean> {
  const { record } = session;
  const { threadId } = session.runner;
  if (parkedUntil(ctx) === undefined || !record) {
    return false;
  }
  await lookAgainForPaths(host, ctx);
  const wakeAt = parkedUntil(ctx) ?? Number.POSITIVE_INFINITY;
  const until = Number.isFinite(wakeAt) ? wakeAt : undefined;
  // Only a warning goes by this, so it keeps no turn from parking.
  await noteMissedAnswers({
    harness: ctx.harness,
    ctx,
  }).catch(() => undefined);
  const unstored = await unstoredSteersOf(ctx);
  const queue = session.runner.queue;
  const staying = session.runner.staysQueued(session.turnMessageIds ?? []);
  const waiting = queue.peekAll().filter((message) => !staying.has(message));
  await record.park(ctx, {
    until,
    queued: [
      ...unstored,
      ...waiting,
    ],
    // Stored with the park, so it brings the turn back even if this process ends here.
    isAnswered: await host.holds.hasAnswer(rootIdOf(ctx)),
  });
  // They stay in the queue until then: what comes meanwhile goes by what waits here.
  queue.take((message) => waiting.includes(message));
  for (const message of waiting) {
    session.runner.owed.set(message.id, message.options);
  }
  host.cuts?.forget(threadId);
  await afterOutcome(() => host.connections.release(ctx.id));
  if (!host.isClosing()) {
    host.parkWatchers?.watch(
      threadId,
      {
        executionId: ctx.id,
        until,
        options: session.turnOptions,
      },
      {
        hasRun: true,
      },
    );
  }
  // Only once: one that the layers defer is kept with the turn, and must not wake it for ever.
  const missed = waiting.filter(({ missedSteps }) => missedSteps);
  if (missed.length > 0) {
    host.inBackground(wakeForSteer(host, session, missed));
  }
  // Before the turn answers as parked: whoever wakes it has to know when. It is parked all the
  // same when a listener fails, so what is to wake it is on its way by then.
  await host.announceWakeTime();
  return true;
}

/** `closeOutPark`, or what cuts the turn when it was storage that failed. */
async function tryToPark(
  host: SessionHost,
  session: Session,
  ctx: Context,
): Promise<
  | boolean
  | {
      readonly cutBy: unknown;
    }
> {
  try {
    return await closeOutPark(host, session, ctx);
  } catch (error) {
    if (!isStorageFailure(error)) {
      throw error;
    }
    return {
      cutBy: ledgerWriteFailed(ctx.id, `session:${ctx.threadId}`, error),
    };
  }
}

/** Whether the turn on `ctx`, which returned, was parked, or cut as storage kept it from that. */
async function comesToRest(host: SessionHost, session: Session, ctx: Context): Promise<boolean> {
  const parking = await tryToPark(host, session, ctx);
  if (typeof parking === 'boolean') {
    return parking;
  }
  await failTurn({
    host,
    session,
    ctx,
    error: parking.cutBy,
  });
  return true;
}

/**
 * Whether the turn on `ctx` is cut before it runs, since storage cannot say whether an abort was
 * stored for it. Throws `cancelled` when one was, and when `close()` has begun to take the turn's
 * connections away: it stays on record for another host to run.
 */
async function isCutBefore(host: SessionHost, session: Session, ctx: Context): Promise<boolean> {
  let isCancelled: boolean | undefined;
  try {
    isCancelled = await session.lease?.cancelledNow();
  } catch (error) {
    await host.connections.release(ctx.id);
    if (!isStorageFailure(error)) {
      throw error;
    }
    await failTurn({
      host,
      session,
      ctx,
      error: ledgerWriteFailed(ctx.id, `turn-lease:${ctx.threadId}`, error),
    });
    return true;
  }
  if (!isCancelled) {
    const { registry } = host.connections;
    if (session.record && host.isClosing() && registry.visibleNames(ctx.id).length > 0) {
      await host.connections.release(ctx.id);
      throw new NoeticErrorImpl({
        kind: 'cancelled',
        reason: 'The harness closed before the message had its turn.',
      });
    }
    return false;
  }
  const reason = 'The turn was cancelled before recovery.';
  ctx.abort(reason);
  throw new NoeticErrorImpl({
    kind: 'cancelled',
    reason,
  });
}

async function runTurn({
  host,
  session,
  ctx,
  signal,
}: {
  host: SessionHost;
  session: Session;
  ctx: Context;
  signal: AbortSignal;
}): Promise<string> {
  const { threadId } = session.runner;
  const cassetteTurn = ctx instanceof ContextImpl ? ctx.cassetteTurn : undefined;
  let cassetteClosed = false;
  const closeCassette = (outcome: 'committed' | 'failed', err?: NoeticErrorImpl): void => {
    if (!cassetteTurn || cassetteClosed) {
      return;
    }
    cassetteClosed = true;
    host.cassette?.closeTurn(threadId, outcome, err);
  };
  let result: string | typeof PARKED | typeof CUT;
  try {
    if (await isCutBefore(host, session, ctx)) {
      return '';
    }
    const flow = session.turnFlow;
    const graph = frameworkCast<Step<ContextData, string, string> | undefined>(flow?.graph);
    if (!graph) {
      await host.connections.release(ctx.id);
      throw new NoeticConfigError({
        code: 'NO_STEP_CONFIGURED',
        message: 'No agentGraph configured on this harness.',
        hint: 'Pass `agentGraph` in constructor options.',
      });
    }
    // Wire signal-abort to context-abort so the interpreter bails cleanly.
    if (signal.aborted) {
      ctx.abort(signal.reason ? String(signal.reason) : 'aborted');
    } else {
      signal.addEventListener(
        'abort',
        () => {
          ctx.abort(signal.reason ? String(signal.reason) : 'aborted');
        },
        {
          once: true,
        },
      );
    }
    try {
      result = await host.run(graph, ctx);
      if (cassetteTurn) {
        await cassetteTurn.commit();
        closeCassette('committed');
      }
    } catch (error: unknown) {
      if (cassetteTurn) {
        const strictErr =
          isNoeticError(error) && error.noeticError.kind === 'replay_diverged'
            ? error
            : cassetteTurn.latchedStrictError;
        closeCassette('failed', strictErr);
        if (strictErr) {
          result = await failTurn({
            host,
            session,
            ctx,
            error: strictErr,
          });
        } else {
          result = await failTurn({
            host,
            session,
            ctx,
            error,
          });
        }
      } else {
        result = await failTurn({
          host,
          session,
          ctx,
          error,
        });
      }
    }
  } finally {
    closeCassette('failed');
  }
  // A flow that caught the wait's cancellation and returned is parked all the
  // same: the wait it was in has not ended, and the woken turn goes back to it.
  if (result === CUT || result === PARKED) {
    return '';
  }
  if (await comesToRest(host, session, ctx)) {
    return '';
  }
  if (
    await keepOrCut({
      host,
      session,
      ctx,
      keep: () =>
        keepHistory({
          host,
          session,
          ctx,
          answer: result,
        }),
    })
  ) {
    return '';
  }
  host.parkWatchers?.forget(threadId, ctx.id);
  await wakeSentAgain(session, ctx);
  await host.announceWakeTimeQuietly();
  return result;
}

/** What was sent again since the turn on `ending` was given up has waited on record for its end. */
async function wakeSentAgain(session: Session, ending: Context): Promise<void> {
  if (session.record?.sentSince.length) {
    await afterOutcome(() =>
      wakeKept(session, {
        ending,
      }),
    );
  }
}

/** Finish the exact execution if it was cancelled, and keep any accepted follow-ups runnable. */
async function closeCancelledTurn(
  host: SessionHost,
  session: Session,
  ctx: Context,
): Promise<void> {
  if (!(await session.lease?.cancelledNow())) {
    return;
  }
  await host.connections.release(ctx.id);
  const taken = takenSteersOf(ctx);
  // The turn as read says which of the messages sent so far are new. Any sent later is.
  const { sent } = session.runner;
  const turn = await session.record?.turn();
  await session.record?.dropCancelledRun(ctx.id, taken);
  if (turn?.executionId === ctx.id) {
    takeCopies(
      session,
      {
        ...turn,
        takenSteers: [
          ...taken,
          ...(turn.takenSteers ?? []),
        ],
      },
      sent,
    );
  }
  await wakeKept(session, {
    ending: ctx,
  });
  await host.announceWakeTimeQuietly();
}

/**
 * What `read` gives of what an interrupted turn had done, tried twice. When storage does not answer
 * then, it costs the history just that: the rest of it is kept all the same.
 */
function lookUp<T>(read: () => Promise<T> | undefined): Promise<T | undefined> {
  return afterOutcome(async () => {
    try {
      return await read();
    } catch {
      return await read();
    }
  });
}

async function failTurn({
  host,
  session,
  ctx,
  error: thrown,
}: {
  host: SessionHost;
  session: Session;
  ctx: Context;
  error: unknown;
}): Promise<typeof PARKED | typeof CUT> {
  const { record } = session;
  const { threadId } = session.runner;
  // An interrupted turn restarts from what it finished, so the
  // interrupting message lands after the work it interrupted.
  if (ctx.abortReason === INTERRUPT_REASON) {
    const left = await lookUp(() => record?.notReplayed(ctx));
    for (const item of left?.items ?? []) {
      ctx.itemLog.append(item);
    }
    for (const id of left?.steers ?? []) {
      noteSteer(ctx, id);
    }
    await keepHistory({
      host,
      session,
      ctx,
      carriedCalls: await lookUp(() => record?.finishedApart(ctx)),
    });
  }
  // A parked turn is not a failed one: its record stays, marked with when
  // to wake it, and the response says so. One that storage kept from parking is cut.
  const parking = await tryToPark(host, session, ctx);
  if (parking === true) {
    return PARKED;
  }
  const error = parking === false ? thrown : parking.cutBy;
  // Cut short with everything before the stop on record: run again later.
  if (
    await closeOutCut({
      host,
      session,
      ctx,
      error,
    })
  ) {
    return CUT;
  }
  host.cuts?.forget(threadId);
  // The turn ended here, in a live process. Say so, or a routine wake would
  // take it for one cut off by a crash and run it again, every time.
  // It stopped rather than redo a recorded effect under a newer flow version:
  // it waits, marked, for the host to settle it.
  const stuck = stuckOf(error);
  if (record && stuck) {
    const told = await withCallsBehind(host, ctx, stuck);
    await record.stick(ctx, told, await unstoredSteersOf(ctx));
    await host.announceWakeTimeQuietly();
    throw new NoeticErrorImpl({
      kind: 'turn_stuck',
      executionId: ctx.id,
      path: told.path,
      from: told.from,
      to: told.to,
      reason: told.reason,
    });
  }
  // A harness that was replaced says nothing about the turn: it is the new
  // holder's now, and marking it stopped would keep a wake from resuming it.
  const replaced = isLeaseLost(error) || session.lease?.lost === true;
  // Its questions go once it is off the record, which is when an `interrupt` clears them. Until
  // then the record says that nobody is offered them, and another host can take the turn up.
  if (ctx.aborted && !replaced) {
    await afterOutcome(async () => {
      await (record ? host.holds.settleWatches(ctx.id) : host.holds.clear(ctx.id));
    });
  }
  if (record && !replaced && ctx.abortReason !== INTERRUPT_REASON) {
    return stopTurn({
      host,
      session,
      record,
      ctx,
      error,
    });
  }
  await host.announceWakeTimeQuietly();
  throw error;
}

/** Have the record say that the turn on `ctx` ended with `error`, and throw what whoever waits is told. */
async function stopTurn({
  host,
  session,
  record,
  ctx,
  error,
}: {
  host: SessionHost;
  session: Session;
  record: ThreadRecord;
  ctx: Context;
  error: unknown;
}): Promise<typeof CUT> {
  const ended = await record.endFailedInvocation(ctx, failureOf(error));
  if (ended) {
    await host.announceWakeTimeQuietly();
    throw ended === 'withdrawn' ? abortedAs(session, error) : error;
  }
  const reason = String(error instanceof Error ? error.message : error);
  const mark = await record.stop(ctx, reason, host.now());
  const isOver = mark === 'aborted' || isAbortStored(session);
  if (!mark && !isOver && isAborted(session)) {
    return goOnUnmarked(host, session, ctx);
  }
  await host.announceWakeTimeQuietly();
  throw isOver ? abortedAs(session, error) : error;
}

/** What a turn whose abort is on record ends with, for whoever waits: `cancelled`, unless `error` says more. */
function abortedAs(session: Session, error: unknown): unknown {
  const ending = turnEndingIn(error)?.noeticError.kind;
  // The runner knows of an abort made here, and whether the flow threw before that.
  const isTold = ending === undefined ? isAborted(session) : ending !== 'ledger_write_failed';
  return isTold
    ? error
    : new NoeticErrorImpl({
        kind: 'cancelled',
        reason: 'The turn was aborted.',
      });
}

/**
 * An abort made here that storage never took does not end the turn (spec 23a § Sessions): it is cut
 * by the write that storage refused. Without a lease no turn is cut, and that is what it fails with.
 */
async function goOnUnmarked(
  host: SessionHost,
  session: Session,
  ctx: Context,
): Promise<typeof CUT> {
  const error = new NoeticErrorImpl({
    kind: 'ledger_write_failed',
    executionId: ctx.id,
    path: `session:${ctx.threadId}`,
    cause: new Error('The abort of the turn could not be stored.'),
  });
  if (
    await closeOutCut({
      host,
      session,
      ctx,
      error,
    })
  ) {
    return CUT;
  }
  await host.announceWakeTimeQuietly();
  throw error;
}

//#endregion

//#region Durable turn outcomes

/**
 * A turn stopped by a recoverable interruption is cut, not failed
 * (spec 23 § Cut turns): its record stays, marked, and a wake runs it again once
 * its back-off is over. Resolves false when `error` does not cut the turn, or the
 * turn has been cut as often as it may be and fails instead.
 */
async function closeOutCut({
  host,
  session,
  ctx,
  error,
}: {
  host: SessionHost;
  session: Session;
  ctx: Context;
  error: unknown;
}): Promise<boolean> {
  const { record } = session;
  const { threadId } = session.runner;
  const reason = host.cuts?.reasonOf(error);
  if (!reason || !record || !host.cuts || !host.leaseOptions) {
    return false;
  }
  // The storage that refused a write may refuse this read: the mark in memory counts then.
  const stored = await record.turn().catch(() => undefined);
  if (reason === 'lease_lost') {
    const isCut = await closeOutLostLease({
      host,
      threadId,
      ctx,
      stored,
    });
    if (isCut) {
      await requeueUnstoredSteers(session, ctx);
    }
    return isCut;
  }
  if ((stored?.executionId === ctx.id && stored.stopped) || isAbortStored(session)) {
    // Another host aborted it, so no wake runs it again: whoever waits is told that it failed.
    return false;
  }
  const messageIds = stored?.executionId === ctx.id ? stored.messageIds : session.turnMessageIds;
  const mark = host.cuts.cut(
    threadId,
    {
      messageIds: messageIds ?? [],
      cut: stored?.executionId === ctx.id ? stored.cut : undefined,
    },
    reason,
    host.now(),
  );
  if (!mark) {
    return false;
  }
  if (await record.cut(ctx, mark)) {
    return false;
  }
  await requeueUnstoredSteers(session, ctx);
  // Aborted here as it was cut, the turn does not come back: what waits goes on, as after any abort.
  if (!isAborted(session)) {
    await keepQueuedMessages(session, record, ctx.id);
  }
  host.cutOfContext.set(ctx, {
    reason,
    attempt: mark.count,
    wakeAt: host.cuts.dueAt(mark),
  });
  // Before the turn answers as cut: whoever wakes it has to know when.
  await host.announceWakeTimeQuietly();
  return true;
}

/**
 * Another holder took the turn (spec 23 § Cut turns, A replaced harness). The
 * turn is theirs: this harness writes nothing to it, counts nothing, and leaves
 * its own queue alone. It is cut only while it is still on record under this
 * execution, when a wake can pick it up should that holder die; otherwise the
 * other holder ended it, and the response fails as before.
 */
async function closeOutLostLease({
  host,
  threadId,
  ctx,
  stored,
}: {
  host: SessionHost;
  threadId: string;
  ctx: Context;
  stored: StoredTurnRecord | undefined;
}): Promise<boolean> {
  if (!host.leaseOptions || stored?.executionId !== ctx.id || stored.parked || stored.stopped) {
    return false;
  }
  const heldUntil = await heldElsewhereUntil(host.leaseOptions, threadId).catch(() => undefined);
  host.cutOfContext.set(ctx, {
    reason: 'lease_lost',
    wakeAt: heldUntil ?? host.now(),
  });
  await host.announceWakeTimeQuietly();
  return true;
}

/**
 * Record the end of a turn whose work is done. Resolves true when that write was
 * refused and the turn was cut instead: a wake replays it to here.
 */
async function keepOrCut({
  host,
  session,
  ctx,
  keep,
}: {
  host: SessionHost;
  session: Session;
  ctx: Context;
  keep: () => Promise<void>;
}): Promise<boolean> {
  try {
    await keep();
    return false;
  } catch (error) {
    if (
      await closeOutCut({
        host,
        session,
        ctx,
        error,
      })
    ) {
      return true;
    }
    host.cuts?.forget(session.runner.threadId);
    const isOver = (await session.record?.endAborted(ctx)) === true || isAbortStored(session);
    throw isOver ? abortedAs(session, error) : error;
  }
}

/** Whether all `messages` were sent here, and none after the thread had given it up. */
async function areCopies(messages: ReadonlyArray<QueuedMessage>): Promise<boolean> {
  return (await Promise.all(messages.map(isCopy))).every(Boolean);
}

/** Start the stored turn before putting kept messages back or reporting drops. */
async function beginStoredTurn({
  host,
  session,
  record,
  ctx,
  messageIds,
  inputItems,
  carriedCalls,
  flow,
  keptSteers,
  resumeId,
  queued,
  taken,
  later,
  startedBy,
  areCopies,
}: {
  host: SessionHost;
  session: Session;
  record: ThreadRecord;
  ctx: Context;
  messageIds: ReadonlyArray<string>;
  inputItems: ReadonlyArray<Item>;
  carriedCalls: OpeningInput['carriedCalls'];
  flow: BegunFlow;
  keptSteers: KeptSteers | undefined;
  resumeId?: string;
  queued?: true;
  taken: ReadonlyArray<string>;
  /** See `TurnInput`. Until this turn has begun they fail with it. */
  later: ReadonlyArray<QueuedMessage>;
  startedBy: string | undefined;
  /** All its messages were sent before the thread gave them up, if it did. */
  areCopies: boolean;
}): Promise<void> {
  const stored = await storeTurnFlow({
    host,
    record,
    ctx,
    flow,
  });
  // What no turn is to take goes in the same write.
  const { answered, dropped } = await sortKept({
    session,
    record,
    keptSteers,
    isNext: resumeId === undefined,
  });
  const unwanted = dropped.filter(({ id }) => !messageIds.includes(id));
  let left: QueuedMessage[];
  const saved = unwanted.length > 0 && ctx instanceof ContextImpl ? savedItemIds(ctx) : undefined;
  const applied = ctx instanceof ContextImpl ? ctx.ledger?.appliedSteers() : undefined;
  const { signal } = session.runner;
  // One that is still coming in can be on record right after that.
  const arriving = [
    ...session.arriving,
  ];
  const sentBefore = [
    ...session.steersSentHere,
  ].filter((id) => !arriving.some((message) => message.id === id));
  // Copies of kept messages that waited behind an interrupt can be out of date: `left` is not. One
  // that is kept after the write below is not in `left`, and runs from the queue.
  const copies = session.runner.queue.peekAll().filter((message) => message.kept);
  const untaken = unwanted.filter(
    (steer) =>
      !applied?.has(steer.id) &&
      !(saved && steerInConversation(steerItems(steer), (id) => saved.has(id))),
  );
  try {
    left = await record.begin(
      ctx,
      messageIds,
      {
        version: flow.version,
        stored,
        rebuild: flow.failure,
      },
      {
        removed: [
          ...answered,
          ...unwanted,
        ].map(({ id }) => id),
        dropped: untaken.map(({ id }) => id),
        // One of them can come here again right up to the write (spec 23a § Sessions).
        isWanted: (id) => isQueuedHere(session, id) && !answered.some((had) => had.id === id),
        inputItems,
        carriedCalls,
        resumeId,
        kept: queued,
        taken,
        startedBy,
        areCopies,
        // What the thread had kept stays kept until the turn of the `interrupt` takes it.
        isAborted: () => signal?.aborted === true,
      },
    );
    session.runner.claim(ctx.id, messageIds, record.sentSince);
    forgetGivenUp(session);
    await leaveDropped(session, record, host.agentName);
    await record.clearReplaced();
    if (resumeId !== undefined) {
      // Only what is decided from here on may bring the turn back once it parks.
      await takeUpAnswers(host.holds, ctx);
    }
  } catch (error) {
    await host.connections.release(ctx.id);
    if (isNoeticError(error) && error.noeticError.kind === 'cancelled') {
      await dropRefusedFlow(host, record, ctx.id);
    }
    throw error;
  }

  const removed = unwanted.filter(({ id }) => !left.some((message) => message.id === id));
  for (const id of sentBefore.filter((sent) => !left.some((message) => message.id === sent))) {
    session.steersSentHere.delete(id);
  }
  session.runner.queue.take((message) => copies.includes(message));
  if (later.length > 0) {
    session.runner.queue.putBack(later);
  }
  const kept = withKeptOptions(session, notInHand(session, left, messageIds));
  session.runner.queue.requeue(kept, record.keptAs);
  // Of what an earlier turn here left, and this one has not. Should storage fail, the next look tells.
  await tellOwed(session).catch(() => undefined);
  // Told only once the record no longer holds them.
  for (const steer of untaken.filter((message) => removed.includes(message))) {
    tellSteerDropped(session, steer, {
      agentName: host.agentName,
      reason: 'kept_steers',
    });
  }
}

/** Nothing on record names the execution of a turn that was refused, so no `forget()` finds its flow. */
async function dropRefusedFlow(
  host: SessionHost,
  record: ThreadRecord,
  executionId: string,
): Promise<void> {
  // One told to restart is still there, and runs on that flow.
  const isOnRecord = await record.turn().then(
    (turn) => turn?.executionId === executionId,
    () => true,
  );
  if (!isOnRecord) {
    await host.flows.drop(executionId);
  }
}

/**
 * Take a steer that the thread gave up as it was sent off the queue: the turn is not to hear it, nor
 * to skip a call for it.
 */
export function dropGivenUp(session: Session, agentName: string, message: QueuedMessage): void {
  const taken = session.runner.queue.take(
    ({ id, sentAs }) => id === message.id && sentAs === message.sentAs,
  );
  if (taken.length > 0) {
    tellSteerDropped(session, message, {
      agentName,
      reason: 'given_up',
    });
  }
}

/**
 * Take the steers off the queue that another host's `abort()` gave up as the turn here was to begin.
 * From then on the record says that this turn has them, and no such abort gives them up.
 */
async function leaveDropped(
  session: Session,
  record: ThreadRecord,
  agentName: string,
): Promise<void> {
  const waiting = session.runner.queue.peekAll().filter((message) => message.stored);
  if (waiting.length === 0) {
    return;
  }
  const saved = await record.stored().catch(() => undefined);
  for (const message of waiting.filter(({ id }) => isDropped(saved, id))) {
    dropGivenUp(session, agentName, message);
  }
}

/** Say that a steer was dropped. A blank message of another kind goes without a word. */
function tellSteerDropped(
  session: Session,
  message: QueuedMessage,
  {
    agentName,
    reason,
  }: {
    agentName: string;
    reason: 'kept_steers' | 'given_up';
  },
): void {
  if (!isSteer(message)) {
    return;
  }
  emitFrameworkEvent({
    broadcaster: session.runner.broadcaster,
    agentName,
    eventType: 'steer_dropped',
    data: {
      messageId: message.id,
      reason,
    },
  });
}

/** The kept messages that are neither queued here nor delivered now. */
function notInHand(
  session: Session,
  kept: ReadonlyArray<QueuedMessage>,
  delivered: ReadonlyArray<string>,
): QueuedMessage[] {
  const inHand = new Set([
    ...session.runner.queue.peekAll().map((message) => message.id),
    ...delivered,
  ]);
  return kept.filter((message) => !inHand.has(message.id));
}

/** Kept messages with the options they were sent with, when this process is where they were sent. */
function withKeptOptions(session: Session, kept: ReadonlyArray<QueuedMessage>): QueuedMessage[] {
  return kept.map((message) => ({
    ...message,
    stored: Promise.resolve(true),
    options: session.runner.owed.get(message.id) ?? message.options,
  }));
}

/**
 * What the turn that `delivered` opens or resumes starts with. A new one takes it behind what the
 * thread kept for after a turn that is gone or that it replaces: another host can have dropped that
 * turn, or died in it, as this one was opening. With an `interrupt` that waits (`orderDelivery`).
 */
async function turnInput(
  session: Session,
  delivered: readonly QueuedMessage[],
): Promise<TurnInput> {
  const { record } = session;
  const [first] = delivered;
  const startedBy = (starting: QueuedMessage | undefined): string | undefined =>
    (delivered.find(({ id }) => id === starting?.joins) ?? starting)?.id;
  const asDelivered: TurnInput = {
    messages: delivered,
    taken: first?.kept ? delivered.map(({ id }) => id) : [],
    later: [],
    startedBy: startedBy(first),
  };
  if (!record || first?.kept || first?.resumeId !== undefined) {
    return asDelivered;
  }
  const { messageIds: ofTurn = [], takenSteers = [], sentAgain = [] } = (await record.turn()) ?? {};
  const ending = delivered.filter(isInterrupt).find(({ ended }) => ended !== undefined);
  // Not a turn that has the `interrupt` itself, sent to another host too: that one goes on.
  const isOther = ending !== undefined && ofTurn.length > 0 && !ofTurn.includes(ending.id);
  const isTurnSince = isOther && (await hadNoTurn(ending.stops));
  // With a turn on record, what is kept is for after that one (`keptOpening`).
  const endedOpening = ending !== undefined && (ofTurn.length === 0 || isTurnSince);
  // Nothing comes with an `interrupt` that has to go behind it, or in kept order.
  if (
    !endedOpening &&
    delivered.every((message) => isInterrupt(message) || ofTurn.includes(message.id))
  ) {
    return asDelivered;
  }
  const starter = startedBy(delivered.find(isInterrupt));
  const { ready } = await sortKept({
    session,
    record,
    copies: delivered,
    // What the write that begins the turn goes by: a steer that it drops is not in the input.
    keptSteers: delivered.find(({ id }) => id === starter)?.options.keptSteers,
    isNext: true,
  });
  const { messages, later, opening } = orderDelivery({
    delivered,
    kept: ready,
    keptAs: record.keptAs,
    ofTurn,
    isTurnSince,
  });
  if (messages.some(isInterrupt)) {
    return {
      messages,
      // Another harness can take what was kept until this turn is on record.
      taken: messages.filter((message) => !delivered.includes(message)).map(({ id }) => id),
      later,
      // None that goes ahead of the `interrupt` for the turn it ended starts this one.
      startedBy: startedBy(
        messages.find((message) => delivered.includes(message) && !opening.includes(message)),
      ),
    };
  }
  return {
    messages: messages.map((message) =>
      ready.includes(message)
        ? {
            ...message,
            // The turn runs with the options of the message that starts it, and no other's.
            options: {
              ...first?.options,
              messageId: message.options.messageId,
              deliveryMode: message.options.deliveryMode,
            },
          }
        : message,
    ),
    // A copy of a steer that the replaced turn had taken has its place, but leaves the record with that.
    taken: messages
      .filter((message) => ready.includes(message))
      .map(({ id }) => id)
      .filter((id) => sentAgain.includes(id) || !takenSteers.includes(id)),
    later,
    startedBy: startedBy(first),
  };
}

/**
 * A decision about the turn landed that is not acted on yet. A run that takes the turn up
 * clears the mark, and can die before it acts: the message sent with the decision still
 * says so then, unless the turn has come to rest since. One sent with a decision that came again goes
 * behind whatever turn a host died in, as that can be a newer one.
 */
function isDecided(
  session: Session,
  turn: StoredTurnRecord,
  messages: ReadonlyArray<QueuedMessage>,
): boolean {
  if (turn.stuck) {
    return false;
  }
  if (turn.answerReady) {
    return true;
  }
  if (turn.parked || turn.stopped) {
    return false;
  }
  return [
    ...messages,
    ...session.runner.queue.peekAll(),
  ].some((message) => message.decidedFor === turn.executionId || message.goesBehind);
}

/**
 * Whether `turn` is the one that an `abort()` stopped the start or the run of. Of a delivery with
 * an `interrupt`, which leads messages that waited, any message will do. All that decides which
 * turn an abort ends stands here.
 */
export function isTurnOf(
  { ids, isInterrupted, resumeId }: GivenUpTurn,
  turn: StoredTurnRecord,
): boolean {
  if (resumeId !== undefined) {
    return turn.executionId === resumeId;
  }
  return isInterrupted
    ? ids.some((id) => turn.messageIds.includes(id))
    : isSameDelivery(turn.messageIds, ids);
}

/** A turn begins or goes on. The one that an earlier abort stopped is no longer on record as it was. */
function forgetGivenUp({ givenUp, runner }: Session): void {
  for (const signal of givenUp.keys()) {
    if (signal !== runner.signal) {
      givenUp.delete(signal);
    }
  }
}

/** The record was last written at `term`. When this harness never had that, another ran a turn since. */
function noteTerm(session: Session, term: number | undefined): void {
  if (term === undefined || term === session.lease?.term || term <= (session.term ?? 0)) {
    return;
  }
  session.term = term;
  forgetGivenUp(session);
}

/**
 * What an abort here had stopped of the turn on record, if it is that turn. The others are
 * forgotten: they are off the record, and a message sent again since starts a new turn.
 */
function givenUpOf(
  { givenUp }: Session,
  turn: StoredTurnRecord | undefined,
): GivenUpTurn | undefined {
  let found: GivenUpTurn | undefined;
  for (const [signal, aborted] of givenUp) {
    if (turn && isTurnOf(aborted, turn)) {
      aborted.resumeId = turn.executionId;
      found = aborted;
      continue;
    }
    givenUp.delete(signal);
  }
  return found;
}

/**
 * Take the copies of an aborted turn's messages, and of the steers it had heard, off the queue:
 * they came again before it was given up (`sent`, when that is known), and go with it. Those sent
 * since stay, and so does an `interrupt`: the turn it cancels does not answer it.
 */
export function takeCopies(
  { runner }: Session,
  {
    executionId,
    ...turn
  }: Pick<StoredTurnRecord, 'messageIds' | 'takenSteers' | 'sentAgain'> & {
    executionId?: string;
  },
  sent = runner.sent,
): void {
  runner.queue.take(
    (message) =>
      (message.resumeId === undefined || message.resumeId === executionId) &&
      (message.sentAs ?? 0) <= sent &&
      runner.isCopy(message, turn),
  );
}

/**
 * What is left of `messages` when an abort here stopped `turn`, which is dropped if it is
 * parked or stuck. Undefined when none did, or when `abort()` could not end the turn and nothing but its
 * own messages or a wake come since: it goes on then, as it does when another host settled it since.
 */
async function leftByAbort({
  session,
  record,
  turn,
  aborted,
  messages,
}: {
  session: Session;
  record: ThreadRecord;
  turn: StoredTurnRecord;
  aborted: GivenUpTurn | undefined;
  messages: ReadonlyArray<QueuedMessage>;
}): Promise<ReadonlyArray<QueuedMessage> | undefined> {
  const isOwn = ({ id }: QueuedMessage): boolean => turn.messageIds.includes(id);
  if (!aborted) {
    return undefined;
  }
  if (aborted.isOver && messages.every(isOwn)) {
    session.givenUp.clear();
    return undefined;
  }
  const isGone = !isResting(turn) || (await record.drop(turn.executionId, session.lease));
  if (!isGone && aborted.isOver) {
    // Another host settled it after the abort that failed, so it goes on: what came since waits.
    session.givenUp.clear();
    throw turnChanged();
  }
  if (aborted.isOver) {
    // Copies from before the abort are gone: these were sent since.
    return messages.filter(({ resumeId }) => resumeId === undefined);
  }
  takeCopies(session, turn, aborted.sent);
  return messages.filter((message) => !isOwn(message) && !turn.takenSteers?.includes(message.id));
}

/** Whether a stored turn nobody runs is to go on, so that no message may replace it. */
function waitsToGoOn(host: SessionHost, session: Session, turn: StoredTurnRecord): boolean {
  return (
    isResting(turn) ||
    // One that was aborted as it was cut has both marks, and does not go on.
    (turn.stopped === undefined && host.cuts?.markOf(session.runner.threadId, turn) !== undefined)
  );
}

/**
 * Messages that reached the runner while the thread's turn is parked or stuck
 * (one that landed as the turn was closing out, say). Starting a turn with them
 * would throw the waiting one away, so they are kept in storage for after it. A
 * steer wakes a parked turn, as one delivered a moment later would. A turn that was
 * decided about, in whatever state it rests, is queued to resume at once. An
 * `interrupt` is not set aside: replacing the turn is what it asks for. But one of the
 * turn's own that came again brings that turn back, and the others wait behind it.
 * Resolves the messages that are left to open a turn with: none when they were set aside.
 * Those of a turn that was aborted go with it, unless they were sent again after that.
 */
async function setAside({
  host,
  session,
  record,
  messages: sent,
}: {
  host: SessionHost;
  session: Session;
  record: ThreadRecord;
  messages: ReadonlyArray<QueuedMessage>;
}): Promise<ReadonlyArray<QueuedMessage>> {
  const saved = await record.stored();
  const turn = saved?.turn;
  noteTerm(session, saved?.term);
  session.decidedId = turn?.answerReady ? turn.executionId : undefined;
  const aborted = givenUpOf(session, turn);
  const resumeId = sent[0]?.resumeId;
  if (resumeId !== undefined && resumeId !== turn?.executionId) {
    waitOnRecord(session, sent, resumeId);
    return [];
  }
  if (!turn) {
    return sent;
  }
  // One that nobody goes on with is no reason to wait: any message replaces it.
  const goesOn = isDecided(session, turn, sent) || waitsToGoOn(host, session, turn);
  const messages = goesOn ? await withoutMissedMode(turn, sent) : sent;
  const { signal } = session.runner;
  // An `interrupt` that stops this start replaces the turn, once it comes with the messages.
  const isStopped = signal?.aborted === true && signal.reason === INTERRUPT_REASON;
  const isOver =
    !isStopped && isOverFor(turn, messages, host.leaseOptions?.storage.swapGuarded !== undefined);
  if (isOver || session.lease?.wasCancelled(turn.executionId)) {
    return endGivenUp({
      host,
      session,
      record,
      messages,
      turn,
    });
  }
  const unaborted = await leftByAbort({
    session,
    record,
    turn,
    aborted,
    messages,
  });
  if (unaborted) {
    return unaborted;
  }
  const others = messages.filter((message) => !turn.messageIds.includes(message.id));
  // Nothing but the turn's own: they resume it.
  if (others.length === 0) {
    return messages;
  }
  if (isInterruptAgain(messages, turn)) {
    const kept = await Promise.all(
      others.map((message) => asSteerOnRecord(session, record, message)),
    );
    session.runner.queue.requeue(kept.flat());
    return messages.filter((message) => !others.includes(message));
  }
  return keepBehind({
    host,
    session,
    record,
    turn,
    messages: withoutCopies(session, turn, messages),
    others,
  });
}

/**
 * `messages` without those that are copies of the ones the parked `turn` has, when an `interrupt` that
 * was sent after them replaces it: they go with it (spec 23a § New or a copy). A turn without a mark
 * (`sentAgain`) began after the `interrupt` was sent. That spared what the thread had `stored`.
 * The record tells of them: the turn that the `interrupt` starts can have them, or they are dropped.
 */
function withoutCopies(
  session: Session,
  turn: StoredTurnRecord,
  messages: ReadonlyArray<QueuedMessage>,
): ReadonlyArray<QueuedMessage> {
  if (!turn.parked || !hasNewInterrupt(messages, turn)) {
    return messages;
  }
  const since = sentSince(session, messages);
  const isCopy = ({ id, stored }: QueuedMessage): boolean =>
    (stored === undefined || turn.sentAgain !== undefined) &&
    turn.messageIds.includes(id) &&
    !turn.sentAgain?.includes(id) &&
    !since.includes(id);
  const copies = messages.filter(isCopy);
  session.runner.leaveToRecord(copies.map(({ id }) => id));
  return messages.filter((message) => !copies.includes(message));
}

/**
 * `message` as it goes to the turn on record, or none when the thread gave it up. A steer that was to
 * open a turn itself is not stored yet, and the turn may skip calls for it: another host has to find
 * it then.
 */
async function asSteerOnRecord(
  { runner }: Session,
  record: ThreadRecord,
  message: QueuedMessage,
): Promise<QueuedMessage[]> {
  if (!isSteer(message) || message.stored) {
    return [
      message,
    ];
  }
  const kept = await record.keepSteer(message);
  if (kept.isGivenUp) {
    runner.letGo(
      [
        message.id,
      ],
      'The message was given up before it had its turn.',
    );
    return [];
  }
  return [
    asKept(message, kept),
  ];
}

/** `message` as it waits here, now that it `kept` its place on record. */
export function asKept(message: QueuedMessage, { mode, isStored }: KeptSteer): QueuedMessage {
  const stored = message.stored ?? Promise.resolve(true);
  return {
    ...message,
    deliveryMode: mode,
    stored: isStored ? stored : undefined,
    // For the turn after the one on record, it is no longer that one's.
    kept: (isStored && mode === 'next-turn') || undefined,
  };
}

/**
 * Take the `turn`, which was given up, off the record. Resolves those of `messages` that are not
 * its own, which open a turn. With none left, whoever waits for it is told that it was cancelled.
 */
async function endGivenUp({
  host,
  session,
  record,
  messages,
  turn,
}: {
  host: SessionHost;
  session: Session;
  record: ThreadRecord;
  messages: ReadonlyArray<QueuedMessage>;
  turn: StoredTurnRecord;
}): Promise<ReadonlyArray<QueuedMessage>> {
  if (!isResting(turn)) {
    session.lease?.bind(turn.executionId);
  }
  const isGone = isResting(turn)
    ? await record.drop(turn.executionId, session.lease)
    : await record.dropCancelledRun(turn.executionId);
  if (!isGone) {
    // Another host settled it since it was read: to go on would have its messages resume it.
    throw turnChanged();
  }
  const left = messages.filter(({ id, resumeId }) => resumeId === undefined && !isOfTurn(turn, id));
  if (left.length > 0) {
    return left;
  }
  host.inBackground(session.runner.whenIdle().then(() => wakeKept(session)));
  await host.announceWakeTimeQuietly();
  throw new NoeticErrorImpl({
    kind: 'cancelled',
    reason: 'The turn was cancelled before recovery.',
  });
}

/** Set the `others` of `messages` aside when `turn` is to go on. Resolves `messages` when it is not. */
async function keepBehind({
  host,
  session,
  record,
  turn,
  messages,
  others,
}: {
  host: SessionHost;
  session: Session;
  record: ThreadRecord;
  turn: StoredTurnRecord;
  messages: ReadonlyArray<QueuedMessage>;
  others: ReadonlyArray<QueuedMessage>;
}): Promise<ReadonlyArray<QueuedMessage>> {
  const decided = isDecided(session, turn, messages);
  if (!decided && !waitsToGoOn(host, session, turn)) {
    return messages;
  }
  if (messages.some(isInterrupt)) {
    return messages;
  }
  for (const message of others) {
    if (
      !(await keepForLater({
        session,
        record,
        message,
        behind: turn,
      }))
    ) {
      return messages;
    }
  }
  const { queue, threadId } = session.runner;
  if (decided && host.flows.ownsTurn(turn)) {
    const options = await optionsToQueue({
      session,
      turn,
      causes: [
        ...messages,
        ...queue.peekAll(),
      ],
      ask: (asked) => host.storedTurnOptions(threadId, asked),
    });
    // Another host can still end the turn. Its messages that came again, behind this, run if
    // it is gone: `claim` drops them once it is this runner's.
    queue.requeue([
      ...resumeMessages(turn, options),
      ...cameAgain(messages, others),
    ]);
    return [];
  }
  if (turn.parked && messages.some(isSteer)) {
    host.inBackground(wakeForSteer(host, session, messages));
  }
  return [];
}

/** Wake the turn for a steer that was set aside. Another host can have woken it, and answered, first. */
async function wakeForSteer(
  host: SessionHost,
  session: Session,
  messages: ReadonlyArray<QueuedMessage>,
): Promise<void> {
  const { runner } = session;
  await runner.whenIdle();
  await host.wakeFor(runner.threadId, messages);
  if (runner.isIdle()) {
    await tellOwed(session, messages);
  }
}

/** The messages that are not among `others`, each naming those of them that were sent after it. */
function cameAgain(
  messages: ReadonlyArray<QueuedMessage>,
  others: ReadonlyArray<QueuedMessage>,
): QueuedMessage[] {
  return messages.flatMap((message, at) =>
    others.includes(message)
      ? []
      : [
          {
            ...message,
            before: messages
              .slice(at + 1)
              .filter((later) => others.includes(later))
              .map(({ id }) => id),
          },
        ],
  );
}

/** Hand the turn's lease back and return the thread record to best-effort writes. */
async function releaseLease(
  { holds }: Pick<SessionHost, 'holds'>,
  session: Session,
): Promise<void> {
  const lease = session.lease;
  session.term = lease?.term ?? session.term;
  session.lease = undefined;
  session.stopRecording?.();
  session.record?.hold(undefined);
  if (lease?.executionId !== undefined) {
    holds.leased.delete(lease.executionId);
  }
  await lease?.release();
}

/** Has the turn's record say what the run on `ctx` takes up, for as long as it runs. */
function recordTaking(
  session: Session,
  { id }: Context,
  { holds }: Pick<SessionHost, 'holds'>,
): void {
  const { record } = session;
  if (!record) {
    return;
  }
  holds.recorders.set(id, (names) => record.takeUp(id, names));
  session.stopRecording = () => holds.recorders.delete(id);
}

function bindLease(
  ctx: Context,
  lease: TurnLease | undefined,
  {
    parkGraceMs,
    parkWatchers,
    holds,
    now,
  }: Pick<SessionHost, 'parkGraceMs' | 'parkWatchers' | 'holds' | 'now'>,
): void {
  const ledger = ctx instanceof ContextImpl ? ctx.ledger : undefined;
  if (lease) {
    lease.bind(ctx.id);
    holds.leased.add(ctx.id);
    ledger?.fence(lease);
    lease.keep((reason) => ctx.abort(`lease_lost: ${reason}`));
  }
  ledger?.parking.arm({
    graceMs: parkGraceMs,
    onPark: () => ctx.abort(PARK_REASON),
    now,
    news: parkWatchers?.newsOf(ctx.id),
  });
}

type Stuck = NonNullable<StoredTurnRecord['stuck']>;

/** How many calls the reason of a stuck turn names. */
const MAX_NAMED = 3;

/** `stuck` with all that a `continue` goes past beside what it is about: a person decides that too. */
async function withCallsBehind(
  { holds }: Pick<SessionHost, 'holds'>,
  ctx: Context,
  stuck: Stuck,
): Promise<Stuck> {
  if (stuck.reason === undefined) {
    // The stop is about the flow's version: a `continue` goes past what is there, and no more.
    return stuck;
  }
  // Without the list the turn still stops, and says why.
  const calls = await callsBehind(holds, ctx).catch(() => []);
  const others = calls.filter(({ path }) => path !== stuck.path);
  if (others.length === 0) {
    return {
      ...stuck,
      calls,
    };
  }
  const named = others
    .slice(0, MAX_NAMED)
    .map(
      ({ path, name, args = '…', finished }) =>
        `${name === undefined ? `the call at '${path}'` : `${name}(${args})`} ${finished ? 'finished' : 'may have gone through'}`,
    );
  const more = others.length - named.length;
  return {
    ...stuck,
    calls,
    reason: `${stuck.reason}. That goes past ${others.length === 1 ? 'one other call' : `${others.length} other calls`} too, which the code makes again if its arguments change: ${named.join('; ')}${more > 0 ? `; and ${more} more, which harness.listStuckRuns() has` : ''}`,
  };
}

/** What a `turn_stuck` error says about where the turn stopped, or undefined for any other error. */
function stuckOf(error: unknown): Stuck | undefined {
  const ending = turnEndingIn(error)?.noeticError;
  if (ending?.kind !== 'turn_stuck') {
    return undefined;
  }
  const { path, from, to, reason } = ending;
  return {
    path,
    from,
    to,
    reason,
  };
}

function isLeaseLost(error: unknown): boolean {
  return isNoeticError(error) && error.noeticError.kind === 'lease_lost';
}

/** What a turn's run resolves to when it parked instead of finishing. */
const PARKED: unique symbol = Symbol('parked');

/** What a turn's run resolves to when it was cut instead of failing (spec 23 § Cut turns). */
const CUT: unique symbol = Symbol('cut');

/** Whether a turn runs here that is neither ending nor parking: one an interrupt can stop. */
export function isTurnUnderWay({ runner }: Session): boolean {
  const { context } = runner;
  return context !== undefined && !context.aborted;
}

/** How long `close()` waits for turns: a storage may never answer, and code may never end. */
const CLOSE_TURNS_MS = 2e3;

/**
 * The harness closes, and takes the connections of its turns on record away. They are for the next
 * harness to go on with, which must not begin while one still ends here.
 */
export function turnsAtClose(
  sessions: Iterable<Session>,
  registry: Pick<SessionHost['connections']['registry'], 'visibleNames'>,
  holds: HeldCalls,
): {
  /** Before the connections go: resolves once those that wait for a person are parked. */
  park(): Promise<unknown>;
  /** After that: resolves once what became of each is on record. */
  end(): Promise<void>;
} {
  const turns = [
    ...sessions,
  ].flatMap(({ runner }) => {
    const { context } = runner;
    return context instanceof ContextImpl &&
      context.ledger &&
      registry.visibleNames(context.id).length > 0
      ? [
          {
            runner,
            context,
            parking: context.ledger.parking,
          },
        ]
      : [];
  });
  const areOver = new AbortController();
  const limit = sleep(CLOSE_TURNS_MS, areOver.signal);
  /**
   * One that waits for a person would else keep its lease here, and act on an answer without its
   * connections. A turn at work parks as soon as it comes to wait, which can be a moment after
   * `close()` was called: it looks at its question again now and then.
   */
  const parked = async ({ runner, context, parking }: (typeof turns)[number]): Promise<void> => {
    parking.hurry();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const asked = isParking(context) ? [] : await holds.list(rootIdOf(context)).catch(() => []);
    if (isParking(context) || asked.some(({ resolution }) => !resolution)) {
      await runner.whenIdle();
    }
  };
  return {
    park: () =>
      Promise.race([
        Promise.all(turns.map(parked)),
        limit,
      ]),
    end: async () => {
      await Promise.race([
        Promise.all(turns.map(({ runner }) => runner.whenIdle())),
        limit,
      ]);
      areOver.abort();
    },
  };
}

/** Whether the turn on `ctx` has left its steps to park. */
export function isParking(ctx: Context | undefined): boolean {
  return ctx !== undefined && parkedUntil(ctx) !== undefined;
}

/** When the turn on `ctx` parked until, or undefined when it did not park. */
function parkedUntil(ctx: Context): number | undefined {
  if (ctx.abortReason !== PARK_REASON || !(ctx instanceof ContextImpl)) {
    return undefined;
  }
  return ctx.ledger?.parking.parkedUntil;
}

//#endregion
