import type { ModelParams } from './common';
import type { ConnectionOperationInfo } from './connection';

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
