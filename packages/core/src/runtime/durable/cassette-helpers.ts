/**
 * Runtime helpers for cassette replay mode (spec 39):
 * - Context/lane accessors (`cassetteTurnOf`, `cassetteCollectorOf`, `isCassetteTainted`, `taintCassette`)
 * - Layer-state write capture (`wrapLayerStoreForCassette`, `createCassetteToolCollector`)
 * - Bound default-deny harness facade for `tool.execute` (`createCassetteHarnessFacade`)
 * - Side-channel replay (`reapplyCassetteSideChannels`)
 */

import type { LayerStateStore } from '@noetic-tools/context';
import { layerStateId } from '@noetic-tools/context';
import type {
  ArtifactStore,
  Context,
  ContextData,
  StandardSchemaV1,
  StepMeta,
  Tool,
} from '@noetic-tools/types';
import { frameworkCast, isStandardJsonSchema, isZodSchema } from '@noetic-tools/types';
import { z } from 'zod';
import { realHarnessOf, registerHarnessFacade } from '../../util/harness-internals';
import { emitFrameworkEvent, getBroadcaster } from '../broadcaster-utils';
import { ContextImpl, rootIdOf } from '../context-impl';
import { withBroadcastParkHook } from '../event-broadcaster';
import { heldCallsOf } from '../held-calls';
import type {
  CassetteEntry,
  CassetteToolCollector,
  CassetteTurnSession,
  ReplayDivergedReason,
} from './cassette-policy';
import {
  asRecordedItems,
  deepEqualStructural,
  replayDivergedError,
  safeCloneState,
} from './cassette-policy';

/** Return the active cassette turn session for `ctx`, if cassette mode is active. */
export function cassetteTurnOf<TContext = ContextData>(
  ctx: Context<TContext, unknown>,
): CassetteTurnSession | undefined {
  return ctx instanceof ContextImpl ? ctx.cassetteTurn : undefined;
}

/** Return the active cassette tool/retry collector for `ctx`, if running inside a suppressed scope. */
export function cassetteCollectorOf<TContext = ContextData>(
  ctx: Context<TContext, unknown>,
): CassetteToolCollector | undefined {
  return ctx instanceof ContextImpl ? ctx.cassetteCollector : undefined;
}

/** Whether `ctx`'s execution branch has already diverged and switched to live execution. */
export function isCassetteTainted<TContext = ContextData>(
  ctx: Context<TContext, unknown>,
): boolean {
  return ctx instanceof ContextImpl ? ctx.cassetteTainted : false;
}

/** Divergence metadata emitted via `step_diverged` on the first non-strict miss of a recorded lane. */
export interface CassetteDivergenceInfo {
  path?: string;
  stepId?: string;
  reason: string;
  expected?: unknown;
  actual?: unknown;
}

/** Mark `ctx` (and its turn) as diverged so subsequent boundaries on this lane run live. */
export function taintCassette<TContext = ContextData>(
  ctx: Context<TContext, unknown>,
  divergence?: CassetteDivergenceInfo,
): void {
  if (!(ctx instanceof ContextImpl)) {
    return;
  }
  const wasTainted = ctx.cassetteTainted;
  ctx.cassetteTainted = true;
  if (ctx.cassetteTurn) {
    ctx.cassetteTurn.diverged = true;
    if (
      !wasTainted &&
      divergence &&
      ctx.cassetteTurn.recorded !== null &&
      divergence.reason !== 'tainted'
    ) {
      emitFrameworkEvent({
        broadcaster: getBroadcaster(ctx),
        agentName: ctx.harness.config.name,
        eventType: 'step_diverged',
        data: {
          threadId: ctx.threadId,
          ...(divergence.path !== undefined && {
            path: divergence.path,
          }),
          ...(divergence.stepId !== undefined && {
            stepId: divergence.stepId,
          }),
          reason: divergence.reason,
          ...(divergence.expected !== undefined && {
            diff: {
              expected: divergence.expected,
              actual: divergence.actual,
            },
          }),
        },
      });
    }
  }
}

/**
 * Handle a cassette lookup miss across any provider boundary:
 * - In strict mode, latches and throws `replay_diverged` (mapping `'tainted'` to `'missing'`).
 * - In non-strict mode, runs `checkEffectPrefixGuard` (unless disabled) and taints the lane
 *   with divergence metadata so `step_diverged` is emitted on the first miss.
 */
export function handleCassetteMiss<TContext = ContextData>(params: {
  turn: CassetteTurnSession;
  ctx: Context<TContext, unknown>;
  path: string;
  stepId: string;
  reason: ReplayDivergedReason | 'tainted';
  expected?: unknown;
  actual?: unknown;
  checkEffectGuard?: boolean;
  ignoreEffectPath?: string;
  connections?: ReadonlyArray<string | undefined>;
  acpSession?: string;
}): void {
  const {
    turn,
    ctx,
    path,
    stepId,
    reason,
    expected,
    actual,
    checkEffectGuard = true,
    ignoreEffectPath,
    connections,
    acpSession,
  } = params;
  if (turn.strict) {
    throw turn.latchStrict(
      replayDivergedError({
        threadId: turn.threadId,
        path,
        stepId,
        reason: reason === 'tainted' ? 'missing' : reason,
        ...(expected !== undefined && {
          diff: {
            expected,
            actual,
          },
        }),
      }),
    );
  }
  if (checkEffectGuard) {
    turn.checkEffectPrefixGuard(path, stepId, ignoreEffectPath);
  }
  if (connections) {
    for (const connection of connections) {
      if (connection) {
        turn.checkStatefulPrefixGuard({
          path,
          stepId,
          connection,
        });
      }
    }
  }
  if (acpSession) {
    turn.checkStatefulPrefixGuard({
      path,
      stepId,
      acpSession,
    });
  }
  taintCassette(ctx, {
    path,
    stepId,
    reason,
    ...(expected !== undefined && {
      expected,
      actual,
    }),
  });
}

/** Current step execution path on `ctx` (or `''` if outside a step). */
export function cassettePathOf<TContext = ContextData>(ctx: Context<TContext, unknown>): string {
  return ctx instanceof ContextImpl ? ctx.cassettePath() : '';
}

/** See `ContextImpl.olderCassettePath`. */
export function olderCassettePathOf(ctx: Context): string | undefined {
  return ctx instanceof ContextImpl ? ctx.olderCassettePath() : undefined;
}

/** Derive the enclosing step id from a cassette path, falling back to `fallback`. */
export function stepIdFromCassettePath(basePath: string, fallback: string): string {
  return basePath.split('/').at(-1)?.split('#')[0] || fallback;
}

/** Build a fresh per-call/per-attempt collector allowing layer writes on `ctx` and its ancestors. */
export function createCassetteToolCollector(ctx: Context): CassetteToolCollector {
  const allowedStateIds = new Set<string>();
  for (let cur: Context | null = ctx; cur !== null; cur = cur.parent) {
    allowedStateIds.add(layerStateId(cur));
  }
  return {
    connections: new Set<string>(),
    acpSessions: new Set<string>(),
    layerWrites: [],
    allowedStateIds,
    childContextIds: new Set<string>(),
    nonReplayable: false,
    settled: false,
  };
}

const ROOT_EXEC_TOKEN = '$root';

/** A JSON two-element tuple led by an ID, or undefined when `json` is anything else. */
function parseIdTuple(json: string):
  | [
      string,
      unknown,
    ]
  | undefined {
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string') {
      return [
        parsed[0],
        parsed[1],
      ];
    }
  } catch {
    // Not JSON, so not a tuple.
  }
  return undefined;
}

/**
 * Rewrite `from` to `to` across bare execution IDs, `${from}:...`/`${from}/...` prefixes,
 * `layerKey()`-encoded `context:[key, namespace]` IDs, and JSON `[rootId, dispatchPath]` tuples.
 */
function rewriteExecIdToken(value: string, from: string, to: string): string {
  if (value === from) {
    return to;
  }
  if (value.startsWith(`${from}:`) || value.startsWith(`${from}/`)) {
    return `${to}${value.slice(from.length)}`;
  }
  const prefix = value.startsWith('context:') ? 'context:' : '';
  if (!prefix && !value.startsWith('[')) {
    return value;
  }
  const tuple = parseIdTuple(value.slice(prefix.length));
  if (!tuple) {
    return value;
  }
  const [head, tail] = tuple;
  if (prefix && typeof tail !== 'string') {
    return value;
  }
  const nextHead = rewriteExecIdToken(head, from, to);
  if (nextHead === head) {
    return value;
  }
  return `${prefix}${JSON.stringify([
    nextHead,
    tail,
  ])}`;
}

/** Normalize a root context's executionId token to `$root` so `harness.run()` layerWrites replay across fresh contexts. */
export function normalizeLayerStateExecId<TContext = ContextData>(
  executionId: string,
  ctx: Context<TContext, unknown>,
): string {
  const rootId = rootIdOf(frameworkCast<Context>(ctx));
  return rewriteExecIdToken(executionId, rootId, ROOT_EXEC_TOKEN);
}

/** Resolve a normalized `$root` executionId token back to the active root context's `id`. */
export function resolveLayerStateExecId<TContext = ContextData>(
  executionId: string,
  ctx: Context<TContext, unknown>,
): string {
  const rootId = rootIdOf(frameworkCast<Context>(ctx));
  return rewriteExecIdToken(executionId, ROOT_EXEC_TOKEN, rootId);
}

function isChildContextStateId(executionId: string, childContextIds: ReadonlySet<string>): boolean {
  if (childContextIds.size === 0) {
    return false;
  }
  if (childContextIds.has(executionId)) {
    return true;
  }
  for (const childId of childContextIds) {
    if (
      executionId.startsWith(`${childId}:`) ||
      executionId.startsWith(`${childId}/`) ||
      executionId.startsWith(`context:[${JSON.stringify(childId)},`)
    ) {
      return true;
    }
  }
  return false;
}

function recordCollectorLayerWrite<TContext = ContextData>(params: {
  collector: CassetteToolCollector;
  ctx: Context<TContext, unknown>;
  executionId: string;
  layerId: string;
  state: unknown;
}): void {
  const { collector, ctx, executionId, layerId, state } = params;
  if (collector.settled) {
    return;
  }
  // Drop layer writes targeting throwaway child contexts created inside tool.execute (spec 39).
  if (isChildContextStateId(executionId, collector.childContextIds)) {
    return;
  }
  if (collector.allowedStateIds.has(executionId)) {
    const cloned = safeCloneState(state);
    if (!cloned.ok) {
      collector.nonReplayable = true;
    } else {
      collector.layerWrites.push({
        executionId: normalizeLayerStateExecId(executionId, ctx),
        layerId,
        state: cloned.value,
      });
    }
  } else {
    collector.nonReplayable = true;
  }
}

const wrappedLayerStores = new WeakMap<LayerStateStore, CassetteToolCollector>();

function wrapRawLayerStore(
  rawStore: LayerStateStore,
  collector: CassetteToolCollector,
  ctx: Context,
): LayerStateStore {
  if (wrappedLayerStores.get(rawStore) === collector) {
    return rawStore;
  }
  const proxy = new Proxy(rawStore, {
    get(storeTarget, storeProp) {
      if (storeProp === 'set') {
        return <T>(executionId: string, layerId: string, state: T): void => {
          storeTarget.set(executionId, layerId, state);
          recordCollectorLayerWrite({
            collector,
            ctx,
            executionId,
            layerId,
            state,
          });
        };
      }
      const val = Reflect.get(storeTarget, storeProp, storeTarget);
      return typeof val === 'function' ? val.bind(storeTarget) : val;
    },
  });
  wrappedLayerStores.set(proxy, collector);
  return proxy;
}

/**
 * Wrap `store` so any `set(executionId, layerId, state)` while `ctx` carries an active
 * `cassetteCollector` is captured (if `executionId` belongs to `ctx` or an ancestor) or
 * marks the collector `nonReplayable` (if it targets a foreign context).
 */
export function wrapLayerStoreForCassette<TContext = ContextData>(
  store: LayerStateStore,
  ctx: Context<TContext, unknown>,
): LayerStateStore {
  const collector = cassetteCollectorOf(ctx);
  if (!collector) {
    return store;
  }
  return wrapRawLayerStore(store, collector, frameworkCast<Context>(ctx));
}

const FACADE_SAFE_READS = new Set<string | symbol>([
  'config',
  'fs',
  'shell',
  'subprocess',
  'adapters',
  'artifacts',
  'rootCwdState',
  'traceExporter',
  'itemSchemas',
  'recallCache',
  'contextCache',
  'drains',
  'channelStore',
  'interactive',
  'cassetteManager',
  'getLayerState',
  'createSpan',
  'getStatus',
  'getUsage',
  'getQueueSize',
  'getConnectionStatus',
  'getCurrentContext',
  'getAgentResponse',
  'getTextStream',
  'getReasoningStream',
  'getItemStream',
  'getFullStream',
  'getContextStream',
  'pending',
  'listTriggers',
  'beforeToolCall',
  'afterModelCall',
  'projectHistory',
  'runAppendPipeline',
  'executeRerender',
  'recallLayers',
  'recallLayersAtomic',
  'recallLayersEventual',
  'storeLayers',
  'initLayers',
  'heldThreadOf',
  'checkNotAborted',
  '_observeContext',
  'callModel',
  'decide',
  'approve',
  'then',
]);

/** @internal Default thread id used by `AgentHarness` when no `threadId` scope is passed. */
export const DEFAULT_CASSETTE_THREAD_ID = '__default__';

/** @internal Symbol sentinel recorded for `waitForIdle()`, which waits only on non-idle sessions. */
export const ANY_CASSETTE_SESSION: unique symbol = Symbol('noetic.cassette.anySession');

type CassetteWaitTarget = string | typeof ANY_CASSETTE_SESSION;

/** How many waits one thread has open on another, and how many of them are reads parked on its stream. */
interface CassetteWaits {
  count: number;
  reads: number;
}

const cassetteBlockedBy = new WeakMap<
  object,
  Map<string, Map<CassetteWaitTarget, CassetteWaits>>
>();

/** @internal The waits open between threads (`waiter -> target -> waits`), read by `close()`. */
export function cassetteBlockedByOf(
  harness: object,
): ReadonlyMap<string, ReadonlyMap<CassetteWaitTarget, Readonly<CassetteWaits>>> {
  return cassetteBlockedBy.get(realHarnessOf(harness)) ?? new Map();
}

/**
 * Record that `waiterThreadId` waits on a step or a response of `target`. A
 * thread running a step on itself, or awaiting its own response, waits on
 * nothing new, so that wait is not recorded.
 */
function recordCassetteBlockedBy(
  harness: Context['harness'],
  waiterThreadId: string,
  target: CassetteWaitTarget,
): () => void {
  if (waiterThreadId === target) {
    return () => {};
  }
  return recordCassetteWait(harness, {
    waiterThreadId,
    target,
    reads: 0,
  });
}

/**
 * Record a wait of `waiterThreadId` on `target` until the returned function is
 * called; `reads` is 1 for a read parked on the target's stream. A thread
 * parked on its own stream is recorded like any other: only `close()` can end
 * that wait.
 */
function recordCassetteWait(
  harness: Context['harness'],
  wait: {
    waiterThreadId: string;
    target: CassetteWaitTarget;
    reads: 0 | 1;
  },
): () => void {
  const real = realHarnessOf(harness);
  const graph =
    cassetteBlockedBy.get(real) ?? new Map<string, Map<CassetteWaitTarget, CassetteWaits>>();
  cassetteBlockedBy.set(real, graph);
  const targets = graph.get(wait.waiterThreadId) ?? new Map<CassetteWaitTarget, CassetteWaits>();
  graph.set(wait.waiterThreadId, targets);
  const waits = targets.get(wait.target) ?? {
    count: 0,
    reads: 0,
  };
  targets.set(wait.target, waits);
  waits.count += 1;
  waits.reads += wait.reads;
  heldCallsOf(real).notifyWaiterChange();
  return () => {
    waits.count -= 1;
    waits.reads -= wait.reads;
    if (waits.count > 0) {
      return;
    }
    if (targets.get(wait.target) === waits) {
      targets.delete(wait.target);
    }
    if (targets.size === 0 && graph.get(wait.waiterThreadId) === targets) {
      graph.delete(wait.waiterThreadId);
    }
  };
}

const STREAM_GETTER_PROPS = new Set<PropertyKey>([
  'getFullStream',
  'getTextStream',
  'getReasoningStream',
  'getItemStream',
]);

function wrapAsyncIterableWithBlockTracking<T>(
  iterable: AsyncIterable<T>,
  harness: Context['harness'],
  waiterThreadId: string,
  targetThreadId: string,
): AsyncIterable<T> {
  const onPark = () =>
    recordCassetteWait(harness, {
      waiterThreadId,
      target: targetThreadId,
      reads: 1,
    });
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      const inner = withBroadcastParkHook(onPark, () => iterable[Symbol.asyncIterator]());
      let started = false;
      return {
        next() {
          // A stream built on an async generator opens the broadcaster's iterator
          // on its first `next()`, so that call too must run under the hook.
          if (!started) {
            started = true;
            return withBroadcastParkHook(onPark, () => inner.next());
          }
          return inner.next();
        },
        return: inner.return ? (value) => inner.return!(value) : undefined,
        throw: inner.throw ? (err) => inner.throw!(err) : undefined,
      };
    },
  };
}

/**
 * Thin transparent proxy for `Context.harness` in cassette mode: intercepts
 * `run()`, `getAgentResponse()`, `waitForIdle()`, and session stream getters to
 * record blocked-on edges between threads so `close()` can transitively abandon
 * turns blocked on another thread's hold without affecting unrelated in-flight
 * turns or host waiters.
 */
export function wrapHarnessForCassetteTracking(
  realHarness: Context['harness'],
  waiterThreadId: string,
): Context['harness'] {
  const unwrapped = realHarnessOf(realHarness);
  const proxy = new Proxy(unwrapped, {
    get(target, prop) {
      if (prop === 'run') {
        return async (step: unknown, input: unknown, runCtx: Context): Promise<unknown> => {
          const release = recordCassetteBlockedBy(target, waiterThreadId, runCtx.threadId);
          try {
            return await target.run(frameworkCast(step), input, runCtx);
          } finally {
            release();
          }
        };
      }
      if (prop === 'getAgentResponse' || prop === 'waitForIdle') {
        return async (scope?: { threadId?: string }): Promise<unknown> => {
          const targetThreadId =
            prop === 'waitForIdle'
              ? ANY_CASSETTE_SESSION
              : (scope?.threadId ?? DEFAULT_CASSETTE_THREAD_ID);
          const release = recordCassetteBlockedBy(target, waiterThreadId, targetThreadId);
          try {
            const fn = Reflect.get(target, prop, target);
            return await frameworkCast<(s?: { threadId?: string }) => Promise<unknown>>(fn).call(
              target,
              scope,
            );
          } finally {
            release();
          }
        };
      }
      if (STREAM_GETTER_PROPS.has(prop)) {
        return (scope?: { threadId?: string }): AsyncIterable<unknown> => {
          const targetThreadId = scope?.threadId ?? DEFAULT_CASSETTE_THREAD_ID;
          const fn = Reflect.get(target, prop, target);
          const stream = frameworkCast<(s?: { threadId?: string }) => AsyncIterable<unknown>>(
            fn,
          ).call(target, scope);
          return wrapAsyncIterableWithBlockTracking(stream, target, waiterThreadId, targetThreadId);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  registerHarnessFacade(proxy, unwrapped);
  return proxy;
}

/**
 * Thin transparent harness proxy for suppressed lanes (`acpAgent`, `wait.around`, `verify.act`,
 * `facade.run`): intercepts only `setLayerState` and `layerStateStore` to record into `collector`
 * while delegating every other harness method transparently (no default-deny).
 */
export function createCassetteLayerCaptureFacade(
  realHarness: Context['harness'],
  collector: CassetteToolCollector,
  ctx: Context,
): Context['harness'] {
  const unwrapped = realHarnessOf(realHarness);
  const tracked = wrapHarnessForCassetteTracking(unwrapped, ctx.threadId);
  const facade = new Proxy(tracked, {
    get(target, prop) {
      if (prop === 'layerStateStore') {
        const rawStore = frameworkCast<{
          layerStateStore?: LayerStateStore;
        }>(unwrapped).layerStateStore;
        return rawStore ? wrapRawLayerStore(rawStore, collector, ctx) : rawStore;
      }
      if (prop === 'setLayerState') {
        return <T>(executionId: string, layerId: string, state: T): void => {
          unwrapped.setLayerState(executionId, layerId, state);
          recordCollectorLayerWrite({
            collector,
            ctx,
            executionId,
            layerId,
            state,
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  registerHarnessFacade(facade, unwrapped);
  return facade;
}

/**
 * Enter a suppressed cassette lane carrying `collector` and a transparent layer-capture facade
 * so direct `harness.setLayerState` / `toolCtx.context.set` writes inside the suppressed body
 * are captured into `collector.layerWrites`.
 */
export function enterSuppressedCassetteLane<TContext = ContextData>(
  ctx: Context<TContext, unknown>,
  collector: CassetteToolCollector,
): Context<TContext, unknown> {
  if (!(ctx instanceof ContextImpl)) {
    return ctx;
  }
  const baseCtx = frameworkCast<Context>(ctx);
  const facade = createCassetteLayerCaptureFacade(baseCtx.harness, collector, baseCtx);
  return frameworkCast<Context<TContext, unknown>>(ctx.enterSuppressedLane(collector, facade));
}

/**
 * Bound default-deny harness facade passed into `tool.execute` during cassette recording
 * (spec 39). Registered via `registerHarnessFacade` so `harnessInternal` and
 * `realHarnessOf` unwrap back to `realHarness`.
 */
export function createCassetteHarnessFacade(
  realHarness: Context['harness'],
  collector: CassetteToolCollector,
  ctx: Context,
): Context['harness'] {
  const unwrapped = realHarnessOf(realHarness);
  const tracked = wrapHarnessForCassetteTracking(unwrapped, ctx.threadId);
  const facade = new Proxy(tracked, {
    get(target, prop) {
      if (prop === 'layerStateStore') {
        const rawStore = frameworkCast<{
          layerStateStore?: LayerStateStore;
        }>(unwrapped).layerStateStore;
        return rawStore ? wrapRawLayerStore(rawStore, collector, ctx) : rawStore;
      }
      if (prop === 'setLayerState') {
        return <T>(executionId: string, layerId: string, state: T): void => {
          unwrapped.setLayerState(executionId, layerId, state);
          recordCollectorLayerWrite({
            collector,
            ctx,
            executionId,
            layerId,
            state,
          });
        };
      }
      if (prop === 'run') {
        return async (step: unknown, input: unknown, runCtx: Context): Promise<unknown> => {
          const suppressed = enterSuppressedCassetteLane(runCtx, collector);
          const release = recordCassetteBlockedBy(unwrapped, ctx.threadId, runCtx.threadId);
          try {
            return await unwrapped.run(frameworkCast(step), input, suppressed);
          } finally {
            release();
          }
        };
      }
      if (prop === 'createContext') {
        return (opts?: Parameters<Context['harness']['createContext']>[0]): Context => {
          const created = frameworkCast<{
            createContext: (
              o?: Parameters<Context['harness']['createContext']>[0] & {
                _cassetteCollector?: CassetteToolCollector;
              },
            ) => Context;
          }>(unwrapped).createContext({
            ...opts,
            _cassetteCollector: collector,
          });
          collector.childContextIds.add(created.id);
          return created;
        };
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value === 'function') {
        if (FACADE_SAFE_READS.has(prop)) {
          return value.bind(target);
        }
        // Default-deny: any other harness method mutates external/runtime state outside capture.
        return (...args: unknown[]): unknown => {
          if (!collector.settled) {
            collector.nonReplayable = true;
          }
          return value.apply(target, args);
        };
      }
      return value;
    },
  });
  registerHarnessFacade(facade, unwrapped);
  return facade;
}

/** Best-effort JSON Schema projection for cassette request fingerprinting (never throws). */
export function safeSchemaFingerprint(
  schema: StandardSchemaV1 | undefined,
  explicitJsonSchema?: Record<string, unknown>,
): unknown {
  if (explicitJsonSchema) {
    return explicitJsonSchema;
  }
  if (!schema) {
    return undefined;
  }
  if (isZodSchema(schema)) {
    try {
      return z.toJSONSchema(schema, {
        target: 'draft-07',
        unrepresentable: 'any',
      });
    } catch {
      return undefined;
    }
  }
  if (isStandardJsonSchema(schema)) {
    try {
      return schema['~standard'].jsonSchema.input({
        target: 'draft-07',
      });
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Canonical tool-definition projection for cassette fingerprints (includes input/output schemas). */
export function fingerprintToolList(tools: readonly Tool[] | undefined): unknown {
  if (!tools || tools.length === 0) {
    return undefined;
  }
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    ...(t.version !== undefined && {
      version: t.version,
    }),
    inputSchema: safeSchemaFingerprint(t.input, t.inputJsonSchema),
    outputSchema: safeSchemaFingerprint(t.output),
  }));
}

/** Read the artifact store from a harness contract, if present. */
export function artifactsOf(harness: object): ArtifactStore | undefined {
  return 'artifacts' in harness
    ? frameworkCast<ArtifactStore | undefined>(harness.artifacts)
    : undefined;
}

/** Snapshot of context side channels taken before running a boundary body. */
export interface CassetteSideChannelSnapshot {
  itemStart: number;
  beforeCwd: {
    cwd: string;
    previousCwd: string | undefined;
  };
  beforeMeta: StepMeta | null | undefined;
  beforeState: ReturnType<typeof safeCloneState>;
}

/** Snapshot `itemLog`, `cwdState`, `lastStepMeta`, and `state` before running a recorded boundary body. */
export function snapshotCassetteSideChannels(ctx: Context): CassetteSideChannelSnapshot {
  return {
    itemStart: ctx.itemLog.items.length,
    beforeCwd: {
      cwd: ctx.cwdState.cwd,
      previousCwd: ctx.cwdState.previousCwd,
    },
    beforeMeta: ctx.lastStepMeta,
    beforeState: safeCloneState(ctx.state),
  };
}

/** Return `true` if `ctx.state` mutated (or is non-cloneable) since `snapshot` was taken. */
export function hasCassetteStateMutated(
  ctx: Context,
  snapshot: CassetteSideChannelSnapshot,
): boolean {
  const afterState = safeCloneState(ctx.state);
  return (
    !snapshot.beforeState.ok ||
    !afterState.ok ||
    !deepEqualStructural(snapshot.beforeState.value, afterState.value)
  );
}

/** Collect side-channel diffs since `snapshot` plus any `layerWrites` captured in `collector`. */
export function collectCassetteSideChannels(params: {
  ctx: Context;
  snapshot: CassetteSideChannelSnapshot;
  collector?: CassetteToolCollector;
}): Pick<CassetteEntry, 'layerWrites' | 'lastStepMeta' | 'cwd' | 'appendedItems'> {
  const { ctx, snapshot, collector } = params;
  const appendedItems = ctx.itemLog.items.slice(snapshot.itemStart);
  const cwdChanged =
    ctx.cwdState.cwd !== snapshot.beforeCwd.cwd ||
    ctx.cwdState.previousCwd !== snapshot.beforeCwd.previousCwd;
  const metaChanged = !deepEqualStructural(snapshot.beforeMeta, ctx.lastStepMeta);
  const layerWrites = collector?.layerWrites ?? [];
  return {
    ...(layerWrites.length > 0 && {
      layerWrites,
    }),
    ...(metaChanged &&
      ctx.lastStepMeta !== undefined && {
        lastStepMeta: ctx.lastStepMeta,
      }),
    ...(cwdChanged && {
      cwd: {
        cwd: ctx.cwdState.cwd,
        ...(ctx.cwdState.previousCwd !== undefined && {
          previousCwd: ctx.cwdState.previousCwd,
        }),
      },
    }),
    ...(appendedItems.length > 0 && {
      appendedItems,
    }),
  };
}

/**
 * Reapply recorded side channels (`layerWrites`, `lastStepMeta`, `cwd`, `appendedItems`)
 * on a cassette hit. Appended items are written directly to `ctx.itemLog` without
 * re-running `onItemAppend` (whose layer writes are already captured in `layerWrites`).
 */
export function reapplyCassetteSideChannels(params: {
  ctx: Context;
  entry: CassetteEntry;
  store?: LayerStateStore;
}): void {
  const { ctx, entry, store } = params;
  if (entry.layerWrites && entry.layerWrites.length > 0) {
    for (const write of entry.layerWrites) {
      const targetExecId = resolveLayerStateExecId(write.executionId, ctx);
      const cloned = safeCloneState(write.state);
      const val = cloned.ok ? cloned.value : write.state;
      if (store) {
        store.set(targetExecId, write.layerId, val);
      } else {
        ctx.harness.setLayerState(targetExecId, write.layerId, val);
      }
    }
  }
  if (entry.lastStepMeta !== undefined) {
    frameworkCast<{
      lastStepMeta?: StepMeta | null;
    }>(ctx).lastStepMeta = entry.lastStepMeta;
  }
  if (entry.cwd !== undefined) {
    ctx.cwdState.cwd = entry.cwd.cwd;
    if (entry.cwd.previousCwd !== undefined) {
      ctx.cwdState.previousCwd = entry.cwd.previousCwd;
    } else {
      delete ctx.cwdState.previousCwd;
    }
  }
  const items = asRecordedItems(entry.appendedItems);
  if (items.length > 0 && ctx instanceof ContextImpl) {
    const types = [
      ...new Set(items.map((item) => item.type)),
    ];
    if (types.length > 0) {
      ctx.allowItemTypes(types);
    }
  }
  for (const item of items) {
    ctx.itemLog.append(item);
  }
}
