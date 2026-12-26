/**
 * Triggers route connection events to workflow turns (spec 35 § Triggers).
 * The inbox holds work before a cursor moves or delivery begins. Receipts
 * suppress duplicate events, and any pending entry is delivered on startup.
 *
 * A trigger reads one stream per connection and event it matches: a **binding**.
 * A plain trigger has one. A trigger with `*` in its connection or event has one
 * for each match, worked out again whenever a connection changes. Where a
 * connection has no event the trigger matches, the binding reads the
 * connection's observation instead (`./observation`), which yields the same
 * kind of stream.
 */

import type {
  ConnectionEvent,
  ConnectionEventInit,
  ConnectionTrigger,
  EventStream,
  ObservationPlanner,
  RunDueObservationsOptions,
  RunDueObservationsResult,
  StorageAdapter,
  TriggerStatus,
} from '@noetic-tools/types';
import { ConnectionUnsatisfiedError, TriggerObservationSchema } from '@noetic-tools/types';
import { z } from 'zod';
import type { CompiledExpression } from '../expression/jsonata';
import { compileExpression, compute, computeMaybe, passes } from '../expression/jsonata';
import { backoffMs } from '../util/backoff';
import { invalidConnectionError, unknownConnectionError } from './errors';
import { Observer } from './observation';
import {
  couldBeObserved,
  isPattern,
  matchesPattern,
  OBSERVED_EVENT_INFO,
  unmatchedBy,
} from './observation-plan';
import type { ConnectionRuntime } from './registry';
import type { InboxEntry, TriggerOutcome } from './trigger-outcomes';
import { InboxEntrySchema, inboxOutcome, seenOutcome } from './trigger-outcomes';
import type { PayloadCheck } from './trigger-shape';
import { checkTrigger } from './trigger-shape';
import { isPlainRecord } from './values';

/** How many times an event is read before a trigger gives up on turning it into a turn. */
const ENTRY_ATTEMPTS = 3;

//#region Types

/** @public One event a trigger hands to the harness as a turn. */
export interface TriggerDelivery {
  readonly trigger: string;
  readonly connection: string;
  readonly threadId: string;
  /** Stable across delivery attempts and replay. */
  readonly messageId: string;
  readonly input: string;
  /** The event as the turn sees it: stamped, refs sealed to `threadId`, secrets scrubbed. */
  readonly event: ConnectionEvent;
}

/** What a `TriggerRunner` needs. */
export interface TriggerRunnerOptions {
  readonly runtime: ConnectionRuntime;
  readonly triggers: ReadonlyArray<ConnectionTrigger>;
  readonly storage: StorageAdapter;
  /** Starts the turn; resolves when it completes (then the event is recorded as done). */
  readonly deliver: (delivery: TriggerDelivery) => Promise<void>;
  /** A delivery or listen failure. Default: a console warning. */
  readonly onError?: (trigger: string, error: unknown) => void;
  /** Delay before re-listening after a stream ended, by attempt. Default: 1 s doubling to 30 s. */
  readonly relistenDelayMs?: (attempt: number) => number;
  /** Delay before retrying a failed delivery, by attempt. Default: 1 s doubling to 30 s. */
  readonly redeliverDelayMs?: (attempt: number) => number;
  /** The clock scheduled events are counted by. Default `Date.now`. */
  readonly now?: () => number;
  /** A trigger on a scheduled connection moved on, so its next event is a new one. */
  readonly onSchedule?: () => Promise<void>;
  /** How connections with no event for a trigger are watched (spec 35 § Observed connections). */
  readonly observation?: {
    /** Writes a plan for a connection no trigger supplies one for. */
    readonly planner?: ObservationPlanner;
    /** Default `'timer'`. */
    readonly schedule?: 'timer' | 'manual';
    readonly intervalMs?: number;
    /** The clock readings are timed by. Default: the runner's `now`. */
    readonly now?: () => number;
  };
}

/** One stream a trigger reads: one connection, and one of its events or its observed changes. */
interface Binding {
  /** The trigger's id for a plain trigger; one per connection and event for a pattern. */
  readonly key: string;
  readonly trigger: ConnectionTrigger;
  readonly connection: string;
  /** The connection's event name; for an observed connection, the trigger's `event` as written. */
  readonly event: string;
  /** Where its cursor, inbox and receipts are kept. */
  readonly base: string;
  /** It reads the connection's observation, not an event the connection declares. */
  readonly observed: boolean;
}

/** What a delivery needs of a binding: an entry held in storage outlives the binding that took it. */
type Slot = Pick<Binding, 'trigger' | 'base'>;

/** An event whose payload is not the shape its trigger takes. It is wrong every time it is read. */
class Misfit extends Error {}

/** A trigger's expressions, compiled once. A field written as a function has none. */
interface CompiledTrigger {
  readonly filter?: CompiledExpression;
  readonly input?: CompiledExpression;
  readonly thread?: CompiledExpression;
}

/** How long `idle` waits for a due event to be read before it stops waiting on it. */
const DUE_WAIT_MS = 1e4;
const DUE_POLL_MS = 10;

//#endregion

//#region Constants

/** Deliveries of one event tried before the trigger gives up on it. */
const MAX_DELIVERY_ATTEMPTS = 5;

/** A trigger as stored: only its data. A trigger with a function or a zod schema in it is not stored. */
const StoredTriggerSchema = z.object({
  id: z.string().min(1),
  connection: z.string().min(1),
  event: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  filter: z.string().optional(),
  input: z.string(),
  thread: z.string().optional(),
  observation: TriggerObservationSchema.optional(),
});

/** The part of a binding's storage path that stands for "the connection's observation". No encoded name is this. */
const OBSERVED_PART = '%observed';

/** Where triggers added while the harness runs are kept. */
const STORED_PREFIX = 'noetic/connections/triggers-added/';

//#endregion

//#region Helpers

function prefix(triggerId: string): string {
  return `noetic/connections/triggers/${triggerId}`;
}

/**
 * Compile a trigger's expressions.
 *
 * @throws NoeticConfigError `CONNECTION_INVALID` when one does not parse.
 */
function compileTrigger(trigger: ConnectionTrigger): CompiledTrigger {
  const compiled: {
    filter?: CompiledExpression;
    input?: CompiledExpression;
    thread?: CompiledExpression;
  } = {};
  for (const field of [
    'filter',
    'input',
    'thread',
  ] as const) {
    const source = trigger[field];
    if (typeof source !== 'string') {
      continue;
    }
    try {
      compiled[field] = compileExpression(source, `trigger '${trigger.id}' ${field}`);
    } catch (e) {
      throw invalidConnectionError(
        `Trigger '${trigger.id}' has a ${field} expression that does not parse: ${e instanceof Error ? e.message : String(e)}`,
        'Fix the JSONata syntax; the expression reads the event as `event`.',
      );
    }
  }
  return compiled;
}

/** True when a trigger is plain data, so it can be kept in storage. */
function isData(trigger: ConnectionTrigger): boolean {
  return (
    typeof trigger.input === 'string' &&
    !(trigger.payload instanceof z.ZodType) &&
    (trigger.filter === undefined || typeof trigger.filter === 'string') &&
    (trigger.thread === undefined || typeof trigger.thread === 'string')
  );
}

/** Whether a trigger names its connection or its event by pattern. */
function isWild(trigger: ConnectionTrigger): boolean {
  return isPattern(trigger.connection) || isPattern(trigger.event);
}

function naturalThread(event: ConnectionEvent, field: string | undefined): string | undefined {
  if (!field || !isPlainRecord(event.payload)) {
    return undefined;
  }
  const value = event.payload[field];
  if (isPlainRecord(value) && isPlainRecord(value.$ref) && typeof value.$ref.id === 'string') {
    return `${event.connection}:${value.$ref.id}`;
  }
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      {
        once: true,
      },
    );
  });
}

//#endregion

//#region Checks

/**
 * A trigger's `observation` is data, and is checked as data before it is kept:
 * what would not be read back from storage is not taken in the first place.
 */
function checkObservation(trigger: ConnectionTrigger): void {
  if (trigger.observation === undefined) {
    return;
  }
  const parsed = TriggerObservationSchema.safeParse(trigger.observation);
  if (parsed.success) {
    return;
  }
  const problems = parsed.error.issues
    .map((issue) => `${issue.path.join('.') || 'observation'}: ${issue.message}`)
    .join('; ');
  throw invalidConnectionError(
    `Trigger '${trigger.id}' has an observation that is not well formed: ${problems}`,
    'See TriggerObservation and ObservationPlan for the fields and their limits.',
  );
}

//#endregion

//#region Public API

/**
 * Checks triggers against the harness connections at construction.
 *
 * @throws NoeticConfigError `CONNECTION_UNKNOWN` for a trigger naming an unknown connection,
 * `CONNECTION_INVALID` for a missing or repeated trigger id, a missing event or an
 * `observation` that is not well formed.
 */
export function validateTriggers(
  triggers: ReadonlyArray<ConnectionTrigger>,
  names: ReadonlyArray<string>,
): void {
  const ids = new Set<string>();
  for (const trigger of triggers) {
    if (!trigger.id || ids.has(trigger.id)) {
      throw invalidConnectionError(
        `Trigger id '${trigger.id}' is missing or used twice.`,
        'Give every trigger a unique, non-empty id.',
      );
    }
    ids.add(trigger.id);
    if (!isPattern(trigger.connection) && !names.includes(trigger.connection)) {
      throw unknownConnectionError(trigger.connection, names);
    }
    if (!trigger.event) {
      throw invalidConnectionError(
        `Trigger '${trigger.id}' names no event.`,
        "Set the event the trigger listens for, e.g. event: 'chat.message.created'.",
      );
    }
    compileTrigger(trigger);
    checkObservation(trigger);
  }
}

/** Runs a harness's triggers for its lifetime. */
export class TriggerRunner {
  private readonly controller = new AbortController();
  private readonly triggers = new Map<string, ConnectionTrigger>();
  private readonly compiled = new Map<string, CompiledTrigger>();
  /**
   * Each binding's payload check, once its connection has said what the event
   * carries. Kept by the binding itself, not an id, so a trigger added under a
   * removed trigger's id never takes that trigger's check.
   */
  private readonly shapes = new WeakMap<Binding, PayloadCheck>();
  /** Each binding's listen loop, and what stops it. */
  private readonly loops = new Map<
    string,
    {
      binding: Binding;
      controller: AbortController;
      done: Promise<void>;
    }
  >();
  /** Every binding made, by key, so the same stream is the same object from one look to the next. */
  private readonly bound = new Map<string, Binding>();
  /** The bindings the triggers have now, as of the last look at the connections. */
  private wanted = new Map<string, Binding>();
  /** Bindings of pattern triggers that do not fit the event they matched, and why. */
  private misfits = new Map<
    string,
    {
      binding: Binding;
      reason: string;
    }
  >();
  /** The reason last reported for each binding that cannot hear from its connection. */
  private readonly diagnosed = new Map<string, string>();
  private syncing: Promise<void> = Promise.resolve();
  private readonly observer: Observer;
  private started = false;
  /** The triggers that `loadAdded` found, by id: also those of a start that then failed. */
  private readonly added = new Set<string>();
  private readonly removing = new Set<string>();
  private readonly adding = new Map<string, ConnectionTrigger>();
  private readonly accepting = new Map<string, Promise<unknown>>();
  /**
   * Inbox entries being delivered, by key, each with the trigger delivering it:
   * a trigger added again under a removed one's id is not held up by its turns.
   */
  private readonly active = new Map<string, ConnectionTrigger>();
  /**
   * The last delivery on each thread. A thread's events are delivered one turn
   * at a time, so each matching event starts its own turn instead of joining
   * a queued one (spec 35 § Triggers).
   */
  private readonly threads = new Map<string, Promise<void>>();
  /** Events being stored right now, whose turns do not exist yet. */
  private handling = 0;
  /** How often reading an event into an inbox entry has failed, by inbox key. */
  private readonly entryTries = new Map<string, number>();

  constructor(private readonly options: TriggerRunnerOptions) {
    for (const trigger of options.triggers) {
      this.triggers.set(trigger.id, trigger);
      this.compiled.set(trigger.id, compileTrigger(trigger));
    }
    const observation = options.observation ?? {};
    this.observer = new Observer({
      runtime: options.runtime,
      storage: options.storage,
      planner: observation.planner,
      schedule: observation.schedule ?? 'timer',
      intervalMs: observation.intervalMs,
      now: observation.now ?? options.now ?? Date.now,
      report: (connection, error) => this.report(`observation:${connection}`, error),
      onChange: () => {
        this.diagnose();
        void this.options.onSchedule?.().catch((e: unknown) => this.report('*', e));
      },
    });
  }

  /**
   * Loads the triggers added on an earlier run, redelivers undelivered inbox
   * entries, and starts listening. One that rejected can be called again.
   *
   * @throws ConnectionUnsatisfiedError when a trigger that names its connection and
   *   event exactly asks for an event the connection does not offer, and has not asked
   *   to observe it (`record.<change>`, or an `observation`).
   */
  async start(): Promise<void> {
    await this.loadAdded();
    for (const trigger of [
      ...this.triggers.values(),
    ]) {
      if (!this.added.has(trigger.id)) {
        this.check(trigger);
        continue;
      }
      // A trigger kept from an earlier run may name an event its connection no
      // longer offers. That stops this trigger, not every other one.
      try {
        this.check(trigger);
      } catch (e) {
        this.report(trigger.id, e);
        this.triggers.delete(trigger.id);
        this.compiled.delete(trigger.id);
      }
    }
    this.started = true;
    this.observer.start();
    await this.sync();
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.syncing.catch(() => undefined);
    await Promise.allSettled(
      [
        ...this.loops.values(),
      ].map((loop) => loop.done),
    );
    await this.observer.close();
    await Promise.allSettled(this.accepting.values());
  }

  /**
   * A connection became ready, went away or changed what it offers. Pattern
   * triggers are matched against the connections again, and a plan written
   * against the old manifest is marked stale.
   */
  connectionChanged(): void {
    if (!this.started || this.controller.signal.aborted) {
      return;
    }
    const look = async (): Promise<void> => {
      await this.sync();
      await this.observer.connectionChanged();
      this.diagnose();
    };
    void look().catch((e: unknown) => this.report('*', e));
  }

  /**
   * Does the observation work that is due, within a budget (spec 35
   * § Observed connections). A host with no process between events calls it on
   * each wake; with the `'timer'` schedule the runner calls it itself.
   */
  async runDue(options?: RunDueObservationsOptions): Promise<RunDueObservationsResult> {
    if (!this.started || this.controller.signal.aborted) {
      return {
        ran: [],
        more: false,
      };
    }
    await this.syncing.catch(() => undefined);
    return this.observer.runDue(options);
  }

  /** How each trigger hears from each connection it matches: one entry per trigger and connection. */
  status(id?: string): TriggerStatus[] {
    const byPair = new Map<string, TriggerStatus>();
    for (const binding of this.wanted.values()) {
      if (id !== undefined && binding.trigger.id !== id) {
        continue;
      }
      const pair = `${binding.trigger.id}\n${binding.connection}`;
      if (!binding.observed) {
        const known = byPair.get(pair);
        byPair.set(pair, {
          trigger: binding.trigger.id,
          connection: binding.connection,
          source: 'events',
          events: [
            ...(known?.events ?? []),
            binding.event,
          ].sort(),
        });
        continue;
      }
      const reason = this.unobservable(binding);
      byPair.set(pair, {
        trigger: binding.trigger.id,
        connection: binding.connection,
        source: reason === undefined ? 'observation' : 'none',
        events: [
          binding.event,
        ],
        ...(reason === undefined
          ? {}
          : {
              reason,
            }),
        observation: this.observer.view(binding.connection)?.status ?? {
          plan: 'missing',
          baselined: false,
        },
      });
    }
    for (const { binding, reason } of this.misfits.values()) {
      const pair = `${binding.trigger.id}\n${binding.connection}`;
      if ((id === undefined || binding.trigger.id === id) && !byPair.has(pair)) {
        byPair.set(pair, {
          trigger: binding.trigger.id,
          connection: binding.connection,
          source: 'none',
          events: [
            binding.event,
          ],
          reason,
        });
      }
    }
    return [
      ...byPair.values(),
    ];
  }

  /** Every trigger the runner has: the harness's own, and those added while it ran. */
  list(): ConnectionTrigger[] {
    return [
      ...this.triggers.values(),
    ];
  }

  /**
   * Add a trigger while the harness runs. One written with expressions only is kept
   * in storage and is there again after a restart; one with a function or a zod `payload` in it lasts
   * for this process.
   *
   * @throws NoeticConfigError `CONNECTION_INVALID` for an id already in use, a
   *   missing event or an expression that does not parse; `CONNECTION_UNKNOWN` for
   *   an unknown connection.
   * @throws ConnectionUnsatisfiedError when the connection does not offer the event
   *   and the trigger has not asked to observe it.
   */
  async add(trigger: ConnectionTrigger): Promise<void> {
    if (this.removing.has(trigger.id)) {
      throw invalidConnectionError(
        `Trigger '${trigger.id}' is being removed.`,
        'Wait for removal to finish.',
      );
    }
    validateTriggers(
      [
        ...this.triggers.values(),
        ...this.adding.values(),
        trigger,
      ],
      this.options.runtime.names(),
    );
    this.check(trigger);
    this.adding.set(trigger.id, trigger);
    try {
      if (isData(trigger)) {
        await this.options.storage.set(`${STORED_PREFIX}${trigger.id}`, trigger);
      }
      this.compiled.set(trigger.id, compileTrigger(trigger));
      this.triggers.set(trigger.id, trigger);
    } finally {
      this.adding.delete(trigger.id);
    }
    if (this.started) {
      await this.sync();
    }
  }

  /**
   * Stop and forget a trigger. Resolves false when there is none with that id.
   * An observation its removal leaves with no trigger stops, and forgets what it had seen.
   */
  async remove(id: string): Promise<boolean> {
    const trigger = this.triggers.get(id);
    if (!trigger) {
      return false;
    }
    this.removing.add(id);
    try {
      await this.syncing.catch(() => undefined);
      this.triggers.delete(id);
      this.compiled.delete(id);
      const mine = [
        ...this.loops.values(),
      ].filter((loop) => loop.binding.trigger === trigger);

      for (const loop of mine) {
        this.loops.delete(loop.binding.key);
        loop.controller.abort();
      }
      await Promise.all(mine.map((loop) => loop.done));
      await this.accepting.get(id)?.catch(() => {});
      await this.observer.settle();
      for (const [key, binding] of [
        ...this.bound,
      ]) {
        if (binding.trigger === trigger) {
          this.bound.delete(key);
          this.diagnosed.delete(key);
        }
      }
      await this.sync();
      // Its connections are looked at by name, not by what is listening now: one
      // that is down has no stream to go by, and its snapshot must go all the same.
      for (const connection of this.options.runtime.names()) {
        const mayObserve = (other: ConnectionTrigger): boolean =>
          matchesPattern(other.connection, connection) && couldBeObserved(other);
        // A connection that is up is gone by what would read it now, looked at
        // afresh: a trigger that could observe it but hears one of its own events,
        // or that does not fit what an observation reports, does not keep the snapshot.
        const isUp = this.options.runtime.current(connection) !== undefined;
        const observes = (other: ConnectionTrigger): boolean =>
          this.bindingsOf(other).some(
            (binding) =>
              binding.observed &&
              binding.connection === connection &&
              this.misfitOf(binding) === undefined,
          );
        const left = isUp
          ? [
              ...this.triggers.values(),
            ].some(observes)
          : [
              ...this.triggers.values(),
            ].some(mayObserve);
        if (mayObserve(trigger) && !left) {
          await this.observer.forget(connection);
        }
      }
      await this.options.storage.delete(`${STORED_PREFIX}${id}`);
      // What it had in hand goes with it: a trigger added later under this id starts
      // clean, not from this one's cursor and its list of events already seen.
      for (const key of await this.options.storage.list(`${prefix(id)}/`)) {
        await this.options.storage.delete(key);
      }
    } finally {
      this.removing.delete(id);
    }
    return true;
  }

  /** Pick up accepted work after a store failure on a warm runner. */
  async recover(): Promise<void> {
    if (!this.started || this.controller.signal.aborted) {
      return;
    }
    for (const loop of [
      ...this.loops.values(),
    ]) {
      await this.redeliver(loop.binding);
    }
  }

  /** List outcomes retained for a trigger, without event payloads. */
  async outcomes(id: string): Promise<TriggerOutcome[]> {
    const trigger = this.triggers.get(id);
    if (!trigger) {
      return [];
    }
    // A plain trigger keeps its events under its own prefix; a pattern, under
    // one more level for each connection and event it matched.
    const root = `${prefix(trigger.id)}/`;
    const outcomes = new Map<string, TriggerOutcome>();
    const kept = /^(?:on\/([^/]+)\/[^/]+\/)?(inbox|seen)\/([^/]+)$/;
    const keys = await this.options.storage.list(root);
    // Receipts after inbox entries: an event with both has been delivered.
    for (const part of [
      'inbox',
      'seen',
    ]) {
      for (const key of keys) {
        const [, connection, kind, encoded] = kept.exec(key.slice(root.length)) ?? [];
        if (kind !== part || encoded === undefined) {
          continue;
        }
        const eventId = decodeURIComponent(encoded);
        const parse = kind === 'inbox' ? inboxOutcome : seenOutcome;
        const outcome = parse(eventId, await this.options.storage.get(key));
        if (!outcome) {
          continue;
        }
        outcomes.set(
          `${connection ?? ''}/${encoded}`,
          connection === undefined
            ? outcome
            : {
                ...outcome,
                connection: decodeURIComponent(connection),
              },
        );
      }
    }
    return [
      ...outcomes.values(),
    ];
  }

  /**
   * Deliver again an event the trigger still holds, under the same event and
   * message ids. Resolves false when it holds none with that id to deliver: the
   * event was delivered, is being delivered now, or never became a turn.
   */
  async replay(id: string, eventId: string): Promise<boolean> {
    const trigger = this.triggers.get(id);
    if (!trigger || !this.started) {
      return false;
    }
    const { storage } = this.options;
    const tail = `/inbox/${encodeURIComponent(eventId)}`;
    // A pattern trigger holds the event under the connection it came from.
    const held = isWild(trigger)
      ? (await storage.list(`${prefix(trigger.id)}/on/`)).filter((path) => path.endsWith(tail))
      : [];
    const key = held[0] ?? `${prefix(trigger.id)}${tail}`;
    const slot: Slot = {
      trigger,
      base: key.slice(0, -tail.length),
    };
    const seen = `${slot.base}/seen/${encodeURIComponent(eventId)}`;
    const ran = await this.withTrigger(trigger, async () => {
      const parsed = InboxEntrySchema.safeParse(await storage.get(key));
      if (
        !parsed.success ||
        this.active.get(key) === trigger ||
        (await storage.get(seen)) !== null
      ) {
        return false;
      }
      const { failure: _failure, ...entry } = parsed.data;
      await storage.set(key, entry);
      this.deliver(slot, entry, key);
      return true;
    });
    return ran?.value ?? false;
  }

  /**
   * Runs `work` after the trigger's earlier work, so its storage is written by
   * one thing at a time. Resolves `undefined`, without running it, once the
   * trigger has stopped: removed, or (unless `afterClose`) the runner closed.
   */
  private withTrigger<T>(
    trigger: ConnectionTrigger,
    work: () => Promise<T>,
    afterClose = false,
  ): Promise<
    | {
        value: T;
      }
    | undefined
  > {
    const prev = this.accepting.get(trigger.id);
    const next = Promise.resolve(prev)
      .catch(() => {})
      .then(async () => {
        if (
          (!afterClose && this.controller.signal.aborted) ||
          this.triggers.get(trigger.id) !== trigger
        ) {
          return undefined;
        }
        return {
          value: await work(),
        };
      });
    this.accepting.set(trigger.id, next);
    return next.finally(() => {
      if (this.accepting.get(trigger.id) === next) {
        this.accepting.delete(trigger.id);
      }
    });
  }

  /**
   * Epoch ms of the earliest event a trigger is due, for triggers on a connection
   * that can tell (`Connection.schedule`, as `cron()` has). Undefined when none can,
   * or before the runner has started.
   */
  async nextDue(): Promise<number | undefined> {
    const scheduled = await this.scheduledDue();
    const observed = await this.observer.nextDue();
    if (scheduled === undefined || observed === undefined) {
      return scheduled ?? observed;
    }
    return Math.min(scheduled, observed);
  }

  /** The earliest event due on a scheduled connection. */
  private async scheduledDue(): Promise<number | undefined> {
    const now = (this.options.now ?? Date.now)();
    let earliest: number | undefined;
    // Every binding the triggers want, not only those already listening: one
    // still starting has its place to count from as soon as it is anchored.
    for (const binding of [
      ...this.wanted.values(),
    ]) {
      const schedule = binding.observed
        ? undefined
        : this.options.runtime.current(binding.connection)?.schedule;
      if (!schedule) {
        continue;
      }
      const due = schedule.next(await this.cursorOf(binding), now);
      if (due !== undefined) {
        earliest = earliest === undefined ? due : Math.min(earliest, due);
      }
    }
    return earliest;
  }

  /**
   * The earliest thing `idle` waits to see done: a scheduled event, or a
   * reading the runner's own timer will make. A reading left to the host
   * (`schedule: 'manual'`) is not waited for; nothing here would make it.
   */
  private async awaitedDue(): Promise<number | undefined> {
    const scheduled = await this.scheduledDue();
    const observed = this.observer.manual ? undefined : await this.observer.nextDue();
    if (scheduled === undefined || observed === undefined) {
      return scheduled ?? observed;
    }
    return Math.min(scheduled, observed);
  }

  /**
   * Resolves once the runner has nothing in hand: every scheduled event that is
   * due has been read, and every turn a trigger started has finished or parked.
   * It gives up waiting on a due event after `dueWaitMs`, so a source that cannot
   * deliver does not hold a caller forever.
   */
  async idle(dueWaitMs = DUE_WAIT_MS): Promise<void> {
    const now = this.options.now ?? Date.now;
    const giveUpAt = Date.now() + dueWaitMs;
    for (;;) {
      await Promise.allSettled([
        ...this.threads.values(),
      ]);
      await this.syncing.catch(() => undefined);
      await this.observer.settle();
      const due = await this.awaitedDue();
      const overdue = due !== undefined && due <= now() && Date.now() < giveUpAt;
      if (!overdue && this.threads.size === 0 && this.handling === 0 && this.accepting.size === 0) {
        return;
      }
      await wait(DUE_POLL_MS, this.controller.signal);
      if (this.controller.signal.aborted) {
        return;
      }
    }
  }

  private async cursorOf(binding: Binding): Promise<string | null> {
    const cursor = await this.options.storage.get<string>(`${binding.base}/cursor`);
    return typeof cursor === 'string' ? cursor : null;
  }

  /**
   * A trigger on a scheduled connection starts counting from now. Without a stored
   * place to count from, a host that is not running when the first event falls due
   * would come back, count from "now" again, and never see it.
   */
  private async anchor(binding: Binding): Promise<void> {
    const schedule = binding.observed
      ? undefined
      : this.options.runtime.current(binding.connection)?.schedule;
    if (!schedule || (await this.cursorOf(binding)) !== null) {
      return;
    }
    await this.advance(binding, schedule.begin((this.options.now ?? Date.now)()));
  }

  /** Triggers added on an earlier run, read back from storage. */
  private async loadAdded(): Promise<void> {
    for (const key of await this.options.storage.list(STORED_PREFIX)) {
      const parsed = StoredTriggerSchema.safeParse(await this.options.storage.get(key));
      if (!parsed.success) {
        // Kept by an earlier version, or written by other hands: said, and left where it is.
        this.report(
          key.slice(STORED_PREFIX.length),
          new Error(
            `stored trigger '${key.slice(STORED_PREFIX.length)}' cannot be read and is not running: ${parsed.error.message}`,
          ),
        );
        continue;
      }
      if (this.triggers.has(parsed.data.id)) {
        continue;
      }
      try {
        this.compiled.set(parsed.data.id, compileTrigger(parsed.data));
        this.triggers.set(parsed.data.id, parsed.data);
        this.added.add(parsed.data.id);
      } catch (e) {
        this.report(parsed.data.id, e);
      }
    }
  }

  /**
   * Checks a plain trigger against its connection, once the connection has said
   * what it offers. A pattern trigger is checked as its bindings are made.
   *
   * @throws ConnectionUnsatisfiedError when the connection does not offer the
   *   event, and the event is not one an observation could report.
   * @throws NoeticConfigError `CONNECTION_INVALID` when the trigger and the
   *   event disagree on arguments or payload.
   */
  private check(trigger: ConnectionTrigger): void {
    if (isWild(trigger)) {
      return;
    }
    for (const binding of this.bindingsOf(trigger)) {
      this.fit(binding);
    }
  }

  /**
   * Checks a binding's trigger against the event it reads, and keeps the check
   * each arriving payload must pass.
   *
   * @throws ConnectionUnsatisfiedError when the connection does not offer the event.
   * @throws NoeticConfigError `CONNECTION_INVALID` when the trigger and the
   *   event disagree on arguments or payload.
   */
  private fit(binding: Binding): void {
    const { trigger } = binding;
    // A pattern trigger is checked as the plain trigger it stands for here.
    const subject = isWild(trigger)
      ? {
          ...trigger,
          connection: binding.connection,
          event: binding.event,
        }
      : trigger;
    if (binding.observed) {
      this.shapes.set(binding, checkTrigger(subject, OBSERVED_EVENT_INFO));
      return;
    }
    const manifest = this.options.runtime.current(binding.connection)?.manifest;
    if (!manifest) {
      return;
    }
    const info = manifest.events[binding.event];
    if (!info) {
      throw new ConnectionUnsatisfiedError({
        connection: binding.connection,
        missing: {
          kind: 'event',
          event: binding.event,
        },
      });
    }
    this.shapes.set(binding, checkTrigger(subject, info));
  }

  /** The binding for one stream of a trigger: the same object each time it is asked for. */
  private bind(
    trigger: ConnectionTrigger,
    stream: Pick<Binding, 'connection' | 'event' | 'observed'>,
  ): Binding {
    const wild = isWild(trigger);
    const { connection, event, observed } = stream;
    const part = observed ? OBSERVED_PART : encodeURIComponent(event);
    const key = wild ? `${trigger.id}\n${connection}\n${part}` : trigger.id;
    const known = this.bound.get(key);
    if (
      known &&
      known.trigger === trigger &&
      known.connection === connection &&
      known.event === event &&
      known.observed === observed
    ) {
      return known;
    }
    const binding: Binding = {
      key,
      trigger,
      connection,
      event,
      observed,
      // A plain trigger keeps what it holds where it always has.
      base: wild
        ? `${prefix(trigger.id)}/on/${encodeURIComponent(connection)}/${part}`
        : prefix(trigger.id),
    };
    this.bound.set(key, binding);
    return binding;
  }

  /**
   * The streams a trigger reads, as its connections stand now. On each
   * connection it names: the events of the connection that it matches; with
   * none, the connection's observation, when its event could be an observed
   * change. A plain trigger whose connection has not connected yet listens
   * anyway and is checked when it does; a pattern has nothing to match yet.
   */
  private bindingsOf(trigger: ConnectionTrigger): Binding[] {
    const { runtime } = this.options;
    const wild = isWild(trigger);
    const connections = isPattern(trigger.connection)
      ? runtime.names().filter((name) => matchesPattern(trigger.connection, name))
      : [
          trigger.connection,
        ];
    const bindings: Binding[] = [];
    for (const connection of connections) {
      const manifest = runtime.current(connection)?.manifest;
      const events = manifest
        ? Object.keys(manifest.events).filter((name) => matchesPattern(trigger.event, name))
        : [];
      for (const event of events) {
        bindings.push(
          this.bind(trigger, {
            connection,
            event,
            observed: false,
          }),
        );
      }
      if (events.length > 0) {
        continue;
      }
      const observed = manifest !== undefined && couldBeObserved(trigger);
      // A pattern that names an event by name skips the connections that lack it.
      if (observed || !wild) {
        bindings.push(
          this.bind(trigger, {
            connection,
            event: trigger.event,
            observed,
          }),
        );
      }
    }
    return bindings;
  }

  /** Looks at the connections again, and makes the listen loops match the bindings the triggers have. */
  private sync(): Promise<void> {
    const run = this.syncing.catch(() => undefined).then(() => this.syncNow());
    this.syncing = run.catch(() => undefined);
    return run;
  }

  private async syncNow(): Promise<void> {
    if (!this.started || this.controller.signal.aborted) {
      return;
    }
    const wanted = new Map<string, Binding>();
    const misfits = new Map<
      string,
      {
        binding: Binding;
        reason: string;
      }
    >();
    for (const trigger of this.triggers.values()) {
      for (const binding of this.bindingsOf(trigger)) {
        // A pattern's streams, and any observed one, are fitted here: one that does
        // not fit is left out and reported, and must not keep an observation waiting
        // for a listener that will never come.
        const reason = isWild(trigger) || binding.observed ? this.misfitOf(binding) : undefined;
        if (reason === undefined) {
          wanted.set(binding.key, binding);
          continue;
        }
        misfits.set(binding.key, {
          binding,
          reason,
        });
      }
    }
    const gone = [
      ...this.loops.values(),
    ].filter((loop) => wanted.get(loop.binding.key) !== loop.binding);
    for (const loop of gone) {
      this.loops.delete(loop.binding.key);
      loop.controller.abort();
    }
    await Promise.all(gone.map((loop) => loop.done));
    this.wanted = wanted;
    this.misfits = misfits;
    await this.observer.setBindings(
      [
        ...wanted.values(),
      ].filter((binding) => binding.observed),
    );
    for (const binding of wanted.values()) {
      if (!this.loops.has(binding.key)) {
        await this.begin(binding);
      }
    }
    this.diagnose();
  }

  /**
   * Why a trigger does not fit one of the events it matched, or nothing when
   * it does. That stream is left out and reported; the trigger's others run.
   */
  private misfitOf(binding: Binding): string | undefined {
    if (this.shapes.has(binding)) {
      return undefined;
    }
    try {
      this.fit(binding);
      return undefined;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** Why a trigger hears nothing from a connection it observes, or nothing when it can. */
  private unobservable(binding: Binding): string | undefined {
    const view = this.observer.view(binding.connection);
    if (view?.reason !== undefined) {
      return view.reason;
    }
    const unmatched = view?.plan && unmatchedBy(binding.event, view.plan);
    return unmatched
      ? `trigger '${binding.trigger.id}' hears nothing from connection '${binding.connection}': ${unmatched}`
      : undefined;
  }

  /**
   * Reports each trigger that cannot hear from a connection it names, once per
   * reason: on the stream as `trigger_unobservable`, and to `onError`.
   */
  private diagnose(): void {
    const now = new Map<
      string,
      Binding & {
        reason: string;
      }
    >();
    for (const binding of this.wanted.values()) {
      const reason = binding.observed ? this.unobservable(binding) : undefined;
      if (reason !== undefined) {
        now.set(binding.key, {
          ...binding,
          reason,
        });
      }
    }
    for (const { binding, reason } of this.misfits.values()) {
      now.set(binding.key, {
        ...binding,
        reason,
      });
    }
    for (const key of [
      ...this.diagnosed.keys(),
    ]) {
      if (!now.has(key)) {
        this.diagnosed.delete(key);
      }
    }
    for (const [key, found] of now) {
      if (this.diagnosed.get(key) === found.reason) {
        continue;
      }
      this.diagnosed.set(key, found.reason);
      this.options.runtime.emit({
        type: 'trigger_unobservable',
        data: {
          connection: found.connection,
          trigger: found.trigger.id,
          event: found.trigger.event,
          reason: found.reason,
        },
      });
      this.report(found.trigger.id, new Error(found.reason));
    }
  }

  /** Redeliver what the binding left in its inbox, then listen. */
  private async begin(binding: Binding): Promise<void> {
    const { trigger } = binding;
    await this.withTrigger(trigger, async () => {
      await this.redeliver(binding);
      await this.anchor(binding);
    });
    // Removed while it was starting: `remove` found no loop to stop, so none starts.
    if (this.triggers.get(trigger.id) !== trigger) {
      return;
    }
    const controller = new AbortController();
    const stop = (): void => controller.abort();
    this.controller.signal.addEventListener('abort', stop, {
      once: true,
    });
    if (this.controller.signal.aborted) {
      stop();
    }
    this.loops.set(binding.key, {
      binding,
      controller,
      done: this.listenLoop(binding, controller.signal),
    });
  }

  /** Say on the stream that this event will not be tried again, and which one it was. */
  private gaveUp(
    trigger: ConnectionTrigger,
    event: ConnectionEventInit & {
      readonly connection: string;
    },
    why: {
      attempts: number;
      error: string;
    },
  ): void {
    this.options.runtime.emit({
      type: 'trigger_gave_up',
      data: {
        connection: event.connection,
        trigger: trigger.id,
        event,
        ...why,
      },
    });
  }

  private report(trigger: string, error: unknown): void {
    if (this.options.onError) {
      this.options.onError(trigger, error);
      return;
    }
    console.warn(`[noetic] trigger '${trigger}':`, error);
  }

  private async redeliver(binding: Binding): Promise<void> {
    const { trigger } = binding;
    const keys = await this.options.storage.list(`${binding.base}/inbox/`);
    for (const key of keys) {
      const parsed = InboxEntrySchema.safeParse(await this.options.storage.get(key));
      if (!parsed.success && this.triggers.get(trigger.id) === trigger) {
        await this.options.storage.delete(key);
        continue;
      }
      if (parsed.success && this.triggers.get(trigger.id) === trigger) {
        this.deliver(binding, parsed.data, key);
      }
    }
  }

  private async listenLoop(binding: Binding, signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted) {
      try {
        const ended = await this.listenOnce(binding, signal);
        if (ended) {
          attempt = 0;
        }
      } catch (e) {
        this.report(binding.trigger.id, e);
      }
      if (signal.aborted) {
        return;
      }
      await wait((this.options.relistenDelayMs ?? backoffMs)(attempt), signal);
      attempt += 1;
    }
  }

  /** The stream a binding reads: its connection's event, or its connection's observation. */
  private async open(binding: Binding, signal: AbortSignal): Promise<EventStream> {
    const { trigger } = binding;
    if (binding.observed) {
      return this.observer.listen(binding, {
        signal,
      });
    }
    return this.options.runtime.listenRaw(binding.connection, {
      event: binding.event,
      arguments: trigger.arguments,
      cursor: await this.cursorOf(binding),
      signal,
      // A source's `emit` waits to hear the event is in the inbox.
      stores: true,
      checkpoint: async (cursor) => {
        const moved = await this.withTrigger(trigger, () => this.advance(binding, cursor));
        if (!moved) {
          throw new Error(`Trigger '${trigger.id}' is stopped.`);
        }
      },
    });
  }

  /** Listens until the stream ends. Returns whether it got as far as listening. */
  private async listenOnce(binding: Binding, signal: AbortSignal): Promise<boolean> {
    const stream = await this.open(binding, signal);
    try {
      // A connection that was not connected when the trigger was first checked
      // is by now. A trigger that does not fit it reads no event: the fault is
      // the trigger's, and no event should be marked failed for it.
      if (!this.shapes.has(binding)) {
        this.fit(binding);
      }
      await stream.ready;
      for await (const message of stream) {
        if (signal.aborted) {
          break;
        }
        if (message.type === 'event') {
          // In hand from here: storing the event and saying when the next is due come
          // before its turn exists, and `idle()` must not take that gap for rest.
          this.handling += 1;
          try {
            await this.handle(binding, message.event);
          } catch (e) {
            message.stored?.(e);
            throw e;
          } finally {
            this.handling -= 1;
          }
          message.stored?.();
          continue;
        }
        this.options.runtime.emit({
          type: 'stream_changed',
          data: {
            connection: binding.connection,
            event: binding.event,
            change: message.type === 'gap' ? 'gap' : 'ended',
            reason: message.reason,
          },
        });
        if (message.type === 'terminated') {
          break;
        }
      }
    } finally {
      await stream.close();
    }
    return true;
  }

  private async handle(binding: Binding, init: ConnectionEventInit): Promise<void> {
    const { trigger, base } = binding;
    const storage = this.options.storage;
    const inboxKey = `${base}/inbox/${encodeURIComponent(init.id)}`;
    const seenKey = `${base}/seen/${encodeURIComponent(init.id)}`;
    if ((await storage.get(seenKey)) !== null) {
      await this.advance(binding, init.cursor);
      return;
    }
    const held = InboxEntrySchema.safeParse(await storage.get(inboxKey));
    if (held.success) {
      this.deliver(binding, held.data, inboxKey);
      await this.advance(binding, init.cursor);
      return;
    }
    let entry: InboxEntry | undefined;
    try {
      entry = await this.entryFor(binding, init);
    } catch (e) {
      // It may be the event (a filter that throws on it) or the moment (a blob
      // that could not be stored just now). So it is tried again: the cursor is not
      // moved, the sender is told the event was not stored, and the stream is read
      // again from where it was. After a few tries it is given up on, rather than
      // re-read from the same cursor forever. A payload of the wrong shape is
      // wrong every time, so it is given up on at once.
      const tries = (this.entryTries.get(inboxKey) ?? 0) + 1;
      if (!(e instanceof Misfit) && tries < ENTRY_ATTEMPTS) {
        this.entryTries.set(inboxKey, tries);
        throw e;
      }
      this.entryTries.delete(inboxKey);
      this.report(trigger.id, e);
      const error = e instanceof Error ? e.message : String(e);
      this.gaveUp(
        trigger,
        {
          ...init,
          connection: binding.connection,
        },
        {
          attempts: tries,
          error,
        },
      );
      await storage.set(seenKey, {
        failed: error,
      });
      await this.advance(binding, init.cursor);
      return;
    }
    this.entryTries.delete(inboxKey);
    if (!entry) {
      await this.advance(binding, init.cursor);
      return;
    }
    await storage.set<InboxEntry>(inboxKey, entry);
    this.deliver(binding, entry, inboxKey);
    await this.advance(binding, init.cursor);
    this.options.runtime.emit({
      type: 'connection_event',
      data: {
        connection: binding.connection,
        trigger: trigger.id,
        event: entry.event,
      },
    });
  }

  /** The inbox entry for an event, or `undefined` when the trigger's filter rejects it. */
  private async entryFor(
    binding: Binding,
    init: ConnectionEventInit,
  ): Promise<InboxEntry | undefined> {
    const { trigger, connection } = binding;
    const runtime = this.options.runtime;
    const compiled = this.compiled.get(trigger.id) ?? {};
    const misfit = this.shapes.get(binding)?.(init.payload);
    if (misfit) {
      throw new Misfit(`Event '${init.id}' is not what trigger '${trigger.id}' takes: ${misfit}`);
    }
    const stamped: ConnectionEvent = {
      ...init,
      connection,
    };
    const field = binding.observed
      ? undefined
      : runtime.current(connection)?.manifest.events[binding.event]?.thread;
    const threadId =
      (await threadOf(trigger, compiled, stamped)) ?? naturalThread(stamped, field) ?? trigger.id;
    const payload = await runtime.admit(connection, init.payload, {
      threadId,
      executionId: `trigger:${trigger.id}`,
    });
    const event: ConnectionEvent = {
      ...stamped,
      payload,
    };
    if (!(await lets(trigger, compiled, event))) {
      return undefined;
    }
    return {
      event,
      threadId,
      input: await inputOf(trigger, compiled, event),
      messageId: `${connection}:${trigger.id}:${init.id}`,
    };
  }

  private async advance(binding: Binding, cursor: string | null): Promise<void> {
    if (cursor === null) {
      return;
    }
    await this.options.storage.set(`${binding.base}/cursor`, cursor);
    if (this.options.runtime.current(binding.connection)?.schedule) {
      await this.options.onSchedule?.();
    }
  }

  private deliver(slot: Slot, entry: InboxEntry, inboxKey: string): void {
    const { trigger } = slot;
    if (entry.failure || this.active.get(inboxKey) === trigger) {
      return;
    }
    this.active.set(inboxKey, trigger);
    const previous = this.threads.get(entry.threadId) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        await this.deliverWithRetry(slot, entry, inboxKey);
      } catch (e) {
        this.report(trigger.id, e);
      } finally {
        if (this.active.get(inboxKey) === trigger) {
          this.active.delete(inboxKey);
        }
        if (this.threads.get(entry.threadId) === next) {
          this.threads.delete(entry.threadId);
        }
      }
    });
    this.threads.set(entry.threadId, next);
  }

  /** Keep the inbox entry until a receipt lands, or mark it failed for replay. */
  private async deliverWithRetry(slot: Slot, entry: InboxEntry, inboxKey: string): Promise<void> {
    const { trigger } = slot;
    const { storage } = this.options;
    const seenKey = `${slot.base}/seen/${encodeURIComponent(entry.event.id)}`;
    let isSeen: boolean | undefined;
    const signal = this.controller.signal;
    const stopped = (): boolean => signal.aborted || this.triggers.get(trigger.id) !== trigger;
    let error = '';
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS && !stopped(); attempt++) {
      const failed = await this.tryDeliver(trigger, entry, async () => {
        isSeen ??= (await storage.get(seenKey)) !== null;
        return isSeen;
      });
      // A turn that finished during shutdown still gets its receipt.
      if (stopped() && failed) {
        return;
      }
      if (!failed) {
        await this.keepOutcome(trigger, async () => {
          if (!isSeen) {
            await storage.set(seenKey, {
              status: 'delivered',
              messageId: entry.messageId,
              threadId: entry.threadId,
            });
          }
          await storage.delete(inboxKey);
        });
        return;
      }
      error = failed.error instanceof Error ? failed.error.message : String(failed.error);
      this.report(trigger.id, failed.error);
      if (attempt === MAX_DELIVERY_ATTEMPTS) {
        const saved = await this.keepOutcome(trigger, () =>
          storage.set(inboxKey, {
            ...entry,
            failure: {
              status: 'failed',
              attempts: attempt,
              error,
            },
          }),
        );
        if (saved) {
          this.gaveUp(trigger, entry.event, {
            attempts: attempt,
            error,
          });
        }
        return;
      }
      await wait((this.options.redeliverDelayMs ?? backoffMs)(attempt - 1), signal);
    }
  }

  /** One delivery, unless the event has its receipt. Resolves with what went wrong, or nothing. */
  private async tryDeliver(
    trigger: ConnectionTrigger,
    entry: InboxEntry,
    isSeen: () => Promise<boolean>,
  ): Promise<
    | {
        error: unknown;
      }
    | undefined
  > {
    try {
      if (await isSeen()) {
        return undefined;
      }
      await this.options.deliver({
        trigger: trigger.id,
        connection: entry.event.connection,
        threadId: entry.threadId,
        messageId: entry.messageId,
        input: entry.input,
        event: entry.event,
      });
      return undefined;
    } catch (error) {
      return {
        error,
      };
    }
  }

  /**
   * Writes an outcome behind the trigger's other work, which removal waits on.
   * Resolves whether it was written.
   */
  private async keepOutcome(
    trigger: ConnectionTrigger,
    write: () => Promise<void>,
  ): Promise<boolean> {
    try {
      return (await this.withTrigger(trigger, write, true)) !== undefined;
    } catch (e) {
      this.report(trigger.id, e);
      return false;
    }
  }
}

/** The thread a trigger names for an event, by its function or its expression. */
async function threadOf(
  trigger: ConnectionTrigger,
  compiled: CompiledTrigger,
  event: ConnectionEvent,
): Promise<string | undefined> {
  if (typeof trigger.thread === 'function') {
    return trigger.thread(event);
  }
  if (!compiled.thread) {
    return undefined;
  }
  const value = await computeMaybe(compiled.thread, {
    event,
  });
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Whether a trigger's filter lets an event through. */
async function lets(
  trigger: ConnectionTrigger,
  compiled: CompiledTrigger,
  event: ConnectionEvent,
): Promise<boolean> {
  if (typeof trigger.filter === 'function') {
    return trigger.filter(event);
  }
  if (!compiled.filter) {
    return true;
  }
  return passes(compiled.filter, {
    event,
  });
}

/** The message a trigger starts its turn with. An expression's value that is not text is sent as JSON. */
async function inputOf(
  trigger: ConnectionTrigger,
  compiled: CompiledTrigger,
  event: ConnectionEvent,
): Promise<string> {
  if (typeof trigger.input === 'function') {
    return trigger.input(event);
  }
  if (!compiled.input) {
    return '';
  }
  const value = await compute(compiled.input, {
    event,
  });
  return typeof value === 'string' ? value : JSON.stringify(value);
}

//#endregion
