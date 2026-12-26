import type { AgentScope, Context, SteeringDecision } from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl, SteeringAction } from '@noetic-tools/types';
import { realHarnessOf } from '../util/harness-internals';
import {
  APPROVER_PLACE,
  ContextImpl,
  HANDLER_PLACE,
  LAYERS_PLACE,
  liveRootOf,
} from './context-impl';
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
import { mayRunAgain } from './durable/parking';
import type { HeldAnswer, HeldRecord, HoldHost, HoldPlace, PriorHold } from './held-calls';
import {
  announcerOf,
  askHeld,
  cancelledIn,
  claimHoldId,
  closeHeld,
  dropApprovalsOf,
  HoldSignal,
  hasLapsed,
  heldArgsHash,
  heldCallsOf,
  heldScopeOf,
  holdAndWait,
  mayWriteHolds,
  noteAnswered,
  noteOwnApproval,
  noteReached,
  onRecord,
  openHeld,
  placeIn,
  refuseGivenUp,
  refuseLeftBehind,
  sameArgs,
  settledBy,
  takeAnswer,
  toHeldCall,
  waitOnHeldCalls,
} from './held-calls';

import type { EarlierApproval, ToolApproval } from './tool-call-result';
import { ApprovalOutcome } from './tool-call-result';

//#region Types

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
  /** Where the approver asks a person itself, when `ctx` does not tell the call from others. */
  approverOn?: Context;
  /**
   * Whether the held record is for this call, when the caller matched them already.
   * Without it the record is matched on `toolArgs`.
   */
  matched?: boolean;
}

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
function settledHold(held: HeldRecord): ToolApproval | undefined {
  const action = held.resolution?.action;
  if (action !== undefined) {
    return approvalOf({
      action,
      guidance: held.resolution?.guidance,
    });
  }
  if (hasLapsed(held)) {
    return denied(`nobody approved '${held.name}' before the hold ran out`);
  }
  return undefined;
}

const warned = new WeakMap<HoldHost, Set<string>>();
const holdPathByRecord = new WeakMap<CassetteTurnSession, Map<string, string>>();

function resolveHoldCassettePath(
  turn: CassetteTurnSession,
  ctx: Context,
  {
    recordId,
    request,
  }: {
    recordId: string | undefined;
    request: unknown;
  },
): string {
  let map = holdPathByRecord.get(turn);
  if (!map) {
    map = new Map();
    holdPathByRecord.set(turn, map);
  }
  // Two questions under one id are recorded apart.
  const key = recordId === undefined ? undefined : `${recordId} ${fingerprintRequest(request)}`;
  if (key !== undefined) {
    const existing = map.get(key);
    if (existing !== undefined) {
      return existing;
    }
  }
  const basePath = cassettePathOf(ctx);
  const ordinal = ctx instanceof ContextImpl ? ctx.nextBoundaryOrdinal(`${basePath}/hold`) : 0;
  const path = basePath ? `${basePath}/hold#${ordinal}` : `hold#${ordinal}`;
  if (key !== undefined) {
    map.set(key, path);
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
): EarlierApproval | undefined {
  const left = record ?? denied;
  if (left?.reason !== 'approval') {
    return undefined;
  }
  const matched = sameArgs(left, call);
  if (!matched && !askedBefore(left, call)) {
    return undefined;
  }
  const refusal = matched && denied ? settledHold(denied) : undefined;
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
 *
 * A denial stands for a run that comes back: the one before was over ahead of the step's failure being
 * on record. In a turn that failed and is sent again, a call that `needsApproval` is asked about anew.
 */
export function earlierStepApproval(
  prior: PriorHold,
  call: {
    ctx: Context;
    holdId: string;
    toolName: string;
    argsHash: string;
    needsApproval: boolean;
  },
): EarlierApproval | undefined {
  const isAnew = call.needsApproval && prior.denied?.sentAgain;
  const isGiven = givenDenials.get(liveRootOf(call.ctx))?.has(call.holdId);
  if (prior.denied && (isAnew || isGiven)) {
    return undefined;
  }
  const earlier = earlierApproval(prior, call);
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
  const request = canonicalizeValue({
    toolName,
    toolArgs,
  });
  const boundary: HoldBoundary = {
    turn,
    ctx,
    path: resolveHoldCassettePath(turn, ctx, {
      recordId,
      request,
    }),
    request,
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

/** @throws NoeticError `cancelled` once `over` says that nobody is asked for this code any more. */
function checkStillAsked(over: AbortSignal | undefined): void {
  if (over?.aborted) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: String(over.reason),
    });
  }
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
  const recordId = params.recordId ?? params.callId;
  const boundary = openHoldBoundary(params, recordId);
  const { record: held } =
    recordId === undefined
      ? {}
      : await heldCallsOf(params.harness).prior(heldScopeOf(params.ctx), recordId, () =>
          mayWriteHolds(params.ctx),
        );
  const sameCall =
    held?.reason === 'approval' &&
    (params.matched ?? held.argsHash === heldArgsHash(params.toolName, params.toolArgs));
  if (held && sameCall) {
    const settled = settledHold(held);
    if (settled) {
      refuseLeftBehind(params.ctx);
      noteAnswered(params.ctx, held);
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
  const questionId = crypto.randomUUID();
  const {
    approverOn = placeOfCall({
      ...params,
      recordId,
    }),
  } = params;
  let decision = await decideAt({
    ...params,
    on: approverOn,
    name: APPROVER_PLACE,
    decide: async (ctx) => {
      try {
        return await approver({
          toolName: params.toolName,
          toolArgs: params.toolArgs,
          callId: params.callId,
          questionId,
          ctx,
        });
      } catch (e) {
        return denied(
          `approval for tool '${params.toolName}' failed: ${e instanceof Error ? e.message : String(e)}`,
        ).decision;
      }
    },
  });
  if (params.ctx.aborted) {
    decision = denied(`the turn was stopped before '${params.toolName}' was approved`).decision;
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
    questionId,
    dueAt: decision.dueAt,
    onDue: decision.onDue,
  });
}

/**
 * An approver that waits for a person when the turn parks, or its host closes, is cut off: what it
 * makes of that is no answer, nor when a path beside it ended the turn. The run that comes back asks it again. After any other abort, such as
 * an `interrupt`, none does, and the call is refused whatever the approver says.
 */
function checkNotCut(ctx: Context): void {
  refuseLeftBehind(ctx);
  if (ctx instanceof ContextImpl && mayRunAgain(ctx.abortReason)) {
    throw cancelledIn(ctx);
  }
}

/**
 * Where the approver of the call `callId` asks a person: beneath that call. Calls that no code makes,
 * such as the permission requests of an agent, share the lane of their step.
 */
function placeOfCall({
  ctx,
  callId,
  recordId,
}: Pick<AskApprovalParams, 'ctx' | 'callId' | 'recordId'>): Context {
  const hasOwnLane =
    !(ctx instanceof ContextImpl) || ctx.isOwnCode || recordId === ctx.currentPath();
  return hasOwnLane || callId === undefined ? ctx : ctx.enterCall(callId);
}

interface DecidedCall extends HoldPlace {
  readonly toolName: string;
  readonly toolArgs: unknown;
}

/**
 * Runs `decide`, which decides about the call at `on`, with a place of its own there for what it asks a
 * person. The arguments are part of it: an agent can ask about two things under one call id. Once it is
 * done, what has no answer is asked no more. The answers stay for as long as the one to the call does:
 * it can be decided on again until then.
 *
 * @throws NoeticError `cancelled` when `decide` was cut off, whatever it made of that.
 */
async function decideAt<T>({
  harness,
  ctx,
  on,
  toolName,
  toolArgs,
  name,
  decide,
}: DecidedCall & {
  on: Context;
  name: string;
  decide: (ctx: Context) => Promise<T>;
}): Promise<T> {
  if (!(on instanceof ContextImpl && ctx instanceof ContextImpl)) {
    const decision = await decide(on);
    checkNotCut(ctx);
    return decision;
  }
  const place = {
    harness,
    ctx,
  };
  const decider = `${name}:${heldArgsHash(toolName, toolArgs)}`;
  const at = on.enterDecider(decider).currentPath();
  // Beside another call under this id, it is told apart.
  const { heldAs, release } = claimHoldId(ctx, at);
  const asking = on.enterDecider(decider + heldAs.slice(at.length));
  const used = usedIn(ctx);
  if (used.has(heldAs) && !ctx.isApproval) {
    // It was over, and what was said about it is not for this one.
    await dropApprovalsOf(place, heldAs);
  }
  used.add(heldAs);
  try {
    return await decide(asking);
  } finally {
    await leaveDecider(place, asking).finally(release);
  }
}

async function leaveDecider(place: HoldPlace, asking: ContextImpl): Promise<void> {
  const { ctx } = place;
  checkNotCut(ctx);
  asking.endAttempt();
  const keeper = keeperOf(ctx);
  const isOfCode = ctx instanceof ContextImpl && ctx.isApproval;
  await dropApprovalsOf(place, asking.currentPath(), (answered) => {
    keeper?.keep(answered.callId, () => closeHeld(place, answered));
    return keeper !== undefined || isOfCode;
  });
  checkNotCut(ctx);
}

/**
 * @internal
 * What the layers `decide` about `call`, on its context. A yes that comes once the run was stopped is
 * none, by an `interrupt` too: a layer may have waited for a person in a way of its own.
 */
export function decideByLayers(
  call: DecidedCall,
  decide: (ctx: Context) => Promise<SteeringDecision>,
): Promise<SteeringDecision> {
  return decideAt({
    ...call,
    on: call.ctx,
    name: LAYERS_PLACE,
    decide: async (ctx) => {
      const decision = await decide(ctx);
      return ctx.aborted
        ? denied('the turn was stopped before the call was approved').decision
        : decision;
    },
  });
}

/**
 * @internal
 * What a step's handler of permission requests makes of `call`. The context that `decide` is given has a
 * place of its own for this request, whatever id the handler asks a person under.
 */
export function decideByHandler<T>(
  call: DecidedCall & {
    callId: string;
  },
  decide: (ctx: Context) => Promise<T>,
): Promise<T> {
  return decideAt({
    ...call,
    on: placeOfCall(call),
    name: HANDLER_PLACE,
    decide,
  });
}

type AnswerKeeper = NonNullable<ContextImpl['answerKeeper']>;

function keeperOf(ctx: Context): AnswerKeeper | undefined {
  return ctx instanceof ContextImpl ? ctx.answerKeeper : undefined;
}

/**
 * The answered questions whose go-ahead a call of each live run went on with. A run that comes back
 * starts with none.
 */
const usedHere = new WeakMap<Context, Set<string>>();

function usedIn(ctx: Context): Set<string> {
  const root = liveRootOf(ctx);
  const used = usedHere.get(root) ?? new Set();
  usedHere.set(root, used);
  return used;
}

function questionIn({ callId, nonce = '' }: HeldRecord): string {
  return `${callId} ${nonce}`;
}

/**
 * Drops the go-ahead that another call went on with under the id `holdId`: one that this run made
 * before, or one at another place. It must not approve this call with nobody asked.
 */
async function dropUsedAnswer(
  place: HoldPlace,
  holdId: string,
  at: string | undefined,
): Promise<void> {
  const { harness, ctx } = place;
  const record = await heldCallsOf(harness).load(heldScopeOf(ctx), holdId);
  if (!record) {
    return;
  }
  // A step that has moved asks on where it was, and what went on with the answer there was itself.
  const isElsewhere =
    record.usedAt !== undefined && record.usedAt !== at && record.usedAt !== holdId;
  if (isElsewhere || usedIn(ctx).has(questionIn(record))) {
    await closeHeld(place, record);
  }
}

/**
 * Has one call go on with the answer that `asked` was given, which `keeper` keeps on record.
 * Resolves false when no person gave it.
 *
 * @throws NoeticError `cancelled` when a call before this one went on with it. `dropUsedAnswer` came
 *   since, so it is still there only because this run may no longer write: the turn goes on elsewhere.
 */
async function useGoAhead(
  place: HoldPlace,
  asked: Pick<HeldRecord, 'callId' | 'argsHash'>,
  keeper: AnswerKeeper | undefined,
): Promise<boolean> {
  const { harness, ctx } = place;
  const holds = heldCallsOf(harness);
  const executionId = heldScopeOf(ctx);
  const record = await holds.load(executionId, asked.callId);
  if (!record?.resolution || record.argsHash !== asked.argsHash) {
    return false;
  }
  const used = usedIn(ctx);
  if (used.has(questionIn(record))) {
    throw cancelledIn(ctx);
  }
  used.add(questionIn(record));
  // Not what is asked under the id by then.
  const drop = () => closeHeld(place, record);
  if (!keeper) {
    await drop();
    return true;
  }
  await holds.use(executionId, record, {
    usedAt: keeper.place,
    mayWrite: () => mayWriteHolds(ctx),
  });
  keeper.keep(asked.callId, drop);
  return true;
}

/**
 * `askApproval` for a caller with no round to come back to (an `invokeTool` step):
 * a call that is held waits here until it is answered, and the turn may park
 * meanwhile. Resolves the settled approval.
 *
 * @throws NoeticError `cancelled` when the context is aborted while it waits.
 */
export async function awaitApproval(params: AwaitApprovalParams): Promise<ToolApproval> {
  const { heldAs, release } = claimHoldId(
    params.ctx,
    params.recordId ?? params.callId,
    heldArgsHash(params.toolName, params.toolArgs),
  );
  try {
    const approval = await askAndWait({
      ...params,
      recordId: heldAs,
    });
    // Nothing starts on it once its turn was given up. One that goes on later finds it again.
    if (approval.decision.action === SteeringAction.Allow) {
      refuseGivenUp(params.ctx);
    }
    return approval;
  } finally {
    release();
  }
}

interface AwaitApprovalParams {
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
  approverOn?: Context;
  /** False when the turn must stay live while the call is held. Default true. */
  park?: boolean;
  /** The nested agent asking, shown on the held call. */
  scope?: AgentScope;
  /** Keep the answer on record, for code that asks again when it runs again (`dropApprovalsOf`). */
  keepAnswer?: boolean;
}

async function askAndWait(
  params: AwaitApprovalParams & {
    recordId: string;
  },
): Promise<ToolApproval> {
  const heldAs = params.recordId;
  const { ctx } = params;
  const argsHash = heldArgsHash(params.toolName, params.toolArgs);
  // An answer for code is kept beneath that code instead, where each question has its own place.
  const keeper = params.keepAnswer ? undefined : keeperOf(ctx);
  noteReached(ctx, [
    heldAs,
  ]);
  const over = params.keepAnswer ? noteOwnApproval(ctx, heldAs) : undefined;
  let announced = false;
  for (;;) {
    checkStillAsked(over);
    try {
      if (!params.keepAnswer) {
        await dropUsedAnswer(params, heldAs, keeper?.place);
      }
      const approval = await askApproval(params);
      const isAllowed = approval.decision.action === SteeringAction.Allow;
      if (
        isAllowed &&
        !params.keepAnswer &&
        (await useGoAhead(
          params,
          {
            callId: heldAs,
            argsHash,
          },
          keeper,
        ))
      ) {
        return approval;
      }
      // Whether this process saw the call held or a resumed one found it answered,
      // the answer is spent here. Left in storage, it would approve the next ask
      // under this id with nobody asked.
      await (params.keepAnswer ? takeAnswer(params, heldAs) : closeHeld(params, heldAs));
      if (!isAllowed) {
        noteDenialGiven(ctx, heldAs);
      }
      return approval;
    } catch (e) {
      if (!(e instanceof HoldSignal)) {
        throw e;
      }
      const question: HeldRecord = {
        callId: heldAs,
        nonce: e.due.questionId,
        name: params.toolName,
        args: params.toolArgs,
        argsHash,
        reason: 'approval',
        ...placeIn(params.ctx),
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
      };
      const record = await (params.park === false
        ? openHeld(params, question)
        : askHeld(params, question));
      if (over?.aborted) {
        // Its code was done while the question was being written.
        await closeHeld(params, heldAs, 'cancelled');
      }
      checkStillAsked(over);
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
        signal: over,
        park: params.park,
      });
    }
  }
}

/**
 * @internal
 * Whether to wait for a person who says what became of an action. A turn can park on that, and its
 * thread shows it. Any other run is code of the app that waits for its own result: there only a harness
 * with an `onHeld` handler has somebody who hears of the question. An approver is not asked such things.
 */
export function canWaitForPerson({ harness, ctx }: HoldPlace): boolean {
  const { config, heldThreadOf } = realHarnessOf(harness);
  const isOfTurn = ctx instanceof ContextImpl && ctx.ledger?.isOfTurn === true;
  return isOfTurn || heldThreadOf?.(ctx) !== undefined || config.onHeld !== undefined;
}

/** @internal How to answer the question `callId` that a run left on record as it ended. */
export function howToSettle(ctx: Context, callId: string): string {
  return `Find out whether the first call went through, and answer the question '${callId}', which harness.pending({ executionId: '${heldScopeOf(ctx)}' }) lists, with a decision passed to harness.execute(): action 'allow' if this is another call, or 'output' with the result if it is the same one. Then run the execution again. Set AgentHarness({ onHeld }) to be asked while it runs`;
}

const warnedWaits = new WeakMap<HoldHost, Set<string>>();

/** @internal Says once for each tool that a run which is no turn waits for a person nobody told. */
export function warnWaitsUnheard(harness: HoldHost, toolName: string, callId: string): void {
  const real = realHarnessOf(harness);
  const names = warnedWaits.get(real) ?? new Set<string>();
  warnedWaits.set(real, names);
  if (names.has(toolName)) {
    return;
  }
  names.add(toolName);
  console.warn(
    `[noetic] a call of tool '${toolName}' was cut off, and harness.run() waits until a person says what became of it ('${callId}'). List such calls with harness.pending({ executionId }) and answer with a decision passed to harness.execute(), or set AgentHarness({ onHeld }).`,
  );
}

/**
 * Waits for the answer to what `record` asks of a step's work. A value that a person gives is kept
 * until the step's result is on record, as a go-ahead is. Any other answer is spent here.
 */
export async function waitForAnswer(
  place: HoldPlace,
  record: HeldRecord,
  options: {
    unanswered?(): Error;
  } = {},
): Promise<HeldAnswer> {
  return onRecord(place.ctx, record, async () => {
    const keeper = keeperOf(place.ctx);
    const answer = await holdAndWait({
      ...place,
      ...options,
      record,
      keepAnswer: keeper !== undefined,
      usedAt: keeper?.place,
    });
    if (!keeper) {
      return answer;
    }
    const drop = () => closeHeld(place, record.callId);
    if (answer.resolution?.hasOutput) {
      keeper.keep(record.callId, drop);
    } else {
      await drop();
    }
    return answer;
  });
}

//#endregion
