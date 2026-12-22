/** Decides whether a model answer the loop cannot use is asked for again. */

import type { Item } from '@noetic-tools/types';
import { hasUsableResponseOutput, providerTerminalError } from './model-stream';

//#region Types

interface Attempt {
  round: number;
  /** How many answers in a row the loop has rejected. */
  rejected: number;
  emitIfAllowed: (eventType: string, data: Record<string, unknown>) => void;
}

export type Recovery =
  | {
      kind: 'continue';
      /** `rejected`, this answer included. */
      rejected: number;
    }
  | {
      kind: 'ok';
    };

//#endregion

//#region Helpers

const MAX_RECOVERY_CONTINUATIONS = 3;

const OK: Recovery = {
  kind: 'ok',
};

/** Ask again, or throw once the loop has asked as often as it may. */
function rejectAnswer(
  { round, rejected, emitIfAllowed }: Attempt,
  failure: {
    status: string;
    message: string;
  },
): Recovery {
  const recoverable = rejected < MAX_RECOVERY_CONTINUATIONS;
  emitIfAllowed('model_call_failed', {
    round,
    status: failure.status,
    error: failure.message,
    recoverable,
  });
  if (!recoverable) {
    throw new Error(failure.message);
  }
  const next = rejected + 1;
  emitIfAllowed('model_call_recovery_continue', {
    round,
    status: failure.status,
    attempt: next,
    maxAttempts: MAX_RECOVERY_CONTINUATIONS,
  });
  return {
    kind: 'continue',
    rejected: next,
  };
}

//#endregion

//#region Public API

/** Reject a response the provider ended as failed, cancelled or incomplete. */
export function recoverFromProviderError(sdkResponse: unknown, attempt: Attempt): Recovery {
  const terminalError = providerTerminalError(sdkResponse);
  return terminalError ? rejectAnswer(attempt, terminalError) : OK;
}

/** Reject a completed response with nothing in it. */
export function recoverFromEmptyOutput(
  sdkResponse: unknown,
  roundItems: ReadonlyArray<Item>,
  attempt: Attempt,
): Recovery {
  return hasUsableResponseOutput(sdkResponse, roundItems)
    ? OK
    : rejectAnswer(attempt, {
        status: 'completed',
        message: 'LLM response completed with no output items',
      });
}

//#endregion
