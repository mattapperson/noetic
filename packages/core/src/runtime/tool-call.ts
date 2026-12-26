/**
 * The tool-call pipeline shared by every caller that runs a Noetic tool on a
 * model's behalf: the `callModel` tool loop, and ACP agents calling bridged
 * tools over MCP. Keeping one copy is what makes the two behave the same.
 */

import type {
  AgentHarnessContract,
  AgentScope,
  Context,
  ContextLayer,
  Item,
  ItemSchemaRegistry,
  StandardSchemaV1,
  SteeringDecision,
  Tool,
  ToolCallProgress,
  ToolExecutionContext,
  ToolHold,
} from '@noetic-tools/types';
import {
  frameworkCast,
  isStandardJsonSchema,
  isZodSchema,
  NoeticConfigError,
  NoeticErrorImpl,
  presentToolProgress,
  SteeringAction,
  validateSchema,
} from '@noetic-tools/types';
import { z } from 'zod';
import { findTool } from '../util/tool-name';
import {
  assertRecording,
  assertRunning,
  ContextImpl,
  callPlace,
  verifyRecording,
} from './context-impl';
import type { CassetteSideChannelSnapshot } from './durable/cassette-helpers';
import {
  cassetteCollectorOf,
  cassetteTurnOf,
  snapshotCassetteSideChannels,
} from './durable/cassette-helpers';
import type { CassetteToolOutcome } from './durable/cassette-tool';
import {
  recordOrReplayResumedResultHold,
  resolveToolCassettePath,
  runToolWithCassette,
} from './durable/cassette-tool';
import type { Action, LeftAction } from './durable/left-actions';
import { mayRunAgain, TURN_CUT_ABORT, TURN_ENDED_ABORT } from './durable/parking';
import type { LeftFor } from './durable/step-ledger';
import { isOfSameCall, modelCallHashes, questionOf, tidyUp } from './durable/step-ledger';
import type { HeldRecord, HoldDue, PriorHold } from './held-calls';
import {
  askHeld,
  closeHeld,
  HoldSignal,
  hasLapsed,
  heldArgsHash,
  heldCallsOf,
  heldScopeOf,
  isDenied,
  mayWriteHolds,
  placeIn,
  sameArgs,
  sameRound,
  settledBy,
  toHeldCall,
} from './held-calls';
import {
  askApproval,
  canWaitForPerson,
  earlierApproval,
  howToSettle,
  warnWaitsUnheard,
} from './tool-approval';
import type {
  ApprovalOutcome,
  EarlierApproval,
  ToolApproval,
  ToolCallHold,
  ToolCallResult,
} from './tool-call-result';
import { buildToolExecutionContext } from './tool-context';
import type { EmitToolUiParams } from './tool-ui';
import { emitToolUi } from './tool-ui';

export { tidyUp } from './durable/step-ledger';

//#region Wire names and schemas

/**
 * Resolve the JSON Schema sent to the model. Zod keeps its legacy-compatible
 * fast path. For other validators, an explicit override wins over the Standard
 * JSON Schema v1 companion trait.
 * @internal
 */
export function resolveWireJsonSchema(params: {
  schema: StandardSchemaV1;
  explicitJsonSchema?: Record<string, unknown>;
  what: string;
}): Record<string, unknown> {
  const { schema, explicitJsonSchema, what } = params;
  if (isZodSchema(schema)) {
    return sanitizeJsonSchema(
      z.toJSONSchema(schema, {
        target: 'draft-07',
      }),
    );
  }
  if (explicitJsonSchema) {
    return sanitizeJsonSchema(explicitJsonSchema);
  }
  if (isStandardJsonSchema(schema)) {
    try {
      return sanitizeJsonSchema(
        schema['~standard'].jsonSchema.input({
          target: 'draft-07',
        }),
      );
    } catch {
      // Fall through to the actionable configuration error below.
    }
  }
  throw new NoeticConfigError({
    code: 'MISSING_JSON_SCHEMA',
    message: `The ${what} cannot be converted to JSON Schema.`,
    hint: 'Use a schema implementing StandardJSONSchemaV1 or pass `inputJsonSchema` on tool() / `outputJsonSchema` on step.llm().',
  });
}

function sanitizeJsonSchema(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !key.startsWith('~'))
      .map(([key, nested]) => [
        key,
        sanitizeJsonSchemaValue(nested),
      ]),
  );
}

function sanitizeJsonSchemaValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeJsonSchemaValue);
  }
  if (typeof value === 'object' && value !== null) {
    return sanitizeJsonSchema(frameworkCast<Record<string, unknown>>(value));
  }
  return value;
}

//#endregion

//#region Execution

/** Whether `error` ends the turn of `ctx`, and is no result of a tool. */
const isPast = (error: unknown, ctx: Context): boolean =>
  ctx instanceof ContextImpl && ctx.endsTurn(error);

/**
 * @internal Which one of the equal calls of its step a call is. `known` is its number if an earlier
 * host began it.
 */
export type NumberCall = (
  call: Pick<Required<Action>, 'place' | 'call'>,
  known: number | undefined,
) => Required<Action>;

/** @internal */
export interface ExecuteToolCallParams {
  toolName: string;
  args: unknown;
  tools: ReadonlyArray<Tool>;
  context: Context;
  harness: AgentHarnessContract;
  layers?: ContextLayer[];
  /**
   * The call's id — the model's `function_call` id, or an ACP agent's own id
   * for a bridged call. Keys the tool-UI region and, through
   * `ToolExecutionContext.callId`, a connection tool's idempotency key.
   */
  callId?: string;
  /**
   * The id the call's durable records go under: its held record, a `durable` tool's
   * intent, its idempotency key. Defaults to `callId`. A caller whose `callId` does
   * not survive a resume (an ACP agent makes the call again under a new id) gives
   * one that does.
   */
  recordId?: string;
  /** What the call's held record goes under, when that is not the id it is recorded by. */
  holdId?: string;
  /**
   * Where in the run the call was made: a model step's path and round. Goes into the
   * idempotency key, so two calls a provider gave the same id do not share one.
   */
  keyScope?: string;
  /** The nested agent making the call, named on its held record (`HeldCall.scope`). */
  scope?: AgentScope;
  /**
   * Sees each event a generator tool yields, with what the tool's
   * presentation reports for it: the caller emits it as `tool_progress`.
   */
  onProgress?: (progress: ToolProgressReport) => void;
  /**
   * Awaited once every gate is past, just before the tool's body runs: a caller that
   * records where a call got to does it here. Not told of a `durable: true` tool,
   * whose intent record says the same.
   */
  onStart?: () => Promise<void>;
  /** Awaited when the body does not run after `onStart`: the turn was aborted meanwhile. */
  onRefused?: () => Promise<void>;
  /** @internal Numbers a call that no round has, among the equal calls of its step. */
  numbered?: NumberCall;
  /** @internal Model round index for cassette keying. */
  cassetteRound?: number;
  /** @internal Tool call ordinal within the round for cassette keying. */
  cassetteOrdinal?: number;
}

/** One event a running generator tool yielded, and what its presentation reports for it. */
export interface ToolProgressReport extends ToolCallProgress {
  event: unknown;
}

/** What the call's held record and its intent go under. */
function heldUnder(params: ExecuteToolCallParams): string | undefined {
  return params.holdId ?? params.recordId ?? params.callId;
}

function isAsyncGenerator(value: unknown): value is AsyncGenerator<unknown, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return Symbol.asyncIterator in value;
}

/**
 * @internal Execute a single tool call. Gates run in order: the
 * `beforeToolCall` layers, input validation, then — for a tool that declares
 * `needsApproval` — the harness approver. A refusal at any gate becomes an
 * error tool result; the tool never runs.
 */
export async function executeToolCall(params: ExecuteToolCallParams): Promise<ToolCallResult> {
  // Model sees sanitised tool names (see `sanitizeToolNameForWire`). Match
  // against both the original and sanitised name so internal identity (e.g.
  // `plan/updatePrd` used by steering whitelists, skill docs, and the
  // `plan()` layer's `beforeToolCall` hook) stays intact while the wire name is
  // provider-compliant.
  const matchedTool = findTool(params.tools, params.toolName);
  if (!matchedTool) {
    return {
      output: `Error: unknown tool '${params.toolName}'`,
      error: true,
    };
  }

  const holds = heldCallsOf(params.harness);
  const scope = heldScopeOf(params.context);
  const recordId = heldUnder(params);
  const found: PriorHold =
    recordId === undefined
      ? {}
      : await holds.prior(scope, recordId, () => mayWriteHolds(params.context));
  // A provider can give a call of another round the same id: what that was told is not for this one.
  const isOwn = found.record === undefined || sameRound(found.record, roundOf(params));
  const prior = isOwn ? found : {};
  const rawHash = heldArgsHash(matchedTool.name, params.args);
  if (!gotPastLayers(prior, rawHash)) {
    const refusal = await checkToolLayers(params, matchedTool);
    if (refusal) {
      return refusal;
    }
  }

  const validated = await validateSchema(matchedTool.input, params.args);
  if (!validated.success) {
    return {
      output: `Error: invalid arguments for tool '${params.toolName}': ${validated.zodError.message}`,
      error: true,
    };
  }
  const parsedArgs = validated.value;

  const argsHash = heldArgsHash(matchedTool.name, parsedArgs);
  const { rerun, onHold } = priorAttempt(prior.record, {
    argsHash,
    rawHash,
  });
  if (onHold) {
    return resumeOnRecord(params, {
      tool: matchedTool,
      parsedArgs,
      onHold,
    });
  }

  const asked = askedEarlier(prior, {
    recordId,
    argsHash,
    rawHash,
    toolName: matchedTool.name,
  });
  const approval = await approveCall(params, {
    tool: matchedTool,
    args: parsedArgs,
    recordId,
    rerun,
    asked,
  });
  if (approval.kind === 'stop') {
    return approval.result;
  }
  // A durable tool must not be repeated unasked. An intent record says it started;
  // finding one with no result means a host died while it ran, and only a person
  // can say whether its effect landed.
  let armed = matchedTool.durable === true ? recordId : undefined;
  let action: LeftAction | undefined;
  if (armed !== undefined) {
    const { settled, begun } = await armToolCall({
      params,
      tool: matchedTool,
      args: parsedArgs,
      recordId: armed,
      rerun,
    });
    if (settled) {
      return settled;
    }
    action = begun;
  } else {
    armed = await noteStart(params, asked, argsHash);
  }
  const executed = await runMatchedTool(params, {
    tool: matchedTool,
    args: parsedArgs,
    hold: asked.hold,
    onRefused: armed === undefined ? params.onRefused : intentUndo(params, armed, rerun),
  });
  if (action && !executed.error && !executed.held) {
    await keepDone(params.context, matchedTool, {
      ...executed,
      action,
    });
  }
  return {
    ...executed,
    approval: approval.outcome,
    settled: asked.settles && !rerun && executed.held === undefined,
    armed: armed !== undefined,
  };
}

/** Settle a held call by its record, or leave it held. A cassette records what it came to. */
async function resumeOnRecord(
  params: ExecuteToolCallParams,
  {
    tool,
    parsedArgs,
    onHold,
  }: {
    tool: Tool;
    parsedArgs: unknown;
    onHold: HeldRecord;
  },
): Promise<ToolCallResult> {
  const sideChannelSnapshot = cassetteSnapshotOf(params.context);
  const own =
    tool.durable === true ? await actionOf(params, onHold.callId, onHold.argsHash) : undefined;
  const resumed = await resumeHeldCall(params, tool, onHold);
  const ledger = params.context instanceof ContextImpl ? params.context.ledger : undefined;
  if (own && resumed.held) {
    ledger?.actions.ask(own.action);
  }
  if (own && resumed.settled && !resumed.error) {
    // The tool did its part, and a person gave what it came to.
    await keepDone(params.context, tool, {
      ...resumed,
      action: own.action,
    });
    ledger?.settle(own.action);
  }
  if (!resumed.held && sideChannelSnapshot) {
    await recordOrReplayResumedResultHold({
      ctx: params.context,
      harness: params.harness,
      tool,
      parsedArgs,
      cassetteRound: params.cassetteRound,
      cassetteOrdinal: params.cassetteOrdinal,
      sideChannelSnapshot,
      holdRequest: onHold.request,
      holdSource: settledBy(onHold),
      value: resumed.error ? resumed.output : resumed.result,
      isError: resumed.error,
      settled: resumed.settled && !resumed.ran,
    });
  }
  return resumed;
}

/**
 * Say that a call whose tool is not `durable` begins. One held for approval also leaves an intent:
 * the record of its approval alone would say that it never ran. Resolves the id of that intent.
 */
async function noteStart(
  params: ExecuteToolCallParams,
  { settles }: AskedEarlier,
  argsHash: string,
): Promise<string | undefined> {
  await params.onStart?.();
  const recordId = heldUnder(params);
  if (!settles || recordId === undefined || !mayWriteHolds(params.context)) {
    return undefined;
  }
  await heldCallsOf(params.harness).arm(
    heldScopeOf(params.context),
    {
      callId: recordId,
      tool: params.toolName,
      argsHash,
    },
    () => mayWriteHolds(params.context),
  );
  return recordId;
}

/**
 * A call that was held got past the tool layers before it was held. Another call under
 * the same id did not, nor is it known of a record that does not say what was sent.
 */
function gotPastLayers({ record }: PriorHold, rawHash: string): boolean {
  return record?.rawHash === rawHash;
}

/** What an earlier attempt at a call left for this one. */
interface PriorAttempt {
  /** A person answered an unknown outcome with "run it again". */
  rerun: boolean;
  /** The call's own held record, when it settles the call or leaves it waiting: the tool must not run. */
  onHold?: HeldRecord;
}

function priorAttempt(
  prior: HeldRecord | undefined,
  call: {
    argsHash: string;
    rawHash: string;
  },
): PriorAttempt {
  // A record for other arguments is for another call: this one starts over.
  if (!prior || !sameArgs(prior, call)) {
    return {
      rerun: false,
    };
  }
  const rerun = prior.reason === 'outcome' && prior.resolution?.action === SteeringAction.Allow;
  return {
    rerun,
    onHold: prior.reason !== 'approval' && !rerun ? prior : undefined,
  };
}

/** What an earlier attempt at a call was told when approval was asked for. */
interface AskedEarlier {
  /** For the pipeline to act on. Absent when the tool's body asked, and will read it. */
  earlier?: EarlierApproval;
  /** For the tool's body to go by, should it ask. */
  hold?: ToolCallHold;
  /** The call left a held record, which settling the call drops. */
  settles: boolean;
}

function askedEarlier(
  prior: PriorHold,
  call: {
    recordId: string | undefined;
    toolName: string;
    argsHash: string;
    rawHash: string;
  },
): AskedEarlier {
  if (call.recordId === undefined) {
    return {
      settles: false,
    };
  }
  const { record, denied } = prior;
  const earlier = earlierApproval(prior, call);
  const matched = record !== undefined && sameArgs(record, call);
  const inBody = (record ?? denied)?.askedInBody === true;
  // A denial the call was not given yet is given here: the body does not run at all.
  const denies = matched && isDenied(record);
  return {
    earlier: inBody && !denies ? undefined : earlier,
    hold: {
      recordId: call.recordId,
      matched: matched && record.reason === 'approval',
      earlier: inBody ? earlier : undefined,
    },
    settles: matched || (record !== undefined && earlier !== undefined),
  };
}

/** The context as it stands, for the turn's cassette; undefined when none is recording here. */
function cassetteSnapshotOf(ctx: Context): CassetteSideChannelSnapshot | undefined {
  const active = cassetteTurnOf(ctx) !== undefined && !cassetteCollectorOf(ctx);
  return active ? snapshotCassetteSideChannels(ctx) : undefined;
}

async function checkToolLayers(
  params: ExecuteToolCallParams,
  tool: Tool,
): Promise<ToolCallResult | undefined> {
  if (!params.layers?.length) {
    return;
  }
  // Layer rules see the tool's own name, not its wire name.
  const decision = await params.harness.beforeToolCall(
    params.layers,
    tool.name,
    params.args,
    underCall(params.context, params),
    params.callId,
  );
  if (decision.action !== SteeringAction.Allow) {
    return refusedResult(decision);
  }
}

/** Ask for approval before arming an effect, unless this rerun was already approved. */
async function approveCall(
  params: ExecuteToolCallParams,
  {
    tool,
    args,
    recordId,
    rerun,
    asked,
  }: {
    tool: Tool;
    args: unknown;
    recordId: string | undefined;
    rerun: boolean;
    asked: AskedEarlier;
  },
): Promise<
  | {
      kind: 'run';
      outcome?: ApprovalOutcome;
    }
  | {
      kind: 'stop';
      result: ToolCallResult;
    }
> {
  const { earlier } = asked;
  let approval: ToolApproval | undefined;
  try {
    // A call a person just said to run again was approved the first time it ran. One
    // held for approval keeps its answer, even if the tool stopped needing one since.
    if (!tool.needsApproval && earlier?.kind === 'refused') {
      approval = earlier.approval;
    }
    approval ??=
      (tool.needsApproval || earlier?.kind === 'ask') && !rerun
        ? await askApproval({
            harness: params.harness,
            toolName: tool.name,
            toolArgs: args,
            callId: params.callId,
            recordId,
            ctx: params.context,
            approverOn: underCall(params.context, params),
            matched: asked.hold?.matched,
          })
        : undefined;
  } catch (e) {
    if (!(e instanceof HoldSignal) || recordId === undefined) {
      throw e;
    }
    const result = await holdCall(params, {
      callId: recordId,
      tool: tool,
      args: args,
      reason: 'approval',
      due: e.due,
    });
    return {
      kind: 'stop',
      result,
    };
  }
  if (approval && approval.decision.action !== SteeringAction.Allow) {
    return {
      kind: 'stop',
      result: {
        ...refusedResult(approval.decision),
        approval: approval.outcome,
        settled: asked.settles,
      },
    };
  }
  return {
    kind: 'run',
    outcome: approval?.outcome,
  };
}

/** Read an answered call's result or report that it is still waiting. */
async function resumeHeldCall(
  params: ExecuteToolCallParams,
  tool: Tool,
  held: HeldRecord,
): Promise<ToolCallResult> {
  if (held.resolution?.hasOutput) {
    return {
      output: toolOutputText(held.resolution.output),
      result: held.resolution.output,
      settled: true,
    };
  }
  const refusal = held.resolution?.action;
  if (refusal !== undefined) {
    return {
      ...refusedResult({
        action: refusal,
        guidance: held.resolution?.guidance,
      }),
      settled: true,
    };
  }
  if (hasLapsed(held)) {
    return {
      output: `Error: nobody answered '${tool.name}' before the hold ran out`,
      error: true,
      settled: true,
    };
  }
  // Still held, asked again by this host: the hold names who asks as this
  // host sees it.
  const current =
    params.scope !== undefined && mayWriteHolds(params.context)
      ? await heldCallsOf(params.harness).rescope(
          heldScopeOf(params.context),
          held.callId,
          params.scope,
          () => mayWriteHolds(params.context),
        )
      : undefined;
  return {
    output: '',
    held: toHeldCall(current ?? held),
  };
}

/** What the call in `params` is on record as: by its round, if that has it, or by its number. */
async function actionOf(
  params: ExecuteToolCallParams,
  recordId: string,
  argsHash: string,
): Promise<{
  place: string;
  /** An earlier run began it, or noted what a person said that it came to and stopped there. */
  wasStarted: boolean;
  madeBy: Required<Action> | undefined;
  action: LeftAction & {
    call: string;
  };
}> {
  const { harness, context, cassetteRound, callId, numbered } = params;
  const started = await heldCallsOf(harness).startedAs(heldScopeOf(context), recordId, argsHash);
  const lane = context instanceof ContextImpl ? context : undefined;
  const place = lane?.currentPath() ?? '';
  const own = {
    place,
    call: argsHash,
  };
  const madeBy =
    lane?.ledger?.callOfModel(place, {
      round: cassetteRound,
      callId,
    }) ??
    // An earlier release did not number them: each was the first.
    numbered?.(own, started && (started.madeBy?.nth ?? 0));
  const action = {
    ...(madeBy ?? own),
    code: codeOf(params),
  };
  return {
    place,
    wasStarted: started !== undefined || lane?.ledger?.actions.isSettledAs(action) === true,
    madeBy,
    action,
  };
}

/** Record a durable call's intent before it can take effect. */
async function armToolCall({
  params,
  tool,
  args,
  recordId,
  rerun,
}: {
  params: ExecuteToolCallParams;
  tool: Tool;
  args: unknown;
  recordId: string;
  rerun: boolean;
}): Promise<{
  /** What the call came to without its tool, or that it waits. */
  settled?: ToolCallResult;
  begun?: LeftAction;
}> {
  const { harness, context } = params;
  const holds = heldCallsOf(harness);
  const scope = heldScopeOf(context);
  const argsHash = heldArgsHash(tool.name, args);
  const lane = context instanceof ContextImpl ? context : undefined;
  const ledger = lane?.ledger;
  const { place, wasStarted, madeBy, action } = await actionOf(params, recordId, argsHash);
  const calls = [
    action.call,
    ...modelCallHashes({
      tool: tool.name,
      wireName: params.toolName,
      written: params.args,
      args,
    }).filter((call) => call !== action.call),
  ];
  const left = wasStarted
    ? undefined
    : await ledger?.leftAction(
        {
          place: action.place,
          nth: madeBy?.nth,
          calls,
          byOrder: lane?.flowPath(),
          isOfModel: true,
        },
        () => assertRunning(context),
      );
  const done = left?.result ?? (wasStarted ? ledger?.doneOf(action) : undefined);
  if (done) {
    return {
      settled: DoneSchema.parse(done.output),
    };
  }
  const arm = async (): Promise<void> => {
    await holds.arm(
      scope,
      {
        callId: recordId,
        tool: tool.name,
        argsHash,
        place: place || undefined,
        madeBy,
        code: action.code,
      },
      () => mayWriteHolds(context),
      async () => {
        if (left) {
          await ledger?.claim(left, action, {
            isOwn: true,
          });
        }
      },
    );
  };
  const answer = left && !rerun ? await answerAbout(params, tool, left) : undefined;
  if (left && answer?.settled) {
    if (answer.isDone) {
      // First: a run that is cut off here has the answer on record, and does not ask again.
      const own = {
        ...action,
        code: left.code,
      };
      await keepDone(context, tool, {
        ...answer.settled,
        action: {
          ...own,
          about: left,
        },
      });
      await ledger?.begin({
        ...own,
        isAnswered: true,
      });
      await arm();
      await tidyUp(answer.drop);
    }
    return answer;
  }
  if (!rerun && !answer && (wasStarted || left)) {
    if (!left) {
      ledger?.actions.ask(action);
    }
    return {
      settled: await askOutcome(params, {
        callId: recordId,
        tool,
        args,
        left,
      }),
    };
  }
  if (rerun) {
    // If this attempt is cut off too, the question must be asked again.
    await closeHeld(
      {
        harness,
        ctx: context,
      },
      recordId,
    );
  }
  await verifyRecording(context);
  await ledger?.begin(action);
  await arm();
  if (answer) {
    await tidyUp(answer.drop);
  }
  // The run can have stopped meanwhile, before the intent was written.
  assertRecording(context);
  return {
    begun: action,
  };
}

/**
 * Holds a call until a person says what became of the one that an earlier run made.
 *
 * @throws NoeticError `turn_stuck` if nobody hears of the question (`canWaitForPerson`).
 */
async function askOutcome(
  params: ExecuteToolCallParams,
  {
    left,
    ...call
  }: {
    callId: string;
    tool: Tool;
    args: unknown;
    left: LeftFor | undefined;
  },
): Promise<ToolCallResult> {
  const { harness, context } = params;
  const question = left && questionOf(left);
  const held = await holdCall(params, {
    ...call,
    reason: 'outcome',
    due: {},
    about: question,
  });
  const isHeard = canWaitForPerson({
    harness,
    ctx: context,
  });
  if (isHeard) {
    return held;
  }
  const ledger = context instanceof ContextImpl ? context.ledger : undefined;
  if (question && ledger && !isOfSameCall(left)) {
    throw ledger.unheard(left, call.tool.name, howToSettle(context, question.callId));
  }
  warnWaitsUnheard(harness, call.tool.name, call.callId);
  return held;
}

const DoneSchema = z.object({
  output: z.string(),
  /** Absent when the tool gave nothing: JSON has no `undefined`. */
  result: z.unknown().default(undefined),
});

/** Keeps what `action`, a call of `tool`, came to, as the model is told it. */
async function keepDone(
  ctx: Context,
  { name }: Tool,
  {
    action,
    output,
    result,
  }: ToolCallResult & {
    action: LeftAction & {
      about?: Action;
    };
  },
): Promise<void> {
  if (ctx instanceof ContextImpl) {
    await ctx.ledger?.keepDone(
      {
        ...action,
        name,
        isOfModel: true,
      },
      {
        output,
        result,
      },
    );
  }
}

/** A person's word about `left`, which a model's call can be. None while nobody gave one. */
interface AnswerAbout {
  /** What the call comes to by that, unless it is to be made as another one. */
  settled?: ToolCallResult;
  /** Whether that is the result of the action. */
  isDone?: boolean;
  drop(): Promise<void>;
}

/**
 * The question goes with the action, as that about a step's tool does: the model's call has another
 * id each time that the model is asked anew.
 */
async function answerAbout(
  params: ExecuteToolCallParams,
  tool: Tool,
  left: LeftFor,
): Promise<AnswerAbout | undefined> {
  const { harness, context } = params;
  const { callId, argsHash } = questionOf(left);
  const { record } = await heldCallsOf(harness).prior(heldScopeOf(context), callId, () =>
    mayWriteHolds(context),
  );
  const drop = async (): Promise<void> => {
    await closeHeld(
      {
        harness,
        ctx: context,
      },
      callId,
    );
  };
  const ledger = context instanceof ContextImpl ? context.ledger : undefined;
  const denial = ledger?.denialOf(left);
  if (denial) {
    return {
      settled: refusedResult(denial),
      drop,
    };
  }
  if (!record?.resolution || record.argsHash !== argsHash) {
    return undefined;
  }
  const { action, guidance, hasOutput } = record.resolution;
  if (action === SteeringAction.Allow) {
    return {
      drop,
    };
  }
  if (!hasOutput) {
    await ledger?.deny(left, {
      action: action === SteeringAction.Guide ? 'guide' : 'deny',
      guidance,
    });
  }
  return {
    settled: await resumeHeldCall(params, tool, record),
    isDone: hasOutput === true,
    drop,
  };
}

/**
 * What takes the intent back when the tool is not run after all, so that nobody is asked what came of
 * it. Not for a call that is made again: what the first attempt did is still not known.
 */
function intentUndo(
  { harness, context, onRefused }: ExecuteToolCallParams,
  recordId: string,
  rerun: boolean,
): (() => Promise<void>) | undefined {
  return rerun
    ? undefined
    : async () => {
        await onRefused?.();
        await tidyUp(() =>
          heldCallsOf(harness).disarm(heldScopeOf(context), recordId, () => mayWriteHolds(context)),
        );
      };
}

/** The part of a held call's record that says which round of a model step made the call. */
function roundOf({ cassetteRound }: ExecuteToolCallParams): Pick<HeldRecord, 'round'> {
  return cassetteRound === undefined
    ? {}
    : {
        round: cassetteRound,
      };
}

/** Write the record of a call that is now held, and report it as held. */
async function holdCall(
  params: ExecuteToolCallParams,
  call: {
    callId: string;
    tool: Tool;
    args: unknown;
    reason: 'approval' | 'result' | 'outcome';
    /** The tool's body asked, not its `needsApproval`. */
    askedInBody?: true;
    due: HoldDue;
    request?: unknown;
    /** What the question goes with, if that is not the call itself. */
    about?: Partial<HeldRecord>;
  },
): Promise<ToolCallResult> {
  const place = {
    harness: params.harness,
    ctx: params.context,
  };
  const asked: HeldRecord = {
    callId: call.callId,
    nonce: call.due.questionId,
    name: call.tool.name,
    args: call.args,
    argsHash: heldArgsHash(call.tool.name, call.args),
    rawHash: heldArgsHash(call.tool.name, params.args),
    reason: call.reason,
    ...placeIn(params.context),
    ...(call.askedInBody
      ? {
          askedInBody: true,
        }
      : {}),
    ...(params.scope === undefined
      ? {}
      : {
          scope: params.scope,
        }),
    ...(call.due.dueAt === undefined
      ? {}
      : {
          dueAt: call.due.dueAt,
        }),
    ...(call.due.onDue === undefined
      ? {}
      : {
          onDue: call.due.onDue,
        }),
    ...(call.request === undefined
      ? {}
      : {
          request: call.request,
        }),
    ...roundOf(params),
    ...call.about,
  };
  const record = await askHeld(place, asked);
  return {
    output: '',
    held: toHeldCall(record),
  };
}

/** True for what `hold()` returns: a tool leaving its result open. */
export function isToolHold(value: unknown): value is ToolHold {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    value.kind === 'noetic/tool-hold'
  );
}

function refusedResult(decision: SteeringDecision): ToolCallResult {
  if (decision.action === SteeringAction.Guide) {
    return {
      output: `Tool call redirected: ${decision.guidance}`,
      error: true,
    };
  }
  return {
    output: `Tool call denied: ${decision.guidance ?? 'steering rule violation'}`,
    error: true,
  };
}

/** One run of a tool's body, and what it left behind besides its output. */
interface ToolRun {
  readonly params: ExecuteToolCallParams;
  readonly tool: Tool;
  readonly args: unknown;
  /** Where the call's held record goes: the id that survives a resume. */
  readonly holdId: string | undefined;
  readonly hold: ToolCallHold | undefined;
  heldResult?: ToolCallResult;
  error?: unknown;
  cannotBeHeld?: boolean;
}

/** What the cassette boundary is told a tool's body did. */
interface ToolBodyOutcome {
  output: unknown;
  isError?: boolean;
  held?: boolean;
  cannotBeHeld?: boolean;
}

async function runMatchedTool(
  params: ExecuteToolCallParams,
  {
    tool,
    args,
    hold,
    onRefused,
  }: {
    tool: Tool;
    args: unknown;
    hold: ToolCallHold | undefined;
    onRefused: (() => Promise<void>) | undefined;
  },
): Promise<ToolCallResult> {
  const holdId = heldUnder(params);
  const run: ToolRun = {
    params,
    tool,
    args,
    holdId,
    hold,
  };
  showToolUi(run, {
    phase: 'call',
  });

  const { cassettePath, stepId } = resolveToolCassettePath({
    ctx: params.context,
    toolName: tool.name,
    cassetteRound: params.cassetteRound,
    cassetteOrdinal: params.cassetteOrdinal,
  });

  const outcome = await runToolWithCassette({
    ctx: params.context,
    harness: params.harness,
    tool,
    parsedArgs: args,
    cassettePath,
    stepId,
    onRefused,
    reRaiseResultHold:
      holdId !== undefined
        ? async (request, opts) => {
            run.heldResult = await holdCall(params, {
              callId: holdId,
              tool,
              args,
              reason: 'result',
              due: opts?.overdue
                ? {
                    dueAt: 0,
                  }
                : {},
              request,
            });
          }
        : undefined,
    runLive: (viewCtx, facadeHarness) =>
      runToolBody(
        run,
        buildToolExecutionContext(underCall(viewCtx, params), facadeHarness, {
          callId: params.callId,
          recordId: params.recordId ?? params.callId,
          keyScope: params.keyScope,
          tool,
          hold,
        }),
      ),
  });

  if (outcome.held && run.heldResult) {
    return run.heldResult;
  }
  if (outcome.isError) {
    return failedResult(run, outcome);
  }
  showToolUi(run, {
    phase: 'result',
    output: outcome.output,
  });
  return {
    output: toolOutputText(outcome.output),
    result: outcome.output,
    ran: true,
  };
}

/** What the steps that the tool of a call runs are placed under. */
const idOf = ({ recordId, callId }: ExecuteToolCallParams): string | undefined =>
  recordId ?? callId;

/** Where the code of the tool runs (`underCall`). */
function codeOf(params: ExecuteToolCallParams): string | undefined {
  const { context, cassetteRound } = params;
  const id = idOf(params);
  return context instanceof ContextImpl && id !== undefined
    ? context.currentPath() + callPlace(cassetteRound) + context.callSegment(id)
    : undefined;
}

/**
 * The context a tool runs its steps on: their records go under the call's own, so that a resumed
 * run finds them whichever calls came before (spec 23a § Steps that a tool runs).
 */
function underCall(ctx: Context, params: ExecuteToolCallParams): Context {
  const id = idOf(params);
  if (!(ctx instanceof ContextImpl) || id === undefined) {
    return ctx;
  }
  return ctx.enterCall(ctx.callSegment(id), params.cassetteRound);
}

/** What a tool's code gave: a result, or what it threw. */
type ToolCodeEnd =
  | {
      result: unknown;
    }
  | {
      error: unknown;
    };

/**
 * Whether the run of `ctx` stopped, to go on later, before the tool was done. A turn that was cut
 * may have other work in flight: a tool that finished, with none of its own work stopped, is done.
 */
function isCutShort(ctx: Context, toolCtx: ToolExecutionContext, end: ToolCodeEnd): boolean {
  const reason = ctx.abortReason;
  if (!mayRunAgain(reason)) {
    return false;
  }
  return (
    (reason !== TURN_CUT_ABORT && reason !== TURN_ENDED_ABORT) ||
    'error' in end ||
    (toolCtx.ctx instanceof ContextImpl && toolCtx.ctx.isCallCut)
  );
}

/**
 * @internal
 * Run a tool's own code for a call made on `ctx`. Whatever the code made of a run that stops to go
 * on later is no result: the call stays open, and the code runs again from its start (spec 23a
 * § Steps that a tool runs).
 *
 * @throws NoeticError `cancelled` when the run is to go on later, or what ends the turn itself.
 */
export async function runToolCode(
  ctx: Context,
  toolCtx: ToolExecutionContext,
  code: () => unknown,
): Promise<ToolCodeEnd> {
  let end: ToolCodeEnd;
  if (ctx instanceof ContextImpl) {
    // Its model may have been asked by code that something ended since.
    ctx.assertNotEnded();
  }
  try {
    end = {
      result: await code(),
    };
  } catch (error) {
    if (isPast(error, ctx)) {
      throw error;
    }
    end = {
      error,
    };
  } finally {
    if (toolCtx.ctx instanceof ContextImpl) {
      toolCtx.ctx.leaveCall();
    }
  }
  const caught = toolCtx.ctx instanceof ContextImpl ? toolCtx.ctx.callEnding : undefined;
  if (caught) {
    throw caught;
  }
  if (isCutShort(ctx, toolCtx, end)) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: ctx.abortReason ?? 'context aborted',
    });
  }
  return end;
}

/** Run the tool's body. A thrown error is an outcome; a hold leaves its record on `run`. */
async function runToolBody(run: ToolRun, toolCtx: ToolExecutionContext): Promise<ToolBodyOutcome> {
  const end = await runToolCode(run.params.context, toolCtx, () => resultOfBody(run, toolCtx));
  if ('error' in end) {
    return outcomeOfError(run, end.error);
  }
  return outcomeOfResult(run, end.result).catch((error: unknown) => outcomeOfError(run, error));
}

/** What the body returns, or its last value when it is a generator, whose events are reported. */
async function resultOfBody(run: ToolRun, toolCtx: ToolExecutionContext): Promise<unknown> {
  const executionResult = run.tool.execute(run.args, toolCtx);
  if (!isAsyncGenerator(executionResult)) {
    return executionResult;
  }
  const events: unknown[] = [];
  for (;;) {
    const next = await executionResult.next();
    if (next.done) {
      return next.value;
    }
    events.push(next.value);
    reportProgress(run, events);
  }
}

async function outcomeOfResult(run: ToolRun, result: unknown): Promise<ToolBodyOutcome> {
  const { params, tool, args, holdId } = run;
  if (!isToolHold(result)) {
    return {
      output: result,
    };
  }
  if (holdId === undefined) {
    run.cannotBeHeld = true;
    return {
      output: `Error: '${tool.name}' cannot be held: the call has no id`,
      isError: true,
      cannotBeHeld: true,
    };
  }
  run.heldResult = await holdCall(params, {
    callId: holdId,
    tool,
    args,
    reason: 'result',
    due: {
      dueAt: result.dueAt,
      onDue: result.onDue,
    },
    request: result.request,
  });
  return {
    output: undefined,
    held: true,
  };
}

async function outcomeOfError(run: ToolRun, error: unknown): Promise<ToolBodyOutcome> {
  const { params, tool, args, holdId } = run;
  if (isPast(error, params.context)) {
    throw error;
  }
  if (error instanceof HoldSignal && holdId !== undefined) {
    run.heldResult = await holdCall(params, {
      callId: holdId,
      tool,
      args,
      reason: 'approval',
      askedInBody: true,
      due: error.due,
    });
    return {
      output: undefined,
      held: true,
    };
  }
  run.error = error;
  return {
    output: `Error: ${error instanceof Error ? error.message : String(error)}`,
    isError: true,
  };
}

/** Report the newest of the events a generator tool has yielded. */
function reportProgress(run: ToolRun, events: unknown[]): void {
  run.params.onProgress?.({
    event: events.at(-1),
    ...presentToolProgress(run.tool, events),
  });
  showToolUi(run, {
    phase: 'progress',
    events,
  });
}

/** Render one phase of the tool's UI. A call with no id has no region to render in. */
function showToolUi(
  { params, tool, args }: ToolRun,
  at: Pick<EmitToolUiParams, 'phase' | 'events' | 'output' | 'error'>,
): void {
  if (params.callId === undefined) {
    return;
  }
  emitToolUi({
    ctx: params.context,
    tool,
    callId: params.callId,
    args,
    ...at,
  });
}

/** The result of a run whose outcome is an error, live or replayed. */
function failedResult(
  run: ToolRun,
  outcome: Pick<CassetteToolOutcome, 'output' | 'cannotBeHeld' | 'settled'>,
): ToolCallResult {
  const errText = typeof outcome.output === 'string' ? outcome.output : String(outcome.output);
  if (run.cannotBeHeld || outcome.cannotBeHeld) {
    return {
      output: errText,
      error: true,
    };
  }
  if (outcome.settled) {
    return {
      output: errText,
      error: true,
      settled: true,
    };
  }
  showToolUi(run, {
    phase: 'error',
    error: run.error ?? new Error(errText.replace(/^Error:\s*/, '')),
  });
  return {
    output: errText,
    error: true,
    ran: true,
  };
}

/**
 * The string a tool result reaches the model as. A tool with no result
 * (`undefined`, e.g. `output: z.void()`) reaches it as an empty string — a
 * result every provider and every MCP client accepts — rather than no output.
 */
export function toolOutputText(result: unknown): string {
  if (typeof result === 'string') {
    return result;
  }
  return JSON.stringify(result) ?? '';
}

//#endregion

//#region Result items

/**
 * Build and validate a `function_call_output` item for a tool result.
 *
 * `roundItemSchemas` must be the OWNER-SCOPED registry for the called tool
 * (harness base extended with only that tool's `itemSchemas`), so one tool's
 * `toolResults` schemas never reject a sibling tool's result items. Tools
 * without `itemSchemas` fall back to the base structural parse.
 */
export function createToolResultItem({
  id,
  output,
  callId,
  roundItemSchemas,
  tool,
  callItem,
  args,
  result,
  error,
}: {
  /** The item's id, when it is one made before: a replayed call keeps its id. */
  id?: string;
  output: string;
  callId: string;
  roundItemSchemas: ItemSchemaRegistry;
  tool?: Tool;
  callItem?: Item;
  args?: unknown;
  result?: unknown;
  error?: boolean;
}): Item {
  const baseItem = {
    id: id ?? crypto.randomUUID(),
    status: 'completed',
    type: 'function_call_output',
    callId,
    output,
  } as const;
  const decorated =
    tool?.decorateResultItem && callItem?.type === 'function_call'
      ? tool.decorateResultItem({
          baseItem,
          callItem,
          args,
          result,
          output,
          error,
        })
      : baseItem;
  return roundItemSchemas.parseWithCategory(decorated, 'toolResults');
}

//#endregion
