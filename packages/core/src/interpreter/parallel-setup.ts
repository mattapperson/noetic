/**
 * Sets up a run of an `inParallel` step's paths: their child contexts, the cassette that
 * replays or records how they settle, and everything wrapped around each path's step.
 */

import type { ContextData } from '@noetic-tools/context';
import type { Context, ExecuteStepFn, Step, StepInParallel } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { pathSegment } from '../runtime/path-records';
import { openParallelCassette } from './cassette-parallel';
import type { ForkLayerOpts } from './parallel-boundary';
import { createForkLayerBridge, createPathHolds, withForkLayers } from './parallel-boundary';
import { childContextFactory, pathSegments, tracePaths, waitsFor } from './parallel-children';
import type { PathRun } from './parallel-run';
import { keepFailures } from './path-failures';

/** Wiring supplied by the interpreter. */
export type ExecuteForkOpts = ForkLayerOpts &
  Pick<PathRun<unknown, unknown, unknown>, 'onRecorded'>;

/** @throws When no path of the run has the id `id`. */
function indexIn(indices: ReadonlyMap<string, number>, id: string): number {
  const index = indices.get(id);
  if (index === undefined) {
    throw new Error(`An added path depends on '${id}', which the graph does not have.`);
  }
  return index;
}

/**
 * Opens the run. `closeUnstarted` ends the spans of the paths that never started, once
 * the step has settled.
 */
export function openPathRun<TContext, I, O>(
  step: StepInParallel<TContext, I, O>,
  declared: Step<TContext, I, O>[],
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
  const isGrowing = step.mode === 'settle' && step._openPath !== undefined;
  // A run of its own: paths may be added to it.
  const paths = [
    ...declared,
  ];
  const declaredDependsOn = step.mode === 'race' ? undefined : step._dependsOn;
  const dependsOn =
    declaredDependsOn || isGrowing
      ? paths.map((_path, index) => declaredDependsOn?.[index])
      : undefined;
  const segments = pathSegments(paths.map(({ id }) => id));
  const openChild = childContextFactory({
    ctx: baseCtx,
    paths,
    segments,
    stepId: step.id,
    dependsOn,
  });
  const childContexts = paths.map((_path, index) => openChild(index));
  const concurrency = step.concurrency ?? (isGrowing ? Number.POSITIVE_INFINITY : paths.length);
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
    dependsOn,
    executeStep: traced.executeStep,
    concurrency,
    cassette,
    holds,
    addPaths(added) {
      const first = paths.length;
      const indices = new Map(
        [
          ...paths,
          ...added.map(({ step: path }) => path),
        ].map(({ id }, index) => [
          id,
          index,
        ]),
      );
      // Before anything changes: half an addition would put every later path out of place.
      const edges = added.map((path) => path.dependsOn?.map((id) => indexIn(indices, id)));
      dependsOn?.push(...edges);
      for (const { step: path } of added) {
        paths.push(path);
        segments.push(pathSegment(path.id));
      }
      for (const offset of added.keys()) {
        childContexts.push(openChild(first + offset));
      }
      return first;
    },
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
