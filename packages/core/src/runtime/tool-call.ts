/**
 * The tool-call pipeline shared by every caller that runs a Noetic tool on a
 * model's behalf: the `callModel` tool loop, and ACP agents calling bridged
 * tools over MCP. Keeping one copy is what makes the two behave the same.
 */

import type { ContextLayer } from '@noetic-tools/context';
import type {
  AgentHarnessContract,
  AgentScope,
  Context,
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
  isNoeticError,
  isStandardJsonSchema,
  isZodSchema,
  NoeticConfigError,
  presentToolProgress,
  SteeringAction,
  validateSchema,
} from '@noetic-tools/types';
import { z } from 'zod';
import { findTool } from '../util/tool-name';
import { ContextImpl } from './context-impl';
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
import type { HeldRecord, HoldDue, PriorHold } from './held-calls';
import {
  HoldSignal,
  heldArgsHash,
  heldCallsOf,
  heldScopeOf,
  isDenied,
  isOverdue,
  mayWriteHolds,
  placeIn,
  sameArgs,
  settledBy,
  toHeldCall,
} from './held-calls';
import { askApproval, earlierApproval } from './tool-approval';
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

/**
 * Whether what a tool threw is no result of the tool: it ends the turn, or holds the open
 * graph's path. A step that the tool ran and this turn's storage refused is one: told of it, the
 * model would have the tool do again what it did. Another harness's storage is the tool's matter.
 */
function isPastTool(error: unknown, ctx: Context): boolean {
  if (!isNoeticError(error)) {
    return false;
  }
  const { noeticError } = error;
  if (noeticError.kind === 'replay_diverged') {
    return true;
  }
  if (noeticError.kind !== 'ledger_write_failed') {
    return false;
  }
  const ledger = ctx instanceof ContextImpl ? ctx.ledger : undefined;
  return (
    noeticError.executionId === heldScopeOf(ctx) || noeticError.executionId === ledger?.executionId
  );
}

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
  /** @internal Model round index for cassette keying. */
  cassetteRound?: number;
  /** @internal Tool call ordinal within the round for cassette keying. */
  cassetteOrdinal?: number;
}

/** One event a running generator tool yielded, and what its presentation reports for it. */
export interface ToolProgressReport extends ToolCallProgress {
  event: unknown;
}

/** The id a call's durable records go under. */
function recordIdOf(params: ExecuteToolCallParams): string | undefined {
  return params.recordId ?? params.callId;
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
  const recordId = recordIdOf(params);
  const prior = recordId === undefined ? {} : await holds.prior(scope, recordId);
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
    const sideChannelSnapshot = cassetteSnapshotOf(params.context);
    const resumed = await resumeHeldCall(params, matchedTool, onHold);
    if (!resumed.held && sideChannelSnapshot) {
      await recordOrReplayResumedResultHold({
        ctx: params.context,
        harness: params.harness,
        tool: matchedTool,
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

  const asked = askedEarlier(prior, {
    recordId,
    argsHash,
    rawHash,
    toolName: matchedTool.name,
    now: holds.now(),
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
  const armed = matchedTool.durable === true && recordId !== undefined;
  if (armed) {
    const waiting = await armToolCall({
      params,
      tool: matchedTool,
      args: parsedArgs,
      recordId,
      rerun,
    });
    if (waiting) {
      return waiting;
    }
  } else {
    await params.onStart?.();
  }
  const executed = await runMatchedTool(params, {
    tool: matchedTool,
    args: parsedArgs,
    hold: asked.hold,
  });
  return {
    ...executed,
    approval: approval.outcome,
    settled: asked.settles && !rerun && executed.held === undefined,
    armed,
  };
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
    now: number;
  },
): AskedEarlier {
  if (call.recordId === undefined) {
    return {
      settles: false,
    };
  }
  const { record, denied } = prior;
  const earlier = earlierApproval(prior, call, call.now);
  const matched = record !== undefined && sameArgs(record, call);
  const inBody = (record ?? denied)?.askedInBody === true;
  // A denial the call was not given yet is given here: the body does not run at all.
  const denies = matched && isDenied(record, call.now);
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
    params.context,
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
  if (isOverdue(held, heldCallsOf(params.harness).now())) {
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
        )
      : undefined;
  return {
    output: '',
    held: toHeldCall(current ?? held),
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
}): Promise<ToolCallResult | undefined> {
  const holds = heldCallsOf(params.harness);
  const scope = heldScopeOf(params.context);
  const argsHash = heldArgsHash(tool.name, args);
  if (!rerun && (await holds.wasStarted(scope, recordId, argsHash))) {
    return holdCall(params, {
      callId: recordId,
      tool,
      args,
      reason: 'outcome',
      due: {},
    });
  }
  if (mayWriteHolds(params.context)) {
    if (rerun) {
      // If this attempt is cut off too, the question must be asked again.
      await holds.close(scope, recordId);
    }
    await holds.arm(scope, recordId, argsHash);
  }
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
  },
): Promise<ToolCallResult> {
  // A harness that was replaced writes nothing; the call still reads as held, and
  // this turn is about to stop.
  const holds = heldCallsOf(params.harness);
  const open = mayWriteHolds(params.context)
    ? (record: HeldRecord) => holds.open(heldScopeOf(params.context), record)
    : async (record: HeldRecord) => record;
  const record = await open({
    callId: call.callId,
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
  });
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
  }: {
    tool: Tool;
    args: unknown;
    hold: ToolCallHold | undefined;
  },
): Promise<ToolCallResult> {
  const holdId = recordIdOf(params);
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
        buildToolExecutionContext(viewCtx, facadeHarness, {
          callId: params.callId,
          recordId: holdId,
          keyScope: params.keyScope,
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

/** Run the tool's own code. A thrown error is an outcome; a hold leaves its record on `run`. */
async function runToolBody(run: ToolRun, toolCtx: ToolExecutionContext): Promise<ToolBodyOutcome> {
  const { params, tool, args, holdId } = run;
  try {
    const executionResult = tool.execute(args, toolCtx);
    let result: unknown;
    if (isAsyncGenerator(executionResult)) {
      const events: unknown[] = [];
      for (;;) {
        const next = await executionResult.next();
        if (next.done) {
          result = next.value;
          break;
        }
        events.push(next.value);
        reportProgress(run, events);
      }
    } else {
      result = await executionResult;
    }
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
  } catch (e) {
    if (isPastTool(e, params.context)) {
      throw e;
    }
    if (e instanceof HoldSignal && holdId !== undefined) {
      run.heldResult = await holdCall(params, {
        callId: holdId,
        tool,
        args,
        reason: 'approval',
        askedInBody: true,
        due: e.due,
      });
      return {
        output: undefined,
        held: true,
      };
    }
    run.error = e;
    return {
      output: `Error: ${e instanceof Error ? e.message : String(e)}`,
      isError: true,
    };
  }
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
function toolOutputText(result: unknown): string {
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
