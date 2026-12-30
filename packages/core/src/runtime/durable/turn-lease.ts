/**
 * The turn lease: what makes one harness the only writer of a thread's turn
 * (spec 23 § One writer per turn).
 *
 * A lease is one small record per thread, taken with `StorageAdapter.swap`, so
 * two harnesses that reach for the same turn cannot both win. It carries a
 * `term` that goes up by one on every take. The step ledger tags what it writes
 * with the term, which is how a harness that stalled and came back finds out it
 * was replaced: its write loses to a higher term and it stops.
 *
 * Time bounds the lease, not correctness. `heldUntil` only decides when another
 * harness may take over from a holder that went quiet; the term decides whose
 * writes count.
 */

import type { StorageAdapter, StorageGuard } from '@noetic-tools/types';
import { isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { Panic, Result } from 'better-result';
import { z } from 'zod';
import { SessionRecordSchema, sessionKey } from './session-store';
import type { LedgerFence } from './step-ledger';

//#region Types

const LeaseRecordSchema = z.object({
  /** Distinguishes leases even when stores use the same holder and term. */
  id: z.string().optional(),
  /** Goes up by one on every take. */
  term: z.number().int().nonnegative(),
  /** The harness that holds it. */
  holder: z.string(),
  /** Epoch ms after which another harness may take over. `0` once released. */
  heldUntil: z.number(),
  /** A stop covers the whole execution unless it names branch paths. */
  cancelled: z
    .object({
      executionId: z.string(),
      paths: z.array(z.array(z.string())).optional(),
    })
    .optional(),
});

/** @internal The stored lease of one thread. */
export type LeaseRecord = z.infer<typeof LeaseRecordSchema>;

/** @internal Storage that can compare-and-set. */
export type SwapStorage = StorageAdapter & Required<Pick<StorageAdapter, 'swap'>>;

/** @public How long a turn lease lasts between renewals when a harness does not say. */
export const DEFAULT_LEASE_TTL_MS = 3e4;

/** @internal What a lease needs from its harness. */
export interface TurnLeaseOptions {
  readonly storage: SwapStorage;
  /** This harness's name for itself in the lease record. */
  readonly holder: string;
  readonly ttlMs: number;
  /** How long `take` waits for a lease another harness holds to run out. */
  readonly waitMs: number;
  readonly now: () => number;
}

//#endregion

//#region Helpers

/** @internal True when `storage` can compare-and-set. */
export function canSwap(storage: StorageAdapter | undefined): storage is SwapStorage {
  return typeof storage?.swap === 'function';
}

/** How often `take` looks again at a lease it is waiting on. */
const LEASE_POLL_MS = 100;

/** Why a lease is no longer held once its turn handed it back. */
const RELEASED = 'released';
/** Why it is not when another harness has it. */
const TAKEN = 'another harness took the lease';

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(1, ms));
    signal?.addEventListener('abort', done, {
      once: true,
    });
  });
}

/** By storage, the leases that this process has, or is about to have, by thread. */
const live = new WeakMap<StorageAdapter, Map<string, Set<LeaseRecord>>>();

function noteLive(storage: StorageAdapter, threadId: string, lease: LeaseRecord): void {
  const threads = live.get(storage) ?? new Map<string, Set<LeaseRecord>>();
  live.set(storage, threads);
  threads.set(threadId, (threads.get(threadId) ?? new Set()).add(lease));
}

function noteOver(storage: StorageAdapter, threadId: string, lease: LeaseRecord): void {
  const threads = live.get(storage);
  const leases = threads?.get(threadId);
  leases?.delete(lease);
  if (leases?.size === 0) {
    threads?.delete(threadId);
  }
}

/** True when an unexpired lease belongs to someone other than the allowed holder. */
function isHeldBy(record: LeaseRecord | null, holder: string, now: number): boolean {
  return record !== null && record.holder !== holder && record.heldUntil > now;
}

/**
 * @internal
 * A prefix of its own. Under `session:`, the lease of thread `a` and the session
 * of a thread named `a:lease` would be one key.
 */
export function leaseKey(threadId: string): string {
  return `${LEASE_PREFIX}${threadId}`;
}

/** @internal The prefix every thread's lease key starts with. */
export const LEASE_PREFIX = 'turn-lease:';

/**
 * The term to take the lease at. It only ever goes up: a lease that went back to
 * term 1 would lose every write to the entries a higher term left in the ledger,
 * and the thread could never run again.
 */
function nextTerm(stored: StoredLease, now: number): number {
  if (stored.record) {
    return stored.record.term + 1;
  }
  if (stored.raw === null) {
    return 1;
  }
  // Something is stored and it is not a lease. Keep its term if it has one. If not,
  // the clock is above any term a thread counted up to, and still goes up by one.
  const term = typeof stored.raw === 'object' && 'term' in stored.raw ? stored.raw.term : undefined;
  return typeof term === 'number' && Number.isSafeInteger(term) && term >= 0
    ? term + 1
    : Math.max(1, Math.floor(now));
}

/** What is stored for a thread's lease: the value as read, and the lease it parses to. */
interface StoredLease {
  /** Exactly what storage holds, or null when nothing is. A swap compares against this. */
  raw: unknown;
  /** Null when nothing is stored, or what is stored is not a lease: it is free to take. */
  record: LeaseRecord | null;
}

async function readLease(storage: SwapStorage, threadId: string): Promise<StoredLease> {
  const raw = await storage.get<unknown>(leaseKey(threadId));
  const parsed = raw === null ? undefined : LeaseRecordSchema.safeParse(raw);
  return {
    raw,
    record: parsed?.success ? parsed.data : null,
  };
}

//#endregion

/**
 * @internal
 * When another harness's lease on the thread runs out, in epoch ms, or undefined
 * when no other harness holds it now.
 */
export async function heldElsewhereUntil(
  opts: TurnLeaseOptions,
  threadId: string,
): Promise<number | undefined> {
  const { record } = await readLease(opts.storage, threadId);
  const held = record !== null && record.holder !== opts.holder && record.heldUntil > opts.now();
  return held ? record.heldUntil : undefined;
}

/** @internal True when a harness other than `opts.holder` holds the thread's lease now. */
export async function heldElsewhere(opts: TurnLeaseOptions, threadId: string): Promise<boolean> {
  return (await heldElsewhereUntil(opts, threadId)) !== undefined;
}

/** Whether the holder of `fence` still has its lease, read from storage. */
export function holdsLease(fence: LedgerFence): Promise<boolean> {
  return fence.verify().then(
    () => true,
    () => false,
  );
}

/** Read a whole-turn stop without taking the writer's lease. */
export async function storedCancellation(
  opts: TurnLeaseOptions,
  threadId: string,
  executionId: string,
): Promise<boolean> {
  if (!opts.storage.swapGuarded) {
    return false;
  }
  const { record } = await readLease(opts.storage, threadId);
  return record?.cancelled?.executionId === executionId && record.cancelled.paths === undefined;
}

export function uncancelledGuard(threadId: string, executionId: string): StorageGuard {
  return {
    key: leaseKey(threadId),
    check: (stored) => {
      const mark = LeaseRecordSchema.safeParse(stored).data?.cancelled;
      return mark?.executionId !== executionId || mark.paths !== undefined;
    },
  };
}

/** The lease still says that the turn on record was cancelled, and another is to replace that. */
class PreviousTurnError extends Error {
  constructor() {
    super('The previous cancelled turn is still on record.');
  }
}

/** Whether a turn could not be marked as cancelled since it has not begun on record yet. */
export function isBeforeBegin(error: unknown): boolean {
  return (
    isNoeticError(error) &&
    error.noeticError.kind === 'ledger_write_failed' &&
    error.noeticError.cause instanceof PreviousTurnError
  );
}

/** Order a stop against spawn admission even when the turn is handing back its lease. */
export async function cancelSpawn(
  opts: TurnLeaseOptions,
  {
    threadId,
    executionId,
    leaseId,
    path,
  }: {
    threadId: string;
    executionId: string;
    leaseId?: string;
    path?: readonly string[];
  },
): Promise<void> {
  const { storage } = opts;
  const guarded = storage.swapGuarded?.bind(storage);
  if (!guarded) {
    return;
  }
  const key = leaseKey(threadId);
  const session = sessionKey(threadId);
  const saved = await Result.tryPromise({
    try: async () => {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const { raw, record } = await readLease(storage, threadId);
        const mark = record?.cancelled?.executionId === executionId ? record.cancelled : undefined;
        const stopped = stopSpawn(mark, executionId, path);
        if (stopped === mark) {
          return;
        }
        const owns = leaseId !== undefined && record?.id === leaseId;
        const direct = mark !== undefined || (owns && record?.cancelled === undefined);
        const guard = cancellationGuard(
          session,
          executionId,
          owns ? record?.cancelled?.executionId : undefined,
        );
        if (!direct && !guard.check(await storage.get(session))) {
          if (owns) {
            throw new PreviousTurnError();
          }
          return;
        }
        if (!record && raw !== null) {
          throw new Error('The stored lease cannot be read.');
        }
        const next: LeaseRecord = {
          ...(record ?? {
            term: 0,
            holder: '',
            heldUntil: 0,
          }),
          cancelled: stopped,
        };
        const won = direct
          ? await storage.swap(key, raw, next)
          : await guarded({
              key,
              prev: raw,
              next,
              guard,
            });
        if (won) {
          return;
        }
      }
      throw new Error('The lease kept changing.');
    },
    catch: (error) => spawnWriteError(error, executionId, key),
  });
  if (saved.isErr()) {
    throw saved.error;
  }
}

//#endregion

//#region TurnLease

/**
 * @internal
 * One held lease. `take` is the only way to get one; `renew` keeps it while the
 * turn runs and `release` hands it back when the turn ends.
 */
export class TurnLease implements LedgerFence {
  private lostReason: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private onLost: ((reason: string) => void) | undefined;
  /** The execution this lease serves, once the turn knows it. */
  private boundTo: string | undefined;
  /** The renewal in flight, if one is. */
  private renewing: Promise<void> | undefined;
  /** The lease as it was taken. */
  private readonly taken: LeaseRecord;
  /** The hand-back, once it began. */
  private releasing: Promise<void> | undefined;

  private constructor(
    private readonly opts: TurnLeaseOptions,
    private readonly threadId: string,
    private record: LeaseRecord,
  ) {
    this.taken = record;
  }

  /** Swap `next` in for `prev`. It counts as live from before storage has it. */
  private static async swapIn(
    opts: TurnLeaseOptions,
    threadId: string,
    prev: unknown,
    next: LeaseRecord,
  ): Promise<boolean> {
    noteLive(opts.storage, threadId, next);
    let isTaken = false;
    try {
      isTaken = await opts.storage.swap(leaseKey(threadId), prev, next);
      return isTaken;
    } finally {
      if (!isTaken) {
        noteOver(opts.storage, threadId, next);
      }
    }
  }

  /**
   * Take the thread's lease. A lease another harness holds is waited on for up to
   * `waitMs`: a holder that died stops renewing, so its lease runs out and the turn
   * can be picked up without the host retrying. So is one that another harness takes
   * first when both find it free.
   *
   * @throws NoeticError `lease_lost` when another harness still holds it after the
   *   wait, or takes it first once the wait is over; `cancelled` when `signal` aborts
   *   while it waits.
   */
  static async take(
    opts: TurnLeaseOptions,
    threadId: string,
    wait?: {
      /** Ends the wait for a lease held elsewhere. */
      signal?: AbortSignal;
      /** A term the new one must be above: what the thread's record was last written at. */
      above?: number;
      /**
       * Not from any holder, this very harness included: `lease_lost` at once while someone has it.
       * One of this holder that no turn here has is nobody's: storage did not take it back, or the
       * process that had it died.
       */
      onlyIfFree?: true;
    },
  ): Promise<TurnLease> {
    const signal = wait?.signal;
    const giveUpAt = Date.now() + opts.waitMs;
    for (;;) {
      const stored = await readLease(opts.storage, threadId);
      const now = opts.now();
      const isHeld = isHeldBy(stored.record, opts.holder, now);
      if (
        wait?.onlyIfFree &&
        stored.record &&
        stored.record.heldUntil > now &&
        !isLeftOver(opts, threadId, stored.record)
      ) {
        throw new NoeticErrorImpl({
          kind: 'lease_lost',
          executionId: threadId,
          term: stored.record.term,
          reason: `thread "${threadId}" is held by "${stored.record.holder}"`,
        });
      }
      const next: LeaseRecord = {
        id: opts.storage.swapGuarded ? crypto.randomUUID() : undefined,
        term: Math.max(nextTerm(stored, now), (wait?.above ?? 0) + 1),
        holder: opts.holder,
        heldUntil: now + opts.ttlMs,
        cancelled: stored.record?.cancelled,
      };
      if (!isHeld && (await TurnLease.swapIn(opts, threadId, stored.raw, next))) {
        return new TurnLease(opts, threadId, next);
      }
      if (signal?.aborted) {
        throw new NoeticErrorImpl({
          kind: 'cancelled',
          reason: typeof signal.reason === 'string' ? signal.reason : 'aborted',
        });
      }
      const left = giveUpAt - Date.now();
      if (left <= 0) {
        throw new NoeticErrorImpl({
          kind: 'lease_lost',
          executionId: threadId,
          term: isHeld ? (stored.record?.term ?? 0) : next.term,
          reason: isHeld
            ? `thread "${threadId}" is held by "${stored.record?.holder ?? 'another harness'}"`
            : `another harness took thread "${threadId}" first`,
        });
      }
      const untilFree = isHeld ? (stored.record?.heldUntil ?? now) - now : LEASE_POLL_MS;
      await sleep(Math.min(left, untilFree, LEASE_POLL_MS), signal);
    }
  }

  get term(): number {
    return this.record.term;
  }

  get holder(): string {
    return this.record.holder;
  }

  /** Name the execution this lease serves, for the errors it raises. */
  bind(executionId: string): void {
    this.boundTo = executionId;
  }

  /** The execution `bind` named. */
  get executionId(): string | undefined {
    return this.boundTo;
  }

  get cancelled(): boolean {
    return this.boundTo !== undefined && this.wasCancelled(this.boundTo);
  }

  wasCancelled(executionId: string): boolean {
    const mark = this.record.cancelled;
    return mark !== undefined && mark.executionId === executionId && mark.paths === undefined;
  }

  async cancelledNow(): Promise<boolean> {
    if (this.cancelled) {
      return true;
    }
    return this.boundTo !== undefined && storedCancellation(this.opts, this.threadId, this.boundTo);
  }

  writeGuard(executionId?: string, allowCancelled?: boolean): StorageGuard | undefined {
    if (this.opts.storage.swapGuarded) {
      return {
        key: leaseKey(this.threadId),
        check: (stored) =>
          this.owns(stored, {
            executionId,
            path: [],
            allowCancelled,
          }),
      };
    }
  }

  /** Lease guard for conditional `deleteIf` on adapters with either `swapGuarded` or `deleteIf`. */
  deleteGuard(executionId?: string, allowCancelled?: boolean): StorageGuard | undefined {
    if (this.opts.storage.swapGuarded || this.opts.storage.deleteIf) {
      return {
        key: leaseKey(this.threadId),
        check: (stored) =>
          this.holdsLease(stored, {
            executionId,
            path: [],
            allowCancelled,
          }),
      };
    }
  }

  /** Save a cancellation before releasing the lease or acknowledging an abort. */
  cancel(path?: readonly string[]): Promise<void> | undefined {
    const executionId = this.boundTo;
    if (executionId !== undefined && this.opts.storage.swapGuarded) {
      return cancelSpawn(this.opts, {
        threadId: this.threadId,
        executionId,
        leaseId: this.record.id,
        path,
      });
    }
  }

  /** True once this harness is known not to hold the lease. */
  get lost(): boolean {
    return this.lostReason !== undefined;
  }

  /**
   * Whether the turn handed the lease back itself, with no other harness on the turn before
   * that. False while it is held, and for one that was lost.
   */
  async wasReleased(): Promise<boolean> {
    await this.releasing;
    return this.lostReason === RELEASED;
  }

  assert(): void {
    if (this.lostReason === undefined && this.record.heldUntil <= this.opts.now()) {
      this.markLost('the lease ran out before it was renewed');
    }
    if (this.lostReason !== undefined) {
      throw this.error(this.lostReason);
    }
  }

  lose(reason: string): NoeticErrorImpl {
    this.markLost(reason);
    return this.error(reason);
  }

  /**
   * Renew on a timer from here on. `onLost`, once the turn runs and has given one, is
   * called once, when a renewal or a ledger write shows the lease is gone, so the turn
   * can be aborted.
   */
  keep(onLost?: (reason: string) => void): void {
    this.onLost = onLost;
    if (this.timer !== undefined) {
      return;
    }
    const every = Math.max(1, Math.floor(this.opts.ttlMs / 3));
    this.timer = setInterval(() => {
      void this.renew();
    }, every);
  }

  /**
   * Push `heldUntil` out. A failed swap means another harness took the lease. One
   * renewal runs at a time: a second, started while storage is slow, would compare
   * against a record the first is about to replace and wrongly conclude it lost.
   */
  renew(): Promise<void> {
    this.renewing ??= this.renewOnce().finally(() => {
      this.renewing = undefined;
    });
    return this.renewing;
  }

  private async renewOnce(): Promise<void> {
    if (this.lostReason !== undefined) {
      return;
    }
    const next: LeaseRecord = {
      ...this.record,
      heldUntil: this.opts.now() + this.opts.ttlMs,
    };
    let won: boolean;
    try {
      won = await this.opts.storage.swap(leaseKey(this.threadId), this.record, next);
    } catch {
      // Storage is unreachable: keep going until `heldUntil`, when `assert` stops the turn.
      return;
    }
    if (!won) {
      // An earlier renewal may have landed though its swap threw: storage then holds
      // a later `heldUntil` than this harness remembers, under its own name and term.
      const stored = await readLease(this.opts.storage, this.threadId).catch(() => undefined);
      const own = stored?.record;
      if (sameLease(own, this.record)) {
        this.record = own;
        return;
      }
      this.markLost(TAKEN);
      return;
    }
    this.record = next;
  }

  owns(
    stored: unknown,
    target: {
      executionId: string | undefined;
      path: readonly string[];
      allowCancelled?: boolean;
    },
  ): boolean {
    return this.opts.storage.swapGuarded !== undefined && this.holdsLease(stored, target);
  }

  private holdsLease(
    stored: unknown,
    {
      executionId,
      path,
      allowCancelled,
    }: {
      executionId: string | undefined;
      path: readonly string[];
      allowCancelled?: boolean;
    },
  ): boolean {
    const current = LeaseRecordSchema.safeParse(stored).data;
    const mark = current?.cancelled;
    return (
      !this.lost &&
      this.boundTo === executionId &&
      sameLease(current, this.record) &&
      current.heldUntil > this.opts.now() &&
      (allowCancelled ||
        mark === undefined ||
        mark.executionId !== executionId ||
        !blocksSpawn(mark, path))
    );
  }

  async verify(): Promise<void> {
    this.assert();
    const { record } = await readLease(this.opts.storage, this.threadId);
    if (!sameLease(record, this.record)) {
      this.markLost(TAKEN);
    } else if (record.heldUntil <= this.opts.now()) {
      this.markLost('the lease expired');
    }
    this.assert();
  }

  /** Stop renewing, and wait for a renewal in flight, keeping the lease as it stands. */
  async stop(): Promise<void> {
    await this.stopRenewing();
    noteOver(this.opts.storage, this.threadId, this.taken);
  }

  private async stopRenewing(): Promise<void> {
    this.stopTimer();
    await this.renewing;
  }

  /** Hand the lease back so the next turn need not wait for it to run out. */
  release(): Promise<void> {
    this.releasing ??= this.handBack().finally(() =>
      noteOver(this.opts.storage, this.threadId, this.taken),
    );
    return this.releasing;
  }

  private async handBack(): Promise<void> {
    await this.stopRenewing();
    if (this.lostReason !== undefined) {
      return;
    }
    // Before the swap: a late check must not take the turn's own hand-back for a loss.
    this.lostReason = RELEASED;
    const key = leaseKey(this.threadId);
    const held = this.record;
    let current: StoredLease = {
      raw: held,
      record: held,
    };
    try {
      for (let attempt = 0; attempt < 12 && sameLease(current.record, held); attempt += 1) {
        const record = current.record;
        if (
          record.heldUntil === 0 ||
          (await this.opts.storage.swap(key, current.raw, {
            ...record,
            heldUntil: 0,
          }))
        ) {
          break;
        }
        // A cancellation may have updated this lease while it was being released.
        current = await readLease(this.opts.storage, this.threadId);
        if (!this.opts.storage.swapGuarded) {
          break;
        }
      }
      if (!sameLease(current.record, held)) {
        this.lostReason = TAKEN;
      }
    } catch {
      // The lease runs out on its own. Past that, another harness may have it already.
      if (held.heldUntil <= this.opts.now()) {
        this.lostReason = TAKEN;
      }
    }
  }

  private markLost(reason: string): void {
    if (this.lostReason !== undefined) {
      return;
    }
    this.lostReason = reason;
    this.stopTimer();
    this.onLost?.(reason);
  }

  private stopTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private error(reason: string): NoeticErrorImpl {
    return new NoeticErrorImpl({
      kind: 'lease_lost',
      executionId: this.boundTo ?? this.threadId,
      term: this.record.term,
      reason,
    });
  }
}

//#endregion

/** Whether `record` is a lease of this holder that nothing here has any more. */
function isLeftOver(
  { storage, holder }: TurnLeaseOptions,
  threadId: string,
  record: LeaseRecord,
): boolean {
  const leases = [
    ...(live.get(storage)?.get(threadId) ?? []),
  ];
  return record.holder === holder && !leases.some((lease) => sameLease(record, lease));
}

function sameLease(
  record: LeaseRecord | null | undefined,
  held: LeaseRecord,
): record is LeaseRecord {
  return (
    record !== null &&
    record !== undefined &&
    record.id === held.id &&
    record.term === held.term &&
    record.holder === held.holder
  );
}

function blocksSpawn(
  mark: NonNullable<LeaseRecord['cancelled']>,
  path?: readonly string[],
): boolean {
  return (
    mark.paths === undefined ||
    (path !== undefined && mark.paths.some((cancelled) => covers(cancelled, path)))
  );
}

function stopSpawn(
  mark: LeaseRecord['cancelled'],
  executionId: string,
  path?: readonly string[],
): NonNullable<LeaseRecord['cancelled']> {
  if (mark && blocksSpawn(mark, path)) {
    return mark;
  }
  return path === undefined
    ? {
        executionId,
      }
    : {
        executionId,
        paths: [
          ...(mark?.paths ?? []).filter((prior) => !covers(path, prior)),
          [
            ...path,
          ],
        ],
      };
}

function covers(prefix: readonly string[], path: readonly string[]): boolean {
  return prefix.every((segment, index) => segment === path[index]);
}

function cancellationGuard(key: string, executionId: string, previous?: string): StorageGuard {
  return {
    key,
    check: (stored) => {
      const turn = SessionRecordSchema.safeParse(stored).data?.turn?.executionId;
      return turn === executionId || (previous !== undefined && turn !== previous);
    },
  };
}

function spawnWriteError(error: unknown, executionId: string, key: string): NoeticErrorImpl {
  if (Panic.is(error)) {
    throw error;
  }
  return new NoeticErrorImpl({
    kind: 'ledger_write_failed',
    executionId,
    path: key,
    cause: error instanceof Error ? error : new Error(String(error)),
  });
}
