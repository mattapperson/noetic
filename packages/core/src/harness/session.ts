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
import type { ParkResult } from '../runtime/session-runner';
import { SessionRunner } from '../runtime/session-runner';
import { bindSessionQueue, steerInConversation, steerItems } from '../runtime/steer-inbox';
import type { ConnectionGate } from './connection-gate';
import type {
  CassetteManager,
  CassetteTurnSession,
  QueuedMessage,
  TurnLeaseOptions,
} from './deps/runtime';
import {
  ContextImpl,
  heldElsewhereUntil,
  INTERRUPT_REASON,
  inputToItems,
  isSteer,
  rootIdOf,
  storedCancellation,
  TurnLease,
} from './deps/runtime';
import type {
  Context,
  ContextData,
  ContextLayer,
  ExecuteOptions,
  FlowRebuildFailure,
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
import type { StoredTurnRecord, ThreadRecord } from './thread-record';
import { isSameDelivery, takenSteersOf } from './thread-record';
import type { TurnCuts } from './turn-cuts';

//#region Session types and queue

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
  arriving?: number;
  /** The `execute()` options of the turn in flight, to resume it with if it parks. */
  turnOptions?: ExecuteOptions;
  /** The flow the turn in flight runs: the harness's, or the stored one it began under. */
  turnFlow?: TurnFlow;
  /** The message ids of the turn in flight: what its cuts are counted by. */
  turnMessageIds?: ReadonlyArray<string>;
  /**
   * The options of messages kept in storage for after a parked turn, by message
   * id. Options hold live objects (layers, connections) storage cannot, so they
   * wait here; a message another process picks up keeps its `resourceId` only.
   */
  readonly keptOptions: Map<string, ExecuteOptions>;
}

/** Keep `message` in storage for after the thread's parked turn, with its options. */
export async function keepForLater({
  session,
  record,
  message,
  parked,
}: {
  session: Session;
  record: ThreadRecord;
  message: QueuedMessage;
  parked?: string;
}): Promise<boolean> {
  const kept = await record.keepQueued(message, parked);
  if (kept) {
    session.keptOptions.set(message.id, message.options);
  }
  return kept;
}

/** Keep queued messages with a paused turn. An interrupt still starts a replacement. */
async function keepQueuedMessages(session: Session, record: ThreadRecord): Promise<void> {
  const interrupts: QueuedMessage[] = [];
  for (const queued of session.runner.queue.drainAll()) {
    if (queued.deliveryMode === 'interrupt') {
      interrupts.push(queued);
      continue;
    }
    await keepForLater({
      session,
      record,
      message: queued,
    });
  }
  // An interrupt replaces the turn, parked or not: it stays for the runner to start.
  for (const interrupt of interrupts.reverse()) {
    session.runner.queue.prepend(interrupt);
  }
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
  wake(opts: { threadId: string; options?: ExecuteOptions }): Promise<string[]>;
  now(): number;
  /** Whether `close()` has begun. */
  isClosing(): boolean;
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
    keptOptions: new Map(),
    record,
    runner: new SessionRunner({
      threadId,
      agentName: host.agentName,
      saveAbort: guarded
        ? () => {
            const ctx = session.runner.context;
            return ctx instanceof ContextImpl ? ctx.ledger?.cancelSpawn() : session.lease?.cancel();
          }
        : undefined,
      parkEnd: guarded
        ? (ctx) =>
            endPark({
              host,
              session,
              ctx,
              lease: guarded,
            })
        : undefined,
      createContext: (delivered, opts) =>
        openTurn({
          host,
          session,
          delivered,
          cassetteTaint: opts?.cassetteTaint,
        }),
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
        try {
          return await runTurn({
            host,
            session,
            ctx,
            signal,
          });
        } catch (error) {
          if (
            isNoeticError(error) &&
            error.noeticError.kind === 'cancelled' &&
            (await session.lease?.cancelledNow())
          ) {
            await closeCancelledTurn(host, session, ctx);
          }
          throw error;
        } finally {
          try {
            await host.disposeNamespaces(ctx);
          } finally {
            await releaseLease(host, session);
          }
          // An answer that landed while this harness still held the lease could not
          // wake the turn. Now that it is free, do that.
          if (parkedUntil(ctx) !== undefined) {
            // Should this fail, the answer is stored, and the next `wake()` finds it.
            void host.wakeIfAnswered(threadId, ctx.id).catch(() => undefined);
          }
        }
      },
      cutOf: (ctx) => host.cutOfContext.get(ctx),
      heldCalls: (ctx) => host.holds.unanswered(rootIdOf(ctx)),
      // Stored totals are the session's usage; the runner only mirrors them.
      onTurnUsage: record
        ? async (spent) => {
            session.runner.seedUsage(await record.addUsage(spent));
          }
        : undefined,
    }),
  };

  return session;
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
}): Promise<ParkResult> {
  const { record } = session;
  const { threadId } = ctx;
  const cancelled = await storedCancellation(lease, threadId, ctx.id);
  const saved = await record?.parkResult(ctx.id);
  if (saved?.kind === 'completed' || !cancelled) {
    return (
      saved ?? {
        kind: 'cancelled',
      }
    );
  }
  await record?.drop(ctx.id);
  host.parkWatchers?.stop(threadId, ctx.id);
  await wakeKept(session, {
    cancelled: ctx,
  });
  await host.announceWakeTimeQuietly();
  return {
    kind: 'cancelled',
  };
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
  const lease =
    record && host.leaseOptions
      ? await TurnLease.take(host.leaseOptions, threadId, {
          signal: runner.signal,
          above: await record.term(),
        })
      : undefined;
  record?.hold(lease);
  session.lease = lease;
  let opened = false;
  let stored: StoredTurnRecord | undefined;
  try {
    if (!(await keptStillQueued(record, delivered))) {
      return undefined;
    }
    const resumeId = delivered[0]?.resumeId;
    // Kept messages leave storage under a guard, so they are only checked where it can guard.
    const checked = !delivered[0]?.kept || host.leaseOptions?.storage.swapGuarded !== undefined;
    const fresh =
      record && lease && checked && resumeId === undefined
        ? await freshDelivery({
            session,
            record,
            messages: delivered,
            agentName: host.agentName,
          })
        : delivered;
    const messages = await withoutOthersSteers(session, fresh);
    if (messages.length === 0) {
      return undefined;
    }
    const pinned = resumeId !== undefined;
    stored = pinned ? await pinnedTurn(session, messages, resumeId) : undefined;
    if (pinned && !stored) {
      return undefined;
    }
    if (
      record &&
      !messages[0]?.kept &&
      (await setAside({
        host,
        session,
        record,
        messages,
      }))
    ) {
      return undefined;
    }
    await keepCutTurn({
      host,
      record,
      messages,
    });
    const items = messages.flatMap((message) => inputToItems(message.input));
    const ctx = await buildTurnContext({
      host,
      session,
      items,
      messages,
      lease,
      stored,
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
    }
  }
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

async function keptStillQueued(
  record: ThreadRecord | undefined,
  messages: readonly QueuedMessage[],
) {
  if (!messages[0]?.kept) {
    return true;
  }
  const queued = new Set((await record?.steers('idle'))?.map((message) => message.id));
  return messages.every((message) => queued.has(message.id));
}

/** Whether `turn`, as recorded, is the turn `runner` is running, or resumes with the delivery it is starting. */
export function isTurnOf(runner: SessionRunner, turn: StoredTurnRecord): boolean {
  if (runner.context) {
    return runner.context.id === turn.executionId;
  }
  return runner.delivery !== undefined && isSameDelivery(turn.messageIds, runner.delivery.ids);
}

async function pinnedTurn(session: Session, messages: readonly QueuedMessage[], resumeId?: string) {
  const stored = await session.record?.redelivered(messages.map((message) => message.id));
  checkWake(resumeId, stored?.executionId);
  if (stored) {
    session.lease?.bind(stored.executionId);
    session.runner.savePendingAbort();
  }
  return stored;
}

function checkWake(resumeId: string | undefined, executionId: string | undefined): void {
  if (resumeId !== undefined && resumeId !== executionId) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: 'The stored turn ended before it could resume.',
    });
  }
}

/** Route stored follow-ups through the regular runner after an aborted park. */
export async function wakeKept(
  session: Session,
  {
    cancelled,
    options,
  }: {
    cancelled?: Context;
    options?: ExecuteOptions;
  } = {},
): Promise<boolean> {
  const { runner, record, keptOptions } = session;
  const ready = () =>
    (runner.getStatus().kind === 'idle' ||
      (runner.context === cancelled && cancelled !== undefined)) &&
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
      options: {
        ...(keptOptions.get(message.id) ?? message.options),
        ...options,
      },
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
  session.runner.answerWith(
    {
      items: await record.responseHistory(),
      usage: {
        inputTokens: 0,
        outputTokens: 0,
      },
      text,
      replayed: true,
    },
    id,
  );
}

/**
 * `messages` without the stored steers that are no longer this delivery's to run,
 * which are taken off the queue behind it as well. One gone from the record was
 * applied, by a harness that replaced this one (spec 23 § Cut turns). One the turn
 * on record had taken stays with that turn, as does one delivered here while a
 * replaced harness's turn is unfinished: resuming it puts them back.
 */
async function withoutOthersSteers(
  session: Session,
  messages: readonly QueuedMessage[],
): Promise<readonly QueuedMessage[]> {
  const { record, lease } = session;
  const { queue } = session.runner;
  const waiting = queue.peekAll().filter((message) => message.stored);
  if (!record || (waiting.length === 0 && !messages.some((message) => message.stored))) {
    return messages;
  }
  const saved = await record.stored();
  if (!saved) {
    return messages;
  }
  // The turn that takes one back from the record runs it with its own options.
  const leave = (message: QueuedMessage) => {
    if (saved.steers?.some((steer) => steer.id === message.id)) {
      session.keptOptions.set(message.id, message.options);
    }
  };
  for (const message of waiting) {
    if (await isLeftToRecord(message, saved)) {
      queue.take((queued) => queued === message);
      leave(message);
    }
  }
  const isCutShort = lease !== undefined && isUnfinished(saved.turn);
  const ours: QueuedMessage[] = [];
  for (const message of messages) {
    if (await isLeftToRecord(message, saved, isCutShort)) {
      leave(message);
      continue;
    }
    ours.push(message);
  }
  return ours;
}

/** A thread's record as read. */
type SavedSession = NonNullable<Awaited<ReturnType<ThreadRecord['stored']>>>;

/** Whether a turn on record was cut off, with nothing to say it stopped or waits. */
function isUnfinished(turn: StoredTurnRecord | undefined): boolean {
  return turn !== undefined && !turn.stopped && !turn.parked && !turn.stuck;
}

/** Whether storage took `message` and it is gone from there, or stays with the turn there. */
async function isLeftToRecord(
  message: QueuedMessage,
  { steers, turn }: SavedSession,
  isWithTurn = false,
): Promise<boolean> {
  if (!(await message.stored)) {
    return false;
  }
  const isKept = steers?.some((steer) => steer.id === message.id) === true;
  return !isKept || isWithTurn || turn?.takenSteers?.includes(message.id) === true;
}

/** A queued retry may have finished elsewhere while this runner waited for its lease. */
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
  const dropped = messages[0]?.kept
    ? messages.filter(
        (message) =>
          !answers.has(message.id) &&
          dropSteer(message, message.options.keptSteers, session.keptOptions.has(message.id)),
      )
    : [];
  const skip = new Set([
    ...answers.keys(),
    ...dropped.map((message) => message.id),
  ]);
  if (messages[0]?.kept && skip.size > 0) {
    if (!(await record.dropKept(skip))) {
      return [];
    }
    for (const message of dropped) {
      tellSteerDropped(session, agentName, message.id);
    }
  }
  const fresh = messages.filter((message) => !skip.has(message.id));
  const id = messages.at(-1)?.id;
  const text = id === undefined ? undefined : answers.get(id);
  if (fresh.length === 0 && id !== undefined && text !== undefined) {
    await answerRecorded({
      session,
      record,
      id,
      text,
    });
  }
  return fresh;
}
//#endregion

//#region Turn lifecycle

/** Keep the answer and conversation for redelivery and the next turn. */
async function keepHistory({
  host,
  session,
  ctx,
  answer,
}: {
  host: SessionHost;
  session: Session;
  ctx: Context;
  answer?: string;
}): Promise<void> {
  const { record } = session;
  const { threadId, queue } = session.runner;
  // A resumed turn re-queues the steers its last run kept. One a replayed step
  // applied is in the conversation, and must not run again as the next turn.
  const applied = new Set(ctx.itemLog.items.map((item) => ('id' in item ? item.id : undefined)));
  queue.take(
    (message) =>
      isSteer(message) && steerInConversation(steerItems(message), (id) => applied.has(id)),
  );
  if (record) {
    await record.end(ctx, {
      history: ctx.itemLog.items,
      queuedIds: queue.peekAll().map((message) => message.id),
      answer,
    });
    host.cuts?.forget(threadId);
    return;
  }
  if (ctx instanceof ContextImpl) {
    session.namespaceItems = ctx.namespaceItems();
    session.responseItems = ctx.responseHistory();
  }
  session.accumulatedItems = [
    ...ctx.itemLog.items,
  ];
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
    },
  );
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

/** A stuck turn the host chose to go on with may discard what no longer matches. */
function acceptVersionLoss(ctx: Context, accept: StoredTurnRecord['accept']): void {
  if (accept && ctx instanceof ContextImpl) {
    ctx.ledger?.acceptVersionLoss(typeof accept === 'string' ? accept : undefined);
  }
}

async function buildTurnContext({
  host,
  session,
  items,
  messages,
  lease,
  stored,
  cassetteTaint,
}: {
  host: SessionHost;
  session: Session;
  items: ReadonlyArray<Item>;
  messages: ReadonlyArray<QueuedMessage>;
  lease: TurnLease | undefined;
  stored?: StoredTurnRecord;
  cassetteTaint?: boolean;
}): Promise<Context> {
  const { record } = session;
  const { threadId } = session.runner;
  const kept = messages[0]?.kept;
  const previous = kept ? undefined : record;
  const options: ExecuteOptions = messages[0]?.options ?? {};
  // The turn is starting or resuming here: nothing needs to watch over it.
  session.turnOptions = options;
  host.parkWatchers?.stop(threadId);
  const delivered = messages.map((m) => m.id);
  const turn = stored ?? (await previous?.redelivered(delivered));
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
    if (!resumed && ctx instanceof ContextImpl) {
      ctx.namespaceInput = items;
      loadThreadItems(setup, ctx, await record?.stored());
    }
    bindLease(ctx, lease, host);
    if (lease?.cancelled) {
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
    acceptVersionLoss(ctx, (await record?.turn())?.accept);
    if (record) {
      await beginStoredTurn({
        host,
        session,
        record,
        ctx,
        messageIds,
        inputItems: items,
        flow,
        keptSteers: options.keptSteers,
        resumeId: turn?.executionId,
        queued: kept,
      });
      // A turn on record can be cut off from here on. A host that sleeps between
      // requests has to know when to come back and look (see `turnDueAt`).
      if (host.leaseOptions) {
        await host.announceWakeTimeQuietly();
      }
    }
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
 * source, or runs under a new execution, leaves none behind. Resolves the hash of
 * what is stored for the turn.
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
  if (
    turn?.version === undefined ||
    turn.flow === undefined ||
    (turn.version === own.version && turn.flow === own.stored?.hash)
  ) {
    return own;
  }
  const rebuilt = await host.flows.rebuild(turn.executionId, turn.version, turn.flow);
  if (rebuilt === undefined) {
    return own;
  }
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
  const queue = session.runner.queue;
  const queued = queue.drainAll();
  const waiting = queued.filter((message) => message.deliveryMode !== 'interrupt');
  let putBack = queued;
  try {
    await record.park(ctx, {
      until,
      queued: waiting,
      // Stored with the park, so it brings the turn back even if this process ends here.
      isAnswered: await host.holds.hasAnswer(rootIdOf(ctx)),
    });
    putBack = queued.filter((message) => message.deliveryMode === 'interrupt');
    for (const message of waiting) {
      session.keptOptions.set(message.id, message.options);
    }
  } finally {
    for (const message of putBack.reverse()) {
      queue.prepend(message);
    }
  }
  host.cuts?.forget(threadId);
  await host.connections.release(ctx.id);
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
  // Before the turn answers as parked: whoever wakes it has to know when.
  await host.announceWakeTime();
  return true;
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
    const cancelled = await session.lease?.cancelledNow().catch(async (error: unknown) => {
      await host.connections.release(ctx.id);
      throw error;
    });
    if (cancelled) {
      const reason = 'The turn was cancelled before recovery.';
      ctx.abort(reason);
      throw new NoeticErrorImpl({
        kind: 'cancelled',
        reason,
      });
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
  if (result === CUT || result === PARKED || (await closeOutPark(host, session, ctx))) {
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
  await host.announceWakeTimeQuietly();
  return result;
}

/** Finish the exact cancelled execution and keep any accepted follow-ups runnable. */
async function closeCancelledTurn(
  host: SessionHost,
  session: Session,
  ctx: Context,
): Promise<void> {
  await host.connections.release(ctx.id);
  await session.record?.dropCancelledRun(ctx.id, takenSteersOf(ctx));
  await wakeKept(session, {
    cancelled: ctx,
    options: session.turnOptions,
  });
  await host.announceWakeTimeQuietly();
}

async function failTurn({
  host,
  session,
  ctx,
  error,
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
    await keepHistory({
      host,
      session,
      ctx,
    });
  }
  // A parked turn is not a failed one: its record stays, marked with when
  // to wake it, and the response says so.
  if (await closeOutPark(host, session, ctx)) {
    return PARKED;
  }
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
    await record.stick(ctx, stuck);
    await host.announceWakeTimeQuietly();
    throw error;
  }
  // A harness that was replaced says nothing about the turn: it is the new
  // holder's now, and marking it stopped would keep a wake from resuming it.
  const replaced = isLeaseLost(error) || session.lease?.lost === true;
  // An interrupted turn answers its held calls "Cancelled before it ran." in
  // the history it restarts from: no answer could reach them any more.
  if (ctx.aborted && !replaced) {
    await host.holds.clear(ctx.id);
  }
  if (record && !replaced && ctx.abortReason !== INTERRUPT_REASON) {
    if (await record.endFailedInvocation(ctx, failureOf(error))) {
      await host.announceWakeTimeQuietly();
      throw error;
    }
    await record.stop(ctx, String(error instanceof Error ? error.message : error), host.now());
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
    return closeOutLostLease({
      host,
      threadId,
      ctx,
      stored,
    });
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
  await record.cut(ctx, mark);
  await keepQueuedMessages(session, record);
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
    throw error;
  }
}

/** Start the stored turn before putting kept messages back or reporting drops. */
async function beginStoredTurn({
  host,
  session,
  record,
  ctx,
  messageIds,
  inputItems,
  flow,
  keptSteers,
  resumeId,
  queued,
}: {
  host: SessionHost;
  session: Session;
  record: ThreadRecord;
  ctx: Context;
  messageIds: ReadonlyArray<string>;
  inputItems: ReadonlyArray<Item>;
  flow: BegunFlow;
  keptSteers: KeptSteers | undefined;
  resumeId?: string;
  queued?: true;
}): Promise<void> {
  const stored = await storeTurnFlow({
    host,
    record,
    ctx,
    flow,
  });
  const { removed, kept } = await splitKeptMessages({
    session,
    record,
    messageIds,
    keptSteers,
  });
  try {
    await record.begin(
      ctx,
      messageIds,
      {
        version: flow.version,
        stored,
        rebuild: flow.failure,
      },
      {
        removed: removed.map((steer) => steer.id),
        inputItems,
        resumeId,
        kept: queued,
      },
    );
    if (resumeId !== undefined) {
      // Only what is decided from here on may bring the turn back once it parks.
      await host.holds.acknowledge(resumeId);
    }
  } catch (error) {
    await host.connections.release(ctx.id);
    throw error;
  }

  for (const id of messageIds) {
    session.keptOptions.delete(id);
  }
  for (const message of kept) {
    session.keptOptions.delete(message.id);
  }
  session.runner.queue.requeue(kept);
  const saved = removed.length > 0 && ctx instanceof ContextImpl ? savedItemIds(ctx) : undefined;
  const applied = ctx instanceof ContextImpl ? ctx.ledger?.appliedSteers() : undefined;
  // Told only once the record no longer holds them.
  for (const steer of removed) {
    if (
      applied?.has(steer.id) ||
      (saved && steerInConversation(steerItems(steer), (id) => saved.has(id)))
    ) {
      continue;
    }
    tellSteerDropped(session, host.agentName, steer.id);
  }
}

function tellSteerDropped(session: Session, agentName: string, messageId: string): void {
  emitFrameworkEvent({
    broadcaster: session.runner.broadcaster,
    agentName,
    eventType: 'steer_dropped',
    data: {
      messageId,
      reason: 'kept_steers',
    },
  });
}

function dropSteer(
  message: QueuedMessage,
  policy: KeptSteers | undefined,
  hasSender: boolean,
): boolean {
  return policy === 'drop' && !hasSender && isSteer(message);
}

/**
 * Split stored messages between the queue and the steers the start write clears.
 */
async function splitKeptMessages({
  session,
  record,
  messageIds,
  keptSteers,
}: {
  session: Session;
  record: ThreadRecord;
  messageIds: ReadonlyArray<string>;
  keptSteers: KeptSteers | undefined;
}): Promise<{
  removed: QueuedMessage[];
  kept: QueuedMessage[];
}> {
  const removed: QueuedMessage[] = [];
  const kept: QueuedMessage[] = [];
  for (const steer of await record.steers()) {
    const queued = session.runner.queue.peekAll().some((m) => m.id === steer.id);
    if (queued || messageIds.includes(steer.id)) {
      continue;
    }
    // With the options it was sent with, when this process is the one it was sent to.
    const options = session.keptOptions.get(steer.id);
    // A message this process kept for a parked turn still has its sender here.
    if (dropSteer(steer, keptSteers, options !== undefined)) {
      removed.push(steer);
      continue;
    }
    kept.push({
      ...steer,
      stored: Promise.resolve(true),
      options: options ?? steer.options,
    });
  }
  return {
    removed,
    kept,
  };
}

/**
 * Messages that reached the runner while the thread's turn is parked or stuck
 * (one that landed as the turn was closing out, say). Starting a turn with them
 * would throw the waiting one away, so they are kept in storage for after it. A
 * steer wakes a parked turn, as one delivered a moment later would. An
 * `interrupt` is not set aside: replacing the turn is what it asks for.
 * Resolves true when the messages were set aside.
 */
async function setAside({
  host,
  session,
  record,
  messages,
}: {
  host: SessionHost;
  session: Session;
  record: ThreadRecord;
  messages: ReadonlyArray<QueuedMessage>;
}): Promise<boolean> {
  const turn = await record.turn();
  checkWake(messages[0]?.resumeId, turn?.executionId);
  if (turn?.parked && session.lease?.wasCancelled(turn.executionId)) {
    await record.drop(turn.executionId, session.lease);
    return messages.every((message) => turn.messageIds.includes(message.id));
  }
  const cut = turn ? host.cuts?.markOf(session.runner.threadId, turn) : undefined;
  if (!turn || (!turn.parked && !turn.stuck && !cut)) {
    return false;
  }
  if (messages.some((message) => message.deliveryMode === 'interrupt')) {
    return false;
  }
  if (messages.every((message) => turn.messageIds.includes(message.id))) {
    return false;
  }
  for (const message of messages) {
    if (!turn.messageIds.includes(message.id)) {
      const parked = turn.parked ? turn.executionId : undefined;
      if (
        !(await keepForLater({
          session,
          record,
          message,
          parked,
        }))
      ) {
        return false;
      }
    }
  }
  if (turn.parked && messages.some(isSteer)) {
    const { threadId } = session.runner;
    void session.runner.whenIdle().then(() =>
      host.wake({
        threadId,
        options: messages[0]?.options,
      }),
    );
  }
  return true;
}

/** Hand the turn's lease back and return the thread record to best-effort writes. */
async function releaseLease(
  { holds }: Pick<SessionHost, 'holds'>,
  session: Session,
): Promise<void> {
  const lease = session.lease;
  session.lease = undefined;
  session.record?.hold(undefined);
  if (lease?.executionId !== undefined) {
    holds.leased.delete(lease.executionId);
  }
  await lease?.release();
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
  if (lease) {
    lease.bind(ctx.id);
    holds.leased.add(ctx.id);
    if (ctx instanceof ContextImpl) {
      ctx.ledger?.fence(lease);
    }
    lease.keep((reason) => ctx.abort(`lease_lost: ${reason}`));
    if (parkGraceMs !== undefined && ctx instanceof ContextImpl) {
      ctx.ledger?.parking.arm({
        graceMs: parkGraceMs,
        onPark: () => ctx.abort(PARK_REASON),
        now,
        news: parkWatchers?.newsOf(ctx.id),
      });
    }
  }
}

/** What a `turn_stuck` error says about where the turn stopped, or undefined for any other error. */
function stuckOf(error: unknown):
  | {
      path: string;
      from: string;
      to: string;
    }
  | undefined {
  const ending = turnEndingIn(error)?.noeticError;
  if (ending?.kind !== 'turn_stuck') {
    return undefined;
  }
  const { path, from, to } = ending;
  return {
    path,
    from,
    to,
  };
}

function isLeaseLost(error: unknown): boolean {
  return isNoeticError(error) && error.noeticError.kind === 'lease_lost';
}

/** What a turn's run resolves to when it parked instead of finishing. */
const PARKED: unique symbol = Symbol('parked');

/** What a turn's run resolves to when it was cut instead of failing (spec 23 § Cut turns). */
const CUT: unique symbol = Symbol('cut');

/** When the turn on `ctx` parked until, or undefined when it did not park. */
function parkedUntil(ctx: Context): number | undefined {
  if (ctx.abortReason !== PARK_REASON || !(ctx instanceof ContextImpl)) {
    return undefined;
  }
  return ctx.ledger?.parking.parkedUntil;
}

//#endregion
