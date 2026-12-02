import type { ContextData } from '@noetic-tools/context';
import type {
  Context,
  DetachedHandle,
  Step,
  StepSubprocessRequest,
  SubprocessAdapter,
} from '@noetic-tools/types';
import { ContextImpl } from '../runtime/context-impl';
import { ChildAdapterSource, spawnLinked } from '../runtime/durable/child-links';
import { DetachedHandleImpl } from '../util/detached-handle';
import { executeNoAdapter } from './execute';
import { closeChildNamespaces } from './execute-spawn';

//#region Adapter resolution

/**
 * Resolve the subprocess adapter used for a given step dispatch.
 *
 * Precedence: `detachedSpawn-overrides.subprocess ?? step.subprocess ??
 * harness.subprocess`. Only `StepRunCode` and `StepSpawn` currently carry a
 * `subprocess` field — other variants always fall through to the harness
 * default.
 *
 * @internal
 */
export function resolveStepAdapter<TContext, I, O>(
  step: Step<TContext, I, O>,
  callOverride: SubprocessAdapter | undefined,
  fallback: SubprocessAdapter,
): SubprocessAdapter {
  if (callOverride) {
    return callOverride;
  }
  if ((step.kind === 'runCode' || step.kind === 'spawn') && step.subprocess) {
    return step.subprocess;
  }
  return fallback;
}

/** Where `resolveStepAdapter` took the adapter from, for the child's link. */
function adapterSourceOf<TContext, I, O>(
  step: Step<TContext, I, O>,
  callOverride: SubprocessAdapter | undefined,
): ChildAdapterSource {
  if (callOverride) {
    return ChildAdapterSource.Call;
  }
  if ((step.kind === 'runCode' || step.kind === 'spawn') && step.subprocess) {
    return ChildAdapterSource.Step;
  }
  return ChildAdapterSource.Harness;
}

//#endregion

//#region Dispatch handle

/**
 * Minimum harness surface the dispatcher needs. `AgentHarness` satisfies
 * this shape — kept structural so tests can pass a stub.
 *
 * @internal
 */
export interface StepDispatchHandle {
  readonly subprocess: SubprocessAdapter;
  createContext(opts?: {
    parent?: Context;
    threadId?: string;
    resourceId?: string;
    cwdInit?: string;
  }): Context;
}

export interface DetachedSpawnOverrides {
  /** Override the child's thread id. Default inherits from `parentCtx.threadId`. */
  threadId?: string;
  /** Override the child's resource id. Default inherits from `parentCtx.resourceId`. */
  resourceId?: string;
  /** Override the child's initial cwd. Used by worktree isolation to root the child at the worktree path. */
  cwdInit?: string;
  /**
   * Per-call subprocess adapter override. Takes precedence over both
   * `step.subprocess` and `harness.subprocess`. Pass a custom adapter to
   * dispatch this specific spawn through a different runtime (e.g. a
   * local OS subprocess or a test double that records the request).
   */
  subprocess?: SubprocessAdapter;
}

//#endregion

//#region Dispatcher

/**
 * Route a step through the configured subprocess adapter and return a
 * `DetachedHandle` that settles when the adapter reports the child
 * finished. The adapter's `spawn()` may be async (the default in-memory
 * adapter schedules the step body on the microtask queue, and
 * out-of-process adapters may await an OS spawn).
 *
 * `executeNoAdapter` is used as the local executor so the adapter we just
 * routed through does not re-route the same step. The handler still uses
 * `execute()` for nested children, so per-step overrides on descendants
 * keep working.
 *
 * @internal
 */
export function dispatchStepThroughAdapter<I, O>(
  h: StepDispatchHandle,
  s: Step<ContextData, I, O>,
  input: I,
  parentCtx: Context,
  overrides?: DetachedSpawnOverrides,
): DetachedHandle<O> {
  const childCtx = h.createContext({
    parent: parentCtx,
    threadId: overrides?.threadId ?? parentCtx.threadId,
    resourceId: overrides?.resourceId ?? parentCtx.resourceId,
    cwdInit: overrides?.cwdInit,
  });
  if (childCtx instanceof ContextImpl) {
    childCtx.isolateNamespaces = true;
  }
  const adapter = resolveStepAdapter(s, overrides?.subprocess, h.subprocess);
  const request: StepSubprocessRequest = {
    kind: 'step',
    stepId: s.id,
    serializedInput: input,
    executionId: childCtx.id,
    parentExecutionId: parentCtx.id,
    overrides: {
      threadId: overrides?.threadId ?? parentCtx.threadId,
      resourceId: overrides?.resourceId ?? parentCtx.resourceId,
      cwdInit: overrides?.cwdInit,
    },
    _localExecutor: async () => {
      try {
        return await executeNoAdapter(s, input, childCtx);
      } finally {
        if (childCtx instanceof ContextImpl) {
          await closeChildNamespaces(childCtx);
        }
      }
    },
  };
  return new DetachedHandleImpl<O>({
    id: childCtx.id,
    stepId: s.id,
    spawned: spawnLinked(parentCtx, adapter, {
      childId: childCtx.id,
      stepId: s.id,
      from: adapterSourceOf(s, overrides?.subprocess),
      spawn: () => adapter.spawn(request),
    }),
  });
}

//#endregion
