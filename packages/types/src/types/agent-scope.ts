/**
 * @public A nested agent an event belongs to: an agent step's subagent (spec 08
 * § Nested agents). The run's own output carries none, and the text, reasoning and
 * item streams leave scoped events out; the full stream keeps them.
 */
export interface AgentScope {
  /** Unique within the execution; stable for the agent's life. */
  readonly id: string;
  /** The nested agent that started this one; absent when the step's own agent did. */
  readonly parentId?: string;
  /** What the agent that started it calls it (`Explore`, `worker`). */
  readonly title?: string;
}
