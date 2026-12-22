/**
 * Hydrators for the JSON workflow nodes that run through a subprocess adapter:
 * `acp-agent` with its tools (spec 27), and `runCode`.
 */

import type { ContextData } from '@noetic-tools/context';
import type {
  AcpContentBlock,
  AcpPermissionHandler,
  AcpPermissionOutcome,
  AcpPermissionPolicy,
  AcpPermissionRule,
  Context,
  ProcessSubprocessRequest,
  Step,
  SubprocessAdapter,
} from '@noetic-tools/types';
import { frameworkCast, NoeticConfigError } from '@noetic-tools/types';
import type { AcpAgentWorkflowNode, WorkflowNode } from '../schemas/workflow';
import { DetachedHandleImpl } from '../util/detached-handle';
import { commandLaunchers } from '../util/workflow-command';
import { outputText } from './output-text';
import { runCode, step } from './step-builders';
import { boundedAcpSettings } from './workflow-acp-grants';
import type { HydrationContext } from './workflow-hydration';
import { outputSchemaOf } from './workflow-output';
import { emitOption, fromParam, lazyOption, paramFor, paramFunction } from './workflow-params';
import { checkRunCodeNode } from './workflow-run-code-grant';
import { nodeTools, withCeiling } from './workflow-tool-entries';

//#region Node Hydrators

/**
 * Hydrates an `acp-agent` node into `step.acpAgent`. Under `ctx.acpBounds` the
 * node's cwd, client capabilities and session key are held to its agent's
 * grant (see `boundedAcpSettings`).
 *
 * @throws `NoeticConfigError` `UNKNOWN_ACP_AGENT_REFERENCE` when `ctx.acpAgents` has no adapter for the node's agent.
 */
export function hydrateAcpAgentNode(
  node: WorkflowNode,
  ctx: HydrationContext,
): Step<ContextData, string, string> {
  if (node.kind !== 'acp-agent') {
    return frameworkCast(undefined);
  }
  const agent = ctx.acpAgents?.get(node.agent);
  if (!agent) {
    throw new NoeticConfigError({
      code: 'UNKNOWN_ACP_AGENT_REFERENCE',
      message: `ACP agent '${node.agent}' referenced in workflow node '${node.id}' is not registered.`,
      hint: 'Pass agent adapters via HydrationContext.acpAgents, e.g. createAcpAgentRegistry(claudeCode()) from @noetic-tools/acp.',
    });
  }
  const bounded = ctx.acpBounds ? boundedAcpSettings(node, ctx.acpBounds) : node;
  const built: Step<ContextData, string, string> = step.acpAgent({
    id: node.id,
    context: node.context,
    agent,
    // An empty prompt makes the step's input the prompt.
    prompt: lazyOption(node, 'prompt', node.prompt ?? ''),
    content: lazyOption(
      node,
      'content',
      frameworkCast<ReadonlyArray<AcpContentBlock> | undefined>(node.content),
    ),
    instructions: lazyOption(node, 'instructions', node.instructions),
    cwd: lazyOption(node, 'cwd', bounded.cwd),
    mode: lazyOption(node, 'mode', node.mode),
    model: lazyOption(node, 'model', node.model),
    tools: lazyOption(
      node,
      'tools',
      nodeTools(node, {
        ...ctx,
        spawn: agent.spawn,
      }),
    ),
    permissions: node.permissions && permissionPolicy(node.permissions),
    onPermissionRequest: permissionHandler(node),
    clientCapabilities: bounded.clientCapabilities,
    session: bounded.session,
    subprocess: node.subprocess,
    fs: node.fs,
    shell: node.shell,
    output: node.output && frameworkCast(outputSchemaOf(node.output.schema, node.id)),
    // A document the host did not write cannot hide its agent's turn from the stream.
    emit: ctx.acpBounds ? undefined : emitOption(node),
  });
  return withCeiling(built, node, ctx);
}

export function hydrateRunCodeNode(
  node: WorkflowNode,
  ctx: HydrationContext,
): Step<ContextData, string, string> {
  if (node.kind !== 'runCode') {
    return frameworkCast(undefined);
  }
  const inProcess = paramFor(node, 'execute');
  if (inProcess) {
    return frameworkCast(
      runCode({
        id: node.id,
        retry: node.retry,
        subprocess: namedSubprocess(node.subprocess, node.id, ctx),
        // Not `async`: a generator the function gives must reach the step as one.
        execute: (input: string, execCtx: Context) =>
          frameworkCast<Promise<string>>(
            fromParam(execCtx, inProcess, [
              input,
              execCtx,
            ]),
          ),
      }),
    );
  }
  // The schema gives a node without `fromParams.execute` its code.
  const code = node.execute ?? '';
  const subprocessRef = node.subprocess;
  return frameworkCast(
    runCode({
      id: node.id,
      retry: node.retry,
      execute: async (input: string, execCtx: Context) => {
        const adapter = resolveSubprocessAdapter({
          ref: subprocessRef,
          hydrationCtx: ctx,
          execCtx,
          nodeId: node.id,
        });
        return runCodeViaSubprocess({
          adapter,
          ctx: execCtx,
          nodeId: node.id,
          code,
          input: outputText(input),
        });
      },
    }),
  );
}

//#endregion

//#region Helpers

/**
 * The subprocess adapter a node names, resolved when the document hydrates.
 *
 * @throws `NoeticConfigError` `UNKNOWN_SUBPROCESS_REFERENCE` when the hydration context resolves no such adapter.
 */
export function namedSubprocess(
  ref: string | undefined,
  nodeId: string,
  ctx: HydrationContext,
): SubprocessAdapter | undefined {
  if (ref === undefined) {
    return undefined;
  }
  const adapter = ctx.resolveSubprocess?.(ref);
  if (adapter) {
    return adapter;
  }
  throw new NoeticConfigError({
    code: 'UNKNOWN_SUBPROCESS_REFERENCE',
    message: `Subprocess adapter '${ref}' referenced in node '${nodeId}' could not be resolved.`,
    hint: 'Pass a `resolveSubprocess(ref)` mapping in the HydrationContext, or omit `subprocess` to use the harness adapter.',
  });
}

/** A node's permission policy as the step takes it: a `titlePattern` becomes the `RegExp` title it stands for. */
function permissionPolicy(
  policy: NonNullable<AcpAgentWorkflowNode['permissions']>,
): AcpPermissionPolicy {
  const rules = (list: typeof policy.allow): AcpPermissionRule[] | undefined =>
    list?.map((rule) => ({
      kind: rule.kind,
      title:
        rule.titlePattern === undefined
          ? rule.title
          : new RegExp(rule.titlePattern, rule.titleFlags),
    }));
  return {
    default: policy.default,
    allow: rules(policy.allow),
    deny: rules(policy.deny),
    persist: policy.persist,
  };
}

/** The step's permission handler, when the node names a param holding one. */
function permissionHandler(node: AcpAgentWorkflowNode): AcpPermissionHandler | undefined {
  const param = paramFor(node, 'onPermissionRequest');
  return param
    ? async (request, execCtx, info) =>
        frameworkCast<AcpPermissionOutcome>(
          await paramFunction(execCtx, param)(request, execCtx, info),
        )
    : undefined;
}

/**
 * The subprocess adapter a `runCode` node runs through: the harness's default
 * when it names none, else the one the host's `resolveSubprocess` gives for
 * the name, else the harness's adapter of that name. `resolveSubprocess` is
 * the host's own code and needs no grant; a harness name does, under
 * `runCodeBounds`.
 *
 * @throws `NoeticConfigError` `CONNECTION_NOT_ALLOWED` for a harness name the bounds do not grant,
 * `UNKNOWN_SUBPROCESS_REFERENCE` when neither knows the name.
 */
function resolveSubprocessAdapter(opts: {
  ref: string | undefined;
  hydrationCtx: HydrationContext;
  execCtx: Context;
  nodeId: string;
}): SubprocessAdapter {
  const { ref, hydrationCtx, execCtx, nodeId } = opts;
  if (ref === undefined) {
    return execCtx.subprocess;
  }
  const resolved = hydrationCtx.resolveSubprocess?.(ref);
  if (resolved) {
    return resolved;
  }
  const bounds = hydrationCtx.runCodeBounds;
  if (bounds) {
    checkRunCodeNode(
      {
        id: nodeId,
        subprocess: ref,
      },
      bounds,
    );
  }
  const names = execCtx.adapters.subprocess.list().map((adapter) => adapter.name);
  if (names.includes(ref)) {
    return execCtx.adapters.subprocess.get(ref);
  }
  // Only a document the host wrote is told the harness's names.
  const known = bounds ? '' : ` The harness has ${names.map((name) => `'${name}'`).join(', ')}.`;
  throw new NoeticConfigError({
    code: 'UNKNOWN_SUBPROCESS_REFERENCE',
    message: `Subprocess adapter '${ref}' referenced in run node '${nodeId}' could not be resolved.${known}`,
    hint: bounds
      ? 'Omit `subprocess` to run on the default adapter.'
      : 'Name one of the harness adapters, map the name in `HydrationContext.resolveSubprocess`, or omit `subprocess` to use the harness default (ctx.subprocess).',
  });
}

/**
 * Dispatches a `runCode` node's code string through a subprocess adapter: ships the
 * code plus the JSON-stringified input as a process request (input on stdin),
 * waits for the handle to settle, and returns the captured stdout as the step
 * output. A non-zero exit / failed handle surfaces as a thrown error.
 *
 * The code is never eval'd in-process (Cloudflare Workers forbid eval). The
 * adapter owns running the code and capturing stdout into `handle.metadata.result`.
 */
async function runCodeViaSubprocess(opts: {
  adapter: SubprocessAdapter;
  ctx: Context;
  nodeId: string;
  code: string;
  input: string;
}): Promise<string> {
  const { adapter, ctx, nodeId, code, input } = opts;
  const request: ProcessSubprocessRequest = {
    kind: 'process',
    command: 'node',
    args: [
      '-e',
      code,
    ],
    stdin: input,
    metadata: {
      noeticRun: true,
      stepId: nodeId,
      code,
      input,
    },
  };
  const launch = commandLaunchers.get(ctx);
  const handle = new DetachedHandleImpl<string>({
    id: `run-${nodeId}`,
    stepId: nodeId,
    spawned: launch ? launch.spawn(adapter, request) : adapter.spawn(request),
  });
  const result = await handle.await();
  return outputText(result);
}

//#endregion
