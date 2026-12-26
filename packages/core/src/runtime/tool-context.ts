import { layerStateId, snapshotLayerRead } from '@noetic-tools/context';
import type {
  AgentHarnessContract,
  Context,
  Tool,
  ToolContext,
  ToolExecutionContext,
} from '@noetic-tools/types';
import { ContextImpl, rootIdOf } from './context-impl';
import type { ToolCallHold } from './tool-call-result';

function buildToolContext(harness: AgentHarnessContract, ctx: Context): ToolContext {
  const stateId = layerStateId(ctx);
  const open = () =>
    ctx.contextNamespace === undefined || (ctx instanceof ContextImpl && ctx.ownsLayerState());
  return {
    get<T>(layerId: string): T | undefined {
      if (!open()) {
        return undefined;
      }
      const state = harness.getLayerState<T>(stateId, layerId);
      return ctx.contextNamespace === undefined ? state : snapshotLayerRead(state);
    },
    set<T>(layerId: string, state: T): void {
      if (open()) {
        harness.setLayerState(
          stateId,
          layerId,
          ctx.contextNamespace === undefined ? state : snapshotLayerRead(state),
        );
      }
    },
  };
}

/**
 * The idempotency key of a tool call: the turn's root execution and the call's id.
 * With `scope`, where in the run the call was made, since a call id is only as
 * unique as the provider that made it up.
 */
export function toolIdempotencyKey(
  executionId: string,
  toolCallId: string,
  scope?: string,
): string {
  return scope === undefined
    ? `${executionId}:tool:${toolCallId}`
    : `${executionId}:tool:${scope}:${toolCallId}`;
}

/** Where in the run each tool context's call was made, for those built knowing it. */
const keyScopes = new WeakMap<ToolExecutionContext, string>();

/** @internal The scope `toolCtx`'s idempotency key was made with, if it had one. */
export function keyScopeOf(toolCtx: ToolExecutionContext): string | undefined {
  return keyScopes.get(toolCtx);
}

/** What each tool context's call was held as, for those built by a tool pipeline. */
const callHolds = new WeakMap<ToolExecutionContext, ToolCallHold>();

/** The code of the tools that ask themselves whether a call of theirs may run. */
const askingBodies = new WeakSet<Tool['execute']>();

/** @internal Has a pipeline tell the body of `tool` how its call is held, since it asks about it. */
export function noteAsksInBody({ execute }: Pick<Tool, 'execute'>): void {
  askingBodies.add(execute);
}

/** @internal Whether the body of `tool` asks. Any other may call one that does with its own context. */
export function asksInBody({ execute }: Pick<Tool, 'execute'>): boolean {
  return askingBodies.has(execute);
}

/** @internal How the call `toolCtx` belongs to is held, when a pipeline can hold it. */
export function callHoldOf(toolCtx: ToolExecutionContext): ToolCallHold | undefined {
  return callHolds.get(toolCtx);
}

/** The contexts of calls made of a tool that asks in its body, and not by the code of another tool. */
const directCalls = new WeakSet<ToolExecutionContext>();

/** @internal Whether `toolCtx` is of a call that a pipeline or a step makes of the tool itself, whose layers it asked. */
export function isDirectCall(toolCtx: ToolExecutionContext): boolean {
  return directCalls.has(toolCtx);
}

export function buildToolExecutionContext(
  ctx: Context,
  harness: AgentHarnessContract,
  call?:
    | string
    | {
        callId?: string;
        /** The id the idempotency key is made from, when it is not `callId`. */
        recordId?: string;
        /** Where in the run the call was made (see `toolIdempotencyKey`). */
        keyScope?: string;
        /** What a body that asks for approval itself is to go by. */
        hold?: ToolCallHold;
        /** The tool called, when it is one that asks in its body. */
        tool?: Tool;
      },
): ToolExecutionContext {
  const callId = typeof call === 'string' ? call : call?.callId;
  const recordId = typeof call === 'string' ? call : (call?.recordId ?? call?.callId);
  const keyScope = typeof call === 'string' ? undefined : call?.keyScope;
  const toolContext = buildToolContext(harness, ctx);
  const built: ToolExecutionContext = {
    ctx,
    harness,
    fs: harness.fs,
    shell: harness.shell,
    adapters: harness.adapters,
    context: toolContext,
    assembledView: ctx.itemLog.items,
    lastStepMeta: ctx.lastStepMeta,
    ...(callId === undefined
      ? {}
      : {
          callId,
        }),
    ...(recordId === undefined
      ? {}
      : {
          // The root execution's id: a child context gets a new id on every resume.
          idempotencyKey: toolIdempotencyKey(rootIdOf(ctx), recordId, keyScope),
        }),
  };
  if (keyScope !== undefined) {
    keyScopes.set(built, keyScope);
  }
  if (typeof call === 'object' && call.tool && asksInBody(call.tool)) {
    directCalls.add(built);
    if (call.hold) {
      callHolds.set(built, call.hold);
    }
  }
  return built;
}
