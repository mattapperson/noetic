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
import { itemsToInput, toolModelOutputToProvider } from '../adapters/openrouter';
import { isFunctionCall } from '../interpreter/typeguards';
import { drainsOf } from '../runtime/drain';
import {
  cassetteCollectorOf,
  cassettePathOf,
  cassetteTurnOf,
  isCassetteTainted,
  stepIdFromCassettePath,
} from '../runtime/durable/cassette-helpers';
import type { CassetteEntry } from '../runtime/durable/cassette-policy';
import {
  canonicalizeValue,
  deepEqualStructural,
  fingerprintRequest,
} from '../runtime/durable/cassette-policy';
import {
  heldCallsOf,
  heldScopeOf,
  isOverdue,
  mayWriteHolds,
  noticeHeld,
  waitOnHeldCalls,
} from '../runtime/held-calls';
import type { SteerInbox } from '../runtime/steer-inbox';
import { createToolResultItem, executeToolCall } from '../runtime/tool-call';
import type { ApprovalOutcome, ToolCallResult } from '../runtime/tool-call-result';
import { emitToolUi } from '../runtime/tool-ui';
import { findTool } from '../util/tool-name';
import type { CallSpanCollector } from './call-span-collector';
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
  input.push(...itemsToInput(roundItems.filter((item) => !isFunctionCall(item))));
}

/** How one function call of a round ended. */
interface FunctionCallOutcome {
  approval?: ApprovalOutcome;
  /** The call is held for a person and has no result yet: what for. */
  held?: HeldCall['reason'];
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
  },
): Promise<boolean> {
  const functionCalls = params.roundItems.filter(isFunctionCall);
  if (functionCalls.length === 0 || !params.request.tools) {
    return false;
  }
  await executeToolRound(scope, {
    functionCalls,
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
  });
  return true;
}

async function executeToolRound(scope: ToolRoundScope, params: ToolRound): Promise<void> {
  const {
    functionCalls,
    request,
    allowedTools,
    allItems,
    conversationInput,
    spans,
    modelSpan,
    steers,
  } = params;
  params.emitIfAllowed('tool_round_started', {
    round: params.round,
    toolCount: functionCalls.length,
  });
  for (const fc of functionCalls) {
    conversationInput.push({
      type: 'function_call',
      callId: fc.callId,
      // Derived, so a resumed round sends the id it sent before.
      id: fc.id ?? `fc_${fc.callId}`,
      name: fc.name,
      arguments: fc.arguments,
    });
  }
  const heldCalls: HeldCallEntry[] = [];
  /** What each held call was last announced as held for. */
  const announcedAs = new Map<string, HeldCall['reason']>();
  for (const [index, fc] of functionCalls.entries()) {
    await drainsOf(request.ctx)?.hold(request.ctx);
    if (request.signal?.aborted) {
      break;
    }
    const remaining = functionCalls.slice(index);
    const inCassette = request.ctx !== undefined && cassetteTurnOf(request.ctx) !== undefined;
    // A call an earlier attempt finished is not up for skipping: it already ran.
    const finished = !inCassette && params.calls?.take(fc) !== undefined;
    if (
      !finished &&
      steers?.hasQueued() &&
      (await steers.offer(SteerPoint.BeforeToolCall, remaining))
    ) {
      await dropHolds(scope, request, remaining);
      for (const skipped of remaining) {
        recordSkippedToolCall(scope, {
          fc: skipped,
          request,
          allowedTools,
          allItems,
          conversationInput,
          emitIfAllowed: params.emitIfAllowed,
        });
      }
      break;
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
      announcedAs.set(fc.callId, call.held);
      continue;
    }
    spans.recordToolSpan(modelSpan, fc.name, toolForCall?.needsApproval ?? false, call.approval);
  }
  await finishHeldCalls({
    scope,
    params,
    heldCalls,
    announcedAs,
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
};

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
    const record = await holds.load(scopeKey, entry.fc.callId);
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
  announcedAs,
}: {
  scope: ToolRoundScope;
  params: ToolRound;
  heldCalls: Array<HeldCallEntry>;
  announcedAs: Map<string, HeldCall['reason']>;
}): Promise<void> {
  if (heldCalls.length === 0) {
    return;
  }
  const { request, allowedTools, allItems, conversationInput, spans, modelSpan, steers } = params;
  const cassetteState = openHeldOrderCassette(request.ctx, params.round, heldCalls);
  const actualSettleOrder: number[] = [];

  // Calls held for a person: the round goes no further until each has an answer.
  while (heldCalls.length > 0) {
    // A message that arrives while calls are held is a steer like any other: the
    // context layers decide. Applied, the held calls are skipped and the round goes on.
    const pendingFcs = heldCalls.map((h) => h.fc);
    if (steers?.hasQueued() && (await steers.offer(SteerPoint.Held, pendingFcs))) {
      await dropHolds(scope, request, pendingFcs);
      for (const skipped of heldCalls.splice(0)) {
        recordUnrunToolCall(scope, {
          fc: skipped.fc,
          output: SKIPPED_FOR_STEER_OUTPUT,
          request,
          allowedTools,
          allItems,
          conversationInput,
          emitIfAllowed: params.emitIfAllowed,
        });
      }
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
    });
    await waitOnHeldCalls({
      harness: scope.harness,
      ctx: request.ctx,
      callIds: eligible.map((h) => h.fc.callId),
      signal: request.signal,
    });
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
        announced: announcedAs.get(fc.callId),
      });
      if (call.held) {
        remaining.push(entry);
        announcedAs.set(fc.callId, call.held);
        continue;
      }
      actualSettleOrder.push(callIndex);
      spans.recordToolSpan(modelSpan, fc.name, toolForCall?.needsApproval ?? false, call.approval);
    }
    heldCalls.splice(0, heldCalls.length, ...remaining, ...deferred);
  }

  commitHeldOrderCassette(cassetteState, actualSettleOrder);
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
  const inCassette = request.ctx !== undefined && cassetteTurnOf(request.ctx) !== undefined;
  // A tool that opts out of recording (`durable: false`) always runs again.
  return !inCassette && tool?.durable !== false;
}

/** Tell the host a call is held, unless it was already told for this reason. */
function announceHold(
  scope: ToolRoundScope,
  { request, announced, emitIfAllowed }: FunctionCallParams,
  held: NonNullable<ToolCallResult['held']>,
): void {
  if (announced === held.reason) {
    return;
  }
  emitIfAllowed('tool_call_held', {
    ...held,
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
      }),
  });
}

/** Drop the intent and the answered hold a call that just finished left in storage. */
async function clearHoldRecords(
  scope: ToolRoundScope,
  params: {
    executionId: string;
    callId: string;
    toolResult: ToolCallResult;
    /** False when the call's result could not be recorded. */
    stored: boolean | undefined;
  },
): Promise<void> {
  const { executionId, callId, toolResult, stored } = params;
  // The intent of a durable call is dropped once its result is on record. A result
  // that could not be recorded keeps it, so a resume asks rather than runs again.
  if (toolResult.armed && stored !== false) {
    await heldCallsOf(scope.harness).disarm(executionId, callId);
  }
  if (toolResult.settled) {
    await heldCallsOf(scope.harness).close(executionId, callId);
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
      held: toolResult.held.reason,
    };
  }
  // A replayed call appends the item it appended before, under the same id.
  const itemId = recorded?.itemId ?? crypto.randomUUID();
  const stored =
    recorded || !keeps
      ? undefined
      : await params.calls?.record(fc, {
          ...toolResult,
          itemId,
        });
  const writes = request.ctx !== undefined && mayWriteHolds(request.ctx);
  if (writes && (toolResult.armed || toolResult.settled)) {
    await clearHoldRecords(scope, {
      executionId: heldScopeOf(request.ctx),
      callId: fc.callId,
      toolResult,
      stored,
    });
  }
  if (recorded && request.ctx) {
    // A host that died between recording the result and the two steps above left
    // the call's intent or its answered hold behind. The record says it is done.
    if (writes) {
      await tidyFinishedCall(scope, request.ctx, fc.callId);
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

/** Drop what a finished call may have left in storage: its intent, its answered hold. */
async function tidyFinishedCall(
  scope: ToolRoundScope,
  ctx: Context,
  callId: string,
): Promise<void> {
  const holds = heldCallsOf(scope.harness);
  const executionId = heldScopeOf(ctx);
  await holds.disarm(executionId, callId);
  if (await holds.load(executionId, callId)) {
    await holds.close(executionId, callId);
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

/** Drop the records of calls that are being skipped, so none stays listed as held. */
async function dropHolds(
  scope: ToolRoundScope,
  request: CallModelRequest,
  calls: ReadonlyArray<FunctionCallItem>,
): Promise<void> {
  if (!request.ctx || !mayWriteHolds(request.ctx)) {
    return;
  }
  const holds = heldCallsOf(scope.harness);
  const executionId = heldScopeOf(request.ctx);
  for (const call of calls) {
    if (await holds.load(executionId, call.callId)) {
      await holds.close(executionId, call.callId, 'skipped');
    }
  }
}

function recordSkippedToolCall(
  scope: ToolRoundScope,
  params: {
    fc: FunctionCallItem;
    request: CallModelRequest;
    allowedTools: Tool[];
    allItems: Item[];
    conversationInput: ReturnType<typeof itemsToInput>;
    emitIfAllowed: (eventType: string, data: Record<string, unknown>) => void;
  },
): void {
  params.emitIfAllowed(
    'tool_call_started',
    callStartedData(params.fc, findTool(params.allowedTools, params.fc.name)),
  );
  recordUnrunToolCall(scope, {
    ...params,
    output: SKIPPED_FOR_STEER_OUTPUT,
  });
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
