/**
 * @public `native`: a decision model's own distribution. `estimated`: a chat
 * model's self-reported probabilities, which are not calibrated.
 */
export type DecisionSource = 'native' | 'estimated';

/** @public Decision metadata recorded on `ctx.lastStepMeta.decision`. */
export interface DecisionMeta {
  modelId: string;
  source: DecisionSource;
  /** Ids of refused questions. */
  refused: readonly string[];
}
