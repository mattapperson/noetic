/**
 * Observed connections (spec 35 § Observed connections). A trigger on a
 * connection that has no event for it is served by an **observation**: one per
 * connection, shared by every trigger on it. An observation reads the
 * connection's records by a plan, compares them with the snapshot it keeps,
 * and hands each difference to the triggers listening, as an event on an
 * ordinary `EventStream`. From there the trigger pipeline is the one native
 * events take: inbox, receipts, filter, retries, replay.
 *
 * What makes it safe to stop anywhere:
 *
 * - The snapshot moves only after every trigger has stored the events read
 *   against it. A run that dies first reads the same page again and produces
 *   the same event ids, which the triggers' receipts drop.
 * - A run is bounded by a budget. One that runs out keeps its place (the page
 *   it was on, the records seen so far) in storage, and the next run, in this
 *   process or another, goes on from there.
 * - No timer is needed. `runDue()` does what is due and says when to come
 *   back; the `'timer'` schedule is that same step on a timer.
 */

import type {
  Connection,
  ConnectionTrigger,
  EventStream,
  ObservationCollection,
  ObservationPlan,
  ObservationPlanner,
  ObservationRun,
  ObservationStatus,
  ObservedChange,
  ObservedRecord,
  RunDueObservationsOptions,
  RunDueObservationsResult,
  StorageAdapter,
} from '@noetic-tools/types';
import {
  DEFAULT_OBSERVATION_INTERVAL_MS,
  DEFAULT_OBSERVATION_MAX_PAGES,
  hashString,
  ObservationPlanSchema,
} from '@noetic-tools/types';
import { z } from 'zod';
import type { Listener } from './in-memory-connection';
import { createListenerStream } from './in-memory-connection';
import type { PlanOrigin } from './observation-plan';
import {
  checkPlan,
  collectionFingerprint,
  eventTypeFor,
  hasReadableOperation,
  manifestFingerprint,
  operationsOf,
  parsePlan,
  readOperations,
  recordsOf,
  refusalOf,
  stableStringify,
  unmatchedBy,
  valueAt,
} from './observation-plan';
import type { ConnectionRuntime } from './registry';
import { handToStore } from './sources';

//#region Types

/** One trigger's interest in one observed connection. */
export interface ObservedBinding {
  readonly key: string;
  readonly trigger: ConnectionTrigger;
  readonly connection: string;
  /** The trigger's `event`, a name or a pattern over observed changes. */
  readonly event: string;
  /** Where the trigger keeps what it holds for this connection. */
  readonly base: string;
}

/** What an `Observer` needs. */
export interface ObserverOptions {
  readonly runtime: ConnectionRuntime;
  readonly storage: StorageAdapter;
  readonly planner?: ObservationPlanner;
  readonly schedule: 'timer' | 'manual';
  /** The interval for triggers and plans that name none. */
  readonly intervalMs?: number;
  readonly now: () => number;
  /** A run failed. */
  readonly report: (connection: string, error: unknown) => void;
  /** A plan, a checkpoint or a due time moved. */
  readonly onChange: () => void;
}

/** A connection's observation, as its triggers' status shows it. */
export interface ObservationView {
  readonly status: ObservationStatus;
  /** Why nothing can be read, when nothing can. */
  readonly reason?: string;
  /** The plan in use, when there is one. */
  readonly plan?: ObservationPlan;
}

type PlanRecord = z.infer<typeof PlanRecordSchema>;
type Checkpoint = z.infer<typeof CheckpointSchema>;
type Snapshot = z.infer<typeof SnapshotSchema>;
type Owed = z.infer<typeof OwedSchema>;
type OwedEvent = Owed['event'];
type Progress = NonNullable<Checkpoint['progress']>;
type Listing = NonNullable<Progress['current']>;

interface State {
  record?: PlanRecord;
  checkpoint: Checkpoint;
  /** Why nothing can run until the triggers or the connection change. */
  blocked?: string;
  /** When the last run failed. */
  failedAt?: number;
}

interface Budget {
  readonly deadline: number;
  readonly maxCalls: number;
  readonly signal: AbortSignal;
  used: number;
}

/** A plan to run, or why there is none. */
type Planned =
  | {
      readonly plan: ObservationPlan;
      readonly origin: PlanOrigin;
    }
  | {
      readonly reason: string;
    };

/** What one run of one observation works with. */
interface Round {
  readonly connection: string;
  readonly origin: PlanOrigin;
  readonly bindings: ReadonlyArray<ObservedBinding>;
  readonly state: State;
  readonly progress: Progress;
  readonly budget: Budget;
  /** Changes handed to triggers in this run. */
  events: number;
  /** Triggers that could not store a change in this run, by binding key. */
  readonly down: Set<string>;
  /** Why a collection could not be read to its end in this round, when one could not. */
  failure?: string;
}

/** One collection being read in a round. */
interface Reading {
  readonly collection: ObservationCollection;
  readonly listing: Listing;
  readonly snapshotKey: string;
  /** What the last reading left: record id → `known()` text. Absent on a collection's first reading. */
  readonly known: Readonly<Record<string, string>> | undefined;
  /** Which snapshot of the collection this is: part of every event id. */
  readonly era: number;
  /**
   * The triggers that hear every record here as new (`baseline: 'emit'`): binding
   * key → where the trigger notes that it has heard the collection once.
   */
  readonly asNew: ReadonlyMap<string, string>;
}

/** One entry of a snapshot: a record's id, and its `known()` text. */
type Entry = [
  string,
  string,
];

/** A record as a round found it, and what that is beside the last reading. */
interface Found {
  readonly change: ObservedChange | undefined;
  readonly seen: Seen;
}

/** What a record was at the last reading: how often it has changed, and what it looked like. */
interface Known {
  readonly rev: number;
  /** Empty for a record that is gone. */
  readonly digest: string;
}

/** What reading one page did. */
interface PageRead {
  /** Where the listing went; `'cut'` when the budget ran out part way through the page. */
  readonly moved: 'next' | 'end' | 'stuck' | 'cut';
}

/** One record as a round saw it. */
interface Seen {
  readonly id: string;
  /** Empty for a record that is gone. */
  readonly digest: string;
  /** How often the record has changed, this change included. */
  readonly rev: number;
  /** Absent for a record that is gone. */
  readonly record?: unknown;
}

/** A listing answered, but not with what the plan says it holds. */
class PlanMisfit extends Error {}

//#endregion

//#region Constants

const ROOT = 'noetic/connections/observations/';

const DEFAULT_BUDGET_MS = 2e4;
const DEFAULT_MAX_CALLS = 100;
/** How long a run waits for a trigger that is about to listen. */
const LISTEN_WAIT_MS = 2e3;
/** The least time between two passes of the timer. */
const TIMER_GAP_MS = 5;
/** How many times a planner is asked for one plan. */
const PLAN_ATTEMPTS = 2;
/** How many rounds a trigger is handed a change it cannot store before the change is given up on. */
const OWED_ATTEMPTS = 5;
/** The most records remembered of a collection whose listing is not all there is. */
const MAX_REMEMBERED = 1e4;

const PlanRecordSchema = z.object({
  plan: ObservationPlanSchema.optional(),
  origin: z.enum([
    'generated',
    'supplied',
  ]),
  /** The manifest it was written against (`manifestFingerprint`). */
  manifest: z.string(),
  /** What the triggers asked for when it was written. */
  hints: z.string().optional(),
  state: z.enum([
    'ready',
    'stale',
    'failed',
  ]),
  problems: z.array(z.string()).optional(),
});

const ListingSchema = z.object({
  collection: z.string(),
  fingerprint: z.string(),
  cursor: z.string().optional(),
  number: z.number().optional(),
  pages: z.number(),
  records: z.record(z.string(), z.string()),
});

const CheckpointSchema = z.object({
  /** Counts the snapshots begun. One that starts over takes the next number as its era. */
  seq: z.number(),
  /** A round has ended. */
  baselined: z.boolean(),
  lastRunAt: z.number().optional(),
  /** Why the last round could not read everything, when it could not. */
  lastError: z.string().optional(),
  /**
   * The era of each collection that has no snapshot yet, by name. Kept until
   * the snapshot is, so a first reading made again reports under the same ids.
   */
  eras: z.record(z.string(), z.number()).optional(),
  /** A round in hand. */
  progress: z
    .object({
      startedAt: z.number(),
      /** The plan the round reads by (`planHash`). A round under another plan is started over. */
      plan: z.string(),
      /** The collections read, or tried and failed, in this round. */
      done: z.array(z.string()),
      current: ListingSchema.optional(),
    })
    .optional(),
});

const OwedSchema = z.object({
  event: z.object({
    id: z.string(),
    type: z.string(),
    time: z.string(),
    payload: z.unknown().default(undefined),
    cursor: z.null(),
  }),
  tries: z.number(),
  /** When it came to be owed, among the others: what is owed is handed over in this order. */
  order: z.number().default(0),
});

const SnapshotSchema = z.object({
  fingerprint: z.string(),
  era: z.number(),
  /** Record id → `<rev>:<digest>` (`known()`); a record that is gone keeps its rev with no digest. */
  records: z.record(z.string(), z.string()),
});

//#endregion

//#region Helpers

function keyOf(connection: string): string {
  return `${ROOT}${encodeURIComponent(connection)}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unique(values: ReadonlyArray<string>): string[] {
  return [
    ...new Set(values),
  ].sort();
}

/** What the triggers on a connection ask of a plan. */
function hintsOf(bindings: ReadonlyArray<ObservedBinding>): {
  readonly events: string[];
  readonly instructions: string[];
  readonly hash: string;
} {
  const events = unique(bindings.map((binding) => binding.event));
  const instructions = unique(
    bindings
      .map((binding) => binding.trigger.observation?.instructions)
      .filter((text) => text !== undefined),
  );
  return {
    events,
    instructions,
    hash: hashString(
      stableStringify([
        events,
        instructions,
      ]),
    ),
  };
}

function planHash(plan: ObservationPlan): string {
  return hashString(stableStringify(plan));
}

/** Reads a snapshot entry. */
function known(
  records: Readonly<Record<string, string>> | undefined,
  id: string,
): Known | undefined {
  const text = records && Object.hasOwn(records, id) ? records[id] : undefined;
  if (text === undefined) {
    return undefined;
  }
  const at = text.indexOf(':');
  return {
    rev: Number(text.slice(0, at)),
    digest: text.slice(at + 1),
  };
}

/**
 * What a record is now, beside what it was: the change, if any, and its
 * revision. The revision counts the record's changes, so the same change found
 * again has the id it had, and a record that goes back to an earlier state
 * does not.
 */
function seenAs(
  before: Readonly<Record<string, string>> | undefined,
  item: {
    readonly id: string;
    readonly digest: string;
    readonly record: unknown;
  },
): Found {
  const was = known(before, item.id);
  const same = was?.digest === item.digest;
  const rev = same ? was.rev : (was?.rev ?? 0) + 1;
  const changed = was === undefined || was.digest === '' ? 'created' : 'updated';
  return {
    change: before === undefined || same ? undefined : changed,
    seen: {
      ...item,
      rev,
    },
  };
}

/**
 * The snapshot a reading leaves. Every record listed takes its new revision.
 * One that was known and not listed stays as it was, or, when the listing
 * showed all there is (`gone`), is kept as gone, so that it is new if it
 * comes back. Past `MAX_REMEMBERED` of each, records that are gone, and records a listing
 * that is not all there is has not shown lately, are let go.
 */
function snapshotAfter(reading: Reading, gone: boolean): Record<string, string> {
  const { listing, collection } = reading;
  const listed = Object.entries(listing.records).map(([id, digest]): Entry => {
    const was = known(reading.known, id);
    const rev = was?.digest === digest ? was.rev : (was?.rev ?? 0) + 1;
    return [
      id,
      `${rev}:${digest}`,
    ];
  });
  const rest: Entry[] = [];
  const droppable: Entry[] = [];
  const tombstones: Entry[] = [];
  for (const id of Object.keys(reading.known ?? {})) {
    const was = known(reading.known, id);
    if (!was || Object.hasOwn(listing.records, id)) {
      continue;
    }
    const kept: Entry = [
      id,
      `${was.rev}:${was.digest}`,
    ];
    if (was.digest === '') {
      tombstones.push(kept);
      continue;
    }
    if (gone) {
      tombstones.push([
        id,
        `${was.rev + 1}:`,
      ]);
      continue;
    }
    (collection.complete === true ? rest : droppable).push(kept);
  }
  const room = Math.max(0, MAX_REMEMBERED - listed.length - rest.length);
  return Object.fromEntries([
    ...tombstones.slice(Math.max(0, tombstones.length - MAX_REMEMBERED)),
    ...droppable.slice(Math.max(0, droppable.length - room)),
    ...rest,
    ...listed,
  ]);
}

function exhausted(budget: Budget): boolean {
  return budget.signal.aborted || budget.used >= budget.maxCalls || Date.now() >= budget.deadline;
}

/** The arguments of a listing's next call. */
function listArguments(
  collection: ObservationCollection,
  listing: Listing,
): Record<string, unknown> {
  const { pagination } = collection;
  const args: Record<string, unknown> = {
    ...collection.list.arguments,
  };
  if (pagination?.kind === 'cursor' && listing.cursor !== undefined) {
    args[pagination.argument] = listing.cursor;
  }
  if (pagination?.kind === 'page') {
    args[pagination.argument] = listing.number ?? pagination.start ?? 1;
  }
  return args;
}

/**
 * Moves a listing to its next page: `'next'` when there is one, `'end'` when
 * the page just read was the last, and `'stuck'` when a page that should have
 * been new held nothing new, which is a listing going round in circles.
 */
function advance(
  collection: ObservationCollection,
  listing: Listing,
  page: {
    readonly output: unknown;
    readonly count: number;
    readonly fresh: number;
  },
): 'next' | 'end' | 'stuck' {
  const { pagination } = collection;
  if (!pagination) {
    return 'end';
  }
  if (pagination.kind === 'cursor') {
    const next = valueAt(page.output, pagination.next);
    if ((typeof next !== 'string' && typeof next !== 'number') || next === '') {
      return 'end';
    }
    // A page with nothing on it and a cursor is a page whose records are hidden,
    // not the end: only the same cursor again, or a page of nothing new, is a
    // circle. A listing that never ends is stopped by `maxPages`.
    if (String(next) === listing.cursor || (page.count > 0 && page.fresh === 0)) {
      return 'stuck';
    }
    listing.cursor = String(next);
    return 'next';
  }
  if (page.count === 0) {
    return 'end';
  }
  if (page.fresh === 0) {
    return 'stuck';
  }
  listing.number = (listing.number ?? pagination.start ?? 1) + 1;
  return 'next';
}

function sleep(ms: number | undefined, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    // Node caps a timer at 2^31 - 1 ms; a longer wait is cut there and asked again.
    const timer = ms === undefined ? undefined : setTimeout(done, Math.min(Math.max(0, ms), 2e9));
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      timer.unref();
    }
    signal.addEventListener('abort', done, {
      once: true,
    });
  });
}

//#endregion

//#region Observer

/** Runs a harness's observations: one per connection that a trigger has to read. */
export class Observer {
  //#region Public API

  private readonly controller = new AbortController();
  /** Connection → the triggers observing it. */
  private bindings = new Map<string, ObservedBinding[]>();
  /** Binding key → its live listeners. */
  private readonly listeners = new Map<string, Set<Listener>>();
  /** The last number `nextOrder()` gave out. */
  private order = 0;
  private readonly states = new Map<string, Promise<State>>();
  /** What `states` resolved to, for callers that cannot wait. */
  private readonly loaded = new Map<string, State>();
  /** Runs happen one at a time. */
  private running: Promise<unknown> = Promise.resolve();
  /** Wakes the timer when something it waits on moved. */
  private wake = new AbortController();
  private timer: Promise<void> | undefined;

  constructor(private readonly options: ObserverOptions) {}

  /** Starts the timer, for the `'timer'` schedule. */
  start(): void {
    if (this.options.schedule !== 'timer' || this.timer) {
      return;
    }
    this.timer = this.timerLoop();
  }

  async close(): Promise<void> {
    this.controller.abort();
    this.wake.abort();
    for (const set of this.listeners.values()) {
      for (const listener of [
        ...set,
      ]) {
        listener.end();
      }
    }
    await this.timer;
    await this.running.catch(() => undefined);
  }

  /** Whether the host, not a timer, runs what is due. */
  get manual(): boolean {
    return this.options.schedule === 'manual';
  }

  /** Says which triggers observe which connections now, and reads what is kept for each. */
  async setBindings(bindings: ReadonlyArray<ObservedBinding>): Promise<void> {
    const next = new Map<string, ObservedBinding[]>();
    for (const binding of bindings) {
      next.set(binding.connection, [
        ...(next.get(binding.connection) ?? []),
        binding,
      ]);
    }
    for (const connection of new Set([
      ...next.keys(),
      ...this.bindings.keys(),
    ])) {
      const before = hintsOf(this.bindings.get(connection) ?? []).hash;
      const keys = (list: ObservedBinding[] | undefined): string =>
        unique((list ?? []).map((binding) => binding.key)).join('\n');
      if (
        before !== hintsOf(next.get(connection) ?? []).hash ||
        keys(this.bindings.get(connection)) !== keys(next.get(connection))
      ) {
        this.unblock(connection);
      }
    }
    this.bindings = next;
    this.kick();
    await Promise.all(
      [
        ...next.keys(),
      ].map((connection) => this.state(connection)),
    );
  }

  /** Resolves once no run is in hand. */
  async settle(): Promise<void> {
    await this.running.catch(() => undefined);
  }

  /** A connection's state or manifest moved: what could not run may run now, and a plan may be stale. */
  async connectionChanged(): Promise<void> {
    for (const connection of this.bindings.keys()) {
      this.unblock(connection);
      await this.markStale(connection);
    }
    this.kick();
  }

  /**
   * Drops a connection's snapshot and checkpoint, so the next trigger on it
   * starts from a baseline. The plan is kept, and so is the count of snapshots
   * begun: the next one is a new era, and no event id is used twice.
   */
  async forget(connection: string): Promise<void> {
    await this.settle();
    const { storage } = this.options;
    // Never observed: there is nothing to drop.
    if ((await storage.get(`${keyOf(connection)}/checkpoint`)) === null) {
      return;
    }
    const { seq } = (await this.state(connection)).checkpoint;
    this.states.delete(connection);
    this.loaded.delete(connection);
    // The snapshots go first: a checkpoint that says "nothing read yet" beside an
    // old snapshot would have the next trigger hear the difference as changes.
    for (const key of await storage.list(`${keyOf(connection)}/snapshot/`)) {
      await storage.delete(key);
    }
    await storage.set<Checkpoint>(`${keyOf(connection)}/checkpoint`, {
      seq,
      baselined: false,
    });
  }

  /** The stream a trigger reads an observed connection's changes from. */
  listen(
    binding: ObservedBinding,
    request: {
      readonly signal: AbortSignal;
    },
  ): EventStream {
    const set = this.listeners.get(binding.key) ?? new Set<Listener>();
    this.listeners.set(binding.key, set);
    const { stream, listener } = createListenerStream(
      set,
      {
        event: binding.event,
        signal: request.signal,
        stores: true,
      },
      {
        cursor: null,
      },
    );
    set.add(listener);
    return stream;
  }

  /** Epoch ms of the earliest reading that is due, or undefined when there is none to make. */
  async nextDue(): Promise<number | undefined> {
    let earliest: number | undefined;
    for (const connection of this.bindings.keys()) {
      const due = this.dueAt(connection, await this.state(connection));
      if (due !== undefined) {
        earliest = earliest === undefined ? due : Math.min(earliest, due);
      }
    }
    return earliest;
  }

  /** A connection's observation as it stands, or undefined before it has been looked at. */
  view(connection: string): ObservationView | undefined {
    const state = this.loaded.get(connection);
    if (!state) {
      return undefined;
    }
    const { record, checkpoint } = state;
    const nextDueAt = this.dueAt(connection, state);
    return {
      status: {
        plan: record?.state ?? 'missing',
        ...(record
          ? {
              origin: record.origin,
            }
          : {}),
        baselined: checkpoint.baselined,
        ...(checkpoint.lastRunAt === undefined
          ? {}
          : {
              lastRunAt: checkpoint.lastRunAt,
            }),
        ...(nextDueAt === undefined
          ? {}
          : {
              nextDueAt,
            }),
        ...(record?.problems?.length
          ? {
              problems: record.problems,
            }
          : {}),
        ...(checkpoint.lastError === undefined
          ? {}
          : {
              lastError: checkpoint.lastError,
            }),
      },
      ...(state.blocked === undefined
        ? {}
        : {
            reason: state.blocked,
          }),
      ...(record?.plan && record.state !== 'failed'
        ? {
            plan: record.plan,
          }
        : {}),
    };
  }

  /**
   * Does what is due, within a budget: writes a plan where one is missing,
   * reads what is due to be read, and hands the changes to the triggers. One
   * run at a time; a second call waits for the first.
   */
  runDue(options: RunDueObservationsOptions = {}): Promise<RunDueObservationsResult> {
    const run = this.running.catch(() => undefined).then(() => this.runDueNow(options));
    this.running = run.catch(() => undefined);
    return run;
  }

  //#endregion

  //#region Scheduling

  private kick(): void {
    this.wake.abort();
    this.wake = new AbortController();
  }

  private unblock(connection: string): void {
    const state = this.loaded.get(connection);
    if (state) {
      state.blocked = undefined;
      state.failedAt = undefined;
    }
  }

  private async timerLoop(): Promise<void> {
    const { signal } = this.controller;
    while (!signal.aborted) {
      // Taken before the due time is read, so a change while reading it is not slept through.
      const woken = this.wake.signal;
      let wait: number | undefined;
      try {
        const due = await this.nextDue();
        wait = due === undefined ? undefined : Math.max(0, due - this.options.now());
        if (wait === 0) {
          await this.runDue();
          // A run that left what it found due is not asked again at once.
          wait = TIMER_GAP_MS;
        }
      } catch (e) {
        this.options.report('*', e);
        wait = 1e3;
      }
      await (woken.aborted ? sleep(TIMER_GAP_MS, signal) : sleep(wait, woken));
    }
  }

  private interval(connection: string, state: State): number {
    const asked = (this.bindings.get(connection) ?? [])
      .map((binding) => binding.trigger.observation?.intervalMs)
      .filter((ms) => ms !== undefined);
    if (asked.length > 0) {
      return Math.min(...asked);
    }
    return (
      state.record?.plan?.intervalMs ?? this.options.intervalMs ?? DEFAULT_OBSERVATION_INTERVAL_MS
    );
  }

  private isDue(connection: string, state: State): boolean {
    const due = this.dueAt(connection, state);
    return due !== undefined && due <= this.options.now();
  }

  private dueAt(connection: string, state: State): number | undefined {
    if (
      !this.bindings.get(connection)?.length ||
      !this.options.runtime.current(connection) ||
      state.blocked !== undefined
    ) {
      return undefined;
    }
    if (state.failedAt !== undefined) {
      return state.failedAt + this.interval(connection, state);
    }
    const { lastRunAt, progress } = state.checkpoint;
    if (progress || lastRunAt === undefined) {
      return this.options.now();
    }
    return lastRunAt + this.interval(connection, state);
  }

  //#endregion

  //#region State

  private state(connection: string): Promise<State> {
    const known = this.states.get(connection);
    if (known) {
      return known;
    }
    const loading = this.load(connection);
    this.states.set(connection, loading);
    // A read that failed is made again by whoever asks next.
    loading.catch(() => {
      if (this.states.get(connection) === loading) {
        this.states.delete(connection);
      }
    });
    return loading;
  }

  private async load(connection: string): Promise<State> {
    const state: State = {
      checkpoint: {
        seq: 0,
        baselined: false,
      },
    };
    await this.refresh(connection, state);
    this.loaded.set(connection, state);
    return state;
  }

  /**
   * Reads the plan and the checkpoint again. Each run starts with it: another
   * process on the same storage may have read since this one last looked.
   */
  private async refresh(connection: string, state: State): Promise<void> {
    const { storage } = this.options;
    const record = PlanRecordSchema.safeParse(await storage.get(`${keyOf(connection)}/plan`));
    const checkpoint = CheckpointSchema.safeParse(
      await storage.get(`${keyOf(connection)}/checkpoint`),
    );
    state.record = record.success ? record.data : undefined;
    state.checkpoint = checkpoint.success
      ? checkpoint.data
      : {
          seq: 0,
          baselined: false,
        };
  }

  private async saveRecord(connection: string, state: State, record: PlanRecord): Promise<void> {
    if (stableStringify(state.record ?? null) === stableStringify(record)) {
      return;
    }
    state.record = record;
    await this.options.storage.set<PlanRecord>(`${keyOf(connection)}/plan`, record);
  }

  private saveCheckpoint(connection: string, state: State): Promise<void> {
    return this.options.storage.set<Checkpoint>(
      `${keyOf(connection)}/checkpoint`,
      state.checkpoint,
    );
  }

  /** A generated plan written against another manifest is stale from the moment the manifest moves. */
  private async markStale(connection: string): Promise<void> {
    const live = this.options.runtime.current(connection);
    const state = await this.state(connection);
    const { record } = state;
    if (!live || record?.origin !== 'generated' || record.state !== 'ready') {
      return;
    }
    if (record.manifest === this.fingerprint(connection, live, record.plan)) {
      return;
    }
    await this.saveRecord(connection, state, {
      ...record,
      state: 'stale',
    });
    this.options.onChange();
  }

  /**
   * What a plan record depends on in the connection as it is now: the
   * operations its plan names, or every readable one when it has no plan. An
   * operation the plan does not use can change without the plan going stale.
   */
  private fingerprint(
    connection: string,
    live: Connection,
    plan: ObservationPlan | undefined,
  ): string {
    return manifestFingerprint(live.manifest, {
      policy: this.options.runtime.config(connection)?.policy,
      only: plan && operationsOf(plan),
    });
  }

  //#endregion

  //#region Running

  private async runDueNow(options: RunDueObservationsOptions): Promise<RunDueObservationsResult> {
    const budget: Budget = {
      deadline: Date.now() + (options.budgetMs ?? DEFAULT_BUDGET_MS),
      maxCalls: options.maxCalls ?? DEFAULT_MAX_CALLS,
      signal: options.signal
        ? AbortSignal.any([
            options.signal,
            this.controller.signal,
          ])
        : this.controller.signal,
      used: 0,
    };
    const ran: ObservationRun[] = [];
    let more = false;
    for (const connection of [
      ...this.bindings.keys(),
    ].sort()) {
      const state = await this.state(connection);
      if (!this.isDue(connection, state)) {
        continue;
      }
      if (exhausted(budget)) {
        more = true;
        continue;
      }
      // Another process on the same storage may have made this reading already.
      await this.refresh(connection, state);
      if (!this.isDue(connection, state)) {
        continue;
      }
      const run = await this.runOne(connection, budget);
      ran.push(run);
      more ||= run.outcome === 'partial';
    }
    if (ran.length > 0) {
      this.options.onChange();
    }
    const nextDueAt = await this.nextDue();
    return {
      ran,
      more,
      ...(nextDueAt === undefined
        ? {}
        : {
            nextDueAt,
          }),
    };
  }

  private async runOne(connection: string, budget: Budget): Promise<ObservationRun> {
    const state = await this.state(connection);
    const before = budget.used;
    let round: Round | undefined;
    const result = (outcome: ObservationRun['outcome'], reason?: string): ObservationRun => ({
      connection,
      outcome,
      events: round?.events ?? 0,
      calls: budget.used - before,
      ...(reason === undefined
        ? {}
        : {
            reason,
          }),
    });
    let feedback: string[] | undefined;
    for (;;) {
      round = undefined;
      try {
        const live = this.options.runtime.current(connection);
        if (!live) {
          throw new Error(`connection '${connection}' is not ready`);
        }
        const planned = await this.plan(connection, state, {
          live,
          feedback,
          signal: budget.signal,
        });
        if ('reason' in planned) {
          state.blocked = planned.reason;
          return result('unobservable', planned.reason);
        }
        const bindings = this.bindings.get(connection) ?? [];
        const unheard = bindings.map((binding) => unmatchedBy(binding.event, planned.plan));
        if (unheard.every((reason) => reason !== undefined)) {
          // Nobody would hear a change of what the plan reads: it is not read.
          state.blocked = `connection '${connection}' is not read: ${unheard[0] ?? 'no trigger observes it'}`;
          return result('unobservable', state.blocked);
        }
        await this.listening(bindings, budget.signal);
        const baseline = !state.checkpoint.baselined;
        round = {
          connection,
          origin: planned.origin,
          bindings,
          state,
          progress: this.progressFor(state, planned.plan),
          budget,
          events: 0,
          down: new Set(),
        };
        state.checkpoint.progress = round.progress;
        await this.settleOwed(round);
        const finished = await this.read(round, planned.plan);
        state.failedAt = undefined;
        if (!finished) {
          return result('partial');
        }
        if (round.failure !== undefined) {
          return result('failed', round.failure);
        }
        return result(baseline ? 'baseline' : 'checked');
      } catch (e) {
        // A plan that has never read anything and does not fit what the
        // connection returns is a wrong plan: it is sent back once.
        const wrong = e instanceof PlanMisfit && !state.checkpoint.baselined;
        if (wrong && feedback === undefined) {
          feedback = [
            e.message,
          ];
          state.checkpoint.progress = undefined;
          continue;
        }
        this.options.report(connection, e);
        if (wrong) {
          state.blocked = `the observation plan for '${connection}' does not fit what it returns: ${e.message}`;
          await this.reject(connection, state, e.message);
          return result('unobservable', state.blocked);
        }
        state.failedAt = this.options.now();
        state.checkpoint.lastError = messageOf(e);
        await this.saveCheckpoint(connection, state).catch((failure: unknown) =>
          this.options.report(connection, failure),
        );
        return result('failed', messageOf(e));
      }
    }
  }

  /** Records that a generated plan does not fit, so no planner is asked for it again as things stand. */
  private async reject(connection: string, state: State, problem: string): Promise<void> {
    const { record } = state;
    const live = this.options.runtime.current(connection);
    if (!live || record?.origin !== 'generated') {
      return;
    }
    await this.saveRecord(connection, state, {
      origin: 'generated',
      manifest: this.fingerprint(connection, live, undefined),
      hints: record.hints,
      state: 'failed',
      problems: [
        problem,
      ],
    });
  }

  /** The round in hand, when it was begun under this plan; otherwise a new one. */
  private progressFor(state: State, plan: ObservationPlan): Progress {
    const hash = planHash(plan);
    const { progress } = state.checkpoint;
    if (progress?.plan === hash) {
      return progress;
    }
    return {
      startedAt: this.options.now(),
      plan: hash,
      done: [],
    };
  }

  /** Waits for every trigger to be listening: an event with nowhere to go must not move the snapshot. */
  private async listening(
    bindings: ReadonlyArray<ObservedBinding>,
    signal: AbortSignal,
  ): Promise<void> {
    const giveUpAt = Date.now() + LISTEN_WAIT_MS;
    const missing = (): ObservedBinding | undefined =>
      bindings.find((binding) => !this.listeners.get(binding.key)?.size);
    while (missing() && Date.now() < giveUpAt && !signal.aborted) {
      await sleep(2, signal);
    }
    const absent = missing();
    if (absent) {
      throw new Error(
        `trigger '${absent.trigger.id}' is not listening to connection '${absent.connection}' yet`,
      );
    }
  }

  /**
   * Reads every collection of the plan. Resolves false when the budget ran
   * out first. Each collection stands alone: one that fails is noted and left
   * for the next round, and the others are read.
   */
  private async read(round: Round, plan: ObservationPlan): Promise<boolean> {
    const { connection, state, progress, budget } = round;
    for (const collection of plan.collections) {
      if (progress.done.includes(collection.name)) {
        continue;
      }
      const finished = await this.readCollection(round, collection).catch((e: unknown) => {
        // A plan that has read nothing yet and does not fit is a wrong plan, not a failed read.
        if (e instanceof PlanMisfit && !state.checkpoint.baselined) {
          throw e;
        }
        // A run that was stopped goes on where it was.
        if (budget.signal.aborted) {
          return false;
        }
        // A read that failed starts over next round, from its first page.
        this.options.report(connection, e);
        round.failure ??= `collection '${collection.name}': ${messageOf(e)}`;
        return true;
      });
      if (!finished) {
        await this.saveCheckpoint(connection, state);
        return false;
      }
      progress.done.push(collection.name);
      progress.current = undefined;
      await this.saveCheckpoint(connection, state);
    }
    await this.dropSnapshotsOutside(connection, plan);
    state.checkpoint = {
      seq: state.checkpoint.seq,
      baselined: true,
      lastRunAt: progress.startedAt,
      ...(state.checkpoint.eras === undefined
        ? {}
        : {
            eras: state.checkpoint.eras,
          }),
      ...(round.failure === undefined
        ? {}
        : {
            lastError: round.failure,
          }),
    };
    await this.saveCheckpoint(connection, state);
    return true;
  }

  /** Forgets the snapshots of collections the plan no longer has. */
  private async dropSnapshotsOutside(connection: string, plan: ObservationPlan): Promise<void> {
    const root = `${keyOf(connection)}/snapshot/`;
    const kept = new Set(plan.collections.map((collection) => `${root}${collection.name}`));
    for (const key of await this.options.storage.list(root)) {
      if (!kept.has(key)) {
        await this.options.storage.delete(key);
      }
    }
    // A collection that comes back later starts a new era.
    const { checkpoint } = await this.state(connection);
    const names = new Set(plan.collections.map((collection) => collection.name));
    const eras = Object.entries(checkpoint.eras ?? {}).filter(([name]) => names.has(name));
    checkpoint.eras = eras.length > 0 ? Object.fromEntries(eras) : undefined;
  }

  /**
   * Reads one collection to its end and moves its snapshot. Resolves false
   * when the budget ran out first. When it fails part way, what it did read
   * joins the snapshot first, so the next round reports only what is left.
   */
  private async readCollection(round: Round, collection: ObservationCollection): Promise<boolean> {
    const reading = await this.open(round, collection);
    let finished = false;
    let gone = false;
    try {
      const end = await this.readPages(round, reading);
      if (end === 'cut') {
        return false;
      }
      // Only a listing read to its end, that says it is all there is, shows what is gone.
      gone = collection.complete === true && end === 'end';
      if (gone) {
        await this.reportGone(round, reading);
      }
      finished = true;
    } finally {
      // A first reading that did not finish leaves nothing: half a baseline
      // would make the other half look new.
      if (finished || reading.known !== undefined) {
        await this.options.storage.set<Snapshot>(reading.snapshotKey, {
          fingerprint: reading.listing.fingerprint,
          era: reading.era,
          records: snapshotAfter(reading, gone && finished),
        });
      }
    }
    for (const heardKey of reading.asNew.values()) {
      await this.options.storage.set(heardKey, true);
    }
    return true;
  }

  /** What a collection's reading starts from: its snapshot, the listing in hand, and who hears it as new. */
  private async open(round: Round, collection: ObservationCollection): Promise<Reading> {
    const { connection, state, progress } = round;
    const { storage } = this.options;
    const snapshotKey = `${keyOf(connection)}/snapshot/${collection.name}`;
    const fingerprint = collectionFingerprint(collection);
    const stored = SnapshotSchema.safeParse(await storage.get(snapshotKey));
    // A snapshot taken by another reading of the collection says nothing about this one.
    const snapshot =
      stored.success && stored.data.fingerprint === fingerprint ? stored.data : undefined;
    const resumed =
      progress.current?.collection === collection.name &&
      progress.current.fingerprint === fingerprint;
    const listing: Listing =
      resumed && progress.current
        ? progress.current
        : {
            collection: collection.name,
            fingerprint,
            pages: 0,
            records: {},
          };
    progress.current = listing;
    // A snapshot that starts over is a new era, noted before anything is reported under it.
    const era =
      snapshot?.era ??
      this.eraFor(state, collection.name, stored.success ? stored.data.era : undefined);
    await this.saveCheckpoint(connection, state);
    const asNew = new Map<string, string>();
    for (const binding of round.bindings) {
      const heardKey = `${binding.base}/observed/${collection.name}`;
      const first =
        binding.trigger.observation?.baseline === 'emit' && (await storage.get(heardKey)) === null;
      if (first) {
        asNew.set(binding.key, heardKey);
      }
    }
    return {
      collection,
      listing,
      snapshotKey,
      known: snapshot?.records,
      era,
      asNew,
    };
  }

  /**
   * The era of a collection with no snapshot to go on: the one it was given
   * when its first reading began, or a new one. A snapshot of the collection
   * read another way (`replaced`) is an era that is over.
   */
  private eraFor(state: State, collection: string, replaced: number | undefined): number {
    const eras = state.checkpoint.eras ?? {};
    const pending = Object.hasOwn(eras, collection) ? eras[collection] : undefined;
    if (pending !== undefined && (replaced === undefined || pending > replaced)) {
      return pending;
    }
    state.checkpoint.seq += 1;
    state.checkpoint.eras = {
      ...eras,
      [collection]: state.checkpoint.seq,
    };
    return state.checkpoint.seq;
  }

  /** Reads a listing page by page: to its `'end'`, until it is `'stuck'` or out of pages, or `'cut'` by the budget. */
  private async readPages(round: Round, reading: Reading): Promise<PageRead['moved']> {
    const { collection, listing } = reading;
    const maxPages = collection.pagination?.maxPages ?? DEFAULT_OBSERVATION_MAX_PAGES;
    let moved: PageRead['moved'] = 'next';
    while (moved === 'next' && listing.pages < maxPages) {
      if (exhausted(round.budget)) {
        return 'cut';
      }
      moved = (await this.readPage(round, reading)).moved;
      if (moved === 'next') {
        await this.saveCheckpoint(round.connection, round.state);
      }
    }
    // Out of pages with more to come: not the end, so nothing is known to be gone.
    return moved === 'next' ? 'stuck' : moved;
  }

  /** Reports every record the snapshot knew that a listing of all there is did not show. */
  private async reportGone(round: Round, reading: Reading): Promise<void> {
    for (const id of Object.keys(reading.known ?? {})) {
      const was = known(reading.known, id);
      if (!was || was.digest === '' || Object.hasOwn(reading.listing.records, id)) {
        continue;
      }
      await this.emit(round, reading, {
        change: 'deleted',
        seen: {
          id,
          digest: '',
          rev: was.rev + 1,
        },
      });
    }
  }

  /**
   * Reads one page of a listing and reports each record on it that changed. A
   * record joins the listing once its change is stored, so a page read again
   * (after a cut, or a process that died) goes on from the record it stopped at.
   */
  private async readPage(round: Round, reading: Reading): Promise<PageRead> {
    const { collection, listing } = reading;
    const output = await this.call(round, collection.list.op, listArguments(collection, listing));
    const page = recordsOf(collection, output);
    if ('problem' in page) {
      throw new PlanMisfit(page.problem);
    }
    let fresh = 0;
    let reported = 0;
    for (const item of page.records) {
      const listed = Object.hasOwn(listing.records, item.id) ? listing.records[item.id] : undefined;
      if (listed === item.digest) {
        continue;
      }
      // Reading more about a record is a call too. A page is cut only after it
      // has moved on by one record, or a small budget would never finish it.
      if (collection.detail && reported > 0 && exhausted(round.budget)) {
        return {
          moved: 'cut',
        };
      }
      fresh += listed === undefined ? 1 : 0;
      const before = round.events;
      await this.emit(round, reading, seenAs(reading.known, item));
      reported += round.events - before;
      listing.records[item.id] = item.digest;
    }
    listing.pages += 1;
    return {
      moved: advance(collection, listing, {
        output,
        count: page.records.length,
        fresh,
      }),
    };
  }

  /** Hands one record's change to the triggers it is for, and waits for each to store it. */
  private async emit(round: Round, reading: Reading, found: Found): Promise<void> {
    const { seen } = found;
    const { collection } = reading;
    const gone = found.change === 'deleted';
    const targets = round.bindings.flatMap((binding) => {
      // A trigger that asked to hear what is already there hears each record as new, once.
      const change = reading.asNew.has(binding.key) ? (gone ? undefined : 'created') : found.change;
      const type = change && eventTypeFor(binding.event, collection.name, change);
      return type && change
        ? [
            {
              binding,
              type,
              change,
            },
          ]
        : [];
    });
    if (targets.length === 0) {
      return;
    }
    const detail = gone ? undefined : await this.detail(round, collection, seen.id);
    const payload: ObservedRecord = {
      collection: collection.name,
      id: seen.id,
      ...(gone
        ? {}
        : {
            record: seen.record,
          }),
      ...(detail === undefined
        ? {}
        : {
            detail,
          }),
    };
    const time = new Date(this.options.now()).toISOString();
    await Promise.all(
      targets.map(({ binding, type, change }) =>
        this.hand(round, binding, {
          // The same change found again has the same id; the record's next change has another.
          id: `${reading.era}:${collection.name}:${change}:${seen.id}:${seen.rev}:${seen.digest}`,
          type,
          time,
          payload,
          cursor: null,
        }),
      ),
    );
    round.events += 1;
  }

  /**
   * Hands one event to one trigger and waits for it to be stored. An event the
   * trigger cannot store is owed to it: kept, and handed over again at the
   * start of the next rounds. So one trigger's trouble with a change neither
   * holds the snapshot back for the others nor loses the change for itself.
   */
  private async hand(round: Round, binding: ObservedBinding, event: OwedEvent): Promise<void> {
    const owedKey = `${binding.base}/owed/${encodeURIComponent(event.id)}`;
    // A trigger that failed once in this round is reading its stream again: what follows waits its turn.
    if (round.down.has(binding.key)) {
      await this.options.storage.set<Owed>(owedKey, {
        event,
        tries: 0,
        order: this.nextOrder(),
      });
      return;
    }
    try {
      await this.store(binding, event);
    } catch (e) {
      if (round.budget.signal.aborted) {
        throw e;
      }
      this.owe(round, binding, e);
      await this.options.storage.set<Owed>(owedKey, {
        event,
        tries: 1,
        order: this.nextOrder(),
      });
    }
  }

  /** A number greater than any given out before, here or by a process that ran earlier. */
  private nextOrder(): number {
    this.order = Math.max(this.options.now() * 1e3, this.order + 1);
    return this.order;
  }

  /** What a trigger is owed, oldest first. An entry that cannot be read is dropped. */
  private async owedTo(binding: ObservedBinding): Promise<
    ReadonlyArray<{
      readonly key: string;
      readonly owed: Owed;
    }>
  > {
    const { storage } = this.options;
    const entries: {
      key: string;
      owed: Owed;
    }[] = [];
    for (const key of (await storage.list(`${binding.base}/owed/`)).sort()) {
      const owed = OwedSchema.safeParse(await storage.get(key));
      if (!owed.success) {
        await storage.delete(key);
        continue;
      }
      entries.push({
        key,
        owed: owed.data,
      });
    }
    entries.sort((a, b) => a.owed.order - b.owed.order);
    // What is owed next comes after all of this, whatever the clock says.
    this.order = Math.max(this.order, entries.at(-1)?.owed.order ?? 0);
    return entries;
  }

  private async store(binding: ObservedBinding, event: OwedEvent): Promise<void> {
    const [listener] = this.listeners.get(binding.key) ?? [];
    if (!listener) {
      throw new Error(`trigger '${binding.trigger.id}' stopped listening`);
    }
    await handToStore(listener, event);
  }

  private owe(round: Round, binding: ObservedBinding, error: unknown): void {
    round.down.add(binding.key);
    this.options.report(round.connection, error);
    round.failure ??= `trigger '${binding.trigger.id}' could not store a change: ${messageOf(error)}`;
  }

  /**
   * Hands each trigger what it is owed, oldest first, before anything new. A
   * trigger that fails again keeps the rest for the next round; an event that
   * has failed `OWED_ATTEMPTS` times is given up on, and said to be.
   */
  private async settleOwed(round: Round): Promise<void> {
    const { storage } = this.options;
    for (const binding of round.bindings) {
      for (const { key, owed } of await this.owedTo(binding)) {
        if (round.down.has(binding.key)) {
          break;
        }
        const { event, tries, order } = owed;
        try {
          await this.store(binding, event);
          await storage.delete(key);
        } catch (e) {
          if (round.budget.signal.aborted) {
            throw e;
          }
          this.owe(round, binding, e);
          if (tries + 1 < OWED_ATTEMPTS) {
            await storage.set<Owed>(key, {
              event,
              tries: tries + 1,
              order,
            });
            continue;
          }
          await storage.delete(key);
          this.options.report(
            round.connection,
            new Error(
              `trigger '${binding.trigger.id}' could not store change '${event.id}' in ${OWED_ATTEMPTS} rounds; it is given up on`,
            ),
          );
        }
      }
    }
  }

  /** What the plan's `detail` operation says of a record, or undefined when it has none or the read failed. */
  private async detail(
    round: Round,
    collection: ObservationCollection,
    id: string,
  ): Promise<unknown> {
    const { detail } = collection;
    if (!detail) {
      return undefined;
    }
    try {
      return await this.call(round, detail.op, {
        ...detail.arguments,
        [detail.idArgument]: id,
      });
    } catch (e) {
      this.options.report(round.connection, e);
      return undefined;
    }
  }

  /**
   * Calls one read operation. The operation is checked again here, against the
   * manifest as it is now: a plan checked an hour ago does not vouch for it.
   */
  private async call(round: Round, op: string, args: Record<string, unknown>): Promise<unknown> {
    const { connection, origin, budget } = round;
    const live = this.options.runtime.current(connection);
    if (!live) {
      throw new Error(`connection '${connection}' is not ready`);
    }
    const refusal = refusalOf(op, {
      manifest: live.manifest,
      policy: this.options.runtime.config(connection)?.policy,
      origin,
    });
    if (refusal) {
      throw new Error(refusal);
    }
    budget.used += 1;
    const result = await live.call(op, args, {
      signal: budget.signal,
      idempotencyKey: `observe:${connection}:${crypto.randomUUID()}`,
    });
    if (result.status === 'ok') {
      return result.output;
    }
    if (result.status === 'task') {
      await live.tasks.cancel(result.taskId).catch(() => undefined);
      throw new Error(`'${op}' started a long operation; an observation plan reads at once`);
    }
    throw new Error(`'${op}' failed: ${result.error.code}: ${result.error.message}`);
  }

  //#endregion

  //#region Plans

  /** The plan to run for a connection: the one a trigger supplies, the one kept, or one written now. */
  private async plan(
    connection: string,
    state: State,
    on: {
      readonly live: Connection;
      /** What the plan just tried did wrong, when it is being sent back. */
      readonly feedback: ReadonlyArray<string> | undefined;
      readonly signal: AbortSignal;
    },
  ): Promise<Planned> {
    const { manifest } = on.live;
    const policy = this.options.runtime.config(connection)?.policy;
    const bindings = this.bindings.get(connection) ?? [];
    const supplied = bindings
      .map((binding) => binding.trigger.observation?.plans?.[connection])
      .find((plan) => plan !== undefined);
    if (supplied !== undefined) {
      return this.supplied(connection, state, {
        raw: supplied,
        live: on.live,
      });
    }
    if (!hasReadableOperation(manifest, policy)) {
      return {
        reason: `connection '${connection}' has no event the trigger matches and no read operation to watch it by`,
      };
    }
    const hints = hintsOf(bindings);
    const settled = this.settled(connection, state, {
      live: on.live,
      feedback: on.feedback,
      hints: hints.hash,
    });
    if (settled.planned) {
      return settled.planned;
    }
    const { record } = state;
    if (record && !settled.current && record.state === 'ready') {
      await this.saveRecord(connection, state, {
        ...record,
        state: 'stale',
      });
    }
    const { planner } = this.options;
    if (!planner) {
      return this.kept(connection, state, on.live);
    }
    return this.generate(connection, state, {
      ...on,
      planner,
      hints,
    });
  }

  /**
   * What the plan on record settles without a planner being asked: the plan to
   * run, the failure already recorded, or nothing (`planned` absent), when the
   * record is out of date or does not answer what the triggers now ask.
   */
  private settled(
    connection: string,
    state: State,
    on: {
      readonly live: Connection;
      readonly feedback: ReadonlyArray<string> | undefined;
      /** `hintsOf(bindings).hash`: what the triggers ask for now. */
      readonly hints: string;
    },
  ): {
    readonly planned?: Planned;
    /** The record is a generated plan written for the operations as they are. */
    readonly current: boolean;
  } {
    const { record } = state;
    if (!record) {
      return {
        current: false,
      };
    }
    const isFresh = record.manifest === this.fingerprint(connection, on.live, record.plan);
    const current = record.origin === 'generated' && isFresh;
    if (on.feedback) {
      return {
        current,
      };
    }
    const sameHints = record.hints === on.hints;
    // A plan left in use because none better could be written is not asked about again as things stand.
    if (record.origin === 'supplied' && record.state === 'ready' && sameHints && isFresh) {
      const left = this.kept(connection, state, on.live);
      return 'plan' in left
        ? {
            planned: left,
            current,
          }
        : {
            current,
          };
    }
    if (!current) {
      return {
        current,
      };
    }
    if (record.state === 'failed') {
      return sameHints
        ? {
            planned: {
              reason: this.failed(connection, record.problems ?? []),
            },
            current,
          }
        : {
            current,
          };
    }
    if (!record.plan || this.unmet(connection, record.plan, sameHints)) {
      return {
        current,
      };
    }
    return {
      planned: {
        plan: record.plan,
        origin: 'generated',
      },
      current,
    };
  }

  /** A trigger that came later asks for something the plan does not report: it is written again, once. */
  private unmet(connection: string, plan: ObservationPlan, sameHints: boolean): boolean {
    if (sameHints || this.options.planner === undefined) {
      return false;
    }
    return (this.bindings.get(connection) ?? []).some((binding) =>
      unmatchedBy(binding.event, plan),
    );
  }

  /** Asks the planner for a plan, sends a wrong one back once, and records what came of it. */
  private async generate(
    connection: string,
    state: State,
    on: {
      readonly live: Connection;
      readonly feedback: ReadonlyArray<string> | undefined;
      readonly signal: AbortSignal;
      readonly planner: ObservationPlanner;
      readonly hints: ReturnType<typeof hintsOf>;
    },
  ): Promise<Planned> {
    const { manifest } = on.live;
    const policy = this.options.runtime.config(connection)?.policy;
    const operations = readOperations(manifest, policy);
    if (operations.length === 0) {
      return {
        reason: `no operation of connection '${connection}' says it has no effects (effects: false, or readOnlyHint), so no plan can be written for it; supply observation.plans['${connection}'] on the trigger`,
      };
    }
    let problems: string[] = [
      ...(on.feedback ?? []),
    ];
    for (let attempt = on.feedback ? 1 : 0; attempt < PLAN_ATTEMPTS; attempt++) {
      let answer: unknown;
      try {
        answer = await on.planner({
          connection,
          operations,
          events: on.hints.events,
          instructions: on.hints.instructions,
          problems,
          signal: on.signal,
        });
      } catch (e) {
        // With a plan to fall back on, a planner that cannot be reached is tried again next time.
        const standing = this.kept(connection, state, on.live);
        if ('reason' in standing) {
          throw e;
        }
        this.options.report(connection, e);
        return standing;
      }
      const parsed = parsePlan(answer);
      problems =
        'problems' in parsed
          ? [
              ...parsed.problems,
            ]
          : checkPlan(parsed.plan, {
              manifest,
              policy,
              origin: 'generated',
            });
      if (problems.length === 0 && 'plan' in parsed) {
        await this.saveRecord(connection, state, {
          plan: parsed.plan,
          origin: 'generated',
          manifest: this.fingerprint(connection, on.live, parsed.plan),
          hints: on.hints.hash,
          state: 'ready',
        });
        return {
          plan: parsed.plan,
          origin: 'generated',
        };
      }
    }
    // A plan that still works is not thrown away because a better one could not
    // be written: it stays in use, and is not asked about again as things stand.
    const standing = this.kept(connection, state, on.live);
    if ('plan' in standing && state.record?.plan) {
      await this.saveRecord(connection, state, {
        plan: state.record.plan,
        origin: state.record.origin,
        manifest: this.fingerprint(connection, on.live, state.record.plan),
        hints: on.hints.hash,
        state: 'ready',
      });
      this.options.report(connection, new Error(this.failed(connection, problems)));
      return standing;
    }
    await this.saveRecord(connection, state, {
      origin: 'generated',
      manifest: this.fingerprint(connection, on.live, undefined),
      hints: on.hints.hash,
      state: 'failed',
      problems,
    });
    return {
      reason: this.failed(connection, problems),
    };
  }

  private failed(connection: string, problems: ReadonlyArray<string>): string {
    return `no observation plan for connection '${connection}' passed its checks: ${problems.join('; ') || 'the planner gave none'}`;
  }

  private async supplied(
    connection: string,
    state: State,
    given: {
      readonly raw: unknown;
      readonly live: Connection;
    },
  ): Promise<Planned> {
    const parsed = parsePlan(given.raw);
    const problems =
      'problems' in parsed
        ? [
            ...parsed.problems,
          ]
        : checkPlan(parsed.plan, {
            manifest: given.live.manifest,
            policy: this.options.runtime.config(connection)?.policy,
            origin: 'supplied',
          });
    const usable = 'plan' in parsed && problems.length === 0;
    await this.saveRecord(connection, state, {
      ...('plan' in parsed
        ? {
            plan: parsed.plan,
          }
        : {}),
      origin: 'supplied',
      manifest: this.fingerprint(connection, given.live, undefined),
      state: usable ? 'ready' : 'failed',
      ...(usable
        ? {}
        : {
            problems,
          }),
    });
    if ('plan' in parsed && usable) {
      return {
        plan: parsed.plan,
        origin: 'supplied',
      };
    }
    return {
      reason: `the observation plan supplied for connection '${connection}' cannot be run: ${problems.join('; ')}`,
    };
  }

  /** With nobody to write a plan: the one kept, if it still passes against the connection as it is now. */
  private kept(connection: string, state: State, live: Connection): Planned {
    const { record } = state;
    const usable =
      record?.plan &&
      record.state !== 'failed' &&
      checkPlan(record.plan, {
        manifest: live.manifest,
        policy: this.options.runtime.config(connection)?.policy,
        origin: record.origin,
      }).length === 0;
    if (record?.plan && usable) {
      return {
        plan: record.plan,
        origin: record.origin,
      };
    }
    return {
      reason: `connection '${connection}' has no event the trigger matches, and there is no observation plan for it: give the harness triggerObservation.planner, or supply observation.plans['${connection}'] on the trigger`,
    };
  }

  //#endregion
}

//#endregion
