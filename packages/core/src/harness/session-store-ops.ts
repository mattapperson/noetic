import { isNoeticError, NoeticConfigError } from '@noetic-tools/types';
import { pendingTasksOf, resumableWaitsOf } from '../interpreter/connection-steps';
import type { EnsureContextWake } from '../runtime/durable/invocations';
import {
  ContextInvocations,
  isAbortedInvocation,
  isAbortedRest,
  isAbortedRun,
  isFailedRun,
  isParkDue,
  isPeer,
  isResting,
  isTurnStopped,
  runnableInvocation,
} from '../runtime/durable/invocations';
import { DEFAULT_PARK_GRACE_MS } from '../runtime/durable/parking';
import type { SessionStore } from '../runtime/durable/session-store';
import { createSessionStore } from '../runtime/durable/session-store';
import type { LedgerFence } from '../runtime/durable/step-ledger';
import { KeyedQueue } from '../runtime/keyed-queue';
import type { ConnectionGate } from './connection-gate';
import type { TurnLeaseOptions, TurnRestoreOptions } from './deps/runtime';
import {
  cancelSpawn,
  canSwap,
  createInMemoryStorage,
  DEFAULT_LEASE_TTL_MS,
  heldElsewhere,
  holdsLease,
  storedCancellation,
  TurnLease,
} from './deps/runtime';
import type {
  Context,
  ExecuteOptions,
  Item,
  StorageAdapter,
  StoredMessage,
  StoredTurn,
} from './deps/types';
import type { ParkConfig, TurnLeaseConfig } from './harness-options';
import { DEFAULT_TASK_POLL_MS, DEFAULT_WAKE_DEBOUNCE_MS, ParkWatchers } from './park-watchers';
import type { GivenUpTurn, QueuedOptions, Session } from './session';
import { isTurnOf, resumeMessages, starterOf, wakeKept } from './session';
import type { StoredTurnRecord, ThreadRecordHost } from './thread-record';
import { isAborted, isDropped, messagesOf, ThreadRecord } from './thread-record';
import { TurnCuts } from './turn-cuts';

//#region Wake types

interface WakeThreads {
  forgetting(threadId: string): boolean;
  current(threadId: string): Session | undefined;
  open(threadId: string): Session;
  options(threadId: string, turn: StoredTurnRecord, cut: StoredTurn['cut']): Promise<QueuedOptions>;
}

type WakeScope = {
  threadId?: string;
  /** Wake only this run: the thread's turn in flight, or the invocation it runs next. */
  executionId?: string;
  options?: ExecuteOptions;
};

//#endregion

//#region Stored session operations

/** What the stored sessions need from their harness. */
interface SessionStoreHost {
  storage: StorageAdapter | undefined;
  durable: boolean;
  version(): string | undefined;
  ownsTurn(turn: StoredTurnRecord): boolean;
  restore(id: string, opts?: TurnRestoreOptions): Promise<Context | null>;
  finishedWork: ThreadRecordHost['finishedWork'];
  /** Discard what the turn stored to resume from, and stop the agents it left running once `isOurs`. */
  dropExecution(id: string, isOurs: () => Promise<boolean>): Promise<void>;
  /** Forget what the turn recorded, for it to run from the top, while `verify` does not throw. */
  restartExecution(
    id: string,
    isOurs: () => Promise<boolean>,
    verify: () => Promise<void>,
  ): Promise<void>;
  parseItems(raw: unknown[]): Item[];
  layerIds(): string[];
  start(): Promise<void>;
  connections(): ConnectionGate;
  wake(opts: {
    threadId: string;
    executionId: string;
    options?: ExecuteOptions;
  }): Promise<string[]>;
  now(): number;
  /** Whether a decision landed since a run last took the execution up. */
  hasAnswer(executionId: string): Promise<boolean>;
  /** The names of the decisions about the execution that no run has taken up. */
  untaken(executionId: string): Promise<ReadonlySet<string>>;
}

export class SessionStoreOps {
  /** Set when sessions are durable and storage can compare-and-set. */
  readonly leaseOptions: TurnLeaseOptions | undefined;
  /** Set with the lease: how cut turns are run again, and each thread’s cut mark. */
  readonly cuts: TurnCuts | undefined;
  /** Set when turns park (`environment.storage.park`): the grace before one does. */
  readonly parkGraceMs: number | undefined;
  /** Set when this harness wakes the turns it parked (`park.autoWake`). */
  readonly parkWatchers: ParkWatchers | undefined;
  /** Stored sessions for `execute()` threads. Present exactly when durability is on. */
  readonly store: SessionStore | undefined;
  /** Shared by every record made here: see `ThreadRecordHost.queue`. */
  private readonly recordQueue = new KeyedQueue();

  // It reaches the connections, so nothing holding `ctx.harness` may read it (spec 35 § Gates).
  readonly #host: SessionStoreHost;

  constructor(
    host: SessionStoreHost,
    lease: TurnLeaseConfig,
    park: boolean | ParkConfig | undefined,
  ) {
    this.#host = host;
    this.store = host.durable
      ? createSessionStore(host.storage ?? createInMemoryStorage())
      : undefined;
    this.leaseOptions = resolveLeaseOptions(this.store ? host.storage : undefined, lease);
    this.cuts = this.leaseOptions ? new TurnCuts(lease.cut) : undefined;
    this.parkGraceMs = resolveParkGrace(this.leaseOptions ? park : undefined);
    this.parkWatchers = this.createParkWatchers(park);
  }

  contextInvocations(ensureWake: EnsureContextWake): ContextInvocations {
    return new ContextInvocations(
      this.leaseOptions ? this.store : undefined,
      ensureWake,
      () => this.#host.now(),
      (threadId, turn) => this.rests(threadId, turn),
    );
  }

  /** Whether waking `turn` now would achieve nothing, or run a cut turn before its back-off. */
  private async rests(threadId: string, turn: StoredTurnRecord): Promise<boolean> {
    // The wake that finds a cancelled turn is what ends it.
    if (await this.isGivenUp(threadId, turn)) {
      return false;
    }
    if (turn.stuck) {
      return true;
    }
    const now = this.#host.now();
    if (!turn.parked) {
      return this.isBackingOff(this.cuts?.markOf(threadId, turn), now);
    }
    return !isParkDue(turn, now) && !(await this.isAnswered(turn));
  }

  private isBackingOff(cut: StoredTurn['cut'], now: number): boolean {
    return cut !== undefined && this.cuts !== undefined && this.cuts.dueAt(cut) > now;
  }

  cancelSpawn(threadId: string, executionId: string): Promise<void> | undefined {
    const opts = this.leaseOptions;
    if (opts?.storage.swapGuarded) {
      return cancelSpawn(opts, {
        threadId,
        executionId,
      });
    }
  }

  async wasCancelled(threadId: string, executionId: string): Promise<boolean> {
    const opts = this.leaseOptions;
    return opts !== undefined && storedCancellation(opts, threadId, executionId);
  }

  /** Whether `turn` was aborted, and what is left to do is to end it. */
  async isGivenUp(threadId: string, turn: StoredTurnRecord): Promise<boolean> {
    return (
      isAbortedRest(turn) ||
      isAbortedInvocation(turn) ||
      (await this.wasCancelled(threadId, turn.executionId))
    );
  }

  /** Whether no other harness holds the thread: checked through `fence`, the lease held here, if any. */
  async isOurs(threadId: string, fence?: LedgerFence): Promise<boolean> {
    if (fence) {
      return holdsLease(fence);
    }
    return !this.leaseOptions || !(await heldElsewhere(this.leaseOptions, threadId));
  }

  /**
   * Order cancellation against another runner waking the same parked turn. Resolves false when that
   * one was first, and the turn goes on.
   */
  async dropParked(threadId: string, executionId: string): Promise<boolean> {
    const record = this.record(threadId);
    if (!record) {
      return true;
    }
    const opts = this.leaseOptions;
    if (opts?.storage.swapGuarded) {
      // The mark fences admission. The parked row can be dropped without taking a live lease.
      await cancelSpawn(opts, {
        threadId,
        executionId,
      });
      return record.drop(executionId);
    }
    if (!opts || (await record.turn())?.invocationId === undefined) {
      return record.drop(executionId);
    }
    const lease = await TurnLease.take(opts, threadId, {
      above: await record.term(),
    });
    try {
      return await record.drop(executionId, lease);
    } finally {
      await lease.release();
    }
  }

  /** Re-deliver all of a turn's original message IDs in one arrival to resume it. */
  async wake(scope: WakeScope | undefined, threads: WakeThreads): Promise<string[]> {
    if (!this.store) {
      return [];
    }
    const now = this.#host.now();
    const ids = scope?.threadId
      ? [
          scope.threadId,
        ]
      : await this.store.threads();
    const woken: string[] = [];
    for (const id of ids) {
      if (await this.wakeThread(id, now, scope, threads)) {
        woken.push(id);
      }
    }
    return woken;
  }

  private async wakeThread(
    id: string,
    now: number,
    scope: WakeScope | undefined,
    threads: WakeThreads,
  ): Promise<boolean> {
    // A thread being forgotten has no turn left to wake.
    if (threads.forgetting(id)) {
      return false;
    }
    const runner = scope?.threadId ? threads.current(id)?.runner : undefined;
    // A named turn can be closing out its park. Wait for that runner to finish.
    const before = abortsOf(threads.current(id));
    if (runner && runner.context === undefined) {
      await runner.whenIdle();
    }
    const row = await this.store?.load(id);
    if (hasGivenUp(threads.current(id), row?.turn, before)) {
      return false;
    }
    const context = isPeer(row);
    const only = scope?.executionId;
    const turn =
      row?.turn ?? (context && this.leaseOptions ? await this.nextInvocation(id, only) : undefined);
    if (only !== undefined && turn?.executionId !== only) {
      return false;
    }
    if (turn && only === undefined && this.isInTheWay(row, turn, scope)) {
      return this.startBehindStopped({
        id,
        executionId: turn.executionId,
        threads,
        call: scope?.options,
      });
    }
    if (this.isLeftAborted(row)) {
      return false;
    }
    if (turn) {
      return this.wakeTurn({
        id,
        turn,
        context,
        now,
        scope,
        threads,
      });
    }
    // Of two hosts that start them, one finds them gone as its turn begins.
    return this.leaseOptions && !context && row?.steers?.length
      ? wakeKept(threads.open(id), {
          call: scope?.options,
        })
      : false;
  }

  /**
   * Whether `turn` was aborted or failed, and the record it is on keeps messages that only it holds
   * up. Those that a failed turn had taken are its own. A wake that names the thread runs a failed
   * turn again, ahead of what waits behind it.
   */
  isInTheWay(
    row:
      | {
          steers?: ReadonlyArray<{
            id: string;
          }>;
        }
      | undefined,
    turn: StoredTurnRecord,
    scope?: WakeScope,
  ): boolean {
    const kept = row?.steers ?? [];
    if (this.leaseOptions === undefined || kept.length === 0) {
      return false;
    }
    return (
      isAbortedRun(turn, kept) ||
      (!scope?.threadId &&
        isFailedRun(turn) &&
        kept.some(({ id }) => !turn.takenSteers?.includes(id)))
    );
  }

  /**
   * Whether the turn on record was aborted with all its messages, and stays on record as storage cannot take a
   * cancellation. Its messages were told as it ended, and only one that is sent again brings it back.
   */
  private isLeftAborted(row: Parameters<typeof isDropped>[0]): boolean {
    const turn = row?.turn;
    return (
      turn !== undefined &&
      !isPeer(row) &&
      this.store?.swapGuarded === undefined &&
      isAborted(turn) &&
      !isResting(turn) &&
      turn.messageIds.every((id) => isDropped(row, id))
    );
  }

  /**
   * Start what the thread kept behind a turn that was aborted or failed. Nothing brings that back
   * unasked but its own messages, and what was kept behind it does not wait for them.
   */
  private async startBehindStopped({
    id,
    executionId,
    threads,
    call,
  }: {
    id: string;
    executionId: string;
    threads: WakeThreads;
    call: ExecuteOptions | undefined;
  }): Promise<boolean> {
    if (!isAtRest(threads.current(id))) {
      return false;
    }
    await this.dropAborted(id, executionId, 'orFailed');
    return wakeKept(threads.open(id), {
      call,
    });
  }

  /** The invocation a recipient thread runs next, when one is ready and is `executionId`, if given. */
  private async nextInvocation(
    threadId: string,
    executionId: string | undefined,
  ): Promise<StoredTurnRecord | undefined> {
    return (
      this.store &&
      (await runnableInvocation({
        store: this.store,
        threadId,
        revision: this.#host.version(),
        executionId,
      }))
    );
  }

  private async wakeTurn({
    id,
    turn,
    context,
    now,
    scope,
    threads,
  }: {
    id: string;
    turn: StoredTurnRecord;
    /** The thread is a recipient's: it runs durable invocations only. */
    context: boolean;
    now: number;
    scope: WakeScope | undefined;
    threads: WakeThreads;
  }): Promise<boolean> {
    const cancelled = (context || turn.parked || turn.stopped) && (await this.isGivenUp(id, turn));
    if (isResting(turn) && cancelled) {
      await this.dropParked(id, turn.executionId);
      return (
        !context &&
        wakeKept(threads.open(id), {
          call: scope?.options,
        })
      );
    }
    if (context && cancelled) {
      if (isAtRest(threads.current(id))) {
        await this.dropAborted(id, turn.executionId);
      }
      return false;
    }
    // A stuck turn waits for the host to settle it, however the wake was asked for.
    if (turn.stuck || !this.#host.ownsTurn(turn)) {
      return false;
    }
    const cut = turn.parked ? undefined : this.cuts?.markOf(id, turn);
    // A routine wake leaves alone a parked turn that is not due, one with no
    // deadline at all (it waits for an answer, not for a time), and one that
    // failed or was cancelled here: only a turn cut off by a crash resumes unasked.
    const routine = !scope?.threadId;
    if (routine && !cancelled && (await this.waitToWake(id, turn, cut, now, scope?.options))) {
      return false;
    }
    return this.queueWake({
      id,
      turn,
      scope,
      cut,
      threads,
    });
  }

  /**
   * Take an aborted turn off the record, with the invocation it ran, unless a host may still be
   * running it. With `orFailed` also one that failed.
   */
  async dropAborted(id: string, executionId: string, orFailed?: 'orFailed'): Promise<void> {
    const opts = this.leaseOptions;
    const record = this.record(id);
    if (!opts || !record || (await heldElsewhere(opts, id))) {
      return;
    }
    let lease: TurnLease | undefined;
    try {
      lease = await TurnLease.take(opts, id, {
        above: await record.term(),
        onlyIfFree: true,
      });
      record.hold(lease);
      lease.bind(executionId);
      const { turn, steers } = (await record.stored()) ?? {};
      const isOver = turn && (isAbortedInvocation(turn) || isAbortedRun(turn, steers));
      if (isOver || (await lease.cancelledNow())) {
        await record.dropCancelledRun(executionId);
      } else if (orFailed && turn && isFailedRun(turn)) {
        await record.dropFailedRun(executionId);
      }
    } catch (error) {
      if (!isNoeticError(error) || error.noeticError.kind !== 'lease_lost') {
        throw error;
      }
    } finally {
      await lease?.release();
    }
  }

  private async queueWake({
    id,
    turn,
    scope,
    cut,
    threads,
  }: {
    id: string;
    turn: StoredTurnRecord;
    scope: WakeScope | undefined;
    cut: StoredTurn['cut'];
    threads: WakeThreads;
  }): Promise<boolean> {
    const session = threads.open(id);
    const idle = () =>
      session.runner.getStatus().kind === 'idle' && session.runner.queue.size === 0;
    if (!idle()) {
      return false;
    }
    // A named wake waits for the lease in the runner, where a timeout is visible.
    if (!scope?.threadId && this.leaseOptions && (await heldElsewhere(this.leaseOptions, id))) {
      return false;
    }
    const options = scope?.options
      ? {
          options: scope.options,
        }
      : await threads.options(id, turn, cut);
    if (!idle() || !this.#host.ownsTurn(turn)) {
      return false;
    }
    session.runner.queue.enqueueAll(resumeMessages(turn, options));
    return true;
  }

  /**
   * Whether a parked turn has an answer to act on. The answer itself counts, not only its
   * mark on the turn: a process can die after it stored the one and before the other.
   */
  async isAnswered(turn: StoredTurnRecord): Promise<boolean> {
    return turn.answerReady === true || (await this.#host.hasAnswer(turn.executionId));
  }

  /**
   * `turn` as a host sees it (`turnOptions`, `getStoredThread`). One that was aborted acts on no
   * decision, and a stuck one on no answer to a call: the host has to settle it first.
   */
  async storedTurn(
    threadId: string,
    turn: StoredTurnRecord,
    cut: StoredTurn['cut'],
  ): Promise<StoredTurn> {
    // One that runs hears of an answer by itself.
    const isDecided = turn.parked ? await this.isAnswered(turn) : turn.answerReady === true;
    return storedTurnOf({
      threadId,
      turn,
      cut,
      isDecided: isDecided && !turn.stuck && !isAborted(turn),
    });
  }

  private async waitToWake(
    id: string,
    turn: StoredTurnRecord,
    cut: StoredTurn['cut'],
    now: number,
    options?: ExecuteOptions,
  ): Promise<boolean> {
    if (turn.parked) {
      if (isParkDue(turn, now) || (await this.isAnswered(turn))) {
        return false;
      }
      // A parked turn found in storage, as at boot, is watched from this host.
      if (this.parkWatchers && !this.parkWatchers.has(id)) {
        this.parkWatchers.watch(id, {
          executionId: turn.executionId,
          until: turn.parked.until,
          options,
        });
      }
      return true;
    }
    return isTurnStopped(turn) || this.isBackingOff(cut, now);
  }

  /** The stored record for `threadId`, when durability is on. */
  record(threadId: string): ThreadRecord | undefined {
    if (!this.store) {
      return undefined;
    }
    return new ThreadRecord(
      {
        store: this.store,
        queue: this.recordQueue,
        version: this.#host.version(),
        restore: (executionId, opts) => this.#host.restore(executionId, opts),
        finishedWork: (executionId, options) => this.#host.finishedWork(executionId, options),
        dropExecution: (executionId, fence) =>
          this.#host.dropExecution(executionId, () => this.isOurs(threadId, fence)),
        restartExecution: (executionId, fence) =>
          this.#host.restartExecution(
            executionId,
            () => this.isOurs(threadId, fence),
            async () => fence?.verify(),
          ),
        parseItems: (raw) => this.#host.parseItems(raw),
        now: () => this.#host.now(),
        layerIds: () => this.#host.layerIds(),
        untaken: (executionId) => this.#host.untaken(executionId),
      },
      threadId,
    );
  }

  /** The watchers that wake this harness's parked turns, when auto-wake is on. */
  private createParkWatchers(park: boolean | ParkConfig | undefined): ParkWatchers | undefined {
    if (this.parkGraceMs === undefined) {
      return undefined;
    }
    const config = park === true || park === undefined || park === false ? {} : park;
    if (config.autoWake === false) {
      return undefined;
    }
    const storage = this.#host.storage;
    return new ParkWatchers(
      {
        listen: async (connection, request) => {
          await this.#host.start();
          return this.#host.connections().registry.listenRaw(connection, request);
        },
        waits: async (executionId) => (storage ? resumableWaitsOf(storage, executionId) : []),
        tasks: async (executionId) => (storage ? pendingTasksOf(storage, executionId) : []),
        taskState: async (task, signal) => {
          try {
            await this.#host.start();
            const status = await this.#host
              .connections()
              .registry.taskStatus(task.connection, task.taskId, signal);
            return status.state;
          } catch {
            return undefined;
          }
        },
        wake: async (threadId, { executionId, options }) =>
          (
            await this.#host.wake({
              threadId,
              executionId,
              options,
            })
          ).length > 0,
        parked: async (threadId) => {
          const turn = (await this.store?.load(threadId))?.turn;
          return turn?.parked && !turn.stuck ? turn.executionId : undefined;
        },
        now: () => this.#host.now(),
      },
      config.wakeDebounceMs ?? DEFAULT_WAKE_DEBOUNCE_MS,
      config.taskPollMs ?? DEFAULT_TASK_POLL_MS,
    );
  }
}
//#endregion

//#region Lease options and stored turn view

/** Added to the lease period for the default wait on a held lease. */
export const LEASE_WAIT_MARGIN_MS = 1e3;

/** The grace before a turn parks, or undefined when parking is off. */
function resolveParkGrace(park: boolean | ParkConfig | undefined): number | undefined {
  if (!park) {
    return undefined;
  }
  return park === true ? DEFAULT_PARK_GRACE_MS : (park.graceMs ?? DEFAULT_PARK_GRACE_MS);
}

/** Lease settings for sessions on `storage`, or none when it cannot compare-and-set. */
function resolveLeaseOptions(
  storage: StorageAdapter | undefined,
  config: TurnLeaseConfig | undefined,
): TurnLeaseOptions | undefined {
  if (!canSwap(storage)) {
    return undefined;
  }
  const ttlMs = config?.ttlMs ?? DEFAULT_LEASE_TTL_MS;
  // One lease period, and a little more: a dead holder's lease runs out in that time.
  const waitMs = config?.waitMs ?? ttlMs + LEASE_WAIT_MARGIN_MS;
  // A lease of no length is lost before the turn's first write; one that never
  // ends is never taken over.
  const ttlOk = Number.isFinite(ttlMs) && ttlMs > 0;
  const waitOk = Number.isFinite(waitMs) && waitMs >= 0;
  if (!ttlOk || !waitOk || config?.holder === '') {
    throw new NoeticConfigError({
      code: 'INVALID_LEASE_OPTIONS',
      message: `environment.storage.lease is not usable: ttlMs ${ttlMs}, waitMs ${waitMs}, holder ${JSON.stringify(config?.holder)}.`,
      hint: 'Give ttlMs a finite number of milliseconds above 0, waitMs a finite number from 0 up, and holder a non-empty name, or leave them out for the defaults.',
    });
  }
  return {
    storage,
    holder: config?.holder ?? crypto.randomUUID(),
    ttlMs,
    waitMs,
    now: config?.now ?? Date.now,
  };
}

/** Whether no turn runs here, or starts. */
function isAtRest(session: Session | undefined): boolean {
  return session === undefined || session.runner.getStatus().kind === 'idle';
}

type Aborts = ReadonlyArray<GivenUpTurn>;

/** What the calls to `abort()` here gave up and have not ended, one entry for the last call of each turn. */
export function abortsOf(session: Session | undefined): Aborts {
  return [
    ...(session?.givenUp.values() ?? []),
  ];
}

/**
 * Whether an `abort()` here gave up `turn` and could not end it, not counting those in `before`. A
 * wake that was asked for before the `abort()` does not bring the turn back: only one that comes
 * later does (spec 23a § After a turn has ended).
 */
export function hasGivenUp(
  session: Session | undefined,
  turn: StoredTurnRecord | undefined,
  before: Aborts = [],
): boolean {
  return (
    turn !== undefined &&
    abortsOf(session).some((aborted) => !before.includes(aborted) && isTurnOf(aborted, turn))
  );
}

function storedTurnOf({
  threadId,
  turn,
  cut,
  isDecided,
}: {
  threadId: string;
  turn: StoredTurnRecord;
  cut: StoredTurn['cut'];
  isDecided: boolean;
}): StoredTurn {
  return {
    threadId,
    executionId: turn.executionId,
    messageIds: turn.messageIds,
    // Every turn delivers a message.
    startedBy: starterOf(turn) ?? '',
    ...(turn.resourceId !== undefined && {
      resourceId: turn.resourceId,
    }),
    ...(turn.version !== undefined && {
      version: turn.version,
    }),
    ...(turn.parked && {
      parked: turn.parked,
    }),
    ...(isDecided && {
      decided: true,
    }),
    ...(turn.stopped && {
      stopped: true,
    }),
    ...(cut && {
      cut,
    }),
  };
}

/** How each message that `record` knows stands, but for those of the turn in flight. */
export function storedMessagesOf({
  turn,
  steers = [],
  unanswered = [],
  done = [],
}: NonNullable<Awaited<ReturnType<ThreadRecord['stored']>>>): StoredMessage[] {
  // Part of an aborted turn was sent again. That turn never runs, so those messages need another.
  const ofTurn = turn?.stopped && !isResting(turn) ? turn.messageIds : [];
  const isDropped = (id: string): boolean => unanswered.some((message) => message.id === id);
  const again = ofTurn.some(isDropped) ? ofTurn.filter((id) => !isDropped(id)) : [];
  const messages: StoredMessage[] = [
    ...done.flatMap((turn) =>
      messagesOf(turn).map((id) => ({
        id,
        status: 'answered' as const,
        text: turn.text,
      })),
    ),
    ...unanswered,
    ...again.map((id) => ({
      id,
      status: 'retry' as const,
    })),
    ...steers.map(({ id }) => ({
      id,
      status: 'waiting' as const,
    })),
  ];
  // An older version could keep one that a finished turn had answered.
  return messages.filter((message, at) => messages.findIndex(({ id }) => id === message.id) === at);
}

//#endregion
