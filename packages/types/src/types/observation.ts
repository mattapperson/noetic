/**
 * Observed connections (spec 35 § Observed connections): how a trigger starts
 * turns from a connection that reports no events. The harness reads the
 * connection's records on an interval by an **observation plan**, compares
 * them with what it saw last, and delivers each difference to the trigger as
 * a `record.created`, `record.updated` or `record.deleted` event.
 *
 * A plan is data. It names read operations only; a model may write it once,
 * and the harness checks it and runs it without a model.
 */

import { z } from 'zod';
import type { ModelParams } from './common';
import type { ConnectionOperationInfo } from './connection';

//#region Constants

/** @public How often an observed connection is read when neither a trigger nor its plan says. */
export const DEFAULT_OBSERVATION_INTERVAL_MS = 3e5;

/** @public The most pages of one listing a plan reads when it names no `maxPages`. */
export const DEFAULT_OBSERVATION_MAX_PAGES = 20;

/** @public What can happen to an observed record. */
export const ObservedChange = {
  Created: 'created',
  Updated: 'updated',
  Deleted: 'deleted',
} as const;

/** @public One of `ObservedChange`. */
export type ObservedChange = (typeof ObservedChange)[keyof typeof ObservedChange];

/** @public The collection name that stands for every collection: `record.created` and its kin. */
export const OBSERVED_RECORD = 'record';

//#endregion

//#region Plans

/** @public One read operation a plan calls, with the arguments it always passes. */
export interface ObservationRead {
  /** An operation of the connection that has no effects. */
  readonly op: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
}

/** @public How a plan reads a listing that comes in pages. */
export type ObservationPagination =
  | {
      /** The listing returns a cursor for its next page. */
      readonly kind: 'cursor';
      /** The argument the cursor is passed back as. */
      readonly argument: string;
      /** Where the next cursor is in the output, as a dotted path. Absent or empty there: the last page. */
      readonly next: string;
      /** Default `DEFAULT_OBSERVATION_MAX_PAGES`. */
      readonly maxPages?: number;
    }
  | {
      /** The listing takes a page number. An empty page is the last. */
      readonly kind: 'page';
      /** The argument the page number is passed as. */
      readonly argument: string;
      /** The first page's number. Default 1. */
      readonly start?: number;
      /** Default `DEFAULT_OBSERVATION_MAX_PAGES`. */
      readonly maxPages?: number;
    };

/** @public One kind of record a plan watches. */
export interface ObservationCollection {
  /**
   * What the records are (`'project'`, `'message'`): lowercase letters, digits,
   * `_` and `-`. A trigger can name it in its event: `project.created`.
   */
  readonly name: string;
  /** The operation that lists the records. */
  readonly list: ObservationRead;
  /** Where the array of records is in the listing's output, as a dotted path. Absent: the output itself. */
  readonly items?: string;
  /** Where a record's identity is, as a dotted path. It must be a string or a number, and stay the same for the record's life. */
  readonly id: string;
  readonly pagination?: ObservationPagination;
  /** The fields that count as a change, as dotted paths. Absent: every field. */
  readonly watch?: ReadonlyArray<string>;
  /** Fields that never count as a change (a view count, a "last seen"), as dotted paths. */
  readonly ignore?: ReadonlyArray<string>;
  /**
   * The listing gives every record there is, so one that is missing from it is
   * gone. Only then is `record.deleted` reported. Default false. A listing cut
   * short at `maxPages` reports no deletions that round.
   */
  readonly complete?: boolean;
  /** How to fetch more about one record; its output is the event's `detail`. */
  readonly detail?: ObservationRead & {
    /** The argument the record's id is passed as. */
    readonly idArgument: string;
  };
}

/** @public Which read operations to call to watch a connection, and how to read what they return. */
export interface ObservationPlan {
  readonly version: 1;
  readonly collections: ReadonlyArray<ObservationCollection>;
  /** How often to read, when no trigger says. At least one second. */
  readonly intervalMs?: number;
}

const PathSchema = z
  .string()
  .regex(/^[A-Za-z0-9_$@-]+(\.[A-Za-z0-9_$@-]+)*$/, 'a dotted path, such as "data.items"');

const ReadSchema = z.strictObject({
  op: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

const MaxPagesSchema = z.number().int().min(1).max(1e3).optional();

const PaginationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('cursor'),
    argument: z.string().min(1),
    next: PathSchema,
    maxPages: MaxPagesSchema,
  }),
  z.strictObject({
    kind: z.literal('page'),
    argument: z.string().min(1),
    start: z.number().int().optional(),
    maxPages: MaxPagesSchema,
  }),
]);

const CollectionSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9_-]*$/, 'lowercase letters, digits, "_" and "-"')
    .refine((name) => name !== OBSERVED_RECORD, `"${OBSERVED_RECORD}" names every collection`),
  list: ReadSchema,
  items: PathSchema.optional(),
  id: PathSchema,
  pagination: PaginationSchema.optional(),
  watch: z.array(PathSchema).min(1).optional(),
  ignore: z.array(PathSchema).optional(),
  complete: z.boolean().optional(),
  detail: ReadSchema.extend({
    idArgument: z.string().min(1),
  }).optional(),
});

/** @public Zod schema for `ObservationPlan`. A plan from a model or from storage is parsed with it before use. */
export const ObservationPlanSchema: z.ZodType<ObservationPlan> = z.strictObject({
  version: z.literal(1),
  collections: z.array(CollectionSchema).max(50),
  intervalMs: z.number().int().min(1e3).optional(),
});

//#endregion

//#region Triggers

/**
 * @public
 * How a trigger watches a connection that has no event for it. Every field is
 * optional; a trigger with none is still observed where it can be.
 */
export interface TriggerObservation {
  /**
   * How often the connection is read, in ms. Triggers that share a connection
   * share one observation, read at the shortest interval among them. Default:
   * the plan's `intervalMs`, else `DEFAULT_OBSERVATION_INTERVAL_MS`.
   */
  readonly intervalMs?: number;
  /**
   * What this trigger hears of the records already there the first time it
   * sees the connection. `'skip'` (default): nothing, they are the baseline.
   * `'emit'`: a `record.created` for each.
   */
  readonly baseline?: 'skip' | 'emit';
  /** Words for whoever writes the plan: what counts as a record here, which changes matter. */
  readonly instructions?: string;
  /**
   * Plans supplied by the host, by connection name. A connection with a plan
   * here needs no model. A supplied plan is checked like a generated one, and
   * may also name an operation that does not say whether it has effects.
   */
  readonly plans?: Readonly<Record<string, ObservationPlan>>;
}

/** @public Zod schema for `TriggerObservation`, as a stored trigger carries it. */
export const TriggerObservationSchema: z.ZodType<TriggerObservation> = z.object({
  intervalMs: z.number().positive().optional(),
  baseline: z
    .enum([
      'skip',
      'emit',
    ])
    .optional(),
  instructions: z.string().optional(),
  plans: z.record(z.string(), ObservationPlanSchema).optional(),
});

/** @public The payload of `record.created`, `record.updated` and `record.deleted`. */
export interface ObservedRecord<R = unknown> {
  /** The plan collection the record belongs to. */
  readonly collection: string;
  readonly id: string;
  /** The record as the listing gave it. Absent for a deleted record. */
  readonly record?: R;
  /** What the plan's `detail` operation returned for it, when the plan has one. */
  readonly detail?: unknown;
}

//#endregion

//#region Planner

/** @public What a planner is asked: write a plan for one connection. */
export interface ObservationPlanRequest {
  readonly connection: string;
  /** The connection's read operations. A plan may name no other. */
  readonly operations: ReadonlyArray<ConnectionOperationInfo>;
  /** The events the triggers on this connection ask for (`'*'`, `'record.*'`, `'message.created'`). */
  readonly events: ReadonlyArray<string>;
  /** The triggers' `observation.instructions`. */
  readonly instructions: ReadonlyArray<string>;
  /** What was wrong with the plan returned last time, when this is a second try. */
  readonly problems: ReadonlyArray<string>;
  readonly signal: AbortSignal;
}

/**
 * @public
 * Writes an observation plan. Its answer is parsed with `ObservationPlanSchema`
 * and checked against the connection before anything is run, so it may be a
 * model's raw output.
 */
export type ObservationPlanner = (request: ObservationPlanRequest) => Promise<unknown>;

/** @public A model the harness asks for plans, through its own provider. */
export interface ObservationPlannerModel {
  readonly model: string;
  readonly params?: ModelParams;
}

/** @public The harness's `triggerObservation` option. */
export interface TriggerObservationConfig {
  /**
   * Who writes a plan for a connection no trigger supplies one for: a function,
   * or a model the harness calls. Without it such a connection is reported as
   * not observable.
   */
  readonly planner?: ObservationPlanner | ObservationPlannerModel;
  /**
   * `'timer'` (default): the harness reads observed connections on its own
   * timers while its process lives. `'manual'`: it reads them only when the
   * host calls `harness.runDueObservations()`, as a host that wakes for a
   * bounded time does.
   */
  readonly schedule?: 'timer' | 'manual';
  /** The interval for triggers and plans that name none. Default `DEFAULT_OBSERVATION_INTERVAL_MS`. */
  readonly intervalMs?: number;
}

//#endregion

//#region Running and status

/** @public Bounds on one `harness.runDueObservations()`. */
export interface RunDueObservationsOptions {
  /** Stop starting new reads after this long, in ms. Default 20 000. A read in hand finishes. */
  readonly budgetMs?: number;
  /**
   * The most read operations to call. Default 100. A page of a listing always
   * moves on by one record, so a run may go one call past it.
   */
  readonly maxCalls?: number;
  readonly signal?: AbortSignal;
}

/** @public What one observation did in a run. */
export interface ObservationRun {
  readonly connection: string;
  /**
   * `baseline`: the first reading, which reports nothing. `checked`: read and
   * compared. `partial`: the budget ran out; the next run goes on from there.
   * `unobservable`: there is no plan that can be run. `failed`: a read
   * failed; `events` still counts what the rest of the round reported.
   */
  readonly outcome: 'baseline' | 'checked' | 'partial' | 'unobservable' | 'failed';
  /** Changes handed to triggers. */
  readonly events: number;
  /** Read operations called. */
  readonly calls: number;
  readonly reason?: string;
}

/** @public What `harness.runDueObservations()` did. */
export interface RunDueObservationsResult {
  /** One entry per observation that was due. */
  readonly ran: ReadonlyArray<ObservationRun>;
  /** Work is left that was due: call again, now or on the next wake. */
  readonly more: boolean;
  /** Epoch ms of the next reading, when there is one. */
  readonly nextDueAt?: number;
}

/** @public The state of a connection's observation. */
export interface ObservationStatus {
  /**
   * `missing`: no plan yet. `ready`. `stale`: the connection's manifest changed
   * since the plan was written, and it has not been written again. `failed`:
   * no plan that passes the checks could be had.
   */
  readonly plan: 'missing' | 'ready' | 'stale' | 'failed';
  readonly origin?: 'generated' | 'supplied';
  /** The first reading is done. */
  readonly baselined: boolean;
  readonly lastRunAt?: number;
  readonly nextDueAt?: number;
  /** What is wrong with the plan, when something is. */
  readonly problems?: ReadonlyArray<string>;
  /** Why the last reading could not read everything, when it could not. Gone after one that did. */
  readonly lastError?: string;
}

/** @public How one trigger hears from one connection (`harness.getTriggerStatus()`). */
export interface TriggerStatus {
  readonly trigger: string;
  readonly connection: string;
  /**
   * `events`: the connection's own events. `observation`: its records are
   * read and compared. `none`: neither is possible; `reason` says why.
   */
  readonly source: 'events' | 'observation' | 'none';
  /** The events listened for: the connection's event names, or the trigger's pattern over observed changes. */
  readonly events: ReadonlyArray<string>;
  readonly reason?: string;
  readonly observation?: ObservationStatus;
}

//#endregion
