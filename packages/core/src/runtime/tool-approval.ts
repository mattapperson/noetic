import type { AgentScope, Context, SteeringDecision } from '@noetic-tools/types';
import { frameworkCast, SteeringAction } from '@noetic-tools/types';
import { realHarnessOf } from '../util/harness-internals';
import { ContextImpl, liveRootOf } from './context-impl';
import {
  cassetteCollectorOf,
  cassettePathOf,
  cassetteTurnOf,
  handleCassetteMiss,
  isCassetteTainted,
  stepIdFromCassettePath,
} from './durable/cassette-helpers';
import type { CassetteEntry, CassetteTurnSession } from './durable/cassette-policy';
import {
  canonicalizeValue,
  deepEqualStructural,
  fingerprintRequest,
} from './durable/cassette-policy';
import type { HeldRecord, HoldHost, PriorHold } from './held-calls';
import {
  announcerOf,
  HoldSignal,
  heldArgsHash,
  heldCallsOf,
  heldScopeOf,
  isOverdue,
  mayWriteHolds,
  sameArgs,
  settledBy,
  toHeldCall,
  waitOnHeldCalls,
} from './held-calls';

import { ApprovalOutcome } from './tool-call-result';

//#region Types

export interface ToolApproval {
  outcome: ApprovalOutcome;
  decision: SteeringDecision;
}

interface AskApprovalParams {
  harness: HoldHost;
  toolName: string;
  toolArgs: unknown;
  callId?: string;
  /**
   * The id the call's held record is under, when it is not `callId`. The approver
   * is still shown `callId`, the id the call goes by everywhere else.
   */
  recordId?: string;
  ctx: Context;
  /**
   * Whether the held record is for this call, when the caller matched them already.
   * Without it the record is matched on `toolArgs`.
   */
  matched?: boolean;
}

/**
 * @internal What an earlier run of a call means for this one, whatever the approval
 * rule says now: ask for approval (a held record may already carry the answer), or
 * refuse as the person did.
 */
export type EarlierApproval =
  | {
      kind: 'ask';
      /** The held record is for this call as it is now, so its answer applies. */
      matched: boolean;
    }
  | {
      kind: 'refused';
      approval: ToolApproval;
    };

const warnedHeld = new WeakMap<HoldHost, Set<string>>();

function warnHeldUnasked(harness: HoldHost, toolName: string): void {
  const real = realHarnessOf(harness);
  const names = warnedHeld.get(real) ?? new Set<string>();
  warnedHeld.set(real, names);
  if (names.has(toolName)) {
    return;
  }
  names.add(toolName);
  console.warn(
    `[noetic] tool '${toolName}' needs approval and harness '${harness.config.name}' has no approver, so its calls are held until someone answers. List them with harness.pending() and answer with a decision item passed to harness.execute(), or set AgentHarness({ approveToolCall }) to ask as each call is made.`,
  );
}

//#endregion

//#region Helpers

function approvalOf(decision: SteeringDecision): ToolApproval {
  return {
    outcome:
      decision.action === SteeringAction.Allow ? ApprovalOutcome.Approved : ApprovalOutcome.Denied,
    decision,
  };
}

function denied(guidance: string): ToolApproval {
  return approvalOf({
    action: SteeringAction.Deny,
    guidance,
  });
}

/** What a held approval settled as, or undefined while it is still open. */
function settledHold(held: HeldRecord, now: number): ToolApproval | undefined {
  const action = held.resolution?.action;
  if (action !== undefined) {
    return approvalOf({
      action,
      guidance: held.resolution?.guidance,
    });
  }
  if (isOverdue(held, now)) {
    return denied(`nobody approved '${held.name}' before the hold ran out`);
  }
  return undefined;
}

const warned = new WeakMap<HoldHost, Set<string>>();
const holdPathByRecord = new WeakMap<CassetteTurnSession, Map<string, string>>();

function resolveHoldCassettePath(
  turn: CassetteTurnSession,
  ctx: Context,
  recordId: string | undefined,
): string {
  let map = holdPathByRecord.get(turn);
  if (!map) {
    map = new Map();
    holdPathByRecord.set(turn, map);
  }
  if (recordId !== undefined) {
    const existing = map.get(recordId);
    if (existing !== undefined) {
      return existing;
    }
  }
  const basePath = cassettePathOf(ctx);
  const ordinal = ctx instanceof ContextImpl ? ctx.nextBoundaryOrdinal(`${basePath}/hold`) : 0;
  const path = basePath ? `${basePath}/hold#${ordinal}` : `hold#${ordinal}`;
  if (recordId !== undefined) {
    map.set(recordId, path);
  }
  return path;
}

/** Whether `record` was for this call before the call's arguments changed under it. */
function askedBefore(
  record: HeldRecord,
  call: {
    toolName: string;
    rawHash?: string;
  },
): boolean {
  return (
    record.reason === 'approval' &&
    record.name === call.toolName &&
    (call.rawHash === undefined || record.rawHash === call.rawHash)
  );
}

/**
 * @internal
 * What an earlier run of a call left for this one. A record for other arguments is
 * not an answer, but the call was one a person had to approve: it is asked about again.
 *
 * `rawHash` is for calls whose id may name two calls (a model's): only a call that was
 * sent with the same arguments is the same call.
 */
export function earlierApproval(
  { record, denied }: PriorHold,
  call: {
    toolName: string;
    argsHash: string;
    rawHash?: string;
  },
  now: number,
): EarlierApproval | undefined {
  const left = record ?? denied;
  if (left?.reason !== 'approval') {
    return undefined;
  }
  const matched = sameArgs(left, call);
  if (!matched && !askedBefore(left, call)) {
    return undefined;
  }
  const refusal = matched && denied ? settledHold(denied, now) : undefined;
  return refusal
    ? {
        kind: 'refused',
        approval: refusal,
      }
    : {
        kind: 'ask',
        matched: matched && record !== undefined,
      };
}

/**
 * The denials each live run gave its steps' calls, by hold id. A run that comes back
 * starts with none given.
 */
const givenDenials = new WeakMap<Context, Set<string>>();

function noteDenialGiven(ctx: Context, holdId: string): void {
  const root = liveRootOf(ctx);
  const given = givenDenials.get(root) ?? new Set();
  givenDenials.set(root, given.add(holdId));
}

/**
 * @internal
 * `earlierApproval` for a step's own call. Two calls that one `runCode` body makes of
 * one step may share a hold id, so once this run gave a stored denial, the next call
 * under its id is another call.
 */
export function earlierStepApproval(
  prior: PriorHold,
  call: {
    ctx: Context;
    holdId: string;
    toolName: string;
    argsHash: string;
  },
  now: number,
): EarlierApproval | undefined {
  if (prior.denied && givenDenials.get(liveRootOf(call.ctx))?.has(call.holdId)) {
    return undefined;
  }
  const earlier = earlierApproval(prior, call, now);
  if (earlier?.kind === 'refused') {
    noteDenialGiven(call.ctx, call.holdId);
  }
  return earlier;
}

type HoldSource = 'approver' | 'decision' | 'deadline';

interface RecordedHoldOutput {
  source: HoldSource;
  approval: ToolApproval;
}

/** Where a turn's cassette records how a held call was settled. */
interface HoldBoundary {
  turn: CassetteTurnSession;
  ctx: Context;
  path: string;
  stepId: string;
  request: unknown;
  /** What the cassette holds for this call, when it holds anything that matches. */
  recorded?: {
    entry: CassetteEntry;
    output: RecordedHoldOutput;
  };
}

/** Open the call's cassette boundary and look it up, or undefined when no cassette covers it. */
function openHoldBoundary(
  { ctx, toolName, toolArgs }: AskApprovalParams,
  recordId: string | undefined,
): HoldBoundary | undefined {
  const turn = cassetteTurnOf(ctx);
  if (turn === undefined || cassetteCollectorOf(ctx)) {
    return undefined;
  }
  const boundary: HoldBoundary = {
    turn,
    ctx,
    path: resolveHoldCassettePath(turn, ctx, recordId),
    request: canonicalizeValue({
      toolName,
      toolArgs,
    }),
    stepId: stepIdFromCassettePath(cassettePathOf(ctx), 'hold'),
  };
  const lookup = turn.lookup({
    path: boundary.path,
    stepId: boundary.stepId,
    kind: 'hold',
    request: boundary.request,
    tainted: isCassetteTainted(ctx),
    deferHit: true,
  });
  if (lookup.hit) {
    boundary.recorded = {
      entry: lookup.entry,
      output: frameworkCast<RecordedHoldOutput>(lookup.entry.output),
    };
    return boundary;
  }
  handleCassetteMiss({
    turn,
    ctx,
    path: boundary.path,
    stepId: boundary.stepId,
    reason: lookup.reason,
    expected: lookup.expected,
    actual: boundary.request,
  });
  return boundary;
}

/** Return `approval`, matching it against the cassette or recording it there. */
function settleApproval(
  boundary: HoldBoundary | undefined,
  approval: ToolApproval,
  source: HoldSource,
): ToolApproval {
  if (!boundary) {
    return approval;
  }
  const { turn, ctx, path, stepId, request, recorded } = boundary;
  if (recorded) {
    if (deepEqualStructural(recorded.output.approval, approval)) {
      turn.acceptHit(recorded.entry);
      return approval;
    }
    handleCassetteMiss({
      turn,
      ctx,
      path,
      stepId,
      reason: 'request_changed',
      expected: recorded.output.approval,
      actual: approval,
    });
  }
  turn.record({
    path,
    stepId,
    kind: 'hold',
    request,
    requestHash: fingerprintRequest(request),
    output: {
      source,
      approval,
    },
  });
  return approval;
}

/**
 * Settle a call as the cassette recorded it, when no approver settled it there.
 *
 * @throws HoldSignal when the recorded call was held and this one can be.
 */
function replayHold(
  boundary: HoldBoundary | undefined,
  callId: string | undefined,
): ToolApproval | undefined {
  if (!boundary?.recorded) {
    return undefined;
  }
  const { entry, output } = boundary.recorded;
  if (output.source === 'decision' && callId !== undefined) {
    // Re-raise the recorded hold so pending() surfaces and the host answers via DecisionItem.
    throw new HoldSignal();
  }
  if (output.source !== 'deadline') {
    return undefined;
  }
  if (callId !== undefined) {
    // Re-raise as already overdue so the hold settles through finishHeldCalls in live
    // round order (after any later siblings) without waiting on wall-clock time.
    throw new HoldSignal({
      dueAt: 0,
    });
  }
  boundary.turn.acceptHit(entry);
  return output.approval;
}

function warnOnce(harness: HoldHost, toolName: string): void {
  const real = realHarnessOf(harness);
  let names = warned.get(real);
  if (!names) {
    names = new Set();
    warned.set(real, names);
  }
  if (names.has(toolName)) {
    return;
  }
  names.add(toolName);
  console.warn(
    `[noetic] tool '${toolName}' needs approval, but harness '${harness.config.name}' has no approver and the call has no id to hold it under, so it runs unapproved. Set AgentHarness({ approveToolCall }) to approve or refuse it.`,
  );
}

//#endregion

//#region Public API

/**
 * Ask whether a call that needs approval may run (spec 08 § Held tool calls).
 *
 * A call already held under `callId` answers from its record: its resolution, a
 * denial once its deadline has passed, or another hold. Otherwise the harness
 * approver decides. With no approver the call is held, so a person decides.
 *
 * An approver that throws denies the call.
 *
 * @throws HoldSignal when the call is to be held. The caller writes the record.
 */
export async function askApproval(params: AskApprovalParams): Promise<ToolApproval> {
  const holds = heldCallsOf(params.harness);
  const recordId = params.recordId ?? params.callId;
  const boundary = openHoldBoundary(params, recordId);
  const held =
    recordId === undefined ? undefined : await holds.load(heldScopeOf(params.ctx), recordId);
  const sameCall =
    held?.reason === 'approval' &&
    (params.matched ?? held.argsHash === heldArgsHash(params.toolName, params.toolArgs));
  if (held && sameCall) {
    const settled = settledHold(held, holds.now());
    if (settled) {
      return settleApproval(boundary, settled, settledBy(held));
    }
    throw new HoldSignal({
      dueAt: held.dueAt,
      onDue: held.onDue,
    });
  }
  const replayed = replayHold(boundary, params.callId);
  if (replayed) {
    return replayed;
  }
  const approver = params.harness.config.approveToolCall;
  if (!approver) {
    if (params.callId === undefined) {
      // Nobody to ask and no id to hold it under. Approval is not something a
      // call gets by default: it is refused.
      warnOnce(params.harness, params.toolName);
      return settleApproval(
        boundary,
        denied(
          `'${params.toolName}' needs approval, and there is no approver and no call id to hold it under`,
        ),
        'approver',
      );
    }
    // Held, and nothing will ask anyone: a host that expected a prompt sees a
    // call that never finishes. Say where the call is and how it is answered.
    warnHeldUnasked(params.harness, params.toolName);
    throw new HoldSignal();
  }
  let decision: SteeringDecision;
  try {
    decision = await approver({
      toolName: params.toolName,
      toolArgs: params.toolArgs,
      callId: params.callId,
      ctx: params.ctx,
    });
  } catch (e) {
    return settleApproval(
      boundary,
      denied(
        `approval for tool '${params.toolName}' failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
      'approver',
    );
  }
  if (decision.action !== SteeringAction.Hold) {
    return settleApproval(boundary, approvalOf(decision), 'approver');
  }
  if (params.callId === undefined) {
    return settleApproval(
      boundary,
      denied(`'${params.toolName}' cannot be held: the call has no id`),
      'approver',
    );
  }
  throw new HoldSignal({
    dueAt: decision.dueAt,
    onDue: decision.onDue,
  });
}

/**
 * `askApproval` for a caller with no round to come back to (an `invokeTool` step):
 * a call that is held waits here until it is answered, and the turn may park
 * meanwhile. Resolves the settled approval.
 *
 * @throws NoeticError `cancelled` when the context is aborted while it waits.
 */
export async function awaitApproval(params: {
  harness: HoldHost;
  toolName: string;
  toolArgs: unknown;
  callId: string;
  /**
   * The id the call's held record is under, when it is not `callId`: one that is
   * unique to this call in the run. The approver is still shown `callId`.
   */
  recordId?: string;
  ctx: Context;
  /** False when the turn must stay live while the call is held. Default true. */
  park?: boolean;
  /** The nested agent asking, shown on the held call. */
  scope?: AgentScope;
}): Promise<ToolApproval> {
  const holds = heldCallsOf(params.harness);
  const scope = heldScopeOf(params.ctx);
  const heldAs = params.recordId ?? params.callId;
  let announced = false;
  for (;;) {
    try {
      const approval = await askApproval(params);
      // Whether this process saw the call held or a resumed one found it answered,
      // the answer is spent here. Left in storage, it would approve the next ask
      // under this id with nobody asked.
      if (mayWriteHolds(params.ctx)) {
        await holds.close(scope, heldAs);
      }
      if (approval.decision.action !== SteeringAction.Allow) {
        noteDenialGiven(params.ctx, heldAs);
      }
      return approval;
    } catch (e) {
      if (!(e instanceof HoldSignal)) {
        throw e;
      }
      const open = mayWriteHolds(params.ctx)
        ? (record: HeldRecord) => holds.open(scope, record)
        : async (record: HeldRecord) => record;
      const record = await open({
        callId: heldAs,
        name: params.toolName,
        args: params.toolArgs,
        argsHash: heldArgsHash(params.toolName, params.toolArgs),
        reason: 'approval',
        ...(params.scope === undefined
          ? {}
          : {
              scope: params.scope,
            }),
        ...(e.due.dueAt === undefined
          ? {}
          : {
              dueAt: e.due.dueAt,
            }),
        ...(e.due.onDue === undefined
          ? {}
          : {
              onDue: e.due.onDue,
            }),
      });
      if (!announced) {
        announced = true;
        announcerOf(params.harness, params.ctx)(toHeldCall(record));
      }
      await waitOnHeldCalls({
        harness: params.harness,
        ctx: params.ctx,
        callIds: [
          heldAs,
        ],
        park: params.park,
      });
    }
  }
}

//#endregion
