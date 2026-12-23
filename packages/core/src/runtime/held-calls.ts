/**
 * Held tool calls: a call left open for a person (spec 08 § Held tool calls).
 *
 * A call is held when the approver answers `hold`, when a tool that needs
 * approval has no approver, or when a tool returns `hold()` in place of a
 * result. Nothing is written to the conversation for it. Its record sits in
 * storage until a decision passed to `harness.execute()` settles it; then the round walks its calls
 * again, and this time the call has an answer.
 *
 * The record is the whole state, so a held call survives the process: a parked
 * turn resumed on another harness finds the same record and the same answer.
 */

import type { StorageAdapter } from '@noetic-tools/context';
import type {
  Context,
  HeldCall,
  HeldCallContext,
  HeldCallFailure,
  HeldCallHandler,
  HeldCallSettled,
  HeldFailureHandler,
  HeldResolution,
  ParallelPath,
  ToolApprover,
} from '@noetic-tools/types';
import { NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';
import { realHarnessOf } from '../util/harness-internals';
import { MAX_TIMER_MS } from '../util/long-timer';
import { emitFrameworkEvent, getBroadcaster } from './broadcaster-utils';
import { ContextImpl, rootIdOf } from './context-impl';
import { isBeneath } from './durable/parking';
import { hashStepInput } from './durable/step-ledger';
import { turnStorage } from './durable/turn-storage';
import { GraphRecords } from './graph-records';
import { questionAnswerProblem } from './held-question';
import { createInMemoryStorage } from './in-memory-storage';
import { KeyedQueue } from './keyed-queue';
import type { PathRecord } from './path-records';
import { describePaths, heldCallOf, PathRecords } from './path-records';

/** Tries at a compare-and-set before giving way to whatever is stored. */
const RESCOPE_ATTEMPTS = 3;

//#region Types

const ResolutionSchema = z.object({
  /** An approval's answer. */
  action: z
    .enum([
      'allow',
      'deny',
      'guide',
    ])
    .optional(),
  guidance: z.string().optional(),
  /** A held result's value. Present, even as `null`, when `hasOutput` is set. */
  output: z.unknown().optional(),
  hasOutput: z.boolean().optional(),
});

const HeldRecordSchema = z.object({
  callId: z.string(),
  name: z.string(),
  args: z.unknown(),
  /** Hash of the call's name and arguments: an answer is for this call and no other. */
  argsHash: z.string(),
  /** Why the call is held: see `HeldCall.reason`. */
  reason: z.enum([
    'approval',
    'result',
    'outcome',
    'question',
  ]),
  dueAt: z.number().optional(),
  onDue: z
    .enum([
      'deny',
      'keep',
    ])
    .optional(),
  /** Passed back by a tool's `hold()`, for whoever answers. */
  request: z.unknown().optional(),
  private: z.literal(true).optional(),
  /** An approval the tool's body asked for. The body reads its answer when it runs again. */
  askedInBody: z.literal(true).optional(),
  /**
   * Hash of the arguments as the caller sent them, before the tool's schema parsed
   * them: tells a call whose schema changed from another call under the same id.
   */
  rawHash: z.string().optional(),
  /**
   * The denial was given to the call, which no longer waits. Kept until the
   * execution's records are cleared, so a run that comes back after its approval rule
   * was relaxed still finds the call denied.
   */
  spent: z.literal(true).optional(),
  /** The question, on a call held with `reason: 'question'`. */
  question: z
    .object({
      message: z.string(),
      schema: z.record(z.string(), z.unknown()).optional(),
      url: z.string().optional(),
    })
    .optional(),
  /** The nested agent that asked, when not the step's own. */
  scope: z
    .object({
      id: z.string(),
      parentId: z.string().optional(),
      title: z.string().optional(),
    })
    .optional(),
  /** Where in the execution the call is made. */
  place: z.string().optional(),
  resolution: ResolutionSchema.optional(),
  /** A run took the answer up, by reading it or by going on with the execution: no reason to wake a parked turn. */
  taken: z.literal(true).optional(),
});

/** @internal A held call as stored. */
export type HeldRecord = z.infer<typeof HeldRecordSchema>;

/** @internal What an earlier run of a call left in storage. At most one is set. */
export interface PriorHold {
  readonly record?: HeldRecord;
  /** The denial the call was already given. It is no longer held. */
  readonly denied?: HeldRecord;
}

/** @internal What held calls need of a harness: where to keep them, and its clock. */
export interface HoldHost {
  readonly config: {
    readonly name: string;
    readonly storage?: StorageAdapter;
    readonly now?: () => number;
    readonly approveToolCall?: ToolApprover;
    readonly onHeld?: HeldCallHandler;
    readonly onHeldFailed?: HeldFailureHandler;
  };
  /** The thread a context's held calls belong to, when it is a thread's turn. */
  heldThreadOf?(ctx: Context): string | undefined;
  /**
   * Answer a call held under `executionId`, as a decision item does, and wake its
   * thread's turn when that turn is this execution and parked.
   */
  answerHeld?(answer: HeldAnswerRequest): Promise<void>;
}

/** @internal An answer to a held call, for the execution that holds it. */
export interface HeldAnswerRequest {
  readonly executionId: string;
  /** The thread whose turn held the call, when it was a thread's turn. */
  readonly threadId?: string;
  readonly callId: string;
  readonly argsHash: string;
  readonly resolution: HeldResolution;
  readonly durableWake?: boolean;
}

/** Who is told when a call this process announced held stops being held. */
interface HeldWatch {
  readonly executionId: string;
  readonly held: HeldCall;
  readonly controller: AbortController;
  readonly emit: (settled: HeldCallSettled) => void;
}

/** @internal How long a hold lasts and what happens when that runs out. */
export interface HoldDue {
  dueAt?: number;
  onDue?: 'deny' | 'keep';
}

/**
 * @internal
 * Thrown by an approval seam to say "hold this call". Caught where the call's
 * record can be written; never reaches a caller of the harness.
 */
export class HoldSignal extends Error {
  constructor(readonly due: HoldDue = {}) {
    super('The tool call is held for a person.');
    this.name = 'HoldSignal';
  }
}

//#endregion

//#region Helpers

/** The hash that ties an answer to one call: its tool name and arguments. */
export function heldArgsHash(name: string, args: unknown): string {
  return (
    hashStepInput({
      name,
      args,
    }) ?? ''
  );
}

/**
 * @internal
 * Whether two hashed calls were made with the same arguments. The arguments as sent
 * count too, where both sides know them: a schema may parse two calls into values that
 * read the same as JSON (a `Set`, a `Map`).
 */
export function sameArgs(
  a: Pick<HeldRecord, 'argsHash' | 'rawHash'>,
  b: Pick<HeldRecord, 'argsHash' | 'rawHash'>,
): boolean {
  return (
    a.argsHash === b.argsHash &&
    (a.rawHash === undefined || b.rawHash === undefined || a.rawHash === b.rawHash)
  );
}

const IntentSchema = z.object({
  argsHash: z.string(),
});

function intentPrefix(executionId: string): string {
  return `execution:${executionId}:intent:`;
}

/** How often a live turn re-reads held calls that another process may have answered. */
export const HELD_POLL_MS = 2e3;

function heldPrefix(executionId: string): string {
  return `execution:${executionId}:held:`;
}

function refused(callId: string, reason: string): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'hold_refused',
    callId,
    reason,
  });
}

/** Why `resolution` is the wrong kind of answer for `record`, or undefined. */
function wrongAnswerKind(
  record: HeldRecord,
  resolution: NonNullable<HeldRecord['resolution']>,
): string | undefined {
  // An unknown outcome takes either answer: "it landed, here is the result", or
  // a decision on whether to run it again.
  if (record.reason === 'outcome') {
    return undefined;
  }
  if (record.reason === 'question') {
    if (resolution.hasOutput === true) {
      const problem = questionAnswerProblem(record.question, resolution.output);
      return problem ? `the answer does not fit the question: ${problem}` : undefined;
    }
    return resolution.action === 'deny'
      ? undefined
      : 'a question takes an answer (output) or deny, not an approval';
  }
  if ((record.reason === 'result') === (resolution.hasOutput === true)) {
    return undefined;
  }
  return record.reason === 'result'
    ? 'the call waits for a result, not an approval'
    : 'the call waits for an approval, not a result';
}

/** Whether `record` is a denied approval: a person refused it, or its deadline passed. */
export function isDenied(record: HeldRecord, now: number): boolean {
  if (record.reason !== 'approval') {
    return false;
  }
  return record.resolution === undefined
    ? isOverdue(record, now)
    : record.resolution.action !== 'allow';
}

/** The same question: everything but who asks and any answer is unchanged. */
function sameQuestion(before: HeldRecord, after: HeldRecord): boolean {
  return JSON.stringify(questionPart(before)) === JSON.stringify(questionPart(after));
}

function questionPart(record: HeldRecord): Partial<HeldRecord> {
  const {
    resolution: _resolution,
    taken: _taken,
    scope: _scope,
    place: _place,
    ...question
  } = record;
  return question;
}

/** @internal The part of a held call's record that says where in the execution `ctx` makes it. */
export function placeIn(ctx: Context): Pick<HeldRecord, 'place'> {
  return ctx instanceof ContextImpl
    ? {
        place: ctx.currentPath(),
      }
    : {};
}

/** Whether the call has an answer that no run has taken up. */
function isNews(record: HeldRecord): boolean {
  return record.resolution !== undefined && record.taken !== true;
}

function sameResolution(a: HeldRecord['resolution'], b: HeldRecord['resolution']): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function toResolutionRecord(resolution: HeldResolution): NonNullable<HeldRecord['resolution']> {
  if ('action' in resolution) {
    return {
      action: resolution.action,
      ...(resolution.guidance === undefined
        ? {}
        : {
            guidance: resolution.guidance,
          }),
    };
  }
  return {
    output: resolution.output,
    hasOutput: true,
  };
}

function watchKey(executionId: string, callId: string): string {
  return `${executionId}\u0000${callId}`;
}

function settledOf(held: HeldCall, by: HeldCallSettled['by']): HeldCallSettled {
  return {
    callId: held.callId,
    name: held.name,
    argsHash: held.argsHash,
    reason: held.reason,
    by,
  };
}

/** Why a record that is being closed stopped being held, as the record says. */
function settledByOf(record: HeldRecord | undefined, now: number): HeldCallSettled['by'] {
  if (record?.resolution !== undefined) {
    return 'answer';
  }
  if (record && isOverdue(record, now)) {
    return 'due';
  }
  return 'cancelled';
}

/**
 * Whether a watched call is still the question shown: held, unanswered, for the same
 * arguments and reason. Anything else means another harness settled it.
 */
function stillShown(record: HeldRecord | undefined, held: HeldCall): boolean {
  return (
    record !== undefined &&
    record.resolution === undefined &&
    record.argsHash === held.argsHash &&
    record.reason === held.reason
  );
}

/** A held record as hosts see it. */
export function toHeldCall(record: HeldRecord): HeldCall {
  return {
    callId: record.callId,
    name: record.name,
    args: record.args,
    argsHash: record.argsHash,
    reason: record.reason,
    ...(record.dueAt === undefined
      ? {}
      : {
          dueAt: record.dueAt,
        }),
    ...(record.onDue === undefined
      ? {}
      : {
          onDue: record.onDue,
        }),
    ...(record.request === undefined
      ? {}
      : {
          request: record.request,
        }),
    ...(record.question === undefined
      ? {}
      : {
          question: record.question,
        }),
    ...(record.scope === undefined
      ? {}
      : {
          scope: record.scope,
        }),
  };
}

//#endregion

//#region HeldCalls

/** @internal One harness's held calls: their records, and who is waiting on them here. */
export class HeldCalls {
  private readonly waiters = new Map<string, Set<() => void>>();
  /** Calls announced held in this process, by execution and call. */
  private readonly watches = new Map<string, HeldWatch>();
  /** Watched calls this process is closing: a sweep leaves them to `close`. */
  private readonly closing = new Set<string>();
  /** Re-reads watched calls on shared storage, which another harness may settle. */
  private sweeper: ReturnType<typeof setInterval> | undefined;
  /** The paths of open graphs: a failed one is held like a call. */
  readonly paths: PathRecords;
  /** The open graphs that take additions. */
  readonly graphs: GraphRecords;

  /** The executions that run here under a turn's lease, which storage that fails cuts. */
  readonly leased = new Set<string>();
  private readonly storage: StorageAdapter;

  constructor(
    storage: StorageAdapter,
    private readonly clock: () => number,
  ) {
    this.storage = turnStorage(storage, (key) =>
      [
        ...this.leased,
      ].find((id) => key.startsWith(`execution:${id}:`)),
    );
    this.paths = new PathRecords(storage);
    this.graphs = new GraphRecords(storage, this.paths);
  }

  now(): number {
    return this.clock();
  }

  /** The record of `callId`, when the call is held. */
  async load(executionId: string, callId: string): Promise<HeldRecord | undefined> {
    return (await this.read(`${heldPrefix(executionId)}${callId}`)).record;
  }

  private async read(key: string) {
    const raw = await this.storage.get<unknown>(key);
    const parsed = raw === null ? undefined : HeldRecordSchema.safeParse(raw);
    const stored = parsed?.success ? parsed.data : undefined;
    return {
      raw,
      record: stored?.spent ? undefined : stored,
      denied: stored?.spent ? stored : undefined,
    };
  }

  /** What an earlier run of `callId` left: its held record, or the denial it was given. */
  async prior(executionId: string, callId: string): Promise<PriorHold> {
    const { record, denied } = await this.read(`${heldPrefix(executionId)}${callId}`);
    return {
      record,
      denied,
    };
  }

  /** Answers being taken, by execution and call, so two never overlap. */
  private readonly answering = new KeyedQueue();

  /** Every held call of an execution. */
  async list(executionId: string): Promise<HeldRecord[]> {
    const found: HeldRecord[] = [];
    for (const key of await this.storage.list(heldPrefix(executionId))) {
      const parsed = HeldRecordSchema.safeParse(await this.storage.get<unknown>(key));
      if (parsed.success && !parsed.data.spent) {
        found.push(parsed.data);
      }
    }
    return found;
  }

  /** What waits for a person: the calls held without an answer, and the paths held after a failure. */
  async unanswered(executionId: string): Promise<HeldCall[]> {
    const calls = (await this.list(executionId))
      .filter((record) => !record.private && record.resolution === undefined)
      .map(toHeldCall);
    const paths = (await this.paths.list(executionId))
      .filter((record) => record.state === 'held')
      .map(heldCallOf);
    return [
      ...calls,
      ...paths,
    ];
  }

  /** How each path of the execution's open graphs stands. */
  async describePaths(executionId: string): Promise<ParallelPath[]> {
    return describePaths(await this.paths.list(executionId));
  }

  /** Whether a decision, or a change to an open graph, landed since a run last took the execution up. */
  async hasAnswer(executionId: string): Promise<boolean> {
    return (
      (await this.list(executionId)).some(isNews) ||
      (await this.paths.list(executionId)).some((record) => record.isNews === true) ||
      (await this.graphs.hasNews(executionId))
    );
  }

  /**
   * Note that a run took the execution up: what was decided before is no reason to wake
   * it again. An answer stays for the call it is for, which may sit in a path that is
   * held and so is only asked for once the path runs again.
   */
  async acknowledge(executionId: string): Promise<void> {
    await this.paths.acknowledge(executionId);
    await this.graphs.acknowledgeAll(executionId);
    for (const answered of (await this.list(executionId)).filter(isNews)) {
      await this.take(executionId, answered);
    }
  }

  /**
   * Drop the denials that calls under `paths` were given: a person lets a path run again, so
   * those calls are put to a person again too, or it was dropped.
   */
  async forgetDenials(executionId: string, paths: ReadonlyArray<string>): Promise<void> {
    const prefix = heldPrefix(executionId);
    for (const key of await this.storage.list(prefix)) {
      const callId = key.slice(prefix.length);
      if (!paths.some((path) => callId.startsWith(`${path}/`))) {
        continue;
      }
      await this.exclusive(executionId, callId, async () => {
        if ((await this.read(key)).denied) {
          await this.storage.delete(key);
        }
      });
    }
  }

  /** Note that a run took `answered` up. Its record is kept. */
  take(executionId: string, answered: HeldRecord): Promise<void> {
    const { callId } = answered;
    return this.exclusive(executionId, callId, async () => {
      const key = `${heldPrefix(executionId)}${callId}`;
      const { raw, record } = await this.read(key);
      if (!record || !isNews(record) || !sameQuestion(answered, record)) {
        return;
      }
      const next: HeldRecord = {
        ...record,
        taken: true,
      };
      if (!this.storage.swap) {
        await this.storage.set(key, next);
        return;
      }
      // An answer never changes, so only another take or a close can win this swap.
      await this.storage.swap(key, raw, next);
    });
  }

  private readonly activeWaiters = new Map<symbol, string>();
  private readonly waiterListeners = new Set<() => void>();

  /** Register a context currently suspended in `waitOnHeldCalls` (waiting on a non-overdue hold). */
  enterActiveWaiter(threadId: string): () => void {
    const token = Symbol('held-waiter');
    this.activeWaiters.set(token, threadId);
    this.notifyWaiterChange();
    return () => {
      this.activeWaiters.delete(token);
    };
  }

  /** Thread ids currently suspended inside `waitOnHeldCalls` waiting on a person or future deadline. */
  activeWaiterThreads(): ReadonlySet<string> {
    return new Set(this.activeWaiters.values());
  }

  /** Notify close-drain listeners that a held-call waiter or blocked-on edge was added. */
  notifyWaiterChange(): void {
    for (const listener of [
      ...this.waiterListeners,
    ]) {
      listener();
    }
  }

  /** Resolves the next time a held-call waiter or blocked-on edge is registered. */
  whenWaiterAdded(): {
    promise: Promise<void>;
    cancel: () => void;
  } {
    let listener: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
      listener = () => {
        if (listener) {
          this.waiterListeners.delete(listener);
        }
        resolve();
      };
      this.waiterListeners.add(listener);
    });
    return {
      promise,
      cancel: () => {
        if (listener) {
          this.waiterListeners.delete(listener);
        }
      },
    };
  }

  /**
   * Hold a call. A call already held for the same thing keeps its record, and with
   * it any answer. A record held for another reason is an earlier stage of the call
   * (its approval, since given) and is replaced: a call is held for one thing at a
   * time, and an old answer must not pass for the new question.
   */
  open(executionId: string, record: HeldRecord): Promise<HeldRecord> {
    // In line with this process's renamings and answers of the call.
    return this.exclusive(executionId, record.callId, () => this.openOne(executionId, record));
  }

  private async openOne(executionId: string, record: HeldRecord): Promise<HeldRecord> {
    const key = `${heldPrefix(executionId)}${record.callId}`;
    for (let attempt = 0; attempt <= RESCOPE_ATTEMPTS; attempt += 1) {
      const { raw, record: existing } = await this.read(key);
      if (
        existing &&
        sameArgs(existing, record) &&
        existing.reason === record.reason &&
        existing.private === record.private
      ) {
        const renamed = await this.rescopeOne(executionId, record.callId, record.scope, existing);
        if (renamed && sameQuestion(existing, renamed)) {
          return renamed;
        }
        continue;
      }
      // Compare-and-set when available so a stale writer cannot overwrite a
      // concurrent hold or an accepted answer.
      if (!this.storage.swap) {
        await this.storage.set(key, record);
        return record;
      }
      if (await this.storage.swap(key, raw, record)) {
        return record;
      }
    }
    throw refused(record.callId, 'the call kept changing while it was being held');
  }

  /**
   * Name who asks a still-unanswered hold as this host sees it (a nested
   * agent's scope is per host), keeping its id and everything else. Never
   * writes over an answer, nor renames a question that replaced the one first
   * read: a compare-and-set that loses re-reads. Resolves with the record as it
   * now stands.
   */
  rescope(
    executionId: string,
    callId: string,
    scope: HeldRecord['scope'],
  ): Promise<HeldRecord | undefined> {
    // In line with this process's answers to the call: on storage without
    // `swap`, nothing else keeps a rescope from writing over one.
    return this.exclusive(executionId, callId, () => this.rescopeOne(executionId, callId, scope));
  }

  private async rescopeOne(
    executionId: string,
    callId: string,
    scope: HeldRecord['scope'],
    question?: HeldRecord,
  ): Promise<HeldRecord | undefined> {
    const key = `${heldPrefix(executionId)}${callId}`;
    let asked = question;
    for (let attempt = 0; attempt < RESCOPE_ATTEMPTS; attempt += 1) {
      const { raw, record: current } = await this.read(key);
      if (!current || current.resolution !== undefined) {
        return current;
      }
      if (asked && !sameQuestion(asked, current)) {
        return current;
      }
      asked = current;
      if (JSON.stringify(current.scope) === JSON.stringify(scope)) {
        return current;
      }
      const { scope: _previous, ...rest } = current;
      const next: HeldRecord = {
        ...rest,
        ...(scope === undefined
          ? {}
          : {
              scope,
            }),
      };
      // Compare-and-set: an answer that lands meanwhile is never written over.
      if (!this.storage.swap) {
        await this.storage.set(key, next);
        return next;
      }
      if (await this.storage.swap(key, raw, next)) {
        return next;
      }
    }
    return await this.load(executionId, callId);
  }

  /** Drop every held call and intent of an execution that is over or was abandoned. */
  async clear(executionId: string): Promise<void> {
    for (const key of [
      ...this.watches.keys(),
    ]) {
      if (key.startsWith(`${executionId}\u0000`)) {
        this.settleWatch(key, 'cancelled');
      }
    }
    await this.graphs.forget(executionId, () => true);
    await this.paths.clear(executionId);
    for (const prefix of [
      heldPrefix(executionId),
      intentPrefix(executionId),
    ]) {
      for (const key of await this.storage.list(prefix)) {
        // A held record goes in line with renamings of it, so none writes it back.
        const callId = key.startsWith(heldPrefix(executionId))
          ? key.slice(heldPrefix(executionId).length)
          : undefined;
        await (callId === undefined
          ? this.storage.delete(key)
          : this.exclusive(executionId, callId, () => this.storage.delete(key)));
      }
    }
  }

  /** Drop the calls held beneath `path`, which nothing there will make any more. */
  async dropWithin(executionId: string, path: string): Promise<void> {
    for (const { callId, place } of await this.list(executionId)) {
      if (place !== undefined && isBeneath(place, path)) {
        await this.close(executionId, callId, 'cancelled');
      }
    }
  }

  /** Forget paths of an open graph that is over; one still held is held no more. */
  async dropPaths(executionId: string, records: ReadonlyArray<PathRecord>): Promise<void> {
    const callIds = records.map(({ callId }) => callId);
    for (const callId of callIds) {
      this.settleWatch(watchKey(executionId, callId), 'cancelled');
    }
    await this.paths.clear(executionId, callIds);
  }

  /**
   * Note that a `durable` tool call is about to run. Written before the tool does
   * anything, so a resumed run that finds it knows the call had started.
   */
  async arm(executionId: string, callId: string, argsHash: string): Promise<void> {
    await this.storage.set(`${intentPrefix(executionId)}${callId}`, {
      argsHash,
    });
  }

  /** True when a call with these arguments was started and never finished. */
  async wasStarted(executionId: string, callId: string, argsHash: string): Promise<boolean> {
    const raw = await this.storage.get<unknown>(`${intentPrefix(executionId)}${callId}`);
    const parsed = IntentSchema.safeParse(raw);
    return parsed.success && parsed.data.argsHash === argsHash;
  }

  /** The call finished and its result is on record. */
  async disarm(executionId: string, callId: string): Promise<void> {
    await this.storage.delete(`${intentPrefix(executionId)}${callId}`);
  }

  /**
   * The call was settled and its result recorded, or it is being dropped: drop its
   * record. `by` says why, for a call this process announced; without it the record
   * says: answered, overdue, or else cancelled. A denied approval stops being held but
   * leaves its denial behind (`prior`).
   */
  close(executionId: string, callId: string, by?: HeldCallSettled['by']): Promise<void> {
    // In line with this process's other changes to the call: its settlement is
    // read from the record it deletes, and no renaming writes it back.
    return this.exclusive(executionId, callId, () => this.closeOne(executionId, callId, by));
  }

  private async closeOne(
    executionId: string,
    callId: string,
    by: HeldCallSettled['by'] | undefined,
  ): Promise<void> {
    const key = watchKey(executionId, callId);
    const watched = this.watches.has(key);
    if (watched) {
      this.closing.add(key);
    }
    try {
      const storageKey = `${heldPrefix(executionId)}${callId}`;
      const { raw, record, denied } =
        by === undefined
          ? await this.read(storageKey)
          : {
              raw: undefined,
              record: undefined,
              denied: undefined,
            };
      const settledBy = watched && by === undefined ? settledByOf(record, this.now()) : by;
      if (record && isDenied(record, this.now())) {
        const spent: HeldRecord = {
          ...record,
          spent: true,
        };
        // Compare-and-set: a question another process put in its place stays.
        await (this.storage.swap?.(storageKey, raw, spent) ?? this.storage.set(storageKey, spent));
      } else if (!denied) {
        await this.storage.delete(storageKey);
      }
      if (settledBy !== undefined) {
        this.settleWatch(key, settledBy);
      }
    } finally {
      this.closing.delete(key);
    }
  }

  /**
   * Note that this process announced `held`. Resolves the signal a handler waits on,
   * or `undefined` when the same question is already being watched here. A different
   * question under the same id replaces the old one: a call held for a new reason
   * moved on because the old question was answered; one held for other arguments
   * voided it.
   */
  watch(
    executionId: string,
    held: HeldCall,
    emit: (settled: HeldCallSettled) => void,
  ): AbortSignal | undefined {
    const key = watchKey(executionId, held.callId);
    const existing = this.watches.get(key);
    if (existing?.held.argsHash === held.argsHash && existing.held.reason === held.reason) {
      return undefined;
    }
    if (existing) {
      this.settleWatch(key, existing.held.reason === held.reason ? 'cancelled' : 'answer');
    }
    const controller = new AbortController();
    this.watches.set(key, {
      executionId,
      held,
      controller,
      emit,
    });
    this.armSweep();
    return controller.signal;
  }

  /**
   * On shared storage another harness may answer, skip or drop a call this process
   * announced, and finish its turn, so nothing here would ever close it. Watched
   * calls are read again every so often while any are watched.
   */
  private armSweep(): void {
    if (!this.shared || this.sweeper !== undefined) {
      return;
    }
    const sweeper = setInterval(() => {
      void this.sweep().catch(() => undefined);
    }, HELD_POLL_MS);
    if (typeof sweeper === 'object' && 'unref' in sweeper) {
      sweeper.unref();
    }
    this.sweeper = sweeper;
  }

  private stopSweep(): void {
    clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /** Settle every watched call whose record says it is no longer the question shown. */
  async sweep(): Promise<void> {
    for (const [key, watch] of [
      ...this.watches,
    ]) {
      const isShown =
        watch.held.reason === 'path'
          ? await this.paths.isHeld(watch.executionId, watch.held)
          : stillShown(await this.load(watch.executionId, watch.held.callId), watch.held);
      if (this.watches.get(key) !== watch || this.closing.has(key)) {
        continue;
      }
      // Settled by another harness, which cannot say how: reported as answered.
      if (!isShown) {
        this.settleWatch(key, 'answer');
      }
    }
  }

  /** The harness is closing: every handler still waiting is let go, with no event. */
  releaseWatches(): void {
    this.stopSweep();
    for (const [key, watch] of [
      ...this.watches,
    ]) {
      this.watches.delete(key);
      watch.controller.abort(settledOf(watch.held, 'cancelled'));
    }
  }

  /** Another harness's answer to a call this one announced was seen here. */
  noteAnswered(executionId: string, callId: string): void {
    this.settleWatch(watchKey(executionId, callId), 'answer');
  }

  private settleWatch(key: string, by: HeldCallSettled['by']): void {
    const watch = this.watches.get(key);
    if (!watch) {
      return;
    }
    this.watches.delete(key);
    if (this.watches.size === 0) {
      this.stopSweep();
    }
    const settled = settledOf(watch.held, by);
    try {
      watch.emit(settled);
    } finally {
      watch.controller.abort(settled);
    }
  }

  /**
   * Answer a held call. The first answer wins: the same answer again is a no-op, a
   * different one is refused.
   *
   * @throws NoeticError `hold_refused` when the call is not held, `argsHash` names a
   *   different call, the answer is the wrong kind for the hold, or another answer
   *   already landed.
   */
  resolve(
    executionId: string,
    answer: {
      callId: string;
      argsHash?: string;
      resolution: HeldResolution;
      private?: boolean;
    },
  ): Promise<void> {
    // One change at a time per call. Storage with `swap` settles a race between
    // processes; without it nothing else stops two writes here from both landing.
    return this.exclusive(executionId, answer.callId, () => this.resolveOne(executionId, answer));
  }

  /** Run `change` after every earlier change to the same call in this process. */
  private exclusive<T>(executionId: string, callId: string, change: () => Promise<T>): Promise<T> {
    return this.answering.run(watchKey(executionId, callId), change);
  }

  private async resolveOne(
    executionId: string,
    answer: {
      callId: string;
      argsHash?: string;
      resolution: HeldResolution;
      private?: boolean;
    },
  ): Promise<void> {
    const { callId } = answer;
    const resolution = toResolutionRecord(answer.resolution);
    const key = `${heldPrefix(executionId)}${callId}`;
    // The question this answer is for: only another host's renaming of it may
    // change under the answer, never the question itself.
    let question: HeldRecord | undefined;
    for (let attempt = 0; ; attempt += 1) {
      const { raw, record } = await this.read(key);
      if (!record) {
        await this.resolvePath(executionId, callId, {
          decision: resolution,
          argsHash: answer.argsHash,
        });
        return;
      }
      if (record.private === true && answer.private !== true) {
        throw refused(callId, 'the call is held for an internal resolver');
      }
      if (question && !sameQuestion(question, record)) {
        throw refused(callId, 'the call was replaced while it was being answered');
      }
      if (answer.argsHash !== undefined && answer.argsHash !== record.argsHash) {
        throw refused(callId, 'the answer is for a call with different arguments');
      }
      const wrongKind = wrongAnswerKind(record, resolution);
      if (wrongKind) {
        throw refused(callId, wrongKind);
      }
      if (record.resolution) {
        if (sameResolution(record.resolution, resolution)) {
          return;
        }
        throw refused(callId, 'the call was already answered differently');
      }
      if (attempt > RESCOPE_ATTEMPTS) {
        throw refused(callId, 'the call kept changing while it was being answered; try again');
      }
      question = record;
      const next: HeldRecord = {
        ...record,
        resolution,
      };
      if (!this.storage.swap) {
        await this.storage.set(key, next);
        break;
      }
      // With compare-and-set, two answers racing from two processes cannot both land.
      if (await this.storage.swap(key, raw, next)) {
        break;
      }
    }
    this.settleWatch(watchKey(executionId, callId), 'answer');
    this.notify(executionId);
  }

  /** The answer names no held call: it is for a path of an open graph, or for nothing. */
  private async resolvePath(
    executionId: string,
    name: string,
    answer: Parameters<PathRecords['decide']>[2],
  ): Promise<void> {
    const result = await this.paths.decide(executionId, name, answer);
    if (!result) {
      throw refused(name, 'no call with this id is held');
    }
    if ('refused' in result) {
      throw refused(name, result.refused);
    }
    this.noteAnswered(executionId, result.callId);
    this.notify(executionId);
  }

  /** True when other processes may share this storage, and so may answer a call. */
  get shared(): boolean {
    return this.storage.swap !== undefined;
  }

  /**
   * Start listening for a change to the execution's held calls. Listening begins
   * when this returns, so an answer that lands while the caller is still reading
   * the records is not missed. `changed` resolves on the first change or when
   * `signal` aborts; call `stop` when done either way.
   */
  listen(
    executionId: string,
    signal: AbortSignal,
  ): {
    changed: Promise<void>;
    stop: () => void;
  } {
    const waiters = this.waiters.get(executionId) ?? new Set<() => void>();
    this.waiters.set(executionId, waiters);
    let wake: () => void = () => {};
    const changed = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const stop = (): void => {
      waiters.delete(wake);
      signal.removeEventListener('abort', wake);
    };
    waiters.add(wake);
    signal.addEventListener('abort', wake, {
      once: true,
    });
    if (signal.aborted) {
      wake();
    }
    return {
      changed,
      stop,
    };
  }

  /** Wake whoever in this process waits on the execution's held calls. */
  notify(executionId: string): void {
    for (const wake of [
      ...(this.waiters.get(executionId) ?? []),
    ]) {
      wake();
    }
  }
}

const stores = new WeakMap<object, HeldCalls>();

/** @internal The held calls of `harness`, over its storage and clock. */
export function heldCallsOf(harness: HoldHost): HeldCalls {
  const real = realHarnessOf(harness);
  const existing = stores.get(real);
  if (existing) {
    return existing;
  }
  const created = new HeldCalls(
    real.config.storage ?? createInMemoryStorage(),
    () => real.config.now?.() ?? Date.now(),
  );
  stores.set(real, created);
  return created;
}

/** @internal The execution a context's held calls are kept under: its root. */
export function heldScopeOf(ctx: Context): string {
  return rootIdOf(ctx);
}

/**
 * @internal
 * Wait until something about these held calls may have changed: an answer arrived,
 * or a hold's deadline passed. While it waits the step is only waiting, so the
 * turn may park (spec 23 § Parked turns).
 *
 * @throws NoeticError `cancelled` when the context is aborted, which is also how a
 *   parked turn leaves here.
 */
export async function waitOnHeldCalls(opts: {
  harness: HoldHost;
  ctx: Context;
  callIds: ReadonlyArray<string>;
  /** Ends the wait as well as the context's own abort does. */
  signal?: AbortSignal;
  /** False when the turn must stay live while it waits. Default true. */
  park?: boolean;
}): Promise<void> {
  const { ctx } = opts;
  const holds = heldCallsOf(opts.harness);
  const executionId = heldScopeOf(ctx);
  const impl = ctx instanceof ContextImpl ? ctx : undefined;
  const signals = [
    impl?.abortSignal,
    opts.signal,
  ].filter((given) => given !== undefined);
  const signal =
    signals.length === 0
      ? new AbortController().signal
      : signals.length === 1 && signals[0]
        ? signals[0]
        : AbortSignal.any(signals);
  // Listen before reading: an answer that lands in between must still wake this.
  const listening = holds.listen(executionId, signal);
  let stopWaiting: (() => void) | undefined;
  let stopActiveWaiter: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let earliest = Number.POSITIVE_INFINITY;
    for (const callId of opts.callIds) {
      const record = await holds.load(executionId, callId);
      if (!record || record.resolution) {
        return;
      }
      if (record.dueAt !== undefined && record.onDue !== 'keep') {
        earliest = Math.min(earliest, record.dueAt);
      }
    }
    const untilDue = earliest - holds.now();
    if (untilDue <= 0) {
      return;
    }
    stopWaiting =
      opts.park === false
        ? undefined
        : impl?.ledger?.parking.wait(impl.currentDispatch()?.path, earliest);
    stopActiveWaiter = holds.enterActiveWaiter(ctx.threadId);
    // Another process answering cannot wake this one, so shared storage is read again
    // every so often. A deadline wakes it too.
    const wakeIn = Math.min(untilDue, holds.shared ? HELD_POLL_MS : Number.POSITIVE_INFINITY);
    await Promise.race([
      listening.changed,
      new Promise<void>((resolve) => {
        if (Number.isFinite(wakeIn)) {
          // The caller waits again when this ends before the deadline.
          timer = setTimeout(resolve, Math.min(Math.max(0, wakeIn), MAX_TIMER_MS));
        }
      }),
    ]);
  } finally {
    clearTimeout(timer);
    stopActiveWaiter?.();
    stopWaiting?.();
    listening.stop();
  }
  if (signal.aborted) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: ctx.abortReason ?? 'context aborted',
    });
  }
}

/**
 * @internal
 * False once the context's execution writes under a lease it no longer holds: a
 * harness that was replaced must not open, close or disarm the new holder's calls
 * (spec 23 § One writer per turn). An answer (`resolve`) is not a turn's write and
 * is not fenced; it is a compare-and-set any harness may make.
 */
export function mayWriteHolds(ctx: Context): boolean {
  let node: Context = ctx;
  while (node.parent) {
    node = node.parent;
  }
  for (const candidate of [
    ctx,
    node,
  ]) {
    if (candidate instanceof ContextImpl && candidate.ledger) {
      return candidate.ledger.isHeld;
    }
  }
  return true;
}

/** @internal How a call held by `holdAndWait` ended. */
export interface HeldAnswer {
  /** The answer, or undefined when the hold's deadline passed with none. */
  resolution: HeldRecord['resolution'];
}

/**
 * @internal
 * Hold a call from a caller with no model round to come back to (a step), and wait
 * for its answer. While it waits the step is only waiting, so the turn may park; a
 * resumed step calls this again and finds the same record, and its answer.
 *
 * @throws NoeticError `cancelled` when the context is aborted while it waits.
 */
export async function holdAndWait(opts: {
  harness: HoldHost;
  ctx: Context;
  record: HeldRecord;
  /** False when something outside the run waits on the answer: the turn stays live. Default true. */
  park?: boolean;
  /**
   * Keep an answered record instead of dropping it, until the caller closes it:
   * for an asker that may be asked the same question again after its answer
   * was taken but before it reached whoever asked.
   */
  keepAnswer?: boolean;
  opened?(): Promise<void>;
  announce?: boolean;
}): Promise<HeldAnswer> {
  const holds = heldCallsOf(opts.harness);
  const executionId = heldScopeOf(opts.ctx);
  const { callId } = opts.record;
  const opened = mayWriteHolds(opts.ctx)
    ? await holds.open(executionId, {
        ...opts.record,
        ...placeIn(opts.ctx),
      })
    : opts.record;
  await opts.opened?.();
  if (opts.announce !== false && opened.resolution === undefined) {
    announcerOf(opts.harness, opts.ctx)(toHeldCall(opened));
  }
  for (;;) {
    const current = await holds.load(executionId, callId);
    const settled = current?.resolution !== undefined;
    if (current && settled && opts.keepAnswer) {
      if (mayWriteHolds(opts.ctx)) {
        await holds.take(executionId, current);
      }
      return {
        resolution: current.resolution,
      };
    }
    if (!current || settled || isOverdue(current, holds.now())) {
      if (mayWriteHolds(opts.ctx)) {
        await holds.close(executionId, callId);
      }
      return {
        resolution: current?.resolution,
      };
    }
    await waitOnHeldCalls({
      harness: opts.harness,
      ctx: opts.ctx,
      callIds: [
        callId,
      ],
      park: opts.park,
    });
  }
}

/**
 * @internal
 * Says on the stream that a call is held: `{name}:tool_call_held`, with the fields
 * `harness.pending()` returns, and puts it to the harness's `onHeld` handler.
 */
export function announcerOf(harness: HoldHost, ctx: Context): (held: HeldCall) => void {
  return (held) => {
    emitFrameworkEvent({
      broadcaster: getBroadcaster(ctx),
      agentName: harness.config.name,
      eventType: 'tool_call_held',
      data: {
        ...held,
      },
    });
    noticeHeld({
      harness,
      ctx,
      held,
    });
  };
}

/** Emits `{name}:tool_call_settled` on the context's stream. */
function settledAnnouncerOf(harness: HoldHost, ctx: Context): (settled: HeldCallSettled) => void {
  return (settled) => {
    emitFrameworkEvent({
      broadcaster: getBroadcaster(ctx),
      agentName: harness.config.name,
      eventType: 'tool_call_settled',
      data: {
        ...settled,
      },
    });
  };
}

/**
 * @internal
 * A call was announced held in this process (spec 08 § Held tool calls): watch it, so
 * `tool_call_settled` follows when it stops being held, and put it to the harness's
 * `onHeld` handler, once per question. Never waits on the handler.
 *
 * @param emit - How the settling is said, when not on `ctx`'s stream as is.
 */
export function noticeHeld(opts: {
  harness: HoldHost;
  ctx: Context;
  held: HeldCall;
  emit?: (settled: HeldCallSettled) => void;
}): void {
  const { harness, ctx, held } = opts;
  const executionId = heldScopeOf(ctx);
  const signal = heldCallsOf(harness).watch(
    executionId,
    held,
    opts.emit ?? settledAnnouncerOf(harness, ctx),
  );
  const handler = harness.config.onHeld;
  if (!signal || !handler) {
    return;
  }
  void askHandler({
    harness,
    handler,
    held,
    signal,
    executionId,
    threadId: harness.heldThreadOf?.(ctx),
  });
}

/** The waits before each further try at recording an answer that failed to record. */
const ANSWER_RETRY_MS = [
  250,
  1000,
];

interface AskOptions {
  harness: HoldHost;
  handler: HeldCallHandler;
  held: HeldCall;
  signal: AbortSignal;
  executionId: string;
  threadId: string | undefined;
}

/**
 * Put a held call to the host's handler and take its answer as a decision. A failure
 * leaves the call held and goes to `onHeldFailed`, whose `retry()` runs the failed
 * stage again.
 */
async function askHandler(opts: AskOptions): Promise<void> {
  let answer: HeldResolution | undefined;
  try {
    answer = await opts.handler(opts.held, contextOf(opts));
  } catch (e) {
    reportFailure(opts, {
      stage: 'handler',
      error: e,
      retry: () => void askHandler(opts),
    });
    return;
  }
  // Settled some other way first: there is nothing left to answer.
  if (answer === undefined || opts.signal.aborted) {
    return;
  }
  await recordAnswer(opts, answer);
}

/** Record `answer`, trying again after a failure that may pass; one that does not pass is reported. */
async function recordAnswer(opts: AskOptions, answer: HeldResolution): Promise<void> {
  const { harness, held, signal, executionId, threadId } = opts;
  const request: HeldAnswerRequest = {
    executionId,
    ...(threadId === undefined
      ? {}
      : {
          threadId,
        }),
    callId: held.callId,
    argsHash: held.argsHash,
    resolution: answer,
  };
  for (let tries = 0; ; tries++) {
    try {
      if (harness.answerHeld) {
        await harness.answerHeld(request);
      } else {
        await heldCallsOf(harness).resolve(executionId, request);
      }
      return;
    } catch (e) {
      if (signal.aborted) {
        return;
      }
      const wait = ANSWER_RETRY_MS[tries];
      if (wait === undefined) {
        reportFailure(opts, {
          stage: 'answer',
          error: e,
          retry: () => void recordAnswer(opts, answer),
        });
        return;
      }
      await sleep(wait, signal);
    }
  }
}

function reportFailure(opts: AskOptions, failure: HeldCallFailure): void {
  const { harness, held, signal } = opts;
  const { stage, error } = failure;
  if (signal.aborted) {
    return;
  }
  const onFailed = harness.config.onHeldFailed;
  if (!onFailed) {
    console.warn(
      `[noetic] ${harness.config.name}: ${stage === 'handler' ? 'the onHeld handler failed' : 'the onHeld answer was not recorded'} for '${held.name}' (${held.callId}); the call stays held: ${messageOf(error)}`,
    );
    return;
  }
  try {
    onFailed(held, failure, contextOf(opts));
  } catch (e) {
    console.warn(
      `[noetic] ${harness.config.name}: onHeldFailed threw for '${held.name}' (${held.callId}): ${messageOf(e)}`,
    );
  }
}

function contextOf(opts: AskOptions): HeldCallContext {
  return {
    signal: opts.signal,
    executionId: opts.executionId,
    ...(opts.threadId === undefined
      ? {}
      : {
          threadId: opts.threadId,
        }),
  };
}

/** Wait `ms`, or less when `signal` aborts first. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, {
      once: true,
    });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** What settled a hold: an answer, or its deadline when nobody gave one. */
export function settledBy(
  record: Pick<HeldRecord, 'dueAt' | 'resolution'>,
): 'decision' | 'deadline' {
  return record.resolution === undefined && record.dueAt !== undefined ? 'deadline' : 'decision';
}

/** True once a hold with a `deny` deadline has run out. */
export function isOverdue(record: Pick<HeldRecord, 'dueAt' | 'onDue'>, now: number): boolean {
  return record.dueAt !== undefined && record.onDue !== 'keep' && record.dueAt <= now;
}

//#endregion
