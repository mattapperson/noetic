import type { Context, ExecuteStepFn } from '@noetic-tools/types';

/**
 * Runs once a step's result has been recorded, or has not. `failed` tells an attempt
 * that threw from one that succeeded without being stored. `error` is what it threw.
 */
export type RecordedCleanup = (stored: boolean, failed: boolean, error?: unknown) => Promise<void>;

/** What a kind handler needs beyond the step and its input. */
export interface StepKindScope<TContext> {
  /** The step's own lane — the context its body runs in. */
  stepCtx: Context<TContext>;
  /** The dispatching context, which carries the layers and the harness. */
  baseCtx: Context;
  /** Joins a decision completion to its step's lifecycle events. */
  invocationId?: string;
  /** The ledger key `execute()` resolved for this dispatch. */
  ledgerKey: string | undefined;
  /** Release a handler's recovery resources once its result has been recorded, or it failed. */
  onRecorded(cleanup: RecordedCleanup): void;
  /** Re-enters `execute()` for nested steps. */
  executeStep: ExecuteStepFn;
}
