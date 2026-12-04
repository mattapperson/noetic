import type {
  AgentHarnessContract,
  Context,
  ContextData,
  ContextLayer,
  LayerFunctionDecl,
  Tool,
  ToolExecutionContext,
} from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import {
  bindLayerStorage,
  canSetLayerState,
  contextToExecCtx,
  snapshotLayerRead,
} from './exec-context-factory';
import { layerStateId } from './scope';

//#region Helpers

interface ExecLayerFnParams {
  fn: LayerFunctionDecl;
  args: unknown;
  layerId: string;
  harness: AgentHarnessContract;
  ctx: Context;
}

function executeLayerFn(params: ExecLayerFnParams): Promise<unknown> {
  const { fn, args, layerId, harness, ctx } = params;
  const exec = contextToExecCtx(ctx, {
    harness: frameworkCast<Context['harness']>(harness),
  });
  if (!canSetLayerState(exec)) {
    return Promise.reject(
      new NoeticErrorImpl({
        kind: 'cancelled',
        reason: 'named layer writer closed',
      }),
    );
  }
  const validated = fn.input.parse(args);
  const state = harness.getLayerState(layerStateId(ctx), layerId);
  return fn.execute(validated, state, bindLayerStorage(exec, layerId)).then((outcome) => {
    if (outcome.state !== undefined && canSetLayerState(exec)) {
      harness.setLayerState(layerStateId(ctx), layerId, outcome.state);
    }
    return outcome.result;
  });
}

function buildLayerHandle(layer: ContextLayer, ctx: Context): Readonly<Record<string, unknown>> {
  const provides = layer.provides;
  if (!provides) {
    return {};
  }

  const handle: Record<string, unknown> = {};
  const layerId = layer.id;

  for (const [name, decl] of Object.entries(provides)) {
    if (decl.kind === 'data') {
      Object.defineProperty(handle, name, {
        get(): unknown {
          if (ctx.contextNamespace !== undefined && !canSetLayerState(contextToExecCtx(ctx))) {
            return undefined;
          }
          const state = ctx.harness.getLayerState(layerStateId(ctx), layerId);
          return decl.read(ctx.contextNamespace === undefined ? state : snapshotLayerRead(state));
        },
        enumerable: true,
      });
      continue;
    }

    handle[name] = (args: unknown): Promise<unknown> =>
      executeLayerFn({
        fn: decl,
        args,
        layerId,
        harness: ctx.harness,
        ctx,
      });
  }

  return handle;
}

//#endregion

//#region Context Data

/**
 * Build the `ctx.context` object — a readonly map of layer ID → resolved handle.
 * Handles use getters for data (live reads) and closures for functions (lazy state).
 */
export function buildContextData(layers: ReadonlyArray<ContextLayer>, ctx: Context): ContextData {
  const data: Record<string, Record<string, unknown>> = {};

  for (const layer of layers) {
    data[layer.id] = buildLayerHandle(layer, ctx);
  }

  return frameworkCast<ContextData>(data);
}

//#endregion

//#region Layer Tools Resolution

/**
 * Collect all `provides` function declarations from active layers and convert them to Tools.
 * Tool names are namespaced as `layerId/functionName`.
 */
export function resolveLayerTools(
  layers: ReadonlyArray<ContextLayer>,
  harness: AgentHarnessContract,
  ctx: Context,
): Tool[] {
  const tools: Tool[] = [];

  for (const layer of layers) {
    if (!layer.provides) {
      continue;
    }

    for (const [name, decl] of Object.entries(layer.provides)) {
      if (decl.kind !== 'function') {
        continue;
      }

      const layerId = layer.id;

      tools.push({
        name: `${layerId}/${name}`,
        description: decl.description,
        input: decl.input,
        output: decl.output,
        execute: (args: unknown, _toolCtx: ToolExecutionContext): Promise<unknown> =>
          executeLayerFn({
            fn: decl,
            args,
            layerId,
            harness: _toolCtx.harness ?? harness,
            ctx: _toolCtx.ctx.contextNamespace === undefined ? ctx : _toolCtx.ctx,
          }),
      });
    }
  }

  return tools;
}

//#endregion
