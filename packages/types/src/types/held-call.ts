import type { AgentScope } from './agent-scope';

/**
 * @public A tool call left open for a person (spec 08 § Held tool calls). Listed by
 * `harness.pending()` and carried by the `tool_call_held` event.
 */
export interface HeldCall {
  readonly callId: string;
  /**
   * Tells this question from any other one under the same `callId`. Pass it back in the decision
   * item: a copy of the decision that comes late then answers no question asked since. Absent on
   * one that an earlier release asked.
   */
  readonly questionId?: string;
  /** The tool's name. */
  readonly name: string;
  /** The validated arguments: exactly what the tool receives if the call is approved. */
  readonly args: unknown;
  /** Ties an answer to this exact call. Pass it back in the decision item. */
  readonly argsHash: string;
  /**
   * `approval`: the tool has not run. `result`: it ran and left its result open.
   * `outcome`: a `durable` tool was running when the host died, and nobody knows
   * whether its effect landed. `question`: a person is asked for input
   * ({@link question}); `{ output }` answers it, `deny` declines it. `path`: a path
   * of an `inParallel` with `onFailure: 'hold'` failed ({@link path}); `{ output }`
   * completes it, `allow` runs it again, `deny` leaves it failed.
   */
  readonly reason: 'approval' | 'result' | 'outcome' | 'question' | 'path';
  /** Epoch ms after which the hold runs out. */
  readonly dueAt?: number;
  /** What happens then: `deny` (the default) or `keep`. */
  readonly onDue?: 'deny' | 'keep';
  /** What a tool passed to `hold()`, for whoever answers. */
  readonly request?: unknown;
  /** The question, on a call held with `reason: 'question'`. */
  readonly question?: HeldQuestion;
  /** The path, on one held with `reason: 'path'`; `name` is its id and `args` is `null`. */
  readonly path?: ParallelPath;
  /**
   * The nested agent that asked (spec 08 § Nested agents), when it was not the
   * step's own agent. The held call is still the run's to answer: its event is
   * never scoped, so every host that answers held calls sees it.
   */
  readonly scope?: AgentScope;
}

/**
 * @public Where one path of an `inParallel` with `onFailure: 'hold'` stands (spec 03
 * § Open Graphs), as `harness.getStoredThread()` lists it.
 */
export interface ParallelPath {
  /** The path's id: its step's. */
  readonly id: string;
  /** What a decision names it by. Its `id` does too, unless two open graphs use that id. */
  readonly callId: string;
  /** The id of the `inParallel` step. */
  readonly parallel: string;
  readonly dependsOn: ReadonlyArray<string>;
  /**
   * - `pending`: waits for its dependencies, or for a place under `concurrency`.
   * - `running`: started, also while all it does is wait.
   * - `held`: it failed, and waits for a decision.
   * - `blocked`: a path it depends on, at any distance, is held ({@link blockedBy}).
   * - `done`: it completed, or a person completed it.
   * - `failed`: it failed, and a person left it so.
   * - `withdrawn`: a person took it out before it started.
   * - `skipped`: a path it depends on failed or was withdrawn ({@link blockedBy}).
   */
  readonly status:
    | 'pending'
    | 'running'
    | 'held'
    | 'blocked'
    | 'done'
    | 'failed'
    | 'withdrawn'
    | 'skipped';
  /** The id of the path in the way, on one that is `blocked` or `skipped`. */
  readonly blockedBy?: string;
  /** What it failed with, on one that is `held` or `failed`. */
  readonly error?: {
    readonly kind: string;
    readonly message: string;
  };
}

/**
 * @public A question put to a person (spec 08 § Held tool calls): a long task's
 * `input_required`, or a coding agent's `elicitation/create`.
 */
export interface HeldQuestion {
  /** What the person is asked. */
  readonly message: string;
  /**
   * A JSON Schema object the answer must match: `type: 'object'` with flat
   * `properties` (`string`, `number`, `integer`, `boolean`, optionally `enum`)
   * and `required`. Absent: any JSON value answers.
   */
  readonly schema?: Readonly<Record<string, unknown>>;
  /** A page the person is sent to instead of a form. */
  readonly url?: string;
}
