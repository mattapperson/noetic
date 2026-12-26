/**
 * Shared cassette tool-execution boundary helper (spec 39).
 * Used by both model-invoked tools (`runtime/tool-call.ts`) and direct
 * `invokeTool` steps (`interpreter/execute-invoke-tool.ts`).
 */

import type { AgentHarnessContract, Context, Tool } from '@noetic-tools/types';
import { frameworkCast, validateSchema } from '@noetic-tools/types';
import { ContextImpl } from '../context-impl';
import { checkNotAborted } from '../held-calls';
import {
  artifactsOf,
  cassetteCollectorOf,
  cassettePathOf,
  cassetteTurnOf,
  collectCassetteSideChannels,
  createCassetteHarnessFacade,
  createCassetteToolCollector,
  handleCassetteMiss,
  hasCassetteStateMutated,
  isCassetteTainted,
  reapplyCassetteSideChannels,
  safeSchemaFingerprint,
  snapshotCassetteSideChannels,
  stepIdFromCassettePath,
} from './cassette-helpers';
import type { CassetteEntry, CassetteToolCollector, CassetteTurnSession } from './cassette-policy';
import {
  canonicalizeValue,
  deepEqualStructural,
  fingerprintRequest,
  persistBlobsInValue,
  restoreBlobsInValue,
} from './cassette-policy';

/** Return `true` iff `value` round-trips losslessly through JSON (rejecting `Date`, `Map`, `Set`, `RegExp`, `bigint`, functions, symbols, and non-plain class instances). */
function isJsonCompatibleValue(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  const t = typeof value;
  if (t === 'string' || t === 'boolean') {
    return true;
  }
  if (t === 'number') {
    return Number.isFinite(value);
  }
  if (t !== 'object') {
    return false;
  }
  const obj = value;
  if (seen.has(obj)) {
    return false;
  }
  seen.add(obj);
  if (Array.isArray(obj)) {
    for (const el of obj) {
      if (!isJsonCompatibleValue(el, seen)) {
        return false;
      }
    }
    seen.delete(obj);
    return true;
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  for (const v of Object.values(obj)) {
    if (!isJsonCompatibleValue(v, seen)) {
      return false;
    }
  }
  seen.delete(obj);
  return true;
}

export interface CassetteToolOutcome<T = unknown> {
  hit: boolean;
  output: T;
  isError?: boolean;
  held?: boolean;
  cannotBeHeld?: boolean;
  settled?: boolean;
}

/** @internal Pending state stashed when a tool call yields a `reason: 'result'` hold. */
export type PendingResultHoldState =
  | {
      kind: 'live';
      collector: ReturnType<typeof createCassetteToolCollector>;
      sideChannels: ReturnType<typeof collectCassetteSideChannels>;
    }
  | {
      kind: 'replayed';
      recordedToolEntry: CassetteEntry;
      recordedHoldEntry: CassetteEntry;
    };

const pendingResultHolds = new WeakMap<object, Map<string, PendingResultHoldState>>();

function stashPendingResultHold(
  turn: object,
  cassettePath: string,
  state: PendingResultHoldState,
): void {
  let map = pendingResultHolds.get(turn);
  if (!map) {
    map = new Map();
    pendingResultHolds.set(turn, map);
  }
  map.set(cassettePath, state);
}

/** @internal Retrieve and remove stashed body state for a resumed result hold. */
export function takePendingResultHold(
  turn: object,
  cassettePath: string,
): PendingResultHoldState | undefined {
  const map = pendingResultHolds.get(turn);
  if (!map) {
    return undefined;
  }
  const state = map.get(cassettePath);
  map.delete(cassettePath);
  return state;
}

/** @internal Derive the cassette path and enclosing step id for a model-invoked tool call. */
export function resolveToolCassettePath(params: {
  ctx: Context;
  toolName: string;
  cassetteRound?: number;
  cassetteOrdinal?: number;
}): {
  cassettePath: string;
  stepId: string;
} {
  const basePath = cassettePathOf(params.ctx);
  const roundPart = params.cassetteRound !== undefined ? `round#${params.cassetteRound}/` : '';
  const ordinal =
    params.cassetteOrdinal ??
    (params.ctx instanceof ContextImpl
      ? params.ctx.nextBoundaryOrdinal(`${basePath}/${roundPart}call`)
      : 0);
  const cassettePath = basePath
    ? `${basePath}/${roundPart}call#${ordinal}:${params.toolName}`
    : `${roundPart}call#${ordinal}:${params.toolName}`;
  const stepId = stepIdFromCassettePath(basePath, 'callModel');
  return {
    cassettePath,
    stepId,
  };
}

async function rerecordMismatchedResultHold(params: {
  turn: CassetteTurnSession;
  ctx: Context;
  harness: AgentHarnessContract;
  tool: Tool;
  parsedArgs: unknown;
  cassettePath: string;
  resultHoldPath: string;
  stepId: string;
  recordedToolEntry: CassetteEntry;
  expectedResolution: unknown;
  holdSource: 'decision' | 'deadline';
  holdRequest: unknown;
  value: unknown;
  isError?: boolean;
  settled?: boolean;
  /** True when the body's side channels and prefix-guard entry were already applied before the hold was raised. */
  bodyAlreadyApplied?: boolean;
}): Promise<void> {
  const {
    turn,
    ctx,
    harness,
    tool,
    parsedArgs,
    cassettePath,
    resultHoldPath,
    stepId,
    recordedToolEntry,
    expectedResolution,
    holdSource,
    holdRequest,
    value,
    isError,
    settled,
    bodyAlreadyApplied = false,
  } = params;
  handleCassetteMiss({
    turn,
    ctx,
    path: resultHoldPath,
    stepId,
    reason: 'request_changed',
    expected: expectedResolution,
    actual: value,
    ignoreEffectPath: bodyAlreadyApplied ? cassettePath : undefined,
  });
  if (!bodyAlreadyApplied) {
    // The tool body itself was replayed (not re-run), so record its effect/resources
    // in the replayed prefix and reapply its recorded side channels.
    turn.acceptHit(recordedToolEntry);
    reapplyCassetteSideChannels({
      ctx,
      entry: recordedToolEntry,
    });
  }
  if (!isJsonCompatibleValue(value)) {
    turn.dropSubtree(cassettePath, true);
    return;
  }
  const blobRes = await persistBlobsInValue({
    turn,
    artifacts: artifactsOf(harness),
    value,
  });
  if (blobRes.sensitive) {
    turn.dropSubtree(cassettePath, true);
    return;
  }
  recordResultHoldEntry({
    turn,
    resultHoldPath,
    stepId,
    tool,
    parsedArgs,
    source: holdSource,
    request: holdRequest,
    resolution: value,
  });
  // Preserve the recorded tool entry's side channels (layerWrites, connections, acpSessions,
  // effect, cwd, lastStepMeta, appendedItems) while updating its resolved output.
  turn.record({
    ...recordedToolEntry,
    output: {
      value,
      ...(isError && {
        isError: true,
      }),
      ...(settled && {
        settled: true,
      }),
    },
  });
}

function toolCanonicalRequest(tool: Tool, parsedArgs: unknown): unknown {
  return canonicalizeValue({
    tool: tool.name,
    args: parsedArgs,
    ...(tool.version !== undefined && {
      version: tool.version,
    }),
    inputSchema: safeSchemaFingerprint(tool.input, tool.inputJsonSchema),
    outputSchema: safeSchemaFingerprint(tool.output),
  });
}

function resultHoldCanonicalRequest(tool: Tool, parsedArgs: unknown): unknown {
  return canonicalizeValue({
    tool: tool.name,
    args: parsedArgs,
    reason: 'result',
  });
}

function recordResultHoldEntry(params: {
  turn: CassetteTurnSession;
  resultHoldPath: string;
  stepId: string;
  tool: Tool;
  parsedArgs: unknown;
  source: 'decision' | 'deadline';
  request: unknown;
  resolution: unknown;
}): void {
  const holdCanonicalReq = resultHoldCanonicalRequest(params.tool, params.parsedArgs);
  params.turn.record({
    path: params.resultHoldPath,
    stepId: params.stepId,
    kind: 'hold',
    request: holdCanonicalReq,
    requestHash: fingerprintRequest(holdCanonicalReq),
    output: {
      source: params.source,
      reason: 'result',
      request: params.request,
      resolution: params.resolution,
    },
  });
}

function recordToolEntry(params: {
  turn: CassetteTurnSession;
  cassettePath: string;
  stepId: string;
  canonicalReq: unknown;
  tool: Tool;
  value: unknown;
  isError?: boolean;
  cannotBeHeld?: boolean;
  settled?: boolean;
  collector?: CassetteToolCollector;
  sideChannels: ReturnType<typeof collectCassetteSideChannels>;
}): void {
  const { turn, cassettePath, stepId, canonicalReq, tool, collector, sideChannels } = params;
  turn.record({
    path: cassettePath,
    stepId,
    kind: 'tool',
    request: canonicalReq,
    requestHash: fingerprintRequest(canonicalReq),
    output: {
      value: params.value,
      ...(params.isError && {
        isError: true,
      }),
      ...(params.cannotBeHeld && {
        cannotBeHeld: true,
      }),
      ...(params.settled && {
        settled: true,
      }),
    },
    ...(tool.durable === true && {
      effect: true,
    }),
    ...(collector &&
      collector.connections.size > 0 && {
        connections: [
          ...collector.connections,
        ].sort(),
      }),
    ...(collector &&
      collector.acpSessions.size > 0 && {
        acpSessions: [
          ...collector.acpSessions,
        ].sort(),
      }),
    ...sideChannels,
  });
}

async function replayRecordedToolHit<T>(params: {
  turn: CassetteTurnSession;
  ctx: Context;
  harness: AgentHarnessContract;
  tool: Tool;
  parsedArgs: unknown;
  cassettePath: string;
  stepId: string;
  entry: CassetteEntry;
  reRaiseResultHold?: (
    request: unknown,
    opts?: {
      overdue?: boolean;
    },
  ) => Promise<void>;
  awaitResultHoldReplay?: (request: unknown) => Promise<T>;
}): Promise<CassetteToolOutcome<T> | undefined> {
  const {
    turn,
    ctx,
    harness,
    tool,
    parsedArgs,
    cassettePath,
    stepId,
    entry,
    reRaiseResultHold,
    awaitResultHoldReplay,
  } = params;
  const resultHoldPath = `${cassettePath}/hold#result`;
  const recordedHoldEntry = turn.recorded?.entries[resultHoldPath];
  if (recordedHoldEntry && recordedHoldEntry.kind === 'hold') {
    const holdOut = frameworkCast<{
      source?: 'decision' | 'deadline';
      request?: unknown;
      resolution?: unknown;
    }>(recordedHoldEntry.output);
    if ((holdOut.source === 'decision' || holdOut.source === 'deadline') && reRaiseResultHold) {
      // Apply body side channels and register effect/stateful prefix guards immediately
      // (in live execution order, before any later sibling tool calls in the same round run).
      // For `deadline`, re-raising as already overdue preserves live round item ordering
      // (after later siblings) via `finishHeldCalls` with zero wall-clock wait.
      turn.acceptHit(entry);
      reapplyCassetteSideChannels({
        ctx,
        entry,
      });
      stashPendingResultHold(turn, cassettePath, {
        kind: 'replayed',
        recordedToolEntry: entry,
        recordedHoldEntry,
      });
      await reRaiseResultHold(holdOut.request, {
        overdue: holdOut.source === 'deadline',
      });
      return {
        hit: false,
        output: frameworkCast<T>(undefined),
        held: true,
      };
    }
    if (holdOut.source === 'decision' && awaitResultHoldReplay) {
      const liveAnswer = await awaitResultHoldReplay(holdOut.request);
      if (deepEqualStructural(holdOut.resolution, liveAnswer)) {
        turn.acceptHit(recordedHoldEntry);
        turn.acceptHit(entry);
        await restoreBlobsInValue({
          storage: turn.manager.storage,
          artifacts: artifactsOf(harness),
          threadId: turn.threadId,
          value: liveAnswer,
        });
        reapplyCassetteSideChannels({
          ctx,
          entry,
        });
        return {
          hit: true,
          output: liveAnswer,
        };
      }
      await rerecordMismatchedResultHold({
        turn,
        ctx,
        harness,
        tool,
        parsedArgs,
        cassettePath,
        resultHoldPath,
        stepId,
        recordedToolEntry: entry,
        expectedResolution: holdOut.resolution,
        holdSource: 'decision',
        holdRequest: holdOut.request,
        value: liveAnswer,
      });
      return {
        hit: false,
        output: liveAnswer,
      };
    }
    if (holdOut.source === 'deadline') {
      turn.acceptHit(recordedHoldEntry);
    }
  }

  const recorded = frameworkCast<{
    value: T;
    isError?: boolean;
    cannotBeHeld?: boolean;
    settled?: boolean;
  }>(entry.output);
  let value: T = recorded.value;
  if (!recorded.isError && tool.output) {
    const parsed = await validateSchema(tool.output, value);
    if (parsed.success) {
      value = frameworkCast<T>(parsed.value);
    } else {
      handleCassetteMiss({
        turn,
        ctx,
        path: cassettePath,
        stepId,
        reason: 'schema_changed',
        expected: value,
        actual: parsed.issues,
      });
      return undefined;
    }
  }
  turn.acceptHit(entry);
  await restoreBlobsInValue({
    storage: turn.manager.storage,
    artifacts: artifactsOf(harness),
    threadId: turn.threadId,
    value,
  });
  reapplyCassetteSideChannels({
    ctx,
    entry,
  });
  return {
    hit: true,
    output: value,
    isError: recorded.isError,
    cannotBeHeld: recorded.cannotBeHeld,
    settled: recorded.settled,
  };
}

/**
 * @internal Record or replay a model-invoked tool call that resumed from a
 * `reason: 'result'` hold (called by `runtime/tool-call.ts`).
 */
export async function recordOrReplayResumedResultHold(params: {
  ctx: Context;
  harness: AgentHarnessContract;
  tool: Tool;
  parsedArgs: unknown;
  cassetteRound?: number;
  cassetteOrdinal?: number;
  sideChannelSnapshot: ReturnType<typeof snapshotCassetteSideChannels>;
  holdRequest: unknown;
  holdSource: 'decision' | 'deadline';
  value: unknown;
  isError?: boolean;
  settled?: boolean;
}): Promise<void> {
  const { ctx, harness, tool, parsedArgs, sideChannelSnapshot, holdRequest, holdSource, value } =
    params;
  const turn = cassetteTurnOf(ctx);
  if (!turn || cassetteCollectorOf(ctx)) {
    return;
  }
  const { cassettePath, stepId } = resolveToolCassettePath({
    ctx,
    toolName: tool.name,
    cassetteRound: params.cassetteRound,
    cassetteOrdinal: params.cassetteOrdinal,
  });
  const resultHoldPath = `${cassettePath}/hold#result`;
  const canonicalReq = toolCanonicalRequest(tool, parsedArgs);
  const stashed = takePendingResultHold(turn, cassettePath);

  // Replay path: a `'replayed'` marker means `replayRecordedToolHit` re-raised this hold
  // without re-running `tool.execute`. Its body side channels and prefix-guard entry were
  // already applied when the hold was raised (before any later siblings in the same round).
  if (stashed?.kind === 'replayed') {
    const recHold = frameworkCast<{
      resolution?: unknown;
    }>(stashed.recordedHoldEntry.output);
    if (deepEqualStructural(recHold.resolution, value)) {
      turn.acceptHit(stashed.recordedHoldEntry);
      await restoreBlobsInValue({
        storage: turn.manager.storage,
        artifacts: artifactsOf(harness),
        threadId: turn.threadId,
        value,
      });
      return;
    }
    await rerecordMismatchedResultHold({
      turn,
      ctx,
      harness,
      tool,
      parsedArgs,
      cassettePath,
      resultHoldPath,
      stepId,
      recordedToolEntry: stashed.recordedToolEntry,
      expectedResolution: recHold.resolution,
      holdSource,
      holdRequest,
      value,
      isError: params.isError,
      settled: params.settled,
      bodyAlreadyApplied: true,
    });
    return;
  }

  const liveStashed = stashed?.kind === 'live' ? stashed : undefined;
  const bodyCollector = liveStashed?.collector;
  if (
    bodyCollector?.nonReplayable ||
    (!liveStashed && hasCassetteStateMutated(ctx, sideChannelSnapshot)) ||
    !isJsonCompatibleValue(value)
  ) {
    turn.dropSubtree(cassettePath, true);
    return;
  }
  const blobRes = await persistBlobsInValue({
    turn,
    artifacts: artifactsOf(harness),
    value,
  });
  if (blobRes.sensitive) {
    turn.dropSubtree(cassettePath, true);
    return;
  }
  const sideChannels =
    liveStashed?.sideChannels ??
    collectCassetteSideChannels({
      ctx,
      snapshot: sideChannelSnapshot,
      collector: bodyCollector,
    });
  recordResultHoldEntry({
    turn,
    resultHoldPath,
    stepId,
    tool,
    parsedArgs,
    source: holdSource,
    request: holdRequest,
    resolution: value,
  });
  recordToolEntry({
    turn,
    cassettePath,
    stepId,
    canonicalReq,
    tool,
    value,
    isError: params.isError,
    settled: params.settled,
    collector: bodyCollector,
    sideChannels,
  });
}

/**
 * @internal
 * The one place where the body of a tool is run, whoever calls it: a model's round, an `invokeTool`
 * step, an agent over the bridge. The check that the turn was not aborted, or lost, comes right
 * before the body, behind whatever was written about the start. A replayed body needs none.
 */
export async function runToolWithCassette<T = unknown>(params: {
  ctx: Context;
  harness: AgentHarnessContract;
  tool: Tool;
  parsedArgs: unknown;
  cassettePath: string;
  stepId: string;
  runLive: (
    viewCtx: Context,
    facadeHarness: AgentHarnessContract,
  ) => Promise<{
    output: T;
    isError?: boolean;
    held?: boolean;
    cannotBeHeld?: boolean;
    resultHold?: {
      source: 'decision' | 'deadline';
      request?: unknown;
      resolution: unknown;
    };
  }>;
  /** Takes back what says that the call has started: the turn was aborted, and the body is not run. */
  onRefused?: () => Promise<void>;
  /** Optional hook to re-raise a recorded `reason: 'result'` hold on replay without re-running `tool.execute`. */
  reRaiseResultHold?: (
    request: unknown,
    opts?: {
      overdue?: boolean;
    },
  ) => Promise<void>;
  /** Optional inline result-hold replay hook for `invokeTool` steps that block on `heldResult`. */
  awaitResultHoldReplay?: (request: unknown) => Promise<T>;
}): Promise<CassetteToolOutcome<T>> {
  const {
    ctx,
    harness,
    tool,
    parsedArgs,
    cassettePath,
    stepId,
    reRaiseResultHold,
    awaitResultHoldReplay,
  } = params;
  const runLive: typeof params.runLive = async (viewCtx, facadeHarness) => {
    await checkNotAborted(harness, ctx).catch(async (error: unknown) => {
      await params.onRefused?.().catch(() => undefined);
      throw error;
    });
    return params.runLive(viewCtx, facadeHarness);
  };
  const turn = cassetteTurnOf(ctx);
  if (!turn || cassetteCollectorOf(ctx)) {
    const live = await runLive(ctx, harness);
    return {
      hit: false,
      ...live,
    };
  }

  const canonicalReq = toolCanonicalRequest(tool, parsedArgs);
  const lookup = turn.lookup({
    path: cassettePath,
    stepId,
    kind: 'tool',
    request: canonicalReq,
    tainted: isCassetteTainted(ctx),
    deferHit: true,
  });

  if (lookup.hit) {
    const replayed = await replayRecordedToolHit({
      turn,
      ctx,
      harness,
      tool,
      parsedArgs,
      cassettePath,
      stepId,
      entry: lookup.entry,
      reRaiseResultHold,
      awaitResultHoldReplay,
    });
    if (replayed !== undefined) {
      return replayed;
    }
  } else {
    handleCassetteMiss({
      turn,
      ctx,
      path: cassettePath,
      stepId,
      reason: lookup.reason,
      expected: lookup.expected,
      actual: canonicalReq,
    });
  }

  const collector = createCassetteToolCollector(ctx);
  const facade = createCassetteHarnessFacade(harness, collector, ctx);
  const viewCtx = ctx instanceof ContextImpl ? ctx.enterToolView(facade, collector) : ctx;
  const sideChannelSnapshot = snapshotCassetteSideChannels(ctx);

  let live: {
    output: T;
    isError?: boolean;
    held?: boolean;
    cannotBeHeld?: boolean;
    resultHold?: {
      source: 'decision' | 'deadline';
      request?: unknown;
      resolution: unknown;
    };
  };
  try {
    live = await runLive(viewCtx, facade);
  } finally {
    collector.settled = true;
  }

  if (live.held) {
    if (hasCassetteStateMutated(ctx, sideChannelSnapshot)) {
      collector.nonReplayable = true;
    }
    const sideChannels = collectCassetteSideChannels({
      ctx,
      snapshot: sideChannelSnapshot,
      collector,
    });
    stashPendingResultHold(turn, cassettePath, {
      kind: 'live',
      collector,
      sideChannels,
    });
    return {
      hit: false,
      ...live,
    };
  }

  if (hasCassetteStateMutated(ctx, sideChannelSnapshot) || !isJsonCompatibleValue(live.output)) {
    collector.nonReplayable = true;
  }

  const blobRes = await persistBlobsInValue({
    turn,
    artifacts: artifactsOf(harness),
    value: live.output,
  });
  if (blobRes.sensitive) {
    collector.nonReplayable = true;
  }

  if (collector.nonReplayable) {
    turn.dropSubtree(cassettePath, true);
  } else {
    if (live.resultHold) {
      recordResultHoldEntry({
        turn,
        resultHoldPath: `${cassettePath}/hold#result`,
        stepId,
        tool,
        parsedArgs,
        source: live.resultHold.source,
        request: live.resultHold.request,
        resolution: live.resultHold.resolution,
      });
    }
    const sideChannels = collectCassetteSideChannels({
      ctx,
      snapshot: sideChannelSnapshot,
      collector,
    });
    recordToolEntry({
      turn,
      cassettePath,
      stepId,
      canonicalReq,
      tool,
      value: live.output,
      isError: live.isError,
      cannotBeHeld: live.cannotBeHeld,
      collector,
      sideChannels,
    });
  }

  return {
    hit: false,
    ...live,
  };
}
