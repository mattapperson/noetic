/**
 * Between two iterations of a `loop`: what its `until` predicate sees, and what a failed
 * iteration means for the loop.
 */

import type { ContextData } from '@noetic-tools/context';
import type {
  Context,
  ExecuteStepFn,
  Snapshot,
  Step,
  StepLoop,
  Until,
  UntilRun,
  Verdict,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticConfigError, isNoeticError } from '@noetic-tools/types';
import { NoeticEvent } from '../observability/genai-attributes';
import {
  cassetteCollectorOf,
  cassettePathOf,
  cassetteTurnOf,
  handleCassetteMiss,
  isCassetteTainted,
} from '../runtime/durable/cassette-helpers';
import type { CassetteTurnSession } from '../runtime/durable/cassette-policy';
import { canonicalizeValue, fingerprintRequest } from '../runtime/durable/cassette-policy';
import { forgetAnswers } from './execute-decide';
import { runStopIn, turnEndingIn } from './turn-ending';
import { isMutableContext } from './typeguards';

//#region Clock

/** Time a loop has run for, as its `until` predicate sees it: a replay reads the recorded time. */
export class LoopClock {
  private readonly startTime = Date.now();
  private readonly turn: CassetteTurnSession | undefined;
  private readonly loopPath: string;
  private lastReplayedElapsed = 0;
  private iterStartTime = this.startTime;

  constructor(
    private readonly ctx: Context,
    private readonly stepId: string,
  ) {
    this.loopPath = cassettePathOf(ctx);
    this.turn = cassetteCollectorOf(ctx) ? undefined : cassetteTurnOf(ctx);
  }

  /** The elapsed time at the end of iteration `iteration`, counted from 1. */
  elapsedAt(iteration: number): number {
    const elapsed = Date.now() - this.startTime;
    return this.turn ? this.cassetteElapsed(this.turn, iteration) : elapsed;
  }

  private cassetteElapsed(turn: CassetteTurnSession, iteration: number): number {
    const ctx = this.ctx;
    const stepId = this.stepId;
    const path = this.loopPath ? `${this.loopPath}/until#${iteration}` : `until#${iteration}`;
    const request = canonicalizeValue({
      iteration,
    });
    const lookup = turn.lookup({
      path,
      stepId,
      kind: 'loop_until',
      request,
      tainted: isCassetteTainted(ctx),
    });
    if (lookup.hit) {
      this.lastReplayedElapsed = frameworkCast<{
        elapsed: number;
      }>(lookup.entry.output).elapsed;
      this.iterStartTime = Date.now();
      return this.lastReplayedElapsed;
    }
    handleCassetteMiss({
      turn,
      ctx,
      path,
      stepId,
      reason: lookup.reason,
      expected: lookup.expected,
      actual: request,
      checkEffectGuard: false,
    });
    const elapsed = this.lastReplayedElapsed + (Date.now() - this.iterStartTime);
    turn.record({
      path,
      stepId,
      kind: 'loop_until',
      request,
      requestHash: fingerprintRequest(request),
      output: {
        elapsed,
      },
    });
    return elapsed;
  }
}

//#endregion

//#region Snapshot

function hasTextField(value: unknown): value is {
  text: unknown;
} {
  return typeof value === 'object' && value !== null && 'text' in value;
}

/** The text of an iteration's output: the output itself, its `text` field, or its JSON. */
function textOf(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }
  if (hasTextField(output)) {
    return String(output.text);
  }
  return output === undefined ? '' : JSON.stringify(output);
}

/** Builds what the `until` predicate sees after an iteration that returned `output`. */
export function snapshotOf<TContext>(
  ctx: Context<TContext>,
  output: unknown,
  progress: {
    /** Iterations so far, failed ones included. */
    iteration: number;
    stepCount: number;
    history: ReadonlyArray<unknown>;
    clock: LoopClock;
  },
): Snapshot {
  const baseCtx = frameworkCast<Context<ContextData>>(ctx);
  const lastText = textOf(output);
  const elapsed = progress.clock.elapsedAt(progress.iteration);
  return {
    stepCount: progress.stepCount,
    tokens: {
      ...ctx.tokens,
    },
    elapsed,
    cost: ctx.cost,
    heldCost: ctx.heldCost,
    lastOutput: output,
    lastText,
    history: [
      ...progress.history,
    ],
    depth: ctx.depth,
    lastStepMeta: isMutableContext(baseCtx) ? baseCtx.lastStepMeta : null,
  };
}

//#endregion

//#region Verdict

/**
 * Runs steps for an until predicate. A decide step forgets its earlier answers
 * first: each iteration is a new question even when the output and the
 * conversation length repeat, and decide's reuse within an execution would
 * otherwise hand back the first iteration's answer forever.
 */
export function untilRun<TContext>(ctx: Context<TContext>, executeStep: ExecuteStepFn): UntilRun {
  return {
    ctx: frameworkCast<Context>(ctx),
    executeStep: <C, I, O>(s: Step<C, I, O>, input: I, stepCtx: Context<C>): Promise<O> => {
      if (s.kind === 'decide') {
        forgetAnswers(frameworkCast<Context<ContextData>>(stepCtx), s.id);
      }
      return executeStep(s, input, stepCtx);
    },
  };
}

/**
 * A predicate that throws stops the loop, with two exceptions that propagate:
 * cancellation (spec 09), and a `NoeticConfigError`, which marks a broken
 * loop definition that a stop would pass off as done.
 */
export async function judge(until: Until, snapshot: Snapshot, run: UntilRun): Promise<Verdict> {
  try {
    return await until(snapshot, run);
  } catch (predicateError) {
    const ending = turnEndingIn(predicateError);
    if (ending) {
      throw ending;
    }
    if (isNoeticConfigError(predicateError)) {
      throw predicateError;
    }
    if (isNoeticError(predicateError) && predicateError.noeticError.kind === 'cancelled') {
      throw predicateError;
    }
    return {
      stop: true,
      reason: `Predicate error: ${predicateError instanceof Error ? predicateError.message : String(predicateError)}`,
    };
  }
}

/**
 * Adds a `loop.verdict` event to the enclosing span; loops open no span of
 * their own. Leaves out `feedback`, which can be large or sensitive.
 */
export function recordVerdict<TContext>(
  ctx: Context<TContext>,
  loop: string,
  iteration: number,
  verdict: Verdict,
): void {
  const attributes: Record<string, string | number | boolean> = {
    loop,
    iteration,
    stop: verdict.stop,
  };
  if (verdict.reason !== undefined) {
    attributes.reason = verdict.reason;
  }
  ctx.span.addEvent(NoeticEvent.LOOP_VERDICT, attributes);
}

/**
 * What the loop does about an iteration that failed: run it again, or go on from the
 * last successful output.
 *
 * @throws The error that ends the loop instead.
 */
export function recoverIteration<TContext, I, O>(
  step: StepLoop<TContext, I, O>,
  error: unknown,
  ctx: Context<TContext>,
): 'retry' | 'skip' {
  if (!step.onError || !isNoeticError(error)) {
    throw error;
  }
  // Cancellation is not a retriable error (spec 09): it must terminate
  // the loop promptly rather than be consumed by 'retry'/'skip'. Same
  // guard as executeSchedule's 'continue' policy.
  if (error.noeticError.kind === 'cancelled') {
    throw error;
  }
  // Nor is an error that ends the turn, or the harness closing, something a loop retries
  // or skips.
  const ending = runStopIn(error, frameworkCast<Context>(ctx));
  if (ending) {
    throw ending;
  }
  const action = step.onError(error.noeticError, ctx);
  if (action === 'retry' || action === 'skip') {
    return action;
  }
  throw error;
}

//#endregion
