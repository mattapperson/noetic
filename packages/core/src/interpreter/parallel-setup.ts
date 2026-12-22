/**
 * Sets up a run of an `inParallel` step's paths: their child contexts, the cassette that
 * replays or records how they settle, and everything wrapped around each path's step.
 */

import type { ContextData } from '@noetic-tools/context';
import type { Context, ExecuteStepFn, Step, StepInParallel } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { openParallelCassette } from './cassette-parallel';
import type { ForkLayerOpts } from './parallel-boundary';
import { createForkLayerBridge, createPathHolds, withForkLayers } from './parallel-boundary';
import { childContextFactory, pathSegment, tracePaths, waitsFor } from './parallel-children';
import type { PathRun } from './parallel-run';
import { keepFailures } from './path-failures';

/** Wiring supplied by the interpreter. */
export type ExecuteForkOpts = ForkLayerOpts &
  Pick<PathRun<unknown, unknown, unknown>, 'onRecorded'>;

/**
 * Opens the run. `closeUnstarted` ends the spans of the paths that never started, once
 * the step has settled.
 */
export function openPathRun<TContext, I, O>(
  step: StepInParallel<TContext, I, O>,
  paths: Step<TContext, I, O>[],
  {
    input,
    ctx,
    executeStep,
    opts,
  }: {
    input: I;
    ctx: Context<TContext>;
    executeStep: ExecuteStepFn;
    opts: ExecuteForkOpts | undefined;
  },
): {
  run: PathRun<TContext, I, O>;
  closeUnstarted(): Promise<void>;
} {
  const baseCtx = frameworkCast<Context<ContextData>>(ctx);
  const dependsOn = step.mode === 'race' ? undefined : step._dependsOn;
  const segments = paths.map(({ id }, index) => pathSegment(id, index, dependsOn));
  const openChild = childContextFactory({
    ctx: baseCtx,
    paths,
    segments,
    stepId: step.id,
    dependsOn,
  });
  const childContexts = paths.map((_path, index) => openChild(index));
  const concurrency = step.concurrency ?? paths.length;
  const holds = createPathHolds(childContexts);
  const cassette = openParallelCassette({
    ctx: baseCtx,
    stepId: step.id,
    mode: step.mode,
    concurrency,
    paths: frameworkCast<readonly Step<unknown, unknown, unknown>[]>(paths),
    childContexts,
    dependsOn,
    waitsFor: (segment, on) => waitsFor(dependsOn, segments.indexOf(segment), segments.indexOf(on)),
  });
  const pathStep = withForkLayers({
    executeStep: holds.around(executeStep),
    childContexts,
    bridge: createForkLayerBridge({
      stepId: step.id,
      ctx: baseCtx,
      childContexts,
      opts,
    }),
    cassette,
  });
  const traced = tracePaths(
    baseCtx,
    // A path that may be held has its failure in its record.
    step.mode === 'settle' && !step.onFailure ? keepFailures(pathStep, childContexts) : pathStep,
    childContexts,
  );
  const run: PathRun<TContext, I, O> = {
    paths,
    input,
    ctx,
    childContexts,
    executeStep: traced.executeStep,
    concurrency,
    cassette,
    holds,
    async renewChild(index) {
      const previous = childContexts[index];
      previous.detachFromParent();
      const renewed = openChild(index, previous);
      // It stays off the recording once it has left it.
      renewed.cassetteTainted ||= previous.cassetteTainted;
      childContexts[index] = renewed;
      if (previous.aborted) {
        renewed.abort(previous.abortReason);
      }
      // A resumed run holds a path that failed before without starting it.
      await traced.closeIfUnstarted(previous);
      return renewed;
    },
    onRecorded: opts?.onRecorded,
  };
  return {
    run,
    closeUnstarted: traced.closeUnstarted,
  };
}
