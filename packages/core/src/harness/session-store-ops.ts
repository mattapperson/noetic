import { isNoeticError, NoeticConfigError } from '@noetic-tools/types';
import { pendingTasksOf, resumableWaitsOf } from '../interpreter/connection-steps';
import type { EnsureContextWake } from '../runtime/durable/invocations';
import {
  ContextInvocations,
  isParkDue,
  isPeer,
  runnableInvocation,
} from '../runtime/durable/invocations';
import { DEFAULT_PARK_GRACE_MS } from '../runtime/durable/parking';
import type { SessionStore } from '../runtime/durable/session-store';
import { createSessionStore } from '../runtime/durable/session-store';
import type { LedgerFence } from '../runtime/durable/step-ledger';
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
import type { Context, ExecuteOptions, Item, StorageAdapter, StoredTurn } from './deps/types';
import type { ParkConfig, TurnLeaseConfig } from './harness-options';
import { DEFAULT_TASK_POLL_MS, DEFAULT_WAKE_DEBOUNCE_MS, ParkWatchers } from './park-watchers';
import type { Session } from './session';
import { wakeKept } from './session';
import type { StoredTurnRecord } from './thread-record';
import { ThreadRecord } from './thread-record';
import { TurnCuts } from './turn-cuts';

//#region Wake types

interface WakeThreads {
  forgetting(threadId: string): boolean;
  current(threadId: string): Session | undefined;
  open(threadId: string): Session;
  options(
    threadId: string,
    turn: StoredTurnRecord,
    cut: StoredTurn['cut'],
  ): Promise<ExecuteOptions>;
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
  clearCheckpoint(id: string): Promise<void>;
  /** `clearCheckpoint`, and stop the agents the turn left running once `isOurs`. */
  dropExecution(id: string, isOurs: () => Promise<boolean>): Promise<void>;
  parseItems(raw: unknown[]): Item[];
  layerIds(): string[];
  start(): Promise<void>;
  connections(): ConnectionGate;
  wake(opts: { threadId: string; options?: ExecuteOptions }): Promise<string[]>;
  now(): number;
  /** Whether a decision landed since a run last took the execution up. */
  hasAnswer(executionId: string): Promise<boolean>;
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
    if (await this.wasCancelled(threadId, turn.executionId)) {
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

  /** Whether no other harness holds the thread: checked through `fence`, the lease held here, if any. */
  async isOurs(threadId: string, fence?: LedgerFence): Promise<boolean> {
    if (fence) {
      return holdsLease(fence);
    }
    return !this.leaseOptions || !(await heldElsewhere(this.leaseOptions, threadId));
  }

  /** Order cancellation against another runner waking the same parked turn. */
  async dropParked(threadId: string, executionId: string): Promise<void> {
    const record = this.record(threadId);
    if (!record) {
      return;
    }
    const opts = this.leaseOptions;
    if (opts?.storage.swapGuarded) {
      // The mark fences admission. The parked row can be dropped without taking a live lease.
      await cancelSpawn(opts, {
        threadId,
        executionId,
      });
      await record.drop(executionId);
      return;
    }
    if (!opts || (await record.turn())?.invocationId === undefined) {
      await record.drop(executionId);
      return;
    }
    const lease = await TurnLease.take(opts, threadId, {
      above: await record.term(),
    });
    try {
      await record.drop(executionId, lease);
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
    if (runner && runner.context === undefined) {
      await runner.whenIdle();
    }
    const row = await this.store?.load(id);
    const context = isPeer(row);
    const only = scope?.executionId;
    const turn =
      row?.turn ?? (context && this.leaseOptions ? await this.nextInvocation(id, only) : undefined);
    if (only !== undefined && turn?.executionId !== only) {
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
    return this.leaseOptions?.storage.swapGuarded && !context && row?.steers?.length
      ? wakeKept(threads.open(id), {
          options: scope?.options,
        })
      : false;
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
    const cancelled =
      (context || turn.parked || turn.stopped) && (await this.wasCancelled(id, turn.executionId));
    if (turn.parked && cancelled) {
      await this.dropParked(id, turn.executionId);
      return (
        !context &&
        wakeKept(threads.open(id), {
          options: scope?.options,
        })
      );
    }
    if (context && cancelled) {
      await this.dropCancelledInvocation(id, turn.executionId, threads.current(id));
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

  private async dropCancelledInvocation(
    id: string,
    executionId: string,
    session: Session | undefined,
  ): Promise<void> {
    const opts = this.leaseOptions;
    const record = this.record(id);
    if (!opts || !record || (session && session.runner.getStatus().kind !== 'idle')) {
      return;
    }
    if (await heldElsewhere(opts, id)) {
      return;
    }
    let lease: TurnLease | undefined;
    try {
      lease = await TurnLease.take(opts, id, {
        above: await record.term(),
      });
      record.hold(lease);
      lease.bind(executionId);
      if (await lease.cancelledNow()) {
        await record.dropCancelledRun(executionId);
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
    const options = scope?.options ?? (await threads.options(id, turn, cut));
    if (!idle() || !this.#host.ownsTurn(turn)) {
      return false;
    }
    session.runner.queue.enqueueAll(
      turn.messageIds.map((messageId) => ({
        id: messageId,
        input: [],
        deliveryMode: 'next-turn',
        options,
        resumeId: turn.executionId,
        enqueuedAt: Date.now(),
      })),
    );
    return true;
  }

  /**
   * Whether a parked turn has an answer to act on. The answer itself counts, not only its
   * mark on the turn: a process can die after it stored the one and before the other.
   */
  async isAnswered(turn: StoredTurnRecord): Promise<boolean> {
    return turn.answerReady === true || (await this.#host.hasAnswer(turn.executionId));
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
    return turn.stopped !== undefined || this.isBackingOff(cut, now);
  }

  /** The stored record for `threadId`, when durability is on. */
  record(threadId: string): ThreadRecord | undefined {
    if (!this.store) {
      return undefined;
    }
    return new ThreadRecord(
      {
        store: this.store,
        version: this.#host.version(),
        restore: (executionId, opts) => this.#host.restore(executionId, opts),
        clearCheckpoint: (executionId) => this.#host.clearCheckpoint(executionId),
        dropExecution: (executionId, fence) =>
          this.#host.dropExecution(executionId, () => this.isOurs(threadId, fence)),
        parseItems: (raw) => this.#host.parseItems(raw),
        now: () => this.#host.now(),
        layerIds: () => this.#host.layerIds(),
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
        wake: async (threadId, options) =>
          (
            await this.#host.wake({
              threadId,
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

/** A thread's turn in flight, as its record stores it. */

/** A stored turn as a host sees it (`turnOptions`, `getStoredThread`). */
export function storedTurnOf(
  threadId: string,
  turn: StoredTurnRecord,
  cut: StoredTurn['cut'],
): StoredTurn {
  return {
    threadId,
    executionId: turn.executionId,
    messageIds: turn.messageIds,
    ...(turn.version === undefined
      ? {}
      : {
          version: turn.version,
        }),
    ...(turn.parked
      ? {
          parked: turn.parked,
        }
      : {}),
    ...(cut
      ? {
          cut,
        }
      : {}),
  };
}

//#endregion
