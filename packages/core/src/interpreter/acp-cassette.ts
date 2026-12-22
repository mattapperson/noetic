/**
 * An ACP step as one cassette entry (spec 39): the whole step replays from its
 * recorded output, or runs live and is recorded.
 */

import type { AcpAgent, Context, StepAcpAgent } from '@noetic-tools/types';
import {
  cassetteCollectorOf,
  cassettePathOf,
  cassetteTurnOf,
  collectCassetteSideChannels,
  createCassetteToolCollector,
  enterSuppressedCassetteLane,
  handleCassetteMiss,
  hasCassetteStateMutated,
  isCassetteTainted,
  reapplyCassetteSideChannels,
  snapshotCassetteSideChannels,
} from '../runtime/durable/cassette-helpers';
import type { CassetteTurnSession } from '../runtime/durable/cassette-policy';
import {
  canonicalizeItems,
  canonicalizeValue,
  fingerprintRequest,
} from '../runtime/durable/cassette-policy';
import type { ResolvedAcpRequest } from './acp-request';

//#region Types

/** A step's place in its cassette turn. */
interface AcpCassetteEntry {
  turn: CassetteTurnSession;
  path: string;
  ctx: Context;
  stepId: string;
  agentId: string;
  /** The step's settings and input, as the cassette matches them. */
  request: unknown;
}

/** A live run of the step, being recorded. */
export interface AcpRecording<TContext> {
  /** The context the step runs in while it is recorded. */
  ctx: Context<TContext>;
  /** Stop collecting what the step does. */
  settle(): void;
  save(output: unknown): void;
}

//#endregion

//#region Helpers

function acpCassettePath(ctx: Context): string {
  const stepPath = cassettePathOf(ctx);
  return stepPath ? `${stepPath}/acp` : 'acp';
}

//#endregion

//#region Public API

/** The cassette turn that replays and records the step itself, not a boundary around it. */
export function acpCassetteTurnOf(ctx: Context): CassetteTurnSession | undefined {
  return cassetteCollectorOf(ctx) === undefined ? cassetteTurnOf(ctx) : undefined;
}

/** Tell the boundary recorded around the step, if any, that a live agent session runs in it. */
export function noteEnclosedAcpSession(ctx: Context, stepId: string, agentId: string): void {
  const collector = cassetteCollectorOf(ctx);
  if (!collector) {
    return;
  }
  collector.acpSessions.add(agentId);
  cassetteTurnOf(ctx)?.checkStatefulPrefixGuard({
    path: acpCassettePath(ctx),
    stepId,
    acpSession: agentId,
  });
}

/** Where the step's result sits in `turn`, and the request it must match. */
export function acpCassetteEntry<TContext, I, O>(opts: {
  turn: CassetteTurnSession;
  step: StepAcpAgent<TContext, I, O>;
  input: I;
  ctx: Context;
  agent: AcpAgent;
  resolved: ResolvedAcpRequest;
}): AcpCassetteEntry {
  const { turn, step, input, ctx, agent, resolved } = opts;
  const { givenCwd, mode, model } = resolved;
  const request = canonicalizeValue({
    agentId: agent.agentId,
    prompt: resolved.prompt,
    content: resolved.blocks,
    input,
    priorHistory: canonicalizeItems(ctx.itemLog.items),
    layerIds: ctx.layers?.map((l) => l.id),
    ...(givenCwd !== undefined && {
      cwd: givenCwd,
    }),
    ...(mode !== undefined && {
      mode,
    }),
    ...(model !== undefined && {
      model,
    }),
    settings: resolved.settings,
    tools: resolved.tools?.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
    clientCapabilities: step.clientCapabilities,
  });
  return {
    turn,
    path: acpCassettePath(ctx),
    ctx,
    stepId: step.id,
    agentId: agent.agentId,
    request,
  };
}

/** Replay the step's recorded output and side effects; undefined when it must run live. */
export function replayAcpStep(entry: AcpCassetteEntry):
  | {
      output: unknown;
    }
  | undefined {
  const { turn, path, ctx, stepId, agentId, request } = entry;
  const lookup = turn.lookup({
    path,
    stepId,
    kind: 'acp-agent',
    request,
    tainted: isCassetteTainted(ctx),
  });
  if (lookup.hit) {
    reapplyCassetteSideChannels({
      ctx,
      entry: lookup.entry,
    });
    return {
      output: lookup.entry.output,
    };
  }
  handleCassetteMiss({
    turn,
    ctx,
    path,
    stepId,
    reason: lookup.reason,
    expected: lookup.expected,
    actual: request,
    acpSession: agentId,
  });
  return undefined;
}

/** Start recording a live run of the step that will use `stepCtx`. */
export function recordAcpStep<TContext>(
  entry: AcpCassetteEntry,
  stepCtx: Context<TContext>,
): AcpRecording<TContext> {
  const { turn, path, ctx, stepId, agentId, request } = entry;
  const snapshot = snapshotCassetteSideChannels(ctx);
  const collector = createCassetteToolCollector(ctx);
  return {
    ctx: enterSuppressedCassetteLane(stepCtx, collector),
    settle() {
      collector.settled = true;
    },
    save(output) {
      if (collector.nonReplayable || hasCassetteStateMutated(ctx, snapshot)) {
        turn.dropSubtree(path, true);
        return;
      }
      const sideChannels = collectCassetteSideChannels({
        ctx,
        snapshot,
        collector,
      });
      const acpSessions = [
        ...new Set([
          agentId,
          ...collector.acpSessions,
        ]),
      ].sort();
      const connections = [
        ...collector.connections,
      ].sort();
      turn.record({
        path,
        stepId,
        kind: 'acp-agent',
        request,
        requestHash: fingerprintRequest(request),
        output,
        acpSessions,
        ...(connections.length > 0 && {
          connections,
        }),
        ...sideChannels,
      });
    },
  };
}

//#endregion
