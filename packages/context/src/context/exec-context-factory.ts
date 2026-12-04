import type { Context, ExecutionContext, ExecutionSpan, ScopedStorage } from '@noetic-tools/types';
import { estimateTokens, frameworkCast } from '@noetic-tools/types';
import { layerStateId } from './scope';
import { exportSpans } from './span-export';

type LayerStorage = (id: string) => ScopedStorage | undefined;
type Writer = {
  layerStorage?: LayerStorage;
  ownsLayerState?: () => boolean;
};
const writers = new WeakMap<ExecutionContext, Writer>();

/** @internal Give a hook storage for its own layer only. */
export function bindLayerStorage(
  ctx: ExecutionContext,
  id: string,
  peek = false,
): ExecutionContext {
  const writer = writers.get(ctx);
  if (!writer) {
    return ctx;
  }
  const storage = peek ? undefined : writer.layerStorage?.(id);
  return {
    ...ctx,
    layerStorage: storage,
    readLayerState: <T>(id: string) => {
      if (!canSetLayerState(ctx)) {
        return undefined;
      }
      const state = ctx.readLayerState<T>(id);
      return peek ? structuredClone(state) : snapshotLayerRead(state);
    },
  };
}

/** @internal A named hook can publish state only while its own step is open. */
export function canSetLayerState(ctx: ExecutionContext): boolean {
  return writers.get(ctx)?.ownsLayerState?.() ?? true;
}

/** @internal Separate data reads without changing how opaque in-memory state is used. */
export function snapshotLayerRead<T>(state: T): T {
  return state && typeof state === 'object' && isData(state, new Set())
    ? structuredClone(state)
    : state;
}

function isData(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value !== 'object') {
    return typeof value !== 'symbol' && typeof value !== 'function';
  }
  if (seen.has(value)) {
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== Array.prototype && proto !== null) {
    return false;
  }
  seen.add(value);
  return Reflect.ownKeys(value).every((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return (
      typeof key === 'string' &&
      field !== undefined &&
      'value' in field &&
      isData(field.value, seen)
    );
  });
}

/**
 * Optional overrides for `contextToExecCtx`. Used by `executeSpawn` to build
 * parent and child execution contexts that reuse the same tokenize / trace /
 * layer-state wiring as the main path, but with spawn-specific identity
 * (`executionId`, `depth`, `stepNumber`, and the scope used for layer-state
 * reads).
 */
export interface ExecCtxOverrides {
  callModel?: ExecutionContext['callModel'];
  executionId?: string;
  depth?: number;
  stepNumber?: number;
  tokenUsage?: ExecutionContext['tokenUsage'];
  cost?: number;
  /** Execution id to scope `readLayerState` to (defaults to `ctx.id`). */
  readLayerStateId?: string;
  /** Optional harness override (e.g. per-call tool facade in cassette mode). */
  harness?: Context['harness'];
}

/**
 * Maps a full `Context` to the lightweight `ExecutionContext` consumed by context layer hooks.
 * Centralised here so the mapping stays consistent across agent-harness, layer-api, and the
 * spawn interpreter.
 */
export function contextToExecCtx(ctx: Context, overrides?: ExecCtxOverrides): ExecutionContext {
  const harness = overrides?.harness ?? ctx.harness;
  const readLayerStateId = overrides?.readLayerStateId ?? ctx.id;
  const exec: ExecutionContext = {
    executionId: overrides?.executionId ?? ctx.id,
    ...(ctx.contextNamespace !== undefined && {
      contextNamespace: ctx.contextNamespace,
      layerStateId: layerStateId(ctx),
    }),
    threadId: ctx.threadId,
    resourceId: ctx.resourceId,
    depth: overrides?.depth ?? ctx.depth,
    stepNumber: overrides?.stepNumber ?? ctx.stepCount,
    tokenUsage: overrides?.tokenUsage ?? {
      input: ctx.tokens.input,
      output: ctx.tokens.output,
    },
    cost: overrides?.cost ?? ctx.cost,
    fs: harness.fs,
    shell: harness.shell,
    adapters: harness.adapters,
    callModel: overrides?.callModel,
    approve: approverOf(ctx, harness),
    tokenize: estimateTokens,
    trace: {
      setAttribute: (key, value) => ctx.span.setAttribute(key, value),
      addEvent: (name, attributes) => ctx.span.addEvent(name, attributes),
      createSpan: (name) => openSpan(ctx, name),
    },
    ...(ctx.contentNow !== undefined && {
      now: ctx.contentNow,
    }),
    ...(ctx.contentTzOffsetMinutes !== undefined && {
      tzOffsetMinutes: ctx.contentTzOffsetMinutes,
    }),
    readLayerState: <T>(layerId: string): T | undefined =>
      harness.getLayerState<T>(
        ctx.contextNamespace === undefined ? readLayerStateId : layerStateId(ctx),
        layerId,
      ),
  };
  if (ctx.contextNamespace !== undefined) {
    const source = frameworkCast<Writer>(ctx);
    writers.set(exec, {
      layerStorage: source.layerStorage?.bind(ctx),
      ownsLayerState: source.ownsLayerState?.bind(ctx),
    });
  }
  return exec;
}

/** The harness's approval seam, bound to `ctx`, when the harness has one. */
function approverOf(ctx: Context, harness: Context['harness']): ExecutionContext['approve'] {
  const approve = harness.approve?.bind(harness);
  if (!approve) {
    return undefined;
  }
  return (request) =>
    approve({
      ...request,
      ctx,
    });
}

/** Opens a span under `ctx.span` that exports itself to the harness when it ends. */
function openSpan(ctx: Context, name: string): ExecutionSpan {
  const span = ctx.harness.createSpan(name, ctx.span);
  return {
    setAttribute: (key, value) => span.setAttribute(key, value),
    addEvent: (event, attributes) => span.addEvent(event, attributes),
    end: async () => {
      span.end();
      await exportSpans(ctx.harness.traceExporter, [
        span,
      ]);
    },
  };
}
