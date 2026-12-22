/**
 * The child contexts the paths of an `inParallel` step run in, and the spans that trace them.
 */

import type { Context, ExecuteStepFn, Span, Step } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { NoeticAttr } from '../observability/genai-attributes';
import { ContextImpl, PathNode } from '../runtime/context-impl';
import { snapshotCwdState } from '../runtime/cwd-helpers';
import { closeUnstartedSpan, openChildSpan, traceChild } from './child-span';
import { cloneWithGuard } from './clone-guard';
import { getContextChannelStore, isContextImpl } from './typeguards';

/** Per path, the indices of the paths it depends on. Absent when no path declares any. */
export type PathDependsOn = ReadonlyArray<ReadonlyArray<number> | undefined> | undefined;

/**
 * Each path's place in the execution path: its id, so a resumed run finds it in whatever
 * order the paths are listed and whatever else was added. Paths that share an id are told
 * apart by their order: `[a]`, `[a,2]`. Characters that delimit a place are escaped.
 */
export function pathSegments(ids: ReadonlyArray<string>): string[] {
  const seen = new Map<string, number>();
  return ids.map((id) => {
    const count = (seen.get(id) ?? 0) + 1;
    seen.set(id, count);
    const name = id.replace(/[%/,[\]]/g, encodeURIComponent);
    return count === 1 ? `[${name}]` : `[${name},${count}]`;
  });
}

/** Whether path `index` waits, at any distance, for path `on`. */
export function waitsFor(dependsOn: PathDependsOn, index: number, on: number): boolean {
  const reached = new Set([
    index,
  ]);
  // A set visits what is added to it while it is being walked.
  for (const path of reached) {
    for (const dependency of dependsOn?.[path] ?? []) {
      reached.add(dependency);
    }
  }
  return index !== on && reached.has(on);
}

function openPathSpan(
  ctx: Context,
  {
    stepId,
    pathId,
    index,
    dependsOn,
  }: {
    stepId: string;
    pathId: string;
    index: number;
    dependsOn: ReadonlyArray<string> | undefined;
  },
): Span {
  const span = openChildSpan(ctx, 'inParallel.path', pathId);
  span.setAttribute(NoeticAttr.PARALLEL_ID, stepId);
  span.setAttribute(NoeticAttr.PARALLEL_INDEX, index);
  if (dependsOn) {
    span.setAttribute(NoeticAttr.PARALLEL_DEPENDS_ON, JSON.stringify(dependsOn));
  }
  return span;
}

/**
 * Makes the child context of the path at an index, with its own span, state and place in the
 * execution path. A path that runs again gets a new one.
 */
export function childContextFactory({
  ctx,
  paths,
  segments,
  stepId,
  dependsOn,
}: {
  ctx: Context;
  paths: ReadonlyArray<{
    id: string;
  }>;
  /** Each path's place in the execution path. */
  segments: ReadonlyArray<string>;
  stepId: string;
  dependsOn: PathDependsOn;
}): (index: number, previous?: ContextImpl) => ContextImpl {
  const threadId = isContextImpl(ctx) ? ctx.threadId : crypto.randomUUID();
  const resourceId = isContextImpl(ctx) ? ctx.resourceId : undefined;
  const channelStore = getContextChannelStore(ctx);
  const parentLedger = isContextImpl(ctx) ? ctx.ledger : undefined;

  return (index, previous) => {
    const path = paths[index];
    const segment = segments[index];
    return new ContextImpl({
      harness: ctx.harness,
      parent: ctx,
      span: openPathSpan(ctx, {
        stepId,
        pathId: path.id,
        index,
        dependsOn: dependsOn?.[index]?.map((dependency) => paths[dependency].id),
      }),
      /* Ledger paths must stay unique across sibling paths: a child ContextImpl
       * starts with an empty frontier, so without a prefix every path would
       * restart at the root and collide with its siblings. */
      path: isContextImpl(ctx) ? ctx.branchPath(segment) : new PathNode(undefined, segment),
      ledger: parentLedger,
      // A path's steps checkpoint the root: its usage, state, and layer folds roll
      // into what a resumed root restores.
      checkpointFn: () => ctx.checkpoint(),
      items: [
        ...ctx.itemLog.items,
      ],
      state: cloneWithGuard(ctx.state, `Fork '${stepId}'`),
      threadId,
      resourceId,
      channelStore,
      cwdState: snapshotCwdState(ctx),
      // Layers and the harness tool pool cross the inParallel boundary: without
      // them a `callModel` step inside a path would run with no context
      // projection and no layer tools, and a nested `spawn` would have no
      // parent layers to inherit. Per-path layer STATE is still isolated —
      // see `createForkLayerBridge`.
      layers: ctx.layers,
      unifiedTools: ctx.unifiedTools,
      ...(isContextImpl(ctx) && ctx.cassetteTurn
        ? {
            id:
              previous?.id ?? ctx.cassetteTurn.idFactory('fork', `${ctx.currentPath()}${segment}`),
            cassetteTurn: ctx.cassetteTurn,
            cassetteCollector: ctx.cassetteCollector,
          }
        : {}),
    });
  };
}

/**
 * Ends each path's span when the path settles. A path that never starts (queued
 * behind a fail-fast abort, or unstarted when a race settles) has no run to
 * wrap, so `closeUnstarted` ends its span as cancelled.
 */
export function tracePaths(
  ctx: Context,
  executeStep: ExecuteStepFn,
  childContexts: ReadonlyArray<ContextImpl>,
): {
  executeStep: ExecuteStepFn;
  /** Ends the span of one path's context, if the path never started in it. */
  closeIfUnstarted(child: ContextImpl): Promise<void>;
  closeUnstarted(): Promise<void>;
} {
  const started = new WeakSet<Context>();
  const closeIfUnstarted = async (child: ContextImpl): Promise<void> => {
    if (!started.has(child)) {
      await closeUnstartedSpan(ctx, child.span);
    }
  };
  return {
    executeStep: <TContext, I, O>(
      step: Step<TContext, I, O>,
      input: I,
      childCtx: Context<TContext>,
    ): Promise<O> => {
      const child = frameworkCast<Context>(childCtx);
      if (started.has(child) || !childContexts.some((path) => path === child)) {
        return executeStep<TContext, I, O>(step, input, childCtx);
      }
      started.add(child);
      return traceChild(ctx, child.span, () => executeStep<TContext, I, O>(step, input, childCtx));
    },
    closeIfUnstarted,
    async closeUnstarted() {
      for (const child of childContexts) {
        await closeIfUnstarted(child);
      }
    },
  };
}
