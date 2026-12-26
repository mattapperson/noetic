/**
 * The tool round of a model call: run each function call the model made (or
 * answer it unrun when a steer arrives first), append its result item to the
 * conversation, and record the tool span.
 */

import type {
  AgentHarnessContract,
  CallModelRequest,
  Context,
  FunctionCallItem,
  HeldCall,
  Item,
  ItemSchemaRegistry,
  Span,
  Tool,
} from '@noetic-tools/types';
import {
  frameworkCast,
  identifyToolCall,
  presentToolCall,
  presentToolContent,
  SteerPoint,
  toolIdentityData,
  validateSchema,
} from '@noetic-tools/types';
import { itemsToInput, outputToInput, toolModelOutputToProvider } from '../adapters/openrouter';
import { isFunctionCall } from '../interpreter/typeguards';
import type { CassetteEntry } from '../runtime/durable/cassette-policy';
import {
  canonicalizeValue,
  deepEqualStructural,
  fingerprintRequest,
} from '../runtime/durable/cassette-policy';
import {
  closeHeld,
  dropApprovalsOfCall,
  heldCallsOf,
  heldScopeOf,
  holdIdOf,
  isOverdue,
  mayWriteHolds,
  noteReached,
  noticeHeld,
  openHeld,
  waitOnHeldCalls,
} from '../runtime/held-calls';
import type { SteerInbox } from '../runtime/steer-inbox';
import { createToolResultItem, executeToolCall } from '../runtime/tool-call';
import type { ApprovalOutcome, ToolCallResult } from '../runtime/tool-call-result';
import { emitToolUi } from '../runtime/tool-ui';
import { findTool } from '../util/tool-name';
import type { CallSpanCollector } from './call-span-collector';
import {
  cassetteCollectorOf,
  cassettePathOf,
  cassetteTurnOf,
  drainsOf,
  isCassetteTainted,
  stepIdFromCassettePath,
  tidyUp,
} from './deps/runtime';
import { isCallOf } from './finished-items';
import type { PreparedModelRequest } from './model-request';
import type { CallLedger } from './model-rounds';

//#region Types

/** What the tool round needs from the model caller that runs it. */
export interface ToolRoundScope {
  harness: AgentHarnessContract;
  itemSchemas: ItemSchemaRegistry;
  /** Broadcast a framework-authored item so the item stream carries it. */
  emitItemAppended: (ctx: Context | undefined, item: Item) => void;
}

//#endregion

//#region Tool Round

const SKIPPED_FOR_STEER_OUTPUT = 'Skipped: a new message arrived before this tool call ran.';
/** As above, for a call whose tool had begun, or may have. */
const SKIPPED_ONCE_BEGUN_OUTPUT =
  'Skipped: a new message arrived while this tool call was open. It may have taken effect.';

/**
 * What every event of a call names it by: its wire `name` and `callId`, and
 * the tool it is to, by the tool's own name (spec 08 § Tool calls).
 */
function callIdentity(
  fc: FunctionCallItem,
  tool: Tool | undefined,
): Record<string, string | undefined> {
  const identity = tool
    ? identifyToolCall(tool, argsForPresentation(fc))
    : {
        id: fc.name,
      };
  return {
    name: fc.name,
    callId: fc.callId,
    ...toolIdentityData(identity),
  };
}

/** A call's arguments, parsed for its presentation; undefined when they do not parse. */
function argsForPresentation(fc: FunctionCallItem): unknown {
  try {
    return JSON.parse(fc.arguments);
  } catch {
    return undefined;
  }
}

/**
 * A call's `tool_call_started` data: its name and id, and how it presents as
 * its tool declares (spec 08 § Tool calls, plans and agent settings).
 */
function callStartedData(fc: FunctionCallItem, tool: Tool | undefined): Record<string, unknown> {
  return {
    ...callIdentity(fc, tool),
    ...presentToolCall(tool, argsForPresentation(fc)),
  };
}

/**
 * Tool rounds replay only their function calls. A round a steer follows must
 * also replay what the model said, or the next round starts without it.
 * Function calls are left to the tool round, which adds each with its output.
 */
export function replayOutput(
  input: ReturnType<typeof itemsToInput>,
  roundItems: ReadonlyArray<Item>,
): void {
  input.push(...outputToInput(roundItems, isFunctionCall));
}

/** How one function call of a round ended. */
interface FunctionCallOutcome {
  approval?: ApprovalOutcome;
  /** The call is held for a person and has no result yet. */
  held?: HeldCall;
}

/** Whether a round asked for any tool calls. */
export function hasFunctionCalls(roundItems: ReadonlyArray<Item>): boolean {
  return roundItems.some(isFunctionCall);
}

/** Run the round's function calls. Returns `false` when there were none to run. */
export async function runToolRound(
  scope: ToolRoundScope,
  params: {
    roundItems: Item[];
    request: CallModelRequest;
    prepared: PreparedModelRequest;
    allItems: Item[];
    conversationInput: ReturnType<typeof itemsToInput>;
    round: number;
    spans: CallSpanCollector;
    modelSpan: Span | null;
    steers: SteerInbox | undefined;
    /** Where the round's calls are recorded as they finish. */
    calls?: CallLedger;
    /** The host that asked for the round died in it. */
    isResumed: boolean;
    /** The next request has all that the model said in the round, and not just its calls. */
    isReplayedWhole: boolean;
    /** Told of each call that a steer skipped. */
    onSkipped(callId: string): void;
  },
): Promise<boolean> {
  const functionCalls = params.roundItems.filter(isFunctionCall);
  if (functionCalls.length === 0 || !params.request.tools) {
    return false;
  }
  await executeToolRound(scope, {
    functionCalls,
    replayed: params.isReplayedWhole
      ? outputToInput(params.roundItems)
      : itemsToInput(functionCalls),
    request: params.request,
    allowedTools: params.prepared.allowedTools,
    allItems: params.allItems,
    conversationInput: params.conversationInput,
    round: params.round,
    emitIfAllowed: params.prepared.emitIfAllowed,
    spans: params.spans,
    modelSpan: params.modelSpan,
    steers: params.steers,
    calls: params.calls,
    isResumed: params.isResumed,
    onSkipped: params.onSkipped,
    asked: new Map(),
  });
  return true;
}

async function executeToolRound(scope: ToolRoundScope, params: ToolRound): Promise<void> {
  const { functionCalls, request, allowedTools, allItems, conversationInput, spans, modelSpan } =
    params;
  params.emitIfAllowed('tool_round_started', {
    round: params.round,
    toolCount: functionCalls.length,
  });
  conversationInput.push(...params.replayed);
  const heldCalls: HeldCallEntry[] = [];
  noteRound(params);
  /** A steer was applied: only what was decided still runs. */
  let isSteered = false;
  for (const [index, fc] of functionCalls.entries()) {
    await drainsOf(request.ctx)?.hold(request.ctx);
    if (request.signal?.aborted) {
      break;
    }
    if (!isFinished(params, fc)) {
      isSteered ||= await applySteer(scope, params, {
        point: SteerPoint.BeforeToolCall,
        calls: functionCalls.slice(index).filter((call) => !isFinished(params, call)),
      });
      const skipped = {
        fc,
        isStarted: false,
      };
      if (isSteered && (await skipForSteer(scope, params, skipped))) {
        continue;
      }
    }
    const toolForCall = findTool(allowedTools, fc.name);
    const call = await executeFunctionCall(scope, {
      fc,
      request,
      allowedTools,
      allItems,
      conversationInput,
      emitIfAllowed: params.emitIfAllowed,
      calls: params.calls,
      round: params.round,
      callIndex: index,
    });
    if (call.held) {
      heldCalls.push({
        fc,
        callIndex: index,
      });
      params.asked.set(fc.callId, call.held);
      continue;
    }
    spans.recordToolSpan(modelSpan, fc.name, toolForCall?.needsApproval ?? false, call.approval);
  }
  await finishHeldCalls({
    scope,
    params,
    heldCalls,
    isSteered,
  });
  params.emitIfAllowed('tool_round_completed', {
    round: params.round,
    toolCount: functionCalls.length,
  });
}

type ToolRound = {
  functionCalls: Extract<
    Item,
    {
      type: 'function_call';
    }
  >[];
  /** What the next request has of the round, in the model's order. Each call is among it. */
  replayed: ReturnType<typeof itemsToInput>;
  request: CallModelRequest;
  allowedTools: Tool[];
  allItems: Item[];
  conversationInput: ReturnType<typeof itemsToInput>;
  round: number;
  emitIfAllowed: (eventType: string, data: Record<string, unknown>) => void;
  spans: CallSpanCollector;
  modelSpan: Span | null;
  steers: SteerInbox | undefined;
  calls?: CallLedger;
  isResumed: boolean;
  onSkipped(callId: string): void;
  /** How each held call was last announced, by its id. */
  readonly asked: Map<string, HeldCall>;
};

/** What a call is held under: that of an action on record, if the question is about that one. */
function heldIdOf({ asked, request }: ToolRound, { callId }: FunctionCallItem): string {
  return asked.get(callId)?.callId ?? holdIdOf(request.ctx, callId);
}

type HeldCallEntry = {
  fc: FunctionCallItem;
  callIndex: number;
};

interface HeldOrderCassetteState {
  turn: NonNullable<ReturnType<typeof cassetteTurnOf>>;
  path: string;
  stepId: string;
  request: unknown;
  recordedEntry?: CassetteEntry;
  recordedOrder?: number[];
  /** One call has no order. One that asked in its own body is not held when it is replayed. */
  isOrdered: boolean;
}

function openHeldOrderCassette(
  ctx: Context | undefined,
  round: number,
  heldCalls: ReadonlyArray<HeldCallEntry>,
): HeldOrderCassetteState | undefined {
  if (!ctx) {
    return undefined;
  }
  const turn = cassetteTurnOf(ctx);
  if (!turn || cassetteCollectorOf(ctx)) {
    return undefined;
  }
  const basePath = cassettePathOf(ctx);
  const path = basePath ? `${basePath}/round#${round}/held-order` : `round#${round}/held-order`;
  const stepId = stepIdFromCassettePath(basePath, 'callModel');
  const request = canonicalizeValue({
    round,
    callIndices: heldCalls.map((h) => h.callIndex),
  });
  const lookup = turn.lookup({
    path,
    stepId,
    kind: 'held_order',
    request,
    tainted: isCassetteTainted(ctx),
    deferHit: true,
  });
  let recordedEntry: CassetteEntry | undefined;
  let recordedOrder: number[] | undefined;
  if (lookup.hit) {
    recordedEntry = lookup.entry;
    const out = frameworkCast<{
      settleOrder?: number[];
    }>(lookup.entry.output);
    if (Array.isArray(out.settleOrder)) {
      recordedOrder = out.settleOrder;
    }
  }
  return {
    turn,
    path,
    stepId,
    request,
    recordedEntry,
    recordedOrder,
    isOrdered: heldCalls.length > 1,
  };
}

function hasEarlierPendingCall(
  entry: HeldCallEntry,
  heldCalls: ReadonlyArray<HeldCallEntry>,
  recordedOrder: ReadonlyArray<number>,
): boolean {
  const position = recordedOrder.indexOf(entry.callIndex);
  if (position <= 0) {
    return false;
  }
  return heldCalls.some((other) => {
    if (other === entry) {
      return false;
    }
    const otherPosition = recordedOrder.indexOf(other.callIndex);
    return otherPosition !== -1 && otherPosition < position;
  });
}

function compareRecordedOrder(
  a: HeldCallEntry,
  b: HeldCallEntry,
  recordedOrder: ReadonlyArray<number>,
): number {
  const positionA = recordedOrder.indexOf(a.callIndex);
  const positionB = recordedOrder.indexOf(b.callIndex);
  const rankA = positionA === -1 ? Number.MAX_SAFE_INTEGER : positionA;
  const rankB = positionB === -1 ? Number.MAX_SAFE_INTEGER : positionB;
  return rankA - rankB;
}

/**
 * On cassette replay, defer already-overdue deadline holds while any held call
 * recorded as settling earlier is still open, and sort eligible calls by their
 * recorded settle position so early answers cannot flip deadline-first ordering.
 */
async function partitionHeldCallsForReplay(params: {
  heldCalls: ReadonlyArray<HeldCallEntry>;
  recordedOrder: ReadonlyArray<number> | undefined;
  harness: AgentHarnessContract;
  ctx: Context;
  idOf: (call: FunctionCallItem) => string;
}): Promise<{
  eligible: HeldCallEntry[];
  deferred: HeldCallEntry[];
}> {
  const { heldCalls, recordedOrder, harness, ctx } = params;
  if (!recordedOrder || heldCalls.length <= 1) {
    return {
      eligible: [
        ...heldCalls,
      ],
      deferred: [],
    };
  }
  const holds = heldCallsOf(harness);
  const scopeKey = heldScopeOf(ctx);
  const now = holds.now();
  const eligible: HeldCallEntry[] = [];
  const deferred: HeldCallEntry[] = [];
  for (const entry of heldCalls) {
    const record = await holds.load(scopeKey, params.idOf(entry.fc));
    const shouldDefer =
      record !== undefined &&
      isOverdue(record, now) &&
      hasEarlierPendingCall(entry, heldCalls, recordedOrder);
    if (shouldDefer) {
      deferred.push(entry);
    } else {
      eligible.push(entry);
    }
  }
  eligible.sort((a, b) => compareRecordedOrder(a, b, recordedOrder));
  return {
    eligible,
    deferred,
  };
}

function commitHeldOrderCassette(
  state: HeldOrderCassetteState | undefined,
  actualSettleOrder: number[],
): void {
  if (!state || actualSettleOrder.length === 0) {
    return;
  }
  if (state.recordedEntry && deepEqualStructural(state.recordedOrder, actualSettleOrder)) {
    state.turn.acceptHit(state.recordedEntry);
    return;
  }
  if (!state.isOrdered && !state.recordedEntry) {
    return;
  }
  state.turn.record({
    path: state.path,
    stepId: state.stepId,
    kind: 'held_order',
    request: state.request,
    requestHash: fingerprintRequest(state.request),
    output: {
      settleOrder: actualSettleOrder,
    },
  });
}

async function finishHeldCalls({
  scope,
  params,
  heldCalls,
  isSteered,
}: {
  scope: ToolRoundScope;
  params: ToolRound;
  heldCalls: Array<HeldCallEntry>;
  /** A steer was applied before the round got here. */
  isSteered: boolean;
}): Promise<void> {
  if (heldCalls.length === 0) {
    return;
  }
  const { request, allowedTools, allItems, conversationInput, spans, modelSpan } = params;
  const cassetteState = openHeldOrderCassette(request.ctx, params.round, heldCalls);
  const actualSettleOrder: number[] = [];

  let skips = isSteered;

  // Calls held for a person: the round goes no further until each has an answer.
  while (heldCalls.length > 0) {
    // A message that arrives while calls are held is a steer like any other: the
    // context layers decide. Applied, the calls that nobody has decided are skipped,
    // and the round goes on once the others are settled as they were decided.
    const seen = params.steers?.changes;
    skips ||= await applySteer(scope, params, {
      point: SteerPoint.Held,
      calls: heldCalls.map((h) => h.fc),
    });
    for (const entry of skips ? heldCalls.splice(0) : []) {
      if (
        !(await skipForSteer(scope, params, {
          fc: entry.fc,
          isStarted: true,
        }))
      ) {
        heldCalls.push(entry);
      }
    }
    if (heldCalls.length === 0) {
      break;
    }
    if (!request.ctx) {
      throw new Error('A held tool call needs a context to wait on.');
    }

    const { eligible, deferred } = await partitionHeldCallsForReplay({
      heldCalls,
      recordedOrder: cassetteState?.recordedOrder,
      harness: scope.harness,
      ctx: request.ctx,
      idOf: (call) => heldIdOf(params, call),
    });
    try {
      await waitOnHeldCalls({
        harness: scope.harness,
        ctx: request.ctx,
        callIds: eligible.map(({ fc }) => heldIdOf(params, fc)),
        signal: request.signal,
        // One that came since the look above woke nobody.
        hasNews: () => params.steers?.changes !== seen,
      });
    } catch (error) {
      if (!request.signal?.aborted || !request.ctx.aborted) {
        throw error;
      }
      // The step ends as cancelled. An `interrupt` keeps what it has so far.
      return;
    }
    const remaining: HeldCallEntry[] = [];
    for (const entry of eligible) {
      const { fc, callIndex } = entry;
      const toolForCall = findTool(allowedTools, fc.name);
      const call = await executeFunctionCall(scope, {
        fc,
        request,
        allowedTools,
        allItems,
        conversationInput,
        emitIfAllowed: params.emitIfAllowed,
        calls: params.calls,
        round: params.round,
        callIndex,
        announced: params.asked.get(fc.callId)?.reason,
      });
      if (call.held) {
        remaining.push(entry);
        params.asked.set(fc.callId, call.held);
        continue;
      }
      actualSettleOrder.push(callIndex);
      spans.recordToolSpan(modelSpan, fc.name, toolForCall?.needsApproval ?? false, call.approval);
    }
    heldCalls.splice(0, heldCalls.length, ...remaining, ...deferred);
  }

  commitHeldOrderCassette(cassetteState, actualSettleOrder);
}

/** The run has come to all the calls of its round, whichever of them is asked about first. */
function noteRound({ functionCalls, request }: ToolRound): void {
  const { ctx } = request;
  if (ctx) {
    noteReached(
      ctx,
      functionCalls.map(({ callId }) => holdIdOf(ctx, callId)),
    );
  }
}

interface FunctionCallParams {
  fc: Extract<
    Item,
    {
      type: 'function_call';
    }
  >;
  request: CallModelRequest;
  allowedTools: Tool[];
  allItems: Item[];
  conversationInput: ReturnType<typeof itemsToInput>;
  emitIfAllowed: (eventType: string, data: Record<string, unknown>) => void;
  calls?: CallLedger;
  round?: number;
  callIndex?: number;
  /**
   * The call was held and is being looked at again: its start was already
   * announced, and so was its hold, for this reason. A hold for another reason
   * (approved, then its result left open) is a new question, announced again.
   */
  announced?: HeldCall['reason'];
}

/** Whether a call's result is kept in the round's ledger, and taken from it on a resume. */
function keepsResult(request: CallModelRequest, tool: Tool | undefined): boolean {
  // A tool that opts out of recording (`durable: false`) always runs again.
  return !isInCassette(request) && tool?.durable !== false;
}

function isInCassette({ ctx }: CallModelRequest): boolean {
  return ctx !== undefined && cassetteTurnOf(ctx) !== undefined;
}

/** Whether an earlier attempt of the round finished the call: it is not up for skipping. */
function isFinished({ request, calls }: ToolRound, fc: FunctionCallItem): boolean {
  return (
    !isInCassette(request) && (calls?.take(fc) !== undefined || calls?.answerTo(fc) !== undefined)
  );
}

/**
 * Put the answer that a call was given before its host died back where the call looks for it.
 * The tool opts out of recording, so it runs again, and its call must not be asked about again.
 */
async function restoreAnswer(scope: ToolRoundScope, params: FunctionCallParams): Promise<void> {
  const { fc, request, announced, calls } = params;
  // Looked at again by this host, the call has another question open.
  const answered = announced === undefined ? calls?.answerTo(fc) : undefined;
  if (answered && request.ctx) {
    await openHeld(
      {
        harness: scope.harness,
        ctx: request.ctx,
      },
      answered,
    );
  }
}

/** Keep the answer to a call that just settled, whose result no record will hold. */
async function keepAnswer(
  scope: ToolRoundScope,
  executionId: string,
  { fc, calls, request }: FunctionCallParams,
): Promise<void> {
  const held = await heldCallsOf(scope.harness).load(executionId, holdIdOf(request.ctx, fc.callId));
  if (held) {
    await calls?.keepAnswer(fc, {
      ...held,
      // Put back, it is no news that would wake the turn.
      taken: true,
    });
  }
}

/** Tell the host a call is held, unless it was already told for this reason. */
function announceHold(
  scope: ToolRoundScope,
  { fc, request, announced, emitIfAllowed }: FunctionCallParams,
  held: NonNullable<ToolCallResult['held']>,
): void {
  if (announced === held.reason) {
    return;
  }
  // Under the id that the call's other events carry.
  const ids =
    held.callId === fc.callId
      ? {}
      : {
          callId: fc.callId,
          heldAs: held.callId,
        };
  emitIfAllowed('tool_call_held', {
    ...held,
    ...ids,
  });
  if (!request.ctx) {
    return;
  }
  noticeHeld({
    harness: scope.harness,
    ctx: request.ctx,
    held,
    emit: (settled) =>
      emitIfAllowed('tool_call_settled', {
        ...settled,
        ...ids,
      }),
  });
}

/** Drop the intent and the answered hold a call that just finished left in storage. */
async function clearHoldRecords(
  scope: ToolRoundScope,
  params: {
    ctx: Context;
    holdId: string;
    toolResult: ToolCallResult;
    /** False when the call's result could not be recorded. */
    stored: boolean | undefined;
  },
): Promise<void> {
  const { ctx, holdId, toolResult, stored } = params;
  const executionId = heldScopeOf(ctx);
  // The intent of a durable call is dropped once its result is on record. A result
  // that could not be recorded keeps it, so a resume asks rather than runs again.
  // A call that was settled may have one from the host that died as it ran.
  if (stored !== false) {
    await heldCallsOf(scope.harness).disarm(executionId, holdId, () => mayWriteHolds(ctx));
  }
  if (toolResult.settled) {
    await closeHeld(
      {
        harness: scope.harness,
        ctx,
      },
      holdId,
    );
  }
}

/** Put a finished call's result in the conversation, and tell the host it completed. */
async function appendCallResult(
  scope: ToolRoundScope,
  params: FunctionCallParams,
  call: {
    tool: Tool | undefined;
    args: unknown;
    toolResult: ToolCallResult;
    itemId: string;
    replayed: boolean;
  },
): Promise<void> {
  const { fc, request, allItems, conversationInput, emitIfAllowed } = params;
  const { tool, args, toolResult } = call;
  // Owner-scoped result validation: a tool's `toolResults` schemas apply
  // only to that tool's own result items. Harness-level `opts.itemSchemas`
  // stay global by design; sibling tools' schemas never reject this item.
  const outputItem = createToolResultItem({
    id: call.itemId,
    output: toolResult.output,
    callId: fc.callId,
    roundItemSchemas: scope.itemSchemas.extend(tool?.itemSchemas),
    tool,
    callItem: fc,
    args,
    result: toolResult.result,
    error: toolResult.error,
  });
  allItems.push(outputItem);
  conversationInput.push({
    type: 'function_call_output',
    callId: fc.callId,
    output: await modelOutputOf({
      tool,
      toolResult,
      args,
      emitIfAllowed,
      callId: fc.callId,
    }),
  });
  scope.emitItemAppended(request.ctx, outputItem);
  const content =
    toolResult.error === true ? undefined : presentToolContent(tool, toolResult.result, args);
  emitIfAllowed('tool_call_completed', {
    ...callIdentity(fc, tool),
    error: toolResult.error === true,
    output: toolResult.output,
    ...(content
      ? {
          content,
        }
      : {}),
    ...(call.replayed
      ? {
          replayed: true,
        }
      : {}),
  });
}

/** Whether nothing gives a later host the call's result: no record of it, and no cassette. */
function isUnrecorded(request: CallModelRequest, keeps: boolean): boolean {
  return !keeps && !isInCassette(request);
}

/** Record what a call came to, or the answer to it, and only then drop its hold. */
async function storeResult(
  scope: ToolRoundScope,
  params: FunctionCallParams,
  {
    toolResult,
    itemId,
    keeps,
  }: {
    toolResult: ToolCallResult;
    itemId: string;
    keeps: boolean;
  },
): Promise<void> {
  const { fc, request } = params;
  const stored = keeps
    ? await params.calls?.record(fc, {
        ...toolResult,
        itemId,
      })
    : undefined;
  if (!request.ctx || !mayWriteHolds(request.ctx)) {
    return;
  }
  const place = {
    harness: scope.harness,
    ctx: request.ctx,
  };
  await tidyUp(() =>
    dropApprovalsOfCall(place, {
      callId: fc.callId,
      round: params.round,
      isStored: stored === true,
    }),
  );
  const { ctx } = request;
  await tidyUp(async () => {
    if (toolResult.settled && isUnrecorded(request, keeps)) {
      await keepAnswer(scope, heldScopeOf(ctx), params);
    }
    if (toolResult.armed || toolResult.settled) {
      await clearHoldRecords(scope, {
        ctx,
        holdId: holdIdOf(ctx, fc.callId),
        toolResult,
        stored,
      });
    }
  });
}

async function executeFunctionCall(
  scope: ToolRoundScope,
  params: FunctionCallParams,
): Promise<FunctionCallOutcome> {
  const { fc, request, allowedTools, allItems, conversationInput } = params;
  const toolForCall = findTool(allowedTools, fc.name);
  if (!params.announced) {
    params.emitIfAllowed('tool_call_started', callStartedData(fc, toolForCall));
  }
  let parsedArgs: unknown;
  try {
    parsedArgs = JSON.parse(fc.arguments);
  } catch {
    recordUnrunToolCall(scope, {
      fc,
      output: `Error: malformed JSON in tool arguments: ${fc.arguments}`,
      request,
      allowedTools,
      allItems,
      conversationInput,
      emitIfAllowed: params.emitIfAllowed,
    });
    return {};
  }
  if (!request.tools) {
    throw new Error(
      `executeFunctionCall invoked without tools on CallModelRequest (tool name: ${fc.name}).`,
    );
  }
  // A durable tool's call marks its model step as having had a lasting effect.
  if (toolForCall?.durable === true) {
    // Under the round, which is what gets recorded: a note at the step's own path
    // would mark nothing until the whole step finished.
    params.calls?.noteEffect(fc);
  }
  // An earlier attempt of this round may have finished this call: go on with what
  // it produced instead of running the tool again.
  const keeps = keepsResult(request, toolForCall);
  const recorded = keeps ? params.calls?.take(fc) : undefined;
  if (isUnrecorded(request, keeps)) {
    await restoreAnswer(scope, params);
  }
  const toolResult =
    recorded ??
    (await executeToolCall({
      toolName: fc.name,
      args: parsedArgs,
      tools: allowedTools,
      context: request.ctx,
      harness: scope.harness,
      layers: request.layers,
      callId: fc.callId,
      holdId: holdIdOf(request.ctx, fc.callId),
      keyScope: params.calls?.scope,
      cassetteRound: params.round,
      cassetteOrdinal: params.callIndex,
      onProgress: (progress) =>
        params.emitIfAllowed('tool_progress', {
          ...callIdentity(fc, toolForCall),
          ...progress,
        }),
    }));
  // Held: it has no result yet. Nothing goes into the conversation for it.
  if (toolResult.held) {
    announceHold(scope, params, toolResult.held);
    return {
      held: toolResult.held,
    };
  }
  // A replayed call appends the item it appended before, under the same id.
  const itemId = recorded?.itemId ?? crypto.randomUUID();
  if (!recorded) {
    await storeResult(scope, params, {
      toolResult,
      itemId,
      keeps,
    });
  }
  if (recorded && request.ctx) {
    // A host that died between recording the result and the two steps above left
    // the call's intent or its answered hold behind. The record says it is done.
    if (mayWriteHolds(request.ctx)) {
      const { ctx } = request;
      await tidyUp(() => tidyFinishedCall(scope, ctx, holdIdOf(ctx, fc.callId)));
    }
    replayToolUi({
      ctx: request.ctx,
      tool: toolForCall,
      callId: fc.callId,
      args: parsedArgs,
      result: recorded,
    });
  }
  await appendCallResult(scope, params, {
    tool: toolForCall,
    args: parsedArgs,
    toolResult,
    itemId,
    replayed: recorded !== undefined,
  });
  return {
    approval: toolResult.approval,
  };
}

/**
 * What the model is given as a call's result: the tool's `toModelOutput` value for
 * a call that did not fail, else the output text. The result item, the completed
 * event and the call's record keep the text whatever this returns, so a replayed
 * call lands here again with its recorded result.
 *
 * Live and on replay alike, `toModelOutput` reads the result as its JSON round
 * trip, which is what a call record keeps, and the arguments as the tool's input
 * schema reads them, defaults included: a replay must give the model what the
 * live call gave it.
 */
async function modelOutputOf(params: {
  tool: Tool | undefined;
  toolResult: ToolCallResult;
  args: unknown;
  callId: string;
  emitIfAllowed: (eventType: string, data: Record<string, unknown>) => void;
}): Promise<ReturnType<typeof toolModelOutputToProvider>> {
  const { tool, toolResult } = params;
  if (toolResult.error || !tool?.toModelOutput) {
    return toolResult.output;
  }
  try {
    const args = await validateSchema(tool.input, params.args);
    if (!args.success) {
      throw args.zodError;
    }
    return toolModelOutputToProvider(tool.toModelOutput(asRecorded(toolResult.result), args.value));
  } catch (error) {
    // The call is done and on record: a throw here would fail it again on every
    // resume. The model gets the JSON output, and the event says why.
    params.emitIfAllowed('tool_model_output_failed', {
      name: tool.name,
      callId: params.callId,
      error: error instanceof Error ? error.message : String(error),
    });
    return toolResult.output;
  }
}

/** `result` as a call record gives it back: its JSON round trip. */
function asRecorded(result: unknown): unknown {
  const json = result === undefined ? undefined : JSON.stringify(result);
  return json === undefined ? result : JSON.parse(json);
}

/**
 * Drop the intents of calls that a steer skipped. Only once the round is on record, which says
 * that they were: until then a host that takes the turn up must not run a tool again that had begun.
 */
export async function disarmSkipped(
  harness: ToolRoundScope['harness'],
  ctx: Context,
  callIds: ReadonlyArray<string>,
): Promise<void> {
  for (const callId of callIds) {
    await tidyUp(() =>
      heldCallsOf(harness).disarm(heldScopeOf(ctx), holdIdOf(ctx, callId), () =>
        mayWriteHolds(ctx),
      ),
    );
  }
}

/** Drop what a finished call may have left in storage: its intent, its answered hold. */
async function tidyFinishedCall(
  scope: ToolRoundScope,
  ctx: Context,
  holdId: string,
): Promise<void> {
  const holds = heldCallsOf(scope.harness);
  const executionId = heldScopeOf(ctx);
  await holds.disarm(executionId, holdId, () => mayWriteHolds(ctx));
  if (await holds.load(executionId, holdId)) {
    await closeHeld(
      {
        harness: scope.harness,
        ctx,
      },
      holdId,
    );
  }
}

/**
 * Show a replayed call in the tool's UI as it was shown the first time: the call,
 * then how it ended. Nothing for a call whose body never ran.
 */
function replayToolUi(params: {
  ctx: Context;
  tool: Tool | undefined;
  callId: string;
  args: unknown;
  result: ToolCallResult;
}): void {
  const { tool, result } = params;
  if (!tool || !result.ran) {
    return;
  }
  const base = {
    ctx: params.ctx,
    tool,
    callId: params.callId,
    args: params.args,
  };
  emitToolUi({
    ...base,
    phase: 'call',
  });
  if (result.error) {
    emitToolUi({
      ...base,
      phase: 'error',
      error: new Error(result.output.replace(/^Error: /, '')),
    });
    return;
  }
  emitToolUi({
    ...base,
    phase: 'result',
    output: result.result,
  });
}

/**
 * Offer the queued steers with those of `calls` that nobody has decided, when there are any and
 * the next call is one. Resolves whether one was applied.
 */
async function applySteer(
  scope: ToolRoundScope,
  round: ToolRound,
  {
    point,
    calls,
  }: {
    point: typeof SteerPoint.BeforeToolCall | typeof SteerPoint.Held;
    calls: ReadonlyArray<FunctionCallItem>;
  },
): Promise<boolean> {
  const { steers } = round;
  const isHeld = point === SteerPoint.Held;
  if (!steers?.hasQueued() && !(isHeld && steers?.hasStaged())) {
    return false;
  }
  const open = await undecided(scope, round, calls);
  if (isHeld ? open.length === 0 : open[0] !== calls[0]) {
    return false;
  }
  return (isHeld && (await steers.skipsHeld(open))) || (await steers.offer(point, open));
}

/** The calls that a steer may skip: a call that was answered is settled as its answer says. */
async function undecided(
  scope: ToolRoundScope,
  round: ToolRound,
  calls: ReadonlyArray<FunctionCallItem>,
): Promise<FunctionCallItem[]> {
  const { ctx } = round.request;
  const open: FunctionCallItem[] = [];
  for (const call of calls) {
    const record =
      ctx && (await heldCallsOf(scope.harness).load(heldScopeOf(ctx), heldIdOf(round, call)));
    if (!record?.resolution) {
      open.push(call);
    }
  }
  return open;
}

/**
 * Drop the record of a call that a steer skips, so that it does not stay listed as held.
 * Resolves what the model is told of the call: nothing when it has an answer, also one that
 * came as the steer was applied.
 */
async function skipHold(
  scope: ToolRoundScope,
  round: ToolRound,
  call: FunctionCallItem,
): Promise<string | undefined> {
  const {
    request: { ctx },
    isResumed,
  } = round;
  if (!ctx) {
    return SKIPPED_FOR_STEER_OUTPUT;
  }
  const holds = heldCallsOf(scope.harness);
  const executionId = heldScopeOf(ctx);
  const holdId = heldIdOf(round, call);
  const record = await holds.load(executionId, holdId);
  if (record?.resolution) {
    return undefined;
  }
  // A host that died can have skipped it as well.
  const closed = record || !isResumed ? undefined : await holds.closed(executionId, holdId);
  const known = record ?? (closed && isCallOf(closed, call) ? closed : undefined);
  // Nothing tells whether that host had begun a call that was not held.
  const hasBegun = known ? await holds.hasBegun(executionId, known) : isResumed;
  const place = {
    harness: scope.harness,
    ctx,
  };
  if (record && !(await closeHeld(place, holdId, 'skipped'))) {
    return undefined;
  }
  return hasBegun ? SKIPPED_ONCE_BEGUN_OUTPUT : SKIPPED_FOR_STEER_OUTPUT;
}

/**
 * Answer a call as skipped for a steer, unless a person decided it. `isStarted` when the
 * host was already told that the call started. Resolves whether it was skipped.
 */
async function skipForSteer(
  scope: ToolRoundScope,
  params: ToolRound,
  {
    fc,
    isStarted,
  }: {
    fc: FunctionCallItem;
    isStarted: boolean;
  },
): Promise<boolean> {
  const output = await skipHold(scope, params, fc);
  if (output === undefined) {
    return false;
  }
  if (!isStarted) {
    params.emitIfAllowed(
      'tool_call_started',
      callStartedData(fc, findTool(params.allowedTools, fc.name)),
    );
  }
  recordUnrunToolCall(scope, {
    ...params,
    fc,
    output,
  });
  params.onSkipped(fc.callId);
  return true;
}

/** Answer a call that never ran, so every call in the history has an output. */
function recordUnrunToolCall(
  scope: ToolRoundScope,
  params: {
    fc: FunctionCallItem;
    output: string;
    request: CallModelRequest;
    allowedTools: Tool[];
    allItems: Item[];
    conversationInput: ReturnType<typeof itemsToInput>;
    emitIfAllowed: (eventType: string, data: Record<string, unknown>) => void;
  },
): void {
  const { fc, request, allowedTools, allItems, conversationInput } = params;
  const toolForCall = findTool(allowedTools, fc.name);
  // Owner-scoped result validation (see appendCallResult).
  const outputItem = createToolResultItem({
    output: params.output,
    callId: fc.callId,
    roundItemSchemas: scope.itemSchemas.extend(toolForCall?.itemSchemas),
    tool: toolForCall,
    callItem: fc,
    error: true,
  });
  allItems.push(outputItem);
  conversationInput.push({
    type: 'function_call_output',
    callId: fc.callId,
    output: params.output,
  });
  scope.emitItemAppended(request.ctx, outputItem);
  params.emitIfAllowed('tool_call_completed', {
    ...callIdentity(fc, toolForCall),
    error: true,
    output: params.output,
  });
}

//#endregion
