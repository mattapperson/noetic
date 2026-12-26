import type { Context, HeldCall, SteeringDecision } from '@noetic-tools/types';

/** How the approval stage settled a call, as recorded on its `tool.call` span. */
export const ApprovalOutcome = {
  Approved: 'approved',
  Denied: 'denied',
  /** A call with no id ran unapproved, because no approver is set and it cannot be held. */
  NoneConfigured: 'none_configured',
} as const;

export type ApprovalOutcome = (typeof ApprovalOutcome)[keyof typeof ApprovalOutcome];

/** @internal What one model-requested tool call produced. */
export interface ToolCallResult {
  output: string;
  result?: unknown;
  error?: boolean;
  /** Set when the tool declares `needsApproval` and the call reached the approver. */
  approval?: ApprovalOutcome;
  /**
   * Set when the call is held for a person (spec 08 § Held tool calls): it has no
   * result yet, and `output` is empty.
   */
  held?: HeldCall;
  /** The call was held and is now settled: its record can be dropped. */
  settled?: boolean;
  /** The tool's body ran (and its UI showed the call), whether it returned or threw. */
  ran?: boolean;
  /** The id of the result item this call appended, kept so a replay appends the same. */
  itemId?: string;
  /**
   * A `durable` tool ran under an intent record. The caller drops it once the
   * result is on record; until then a resumed run treats the call as started.
   */
  armed?: boolean;
}

/** @internal How an approval was settled, and the decision that settled it. */
export interface ToolApproval {
  outcome: ApprovalOutcome;
  decision: SteeringDecision;
}

/**
 * @internal What an earlier run of a call means for this one, whatever the approval
 * rule says now: ask for approval (a held record may already carry the answer), or
 * refuse as the person did.
 */
export type EarlierApproval =
  | {
      kind: 'ask';
      /** The held record is for this call as it is now, so its answer applies. */
      matched: boolean;
    }
  | {
      kind: 'refused';
      approval: ToolApproval;
    };

/** @internal What a tool's body needs to ask for approval as its call did before. */
export interface ToolCallHold {
  /** The id the call's held record is under. */
  readonly recordId: string;
  /** The held record is for this very call, so its answer applies. */
  readonly matched: boolean;
  /** What the body's own ask left, when it was the body that asked. */
  readonly earlier?: EarlierApproval;
}
/** @internal See `ContextImpl.placeOfAsk`. */
export interface PlaceOfAsk<C extends Context = Context> {
  /** A hash of `path`. */
  readonly id: string;
  readonly path: string;
  readonly ctx: C;
  /** Run `work`, which may wait for a person. */
  ask<T>(work: (ctx: C) => Promise<T>): Promise<T>;
  leave(): void;
}
