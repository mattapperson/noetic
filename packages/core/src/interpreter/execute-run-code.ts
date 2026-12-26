import {
  frameworkCast,
  isNoeticConfigError,
  isNoeticError,
  NoeticErrorImpl,
} from '@noetic-tools/types';
import { ContextImpl } from '../runtime/context-impl';
import { markAppliedSteers } from '../runtime/steer-inbox';
import { commandLaunchers } from '../util/workflow-command';
import type { Context, RetryPolicy, StepRunCode } from './action-types';
import { emitStepEvent, runToReturn } from './emit-items';
import { runStopIn } from './turn-ending';

/** What the code of the step on `ctx` is given for one of several attempts. */
function attemptOn<TContext>(ctx: Context<TContext>): Context<TContext> {
  if (!(ctx instanceof ContextImpl)) {
    return ctx;
  }
  const next = ctx.forAttempt();
  const launcher = commandLaunchers.get(ctx);
  if (launcher) {
    commandLaunchers.set(next, launcher);
  }
  return frameworkCast<Context<TContext>>(next);
}

export async function executeRunCode<TContext, I, O>(
  step: StepRunCode<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  attempts?: number,
): Promise<O> {
  const policy = step.execution?.retry ?? step.retry;
  const retry =
    policy && attempts !== undefined
      ? {
          ...policy,
          maxAttempts: attempts,
        }
      : policy;
  const isRetried = (retry?.maxAttempts ?? 1) > 1;
  const requeueSteers = markAppliedSteers(frameworkCast<Context>(ctx));
  return retryStep({
    stepId: step.id,
    ctx,
    retry,
    canRetry: () => commandLaunchers.get(frameworkCast<Context>(ctx))?.canRetry() ?? true,
    run: async (attempt) => {
      if (attempt > 0) {
        requeueSteers();
        if (ctx instanceof ContextImpl) {
          ctx.restartApprovals();
        }
      }
      const codeCtx = isRetried ? attemptOn(ctx) : ctx;
      if (attempt > 0 && ctx instanceof ContextImpl && ctx.cassetteTurn && !ctx.cassetteCollector) {
        ctx.resetBoundaryOrdinals();
        ctx.cassetteTurn.dropSubtree(ctx.cassettePath());
      }
      try {
        const work = runToReturn(step.execute(input, codeCtx), (event) =>
          emitStepEvent(step.id, event, ctx),
        );
        return frameworkCast<O>(await (ctx instanceof ContextImpl ? ctx.unlessEnded(work) : work));
      } catch (error) {
        if (codeCtx instanceof ContextImpl) {
          codeCtx.endAttempt();
        }
        throw error;
      }
    },
  });
}

/**
 * Decides whether a retry may follow an attempt that failed with `error`.
 *
 * @throws `error`, or the turn-ending error inside it, when none may.
 */
function assertRetryable<TContext>(
  error: unknown,
  ctx: Context<TContext>,
  retry: RetryPolicy | undefined,
): void {
  // Rethrow cancellation immediately — retrying it would re-run side
  // effects after abort and bury the 'cancelled' kind under step_failed.
  if (
    isNoeticError(error) &&
    (error.noeticError.kind === 'cancelled' || error.noeticError.kind === 'steering_denied')
  ) {
    throw error;
  }
  // These end the turn, not the step: a retry could not help, and wrapping
  // them would hide from the harness why the turn stopped.
  const ending = runStopIn(error, frameworkCast<Context>(ctx));
  if (ending) {
    throw ending;
  }
  if (!retry) {
    return;
  }
  const hasNestedRun = ctx instanceof ContextImpl && ctx.hasChildDispatch();
  if (isNoeticConfigError(error) || hasNestedRun) {
    throw error;
  }
}

/** Retry a failed dispatch without intercepting cancellation or recovery outcomes. */
export async function retryStep<TContext, O>({
  stepId,
  ctx,
  retry,
  run,
  canRetry,
}: {
  stepId: string;
  ctx: Context<TContext>;
  retry?: RetryPolicy;
  run(attempt: number): Promise<O>;
  canRetry?(error: unknown): boolean;
}): Promise<O> {
  const maxAttempts = retry?.maxAttempts ?? 1;

  let exhausted = false;
  let lastError = new Error('No attempts executed');

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // Cancellation is not a retriable error (spec 09) — an abort that
    // arrived between attempts must stop the loop before re-executing.
    if (ctx.aborted) {
      throw new NoeticErrorImpl({
        kind: 'cancelled',
        reason: ctx.abortReason ?? 'context aborted',
      });
    }
    try {
      return await run(attempt);
    } catch (e) {
      assertRetryable(e, ctx, retry);
      // A thrown non-Error keeps the value itself as the wrapper's cause.
      lastError =
        e instanceof Error
          ? e
          : new Error(String(e), {
              cause: e,
            });

      exhausted = attempt === maxAttempts - 1 && maxAttempts > 1;
      if (canRetry?.(e) === false) {
        break;
      }
      if (attempt < maxAttempts - 1 && retry) {
        const delay = computeDelay(retry, attempt);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  throw new NoeticErrorImpl({
    kind: 'step_failed',
    stepId,
    cause: lastError,
    retriesExhausted: exhausted,
  });
}

function computeDelay(retry: RetryPolicy, attempt: number): number {
  let delay: number;
  switch (retry.backoff) {
    case 'fixed':
      delay = retry.initialDelay;
      break;
    case 'linear':
      delay = retry.initialDelay * (attempt + 1);
      break;
    case 'exponential':
      delay = retry.initialDelay * 2 ** attempt;
      break;
  }
  return Math.min(delay, retry.maxDelay ?? 30_000);
}
