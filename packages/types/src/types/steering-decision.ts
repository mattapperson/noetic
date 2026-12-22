/** @public Enumeration of actions a steering rule can take on a tool call or model response. */
export const SteeringAction = {
  Allow: 'allow',
  Deny: 'deny',
  Guide: 'guide',
  /**
   * Leave the call open for a person. Only the harness approver
   * (`approveToolCall`) may answer it; from a steering rule it is a denial.
   */
  Hold: 'hold',
} satisfies Record<string, string>;

export type SteeringAction = (typeof SteeringAction)[keyof typeof SteeringAction];

/** @public Result of evaluating steering rules: an action and optional guidance message. */
export interface SteeringDecision {
  action: SteeringAction;
  guidance?: string;
  /** With `hold`: epoch ms after which the hold runs out. */
  dueAt?: number;
  /**
   * With `hold` and `dueAt`: what happens when it runs out. `deny` (the default)
   * refuses the call; `keep` leaves it held.
   */
  onDue?: 'deny' | 'keep';
}
