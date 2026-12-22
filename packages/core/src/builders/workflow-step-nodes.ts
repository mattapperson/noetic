/**
 * Hydrators for the JSON workflow nodes that do one thing and hold no other
 * node: `callModel`, `invokeTool`, `compute`, and `extract`.
 */

import type { ContextData } from '@noetic-tools/context';
import type { Context, OutputCodec, StandardSchemaV1, Step } from '@noetic-tools/types';
import { frameworkCast, NoeticConfigError } from '@noetic-tools/types';
import { compileExpression, compute, readInput } from '../expression/jsonata';
import type {
  OutputCodecRef,
  WorkflowArgs,
  WorkflowNode,
  WorkflowOutputSchema,
} from '../schemas/workflow';
import { outputText } from './output-text';
import { callModel, invokeTool, runCode, step } from './step-builders';
import { compileArgs } from './workflow-connections';
import type { HydrationContext } from './workflow-hydration';
import { bindingsFor } from './workflow-hydration';
import { outputSchemaOf } from './workflow-output';
import { emitOption, fromParam, lazyOption, paramFor } from './workflow-params';
import { nodeTools, registeredSentence, withCeiling } from './workflow-tool-entries';

//#region Model Nodes

/**
 * The model a `callModel` node runs on when neither it nor the harness names
 * one, and the `dynamicWorkflow` planner's under the same conditions.
 */
export const FALLBACK_MODEL = 'openai/gpt-4o';

export function hydrateCallModelNode(
  node: WorkflowNode,
  ctx: HydrationContext,
): Step<ContextData, string, string> {
  if (node.kind !== 'callModel') {
    return frameworkCast(undefined);
  }

  return withCeiling(
    callModel({
      id: node.id,
      context: node.context,
      model: lazyOption<string | undefined>(
        node,
        'model',
        node.model ?? ((execCtx: Context) => execCtx.harness.config.model ?? FALLBACK_MODEL),
      ),
      instructions: lazyOption(node, 'instructions', node.instructions),
      tools: lazyOption(node, 'tools', nodeTools(node, ctx)),
      toolChoice: node.toolChoice,
      params: node.params,
      output: resolveOutput(node.output, node.id, ctx),
      // The model is sent the schema as the document wrote it.
      outputJsonSchema: node.output && 'schema' in node.output ? node.output.schema : undefined,
      // A document the host did not write cannot hide its model calls from the stream.
      emit: ctx.acpBounds ? undefined : emitOption(node),
      projection: node.projection,
    }),
    node,
    ctx,
  );
}

/**
 * Resolve a `callModel` node's `output`: an inline JSON Schema to a validator,
 * a codec reference to a live `OutputCodec`.
 *
 * Hydrated steps are typed `<string, string>` (the JSON boundary erases output
 * types), so the result is cast to the step's erased output type — the
 * runtime still returns the parsed value. This is the same erasure the
 * rest of the hydrator applies via `frameworkCast`.
 *
 * @throws `NoeticConfigError` `INVALID_OUTPUT_SCHEMA` when the JSON Schema does not load, `UNKNOWN_UI_LIBRARY_REFERENCE` when the codec's library is not registered.
 */
function resolveOutput(
  output: WorkflowOutputSchema | OutputCodecRef | undefined,
  nodeId: string,
  ctx: HydrationContext,
): StandardSchemaV1<unknown, string> | OutputCodec<string> | undefined {
  if (!output) {
    return undefined;
  }
  return 'schema' in output
    ? frameworkCast(outputSchemaOf(output.schema, nodeId))
    : resolveOutputCodec(output, nodeId, ctx);
}

function resolveOutputCodec(
  ref: OutputCodecRef,
  nodeId: string,
  ctx: HydrationContext,
): OutputCodec<string> {
  const codec = ctx.uiLibraries?.get(ref.library);
  if (codec) {
    return frameworkCast<OutputCodec<string>>(codec);
  }
  throw new NoeticConfigError({
    code: 'UNKNOWN_UI_LIBRARY_REFERENCE',
    message: `UI library '${ref.library}' referenced in workflow node '${nodeId}' is not registered.`,
    hint: `Pass output codecs via HydrationContext.uiLibraries, e.g. new Map([['${ref.library}', openUi(myLibrary)]]) from @noetic-tools/openui. ${registeredSentence('UI libraries', ctx.uiLibraries?.keys() ?? [])}`,
  });
}

export function hydrateExtractNode(node: WorkflowNode): Step<ContextData, string, string> {
  if (node.kind !== 'extract') {
    return frameworkCast(undefined);
  }
  const { id, fields, state, assets, referenceDate, includeQuantiles, returnStateText } = node;
  const param = paramFor(node, 'state');
  return frameworkCast(
    step.extract({
      id,
      fields,
      state: param
        ? async (input, ctx) =>
            frameworkCast<string>(
              await fromParam(ctx, param, [
                input,
                ctx,
              ]),
            )
        : state,
      assets,
      referenceDate,
      includeQuantiles,
      returnStateText,
    }),
  );
}

//#endregion

//#region Tool and Expression Nodes

export function hydrateInvokeToolNode(
  node: WorkflowNode,
  ctx: HydrationContext,
): Step<ContextData, string, string> {
  if (node.kind !== 'invokeTool') {
    return frameworkCast(undefined);
  }

  const resolved = ctx.tools.get(node.toolName);
  if (!resolved) {
    throw new NoeticConfigError({
      code: 'UNKNOWN_TOOL_REFERENCE',
      message: `Tool '${node.toolName}' referenced in workflow node '${node.id}' is not registered.`,
      hint: `Register '${node.toolName}' in HydrationContext.tools before hydrating. ${registeredSentence('tools', ctx.tools.keys())}`,
    });
  }

  const args = compileArgs(
    frameworkCast<WorkflowArgs>(node.args),
    `args of invokeTool node '${node.id}'`,
    ctx.expressionLimits,
  );
  const param = paramFor(node, 'args');

  return frameworkCast(
    invokeTool({
      id: node.id,
      tool: resolved,
      args: (input: unknown, execCtx: Context) =>
        param
          ? fromParam(execCtx, param, [
              input,
              execCtx,
            ])
          : args(readInput(input), bindingsFor(execCtx, ctx)),
    }),
  );
}

export function hydrateComputeNode(
  node: WorkflowNode,
  ctx: HydrationContext,
): Step<ContextData, string, string> {
  if (node.kind !== 'compute') {
    return frameworkCast(undefined);
  }
  const expr = compileExpression(node.expr, `compute node '${node.id}'`, ctx.expressionLimits);
  return frameworkCast(
    runCode({
      id: node.id,
      execute: async (input: string, execCtx: Context) =>
        outputText(await compute(expr, readInput(input), bindingsFor(execCtx, ctx))),
    }),
  );
}

//#endregion
