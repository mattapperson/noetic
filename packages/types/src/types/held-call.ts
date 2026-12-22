import type { AgentScope } from './agent-scope';

/**
 * @public A tool call left open for a person (spec 08 § Held tool calls). Listed by
 * `harness.pending()` and carried by the `tool_call_held` event.
 */
export interface HeldCall {
  readonly callId: string;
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
   * ({@link question}); `{ output }` answers it, `deny` declines it.
   */
  readonly reason: 'approval' | 'result' | 'outcome' | 'question';
  /** Epoch ms after which the hold runs out. */
  readonly dueAt?: number;
  /** What happens then: `deny` (the default) or `keep`. */
  readonly onDue?: 'deny' | 'keep';
  /** What a tool passed to `hold()`, for whoever answers. */
  readonly request?: unknown;
  /** The question, on a call held with `reason: 'question'`. */
  readonly question?: HeldQuestion;
  /**
   * The nested agent that asked (spec 08 § Nested agents), when it was not the
   * step's own agent. The held call is still the run's to answer: its event is
   * never scoped, so every host that answers held calls sees it.
   */
  readonly scope?: AgentScope;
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
