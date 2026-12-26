/**
 * Control-flow step handlers: conditional, inParallel, loop, schedule.
 */

import type {
  Channel,
  Context,
  ContextData,
  ExecuteStepFn,
  Step,
  StepConditional,
  StepInParallel,
  StepLoop,
  StepSchedule,
  StepSequence,
  Verdict,
} from '@noetic-tools/types';
import { createMessage, frameworkCast, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { recordLoopRuns } from '../expression/step-outputs';
import type { ChannelStore } from '../runtime/channel-store';
import { markAppliedSteers } from '../runtime/steer-inbox';
import { toUntil } from '../until/decider';
import { releasePathLeases } from './connection-steps';
import { executeAll, executeSettle } from './execute-all';
import { executeRace } from './execute-race';
import {
  judge,
  LoopClock,
  recordVerdict,
  recoverIteration,
  snapshotOf,
  untilRun,
} from './loop-until';
import type { ExecuteForkOpts } from './parallel-setup';
import { openPathRun } from './parallel-setup';
import { runStopIn } from './turn-ending';
import { getContextChannelStore } from './typeguards';

//#region conditional

export async function executeConditional<TContext, I, O>(
  step: StepConditional<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  executeStep: ExecuteStepFn,
): Promise<O> {
  const selected = await step.route(input, ctx, executeStep);
  if (selected === null) {
    // Requires I assignable to O for null route — when no route is selected,
    // the input passes through. Callers must ensure I is compatible with O.
    return frameworkCast<O>(input);
  }
  return executeStep<TContext, I, O>(selected, input, ctx);
}

//#endregion

//#region inParallel

export async function executeInParallel<TContext, I, O>(
  step: StepInParallel<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  rawExecuteStep: ExecuteStepFn,
  opts?: ExecuteForkOpts,
): Promise<O> {
  const paths = step.paths(input, ctx);

  // One that takes additions waits for them, also when it starts with no path.
  const isGrowing = step.mode === 'settle' && step._openPath !== undefined;
  if (paths.length === 0 && !isGrowing) {
    if (step.mode === 'all') {
      return step.merge([], ctx);
    }
    if (step.mode === 'settle') {
      return step.merge([], ctx);
    }
    throw new NoeticErrorImpl({
      kind: 'fork_partial',
      stepId: step.id,
      succeeded: [],
      failed: [],
    });
  }

  const { run, closeUnstarted } = openPathRun(step, paths, {
    input,
    ctx,
    executeStep: rawExecuteStep,
    opts,
  });
  try {
    switch (step.mode) {
      case 'all':
        return await executeAll(step, run);
      case 'race':
        return await executeRace(step, run);
      case 'settle':
        return await executeSettle(step, run);
      default: {
        const _exhaustive: never = step;
        throw new NoeticErrorImpl({
          kind: 'step_failed',
          stepId: 'unknown',
          cause: new Error('Unknown inParallel mode'),
          retriesExhausted: false,
        });
      }
    }
  } finally {
    const { cassette, childContexts } = run;
    cassette?.finalize(frameworkCast<Context>(ctx), childContexts);
    // Every path has settled (or been abandoned in `race`): leave the parent's
    // abort cascade so it retains only children that are still cancellable.
    for (const child of childContexts) {
      child.detachFromParent();
    }
    await closeUnstarted();
    // Each path's `fresh: 'path'` connections go back to their pools as the path's scope ends.
    await releasePathLeases(childContexts);
  }
}

//#endregion

//#region loop

/** History entries a loop keeps when `maxHistorySize` is unset; oldest drop first. */
const DEFAULT_MAX_HISTORY = 100;

type InboxFields = Pick<StepLoop<unknown, unknown, unknown>, 'inbox' | 'parkTimeout'>;

async function recvInboxWithTimeout(ctx: Context, step: InboxFields): Promise<string | null> {
  if (!step.inbox) {
    return null;
  }
  if ((step.parkTimeout ?? 0) <= 0) {
    return ctx.tryRecv(step.inbox);
  }
  try {
    return await ctx.recv(step.inbox, {
      timeout: step.parkTimeout,
    });
  } catch (e) {
    // Cancellation must terminate the loop, not read as "no message".
    if (isNoeticError(e) && e.noeticError.kind === 'cancelled') {
      throw e;
    }
    // Expected: channel_timeout error when parkTimeout expires with no message.
    return null;
  }
}

function prepareNextInput<TContext, I, O>(
  step: StepLoop<TContext, I, O>,
  lastOutput: O,
  verdict: Verdict,
  ctx: Context<TContext>,
): I {
  if (step.prepareNext) {
    return step.prepareNext(lastOutput, verdict, ctx);
  }
  // Requires I === O when prepareNext is omitted — the loop feeds output
  // back as input. Callers must ensure I and O are compatible types.
  return frameworkCast<I>(lastOutput);
}

/** A loop cap is a positive integer, or `Infinity` for a loop only its `until` predicate (or an error/abort) ends. */
function isValidIterationCap(cap: number): boolean {
  return cap === Number.POSITIVE_INFINITY || (Number.isInteger(cap) && cap >= 1);
}

export async function executeLoop<TContext, I, O>(
  step: StepLoop<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  executeStep: ExecuteStepFn,
): Promise<O> {
  const baseCtx = frameworkCast<Context<ContextData>>(ctx);
  let currentInput: I = input;
  let lastOutput: O | undefined;
  const history: unknown[] = [];
  const clock = new LoopClock(baseCtx, step.id);
  let stepCount = 0;
  const maxIterations = step.maxIterations ?? 1e3;
  const maxHistory = step.maxHistorySize ?? DEFAULT_MAX_HISTORY;
  let totalIterations = 0;

  if (!isValidIterationCap(maxIterations)) {
    throw new NoeticErrorImpl({
      kind: 'step_failed',
      stepId: step.id,
      cause: new Error(`Invalid maxIterations: ${step.maxIterations}`),
      retriesExhausted: false,
    });
  }
  const until = toUntil(step.until);
  const run = untilRun(ctx, executeStep);
  recordLoopRuns(baseCtx, step, 0);

  while (true) {
    // Abort check at top of each iteration
    if (ctx.aborted) {
      throwCancelled(ctx.abortReason);
    }

    // Enforce hard iteration ceiling (includes retries)
    totalIterations++;
    if (totalIterations > maxIterations) {
      throw new NoeticErrorImpl({
        kind: 'step_failed',
        stepId: step.id,
        cause: new Error(`Loop exceeded maximum iterations (${maxIterations})`),
        retriesExhausted: false,
      });
    }

    // Execute body steps sequentially
    const requeueSteers = markAppliedSteers(baseCtx);
    let output: O;
    try {
      let stepOutput: unknown = currentInput;
      for (const bodyStep of step.steps) {
        stepOutput = await executeStep(bodyStep, frameworkCast(stepOutput), ctx);
      }
      output = frameworkCast<O>(stepOutput);
      stepCount++;
      recordLoopRuns(baseCtx, step, stepCount);
    } catch (e) {
      const action = recoverIteration(step, e, ctx);
      requeueSteers();
      // Skip does not increment stepCount — it is not a successful execution.
      if (action === 'retry' || lastOutput === undefined) {
        continue;
      }
      output = lastOutput;
    }

    lastOutput = output;
    history.push(output);

    // Trim history if it exceeds maxHistorySize
    if (history.length > maxHistory) {
      history.splice(0, history.length - maxHistory);
    }

    const snapshot = snapshotOf(ctx, output, {
      iteration: totalIterations,
      stepCount,
      history,
      clock,
    });
    const verdict = await judge(until, snapshot, run);
    recordVerdict(ctx, step.id, totalIterations, verdict);

    if (verdict.stop) {
      if (lastOutput === undefined) {
        throw new NoeticErrorImpl({
          kind: 'step_failed',
          stepId: step.id,
          cause: new Error('Loop completed with no successful output'),
          retriesExhausted: false,
        });
      }

      // Check inbox before truly stopping
      if (step.inbox) {
        const inboxMessage = await recvInboxWithTimeout(baseCtx, step);
        if (inboxMessage !== null) {
          baseCtx.itemLog.append(createMessage(inboxMessage, 'developer'));
          // Continue the loop — don't stop
          currentInput = prepareNextInput(step, lastOutput, verdict, ctx);
          continue;
        }
      }

      return lastOutput;
    }

    // Prepare input for next iteration
    currentInput = prepareNextInput(step, output, verdict, ctx);
  }
}

//#endregion

//#region every

interface ParkContext<TContext> {
  ms: number;
  jitter: number;
  inbox?: Channel<unknown>;
  ctx: Context<TContext>;
  channelStore?: ChannelStore;
}

/** Returns the next park duration in ms, applying random jitter clamped to `[ms - jitter, ms + jitter]`. */
function nextParkMs(ms: number, jitter: number): number {
  if (jitter <= 0) {
    return ms;
  }
  // Math.random() returns [0, 1); shift to [-1, 1) so jitter is symmetric.
  const offset = (Math.random() * 2 - 1) * jitter;
  const value = ms + offset;
  if (value < 0) {
    return 0;
  }
  return value;
}

/**
 * Parks for `ms` ms, returning early if `inbox` receives a message or the
 * context is aborted. Always resolves; never throws (cancellation surfaces on
 * the next iteration's abort check).
 */
function park<TContext>(parkCtx: ParkContext<TContext>): Promise<void> {
  const duration = nextParkMs(parkCtx.ms, parkCtx.jitter);

  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let abortPoll: ReturnType<typeof setInterval> | null = null;
    let wakeUnsub: (() => void) | null = null;

    const settle = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      if (abortPoll !== null) {
        clearInterval(abortPoll);
      }
      if (wakeUnsub !== null) {
        wakeUnsub();
      }
      resolve();
    };

    timer = setTimeout(settle, duration);

    // Poll the abort flag at a coarse interval to wake parking when the
    // context is aborted. The Context interface exposes only `aborted` as a
    // boolean, so this is the simplest interruption strategy that respects
    // the public contract.
    abortPoll = setInterval(() => {
      if (parkCtx.ctx.aborted) {
        settle();
      }
    }, 5);

    if (!parkCtx.inbox) {
      return;
    }
    const { channelStore } = parkCtx;
    if (channelStore) {
      // Non-consuming subscription so the body still observes the message that
      // woke us — `recv()` would dequeue queue-mode messages and leave the
      // body's drain loop empty.
      wakeUnsub = channelStore.subscribeWake(parkCtx.inbox, settle);
      return;
    }
    // Contexts without a ContextImpl/channel store have no body draining the
    // channel anyway; the destructive `recv` is acceptable in that edge case.
    parkCtx.ctx
      .recv(parkCtx.inbox, {
        timeout: Math.max(duration, 1) + 1e2,
      })
      .then(settle)
      .catch(() => {
        // Channel timeout / store error — another path settles us.
      });
  });
}

function recordIterationError<TContext>(ctx: Context<TContext>, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error && error.stack ? error.stack : '';
  ctx.span.addEvent('schedule.iteration.error', {
    message,
    stack,
  });
}

function throwCancelled(reason: string | undefined): never {
  throw new NoeticErrorImpl({
    kind: 'cancelled',
    reason: reason ?? 'context aborted',
  });
}

/**
 * Runs a `sequence` step: each child through the interpreter, in order, each
 * output the next child's input. The last child's output is the step's output.
 */
export async function executeSequence<TContext, I, O>(
  step: StepSequence<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  executeStep: ExecuteStepFn,
): Promise<O> {
  let current: unknown = input;
  for (const child of step.steps) {
    current = await executeStep(
      frameworkCast<Step<TContext, unknown, unknown>>(child),
      current,
      ctx,
    );
  }
  return frameworkCast<O>(current);
}

/**
 * Executes a `schedule` step: runs the body step forever, paced by `ms ± jitter`,
 * woken early by `inbox`. Throws `cancelled` when the context is aborted.
 *
 * On body throw, behavior depends on `onError`:
 * - `'continue'` (default): emit `schedule.iteration.error` span event and proceed
 *   to the park step as if no error occurred.
 * - `'fail'`: re-throw, terminating the operator.
 *
 * The body's output is discarded — `schedule` runs forever and does not accumulate
 * iteration outputs. Only ever returns by throwing on cancellation or `fail`.
 */
export async function executeSchedule<TContext, I, O>(
  step: StepSchedule<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  executeStep: ExecuteStepFn,
): Promise<O> {
  const onError = step.onError ?? 'continue';
  const jitter = step.jitter ?? 0;
  // Resolve once — the channel store reference is stable for the lifetime
  // of the every loop, no need to re-derive it per park.
  const channelStore = getContextChannelStore(ctx);

  while (true) {
    if (ctx.aborted) {
      throwCancelled(ctx.abortReason);
    }

    const requeueSteers = markAppliedSteers(frameworkCast<Context>(ctx));
    try {
      await executeStep(step.step, input, ctx);
    } catch (e) {
      if (onError === 'fail') {
        throw e;
      }
      const ending = runStopIn(e, frameworkCast<Context>(ctx));
      if (ending) {
        throw ending;
      }
      // 'continue' policy — but a cancellation should still terminate the
      // operator promptly rather than be swallowed and re-parked.
      if (isNoeticError(e) && e.noeticError.kind === 'cancelled') {
        throw e;
      }
      recordIterationError(ctx, e);
      requeueSteers();
    }

    if (ctx.aborted) {
      throwCancelled(ctx.abortReason);
    }

    await park({
      ms: step.interval,
      jitter,
      inbox: step.inbox,
      ctx,
      channelStore,
    });
  }
}

//#endregion
