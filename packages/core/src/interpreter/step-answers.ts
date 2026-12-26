/** Keeping what a person answered about a step's work until the step's result is on record. */

import type { Context, ContextData } from '@noetic-tools/types';
import type { ContextImpl } from '../runtime/context-impl';
import { tidyUp } from '../runtime/durable/turn-storage';
import type { RecordedCleanup } from './step-scope';
import { runStopIn } from './turn-ending';
import { isContextImpl } from './typeguards';

/**
 * Whether a run that comes back does the step on `ctx` again, once an attempt at it ended so: the
 * step was cut off, or keeps no record. An error of the step's own is another matter: trying again
 * is new work.
 */
export function isDoneAgain(
  ctx: Context<ContextData>,
  [stored, failed, error]: Parameters<RecordedCleanup>,
): boolean {
  if (stored || !isContextImpl(ctx) || !ctx.ledger) {
    return false;
  }
  return !failed || ctx.aborted || runStopIn(error, ctx) !== undefined;
}

/**
 * Keeps the answers that the step on `lane` goes on with. A run that is cut off before the step is
 * on record finds them there, so nobody is asked twice (spec 08 § Held tool calls).
 */
export function keepStepAnswers(
  lane: ContextImpl | null,
  onRecorded: (cleanup: RecordedCleanup) => void,
): void {
  if (!lane?.ledger) {
    return;
  }
  const kept = new Set<string>();
  lane.keepAnswersWith((holdId, drop) => {
    if (kept.has(holdId)) {
      return;
    }
    kept.add(holdId);
    onRecorded(async (...end) => {
      kept.delete(holdId);
      if (!isDoneAgain(lane, end)) {
        // With the result on record, one that stays asks nobody and gives nothing any more.
        await (end[0] ? tidyUp(drop) : drop());
      }
    });
  });
}
