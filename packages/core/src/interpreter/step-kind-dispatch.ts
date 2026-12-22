/**
 * Per-kind step routing: maps each step kind to its handler, and sends
 * `runCode`/`spawn` through the resolved subprocess adapter. `execute()` owns
 * the step lifecycle around this (depth/abort guards, events, ledger, checkpoint).
 */

import type { ContextLayer, LayerStateStore } from '@noetic-tools/context';
import type { Context, ExecuteStepFn, Step, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import {
  cassettePathOf,
  cassetteTurnOf,
  wrapLayerStoreForCassette,
} from '../runtime/durable/cassette-helpers';
import { executeAcpAgent } from './execute-acp-agent';
import { executeCall } from './execute-call';
import {
  executeConditional,
  executeInParallel,
  executeLoop,
  executeSchedule,
  executeSequence,
} from './execute-control';
import { executeInvokeTool } from './execute-invoke-tool';
import { executeRunCode } from './execute-run-code';
import { executeSpawn } from './execute-spawn';
import { executeVerify } from './execute-verify';
import { executeWait } from './execute-wait';
import { executeWithContext } from './execute-with-context';
import { executeCallModel, executeDecide, executeExtract } from './model-steps';
import { dispatchViaAdapter } from './step-subprocess';

//#region Types

/**
 * Runs once a step's result has been recorded, or has not. `failed` tells an attempt
 * that threw from one that succeeded without being stored.
 */
export type RecordedCleanup = (stored: boolean, failed: boolean) => Promise<void>;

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

//#endregion

//#region Helpers

/**
 * Extract the parent's context layers and layer-state store so `executeSpawn`
 * can propagate them to the child context per `specs/04-spawn.md`: when a
 * spawn step has no explicit `context` config, parent layers inherit and their
 * `onSpawn`/`onReturn` hooks run across the boundary.
 *
 * `ctx.harness.layerStateStore` is not on the public `AgentHarnessContract`
 * (it's an internal runtime surface). Accessing it via `frameworkCast`
 * matches the internal-only pattern used elsewhere in the interpreter.
 */
interface HarnessWithLayerStore {
  layerStateStore: LayerStateStore;
  config?: {
    storage?: StorageAdapter;
  };
}

function harnessWithLayerStore<TContext>(ctx: Context<TContext>): HarnessWithLayerStore {
  return frameworkCast<HarnessWithLayerStore>(ctx.harness);
}

function buildSpawnOpts<TContext>(ctx: Context<TContext>): {
  itemSchemas: Context['itemSchemas'];
  parentLayers: ContextLayer[] | undefined;
  layerStore: LayerStateStore;
} {
  const baseCtx = frameworkCast<Context>(ctx);
  return {
    itemSchemas: baseCtx.itemSchemas,
    parentLayers: baseCtx.layers,
    layerStore: wrapLayerStoreForCassette(harnessWithLayerStore(baseCtx).layerStateStore, baseCtx),
  };
}

//#endregion

//#region Public API

/**
 * Run a `runCode`/`spawn` step's handler in-process, without adapter routing;
 * every other kind re-enters `executeStep` so it gets the full dispatch path.
 */
export function executeLocally<TContext, I, O>(
  step: Step<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  executeStep: ExecuteStepFn,
): Promise<O> {
  switch (step.kind) {
    case 'runCode':
      return executeRunCode(step, input, ctx);
    case 'spawn':
      return executeSpawn(step, input, ctx, executeStep, buildSpawnOpts(ctx));
    default:
      // Kinds that don't currently route through the adapter (callModel,
      // invokeTool, conditional, inParallel, withContext, loop, schedule).
      // Delegate back to `execute()`
      // so they exercise the normal dispatch table, framework-event emits,
      // abort checks, and depth guard.
      return executeStep(step, input, ctx);
  }
}

/** Route a step to its kind's handler and return the handler's output. */
export async function dispatchStepKind<TContext, I, O>(
  step: Step<TContext, I, O>,
  input: I,
  scope: StepKindScope<TContext>,
): Promise<O> {
  const { stepCtx, baseCtx, executeStep } = scope;
  switch (step.kind) {
    case 'runCode':
      return dispatchViaAdapter({
        step,
        input,
        scope,
        executionId: stepCtx.id,
        executor: (attempts) => executeRunCode(step, input, stepCtx, attempts),
      });
    case 'callModel':
      return executeCallModel(step, input, stepCtx, stepCtx.layers);
    case 'acp-agent':
      return executeAcpAgent(step, input, scope);
    case 'invokeTool':
      return executeInvokeTool(step, input, stepCtx, baseCtx.harness, baseCtx.layers);
    case 'decide':
      return executeDecide(step, input, stepCtx, stepCtx.layers, scope.invocationId);
    case 'extract':
      return executeExtract(step, input, stepCtx);
    case 'conditional':
      return executeConditional(step, input, stepCtx, executeStep);
    case 'inParallel':
      return executeInParallel(step, input, stepCtx, executeStep, {
        // Fork paths are child executions: the layer store lets their
        // `onSpawn`/`onReturn` boundary run (see `createForkLayerBridge`).
        layerStore: wrapLayerStoreForCassette(
          harnessWithLayerStore(baseCtx).layerStateStore,
          stepCtx,
        ),
        itemSchemas: baseCtx.itemSchemas,
        onRecorded: scope.onRecorded,
      });
    case 'spawn': {
      // Allocated here so the adapter request names the child it runs.
      const turn = cassetteTurnOf(stepCtx);
      const childId = turn ? turn.idFactory('spawn', cassettePathOf(stepCtx)) : crypto.randomUUID();
      return dispatchViaAdapter({
        step,
        input,
        scope,
        executionId: childId,
        executor: () =>
          executeSpawn(step, input, stepCtx, executeStep, {
            ...buildSpawnOpts(stepCtx),
            childId,
          }),
      });
    }
    case 'withContext':
      return executeWithContext(step, input, stepCtx, executeStep, {
        layerStore: wrapLayerStoreForCassette(
          harnessWithLayerStore(baseCtx).layerStateStore,
          stepCtx,
        ),
        storage: harnessWithLayerStore(baseCtx).config?.storage,
      });
    case 'loop':
      return executeLoop(step, input, stepCtx, executeStep);
    case 'schedule':
      return executeSchedule(step, input, stepCtx, executeStep);
    case 'call':
      return executeCall(step, input, stepCtx, scope);
    case 'wait':
      return executeWait(step, input, stepCtx, executeStep, scope);
    case 'verify':
      return executeVerify(step, input, stepCtx, executeStep);
    case 'sequence':
      return executeSequence(step, input, stepCtx, executeStep);
    default: {
      const _exhaustive: never = step;
      void _exhaustive;
      throw new NoeticErrorImpl({
        kind: 'step_failed',
        stepId: 'unknown',
        cause: new Error('Unknown step kind'),
        retriesExhausted: false,
      });
    }
  }
}

//#endregion
