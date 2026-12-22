import type { HeldCall } from '@noetic-tools/types';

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
