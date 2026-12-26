/**
 * The `invokeTool` step handler: validate the arguments, pass the steering and
 * approval gates, run the tool (streaming generator progress), and trace it.
 */

import type { Span, SteeringDecision } from '@noetic-tools/types';
import {
  frameworkCast,
  identifyToolCall,
  isNoeticError,
  NoeticErrorImpl,
  presentToolCall,
  presentToolContent,
  presentToolProgress,
  toolIdentityData,
  validateSchema,
} from '@noetic-tools/types';
import { orderedCallId, stepPathOf } from '../connections/durability';
import { ToolAttr } from '../observability/genai-attributes';
import {
  assertRecording,
  assertRunning,
  ContextImpl,
  verifyRecording,
} from '../runtime/context-impl';
import { cassettePathOf } from '../runtime/durable/cassette-helpers';
import { runToolWithCassette } from '../runtime/durable/cassette-tool';
import type { Denial, LeftFor, StepLedger } from '../runtime/durable/step-ledger';
import {
  AGAIN,
  isOfSameCall,
  isStorageFailure,
  nameOf,
  questionOf,
  tidyUp,
} from '../runtime/durable/step-ledger';
import type { HeldAnswer, HeldRecord, HoldHost } from '../runtime/held-calls';
import {
  heldArgsHash,
  heldCallsOf,
  heldScopeOf,
  mayWriteHolds,
  questionIdOf,
  shownArgs,
} from '../runtime/held-calls';
import {
  awaitApproval,
  canWaitForPerson,
  earlierStepApproval,
  howToSettle,
  waitForAnswer,
  warnWaitsUnheard,
} from '../runtime/tool-approval';
import { isToolHold, runToolCode, toolOutputText } from '../runtime/tool-call';
import { emitToolUi } from '../runtime/tool-ui';
import { buildToolExecutionContext, emitFrameworkEvent, getBroadcaster } from './action-deps';
import type {
  AgentHarnessContract,
  Context,
  ContextData,
  ContextLayer,
  StepInvokeTool,
  Tool,
} from './action-types';
import { SteeringAction } from './action-types';
import { openChildSpan, traceChild } from './child-span';
import { runRootOf } from './connection-steps';

//#region tool

function isAsyncGenerator(value: unknown): value is AsyncGenerator<unknown, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return Symbol.asyncIterator in value;
}

async function consumeToolGenerator(params: {
  generator: AsyncGenerator<unknown, unknown>;
  stepId: string;
  tool: Tool;
  ctx: Context<ContextData>;
  args: unknown;
}): Promise<unknown> {
  const broadcaster = getBroadcaster(params.ctx);
  const agentName = params.ctx.harness.config.name;
  const events: unknown[] = [];

  while (true) {
    const next = await params.generator.next();
    if (next.done) {
      return next.value;
    }

    events.push(next.value);
    emitFrameworkEvent({
      broadcaster,
      agentName,
      eventType: 'tool_progress',
      data: {
        stepId: params.stepId,
        name: params.tool.name,
        callId: params.stepId,
        ...toolIdentityData(identifyToolCall(params.tool, params.args)),
        toolName: params.tool.name,
        event: next.value,
        ...presentToolProgress(params.tool, events),
      },
    });
    // A direct `invokeTool` has no model call id — the step id keys its region.
    emitToolUi({
      ctx: params.ctx,
      tool: params.tool,
      callId: params.stepId,
      phase: 'progress',
      args: params.args,
      events,
    });
  }
}

/**
 * Runs an `invokeTool` step inside a `tool.call` span under `ctx.span`. The span
 * covers validation, the steering gate, and execution, so a denied or failing
 * call is traced with its error.
 */
export async function executeInvokeTool<TContext, I, O>(
  step: StepInvokeTool<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  harness: AgentHarnessContract,
  layers?: ContextLayer[],
): Promise<O> {
  const baseCtx = frameworkCast<Context<ContextData>>(ctx);
  const span = openChildSpan(baseCtx, 'tool.call', step.id);
  span.setAttribute(ToolAttr.NAME, step.tool.name);
  span.setAttribute(ToolAttr.NEEDS_APPROVAL, step.tool.needsApproval ?? false);
  return traceChild(baseCtx, span, () =>
    runInvokeTool(step, input, baseCtx, harness, layers, span),
  );
}

/** The call's args: what the step's function gives, its fixed args laid over the input, or the input. */
async function argsOf<TContext, I, O>(
  step: StepInvokeTool<TContext, I, O>,
  input: I,
  ctx: Context<ContextData>,
): Promise<unknown> {
  if (typeof step.args === 'function') {
    return step.args(input, ctx);
  }
  if (step.args) {
    return Object.assign({}, input, step.args);
  }
  return input;
}

/**
 * What tells the call that the step makes from others of its tool (`callHash`), before it runs. None
 * if its arguments cannot be had yet: a function gives them, which can start steps of its own, or the
 * step fails for them.
 */
export async function callHashOf<TContext, I, O>(
  step: StepInvokeTool<TContext, I, O>,
  input: I,
): Promise<string | undefined> {
  if (typeof step.args === 'function') {
    return undefined;
  }
  try {
    const args = step.args ? Object.assign({}, input, step.args) : input;
    const parsed = await validateSchema(step.tool.input, args);
    return parsed.success ? heldArgsHash(step.tool.name, parsed.value) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Gates run in order — input validation, the `beforeToolCall` layers, then the
 * harness approver for a tool that declares `needsApproval` — and a refusal at
 * any gate throws `steering_denied` before the tool runs.
 */
async function runInvokeTool<TContext, I, O>(
  step: StepInvokeTool<TContext, I, O>,
  input: I,
  baseCtx: Context<ContextData>,
  harness: AgentHarnessContract,
  layers: ContextLayer[] | undefined,
  span: Span,
): Promise<O> {
  const args = await argsOf(step, input, baseCtx);

  const parseResult = await validateSchema(step.tool.input, args);
  if (!parseResult.success) {
    throw new NoeticErrorImpl({
      kind: 'step_failed',
      stepId: step.id,
      cause: new Error(`Tool input validation failed: ${parseResult.zodError.message}`),
      retriesExhausted: false,
    });
  }
  const parsedArgs = parseResult.value;

  // The started event precedes the gate so a parked call (e.g. one awaiting an
  // external permission decision) is visible as pending rather than invisible
  // until approved — the same ordering the model-driven path guarantees.
  const broadcaster = getBroadcaster(baseCtx);
  const agentName = baseCtx.harness.config.name;
  const identity = identifyToolCall(step.tool, parsedArgs);
  emitFrameworkEvent({
    broadcaster,
    agentName,
    eventType: 'tool_call_started',
    data: {
      name: step.tool.name,
      callId: step.id,
      ...toolIdentityData(identity),
      ...presentToolCall(step.tool, parsedArgs),
    },
  });
  // A call that returned carries what it produced as structure, as the
  // `callModel` loop's calls do (spec 02 § Presentation).
  const emitCompleted = (error: boolean, output?: string, result?: unknown): void => {
    const content = error ? undefined : presentToolContent(step.tool, result, parsedArgs);
    emitFrameworkEvent({
      broadcaster,
      agentName,
      eventType: 'tool_call_completed',
      data: {
        name: step.tool.name,
        callId: step.id,
        ...toolIdentityData(identity),
        error,
        output,
        ...(content
          ? {
              content,
            }
          : {}),
      },
    });
  };

  const refuse = (decision: SteeringDecision): never => {
    emitCompleted(true, `Tool call denied: ${decision.guidance ?? 'steering rule violation'}`);
    throw new NoeticErrorImpl({
      kind: 'steering_denied',
      guidance: decision.guidance,
    });
  };

  const refuseUnlessAllowed = (decision: SteeringDecision): void => {
    if (decision.action !== SteeringAction.Allow) {
      refuse(decision);
    }
  };

  if (layers && layers.length > 0) {
    refuseUnlessAllowed(
      await harness.beforeToolCall(layers, step.tool.name, parsedArgs, baseCtx, step.id),
    );
  }

  // Held calls of this step, and its idempotency key, go under its dispatch path:
  // a step id repeats across loop iterations and parallel branches, a path does
  // not. A run with no ledger has no path, so the call is told apart by its order
  // among this step's calls in the run.
  const holdId =
    (baseCtx instanceof ContextImpl ? baseCtx.currentDispatch()?.path : undefined) ??
    orderedCallId(runRootOf(baseCtx), baseCtx, step.id);

  const held = {
    callId: holdId,
    name: step.tool.name,
    args: parsedArgs,
    argsHash: heldArgsHash(step.tool.name, parsedArgs),
  };
  // What it does is on record at its path, also if the step itself is not.
  const place = stepPathOf(baseCtx) ?? holdId;
  const action = {
    place,
    call: held.argsHash,
  };
  const finished = {
    ...action,
    name: held.name,
    shown: shownArgs(parsedArgs),
  };
  const ledger = ledgerFor(step.tool, baseCtx);
  // Though the record of the step is gone, or was never written.
  const own = ledger?.ownResultOf(action);
  if (own) {
    emitCompleted(false, JSON.stringify(own.output), own.output);
    return frameworkCast<O>(own.output);
  }
  const holds = heldCallsOf(harness);
  const holdScope = heldScopeOf(baseCtx);
  // A question of an earlier run is asked on where it is, though the step was given something else.
  const askedAs = await questionIdOf(baseCtx, held);

  // The body already ran, and left its result for a person to give: the turn
  // parked on it, or was cut off, and this is the step coming back. Running the
  // body again would ask the question a second time.
  const prior = await holds.prior(holdScope, askedAs, () => mayWriteHolds(baseCtx));
  const giveHeld = async (record: HeldRecord, left?: LeftFor): Promise<O> => {
    const result = await heldResult(
      {
        harness,
        ctx: baseCtx,
        stepId: step.id,
      },
      record,
    );
    await keepGiven(ledger, finished, {
      left,
      result,
    });
    emitToolUi({
      ctx: baseCtx,
      tool: step.tool,
      callId: step.id,
      phase: 'result',
      args: parsedArgs,
      output: result,
    });
    emitCompleted(false, toolOutputText(result), result);
    return frameworkCast<O>(result);
  };
  if (isResultOf(prior.record, held)) {
    return giveHeld(prior.record);
  }

  // A durable call a host died inside had its approval before it started. What a
  // person is asked now is how it ended, not whether it may run.
  const begun = await begunOf(baseCtx, step.tool, {
    ...held,
    place,
  });
  const wasCutOff = begun.isBegun;
  const done = begun.left?.result;
  if (done) {
    emitCompleted(false, JSON.stringify(done.output), done.output);
    return frameworkCast<O>(done.output);
  }
  // So too if that step was somewhere else then.
  const heldBefore = await heldAt(baseCtx, begun.left);
  if (heldBefore) {
    return giveHeld(heldBefore, begun.left);
  }

  // A step held for approval keeps its answer, even if its tool stopped needing one.
  const earlier = earlierStepApproval(prior, {
    ctx: baseCtx,
    holdId: askedAs,
    toolName: held.name,
    argsHash: held.argsHash,
    needsApproval: step.tool.needsApproval === true,
  });
  if (earlier?.kind === 'refused') {
    refuse(earlier.approval.decision);
  }
  if ((step.tool.needsApproval || earlier) && !wasCutOff) {
    const approval = await awaitApproval({
      harness,
      toolName: step.tool.name,
      toolArgs: parsedArgs,
      // The approver sees the step's id; the hold goes under an id unique to this call.
      callId: step.id,
      recordId: askedAs,
      ctx: baseCtx,
    });
    span.setAttribute(ToolAttr.APPROVAL, approval.outcome);
    refuseUnlessAllowed(approval.decision);
  }

  const effect = await armEffect({
    tool: step.tool,
    baseCtx,
    harness,
    held,
    place,
    begun,
    refuse,
  });
  if (effect.kind === 'answered') {
    emitCompleted(false, JSON.stringify(effect.output), effect.output);
    return frameworkCast<O>(effect.output);
  }
  // The tool reported back with an error: its outcome is known, and it may be tried
  // again. A result is another matter. It is on record only once the step's own
  // ledger entry is written, after this returns, so the intent stays until the
  // run's records are cleared: a host that dies in between resumes to a held
  // call, not to the tool running a second time unasked.
  const { disarm, isAgain } = effect;

  const output = await runApprovedTool({
    step,
    baseCtx,
    harness,
    held,
    askedAs,
    parsedArgs,
    disarm,
    isAgain,
    emitCompleted,
  });
  await ledger?.keepDone(finished, output);
  return output;
}

/** Where the code of `left` ran, if that is on record. */
const codeOf = (left: LeftFor | undefined, ledger: StepLedger | undefined): string | undefined =>
  left && ledger?.actions.codeAt(left);

/** Keeps the `result` that a person gave for the step that does `own`, whose body ran as `left` if it is that. */
async function keepGiven(
  ledger: StepLedger | undefined,
  own: Pick<LeftFor, 'place' | 'call' | 'name' | 'shown'>,
  {
    left,
    result,
  }: {
    left: LeftFor | undefined;
    result: unknown;
  },
): Promise<void> {
  await ledger?.keepDone(left ?? own, result);
  if (left) {
    await ledger?.goOnFrom(left, own, result);
    return;
  }
  ledger?.settle({
    ...own,
    code: own.place,
  });
}

/** Whether the body of the call in `held` ran, and `record` is the question what it came to. */
function isResultOf(
  record: HeldRecord | undefined,
  { argsHash }: Pick<HeldRecord, 'argsHash'>,
): record is HeldRecord {
  return record?.reason === 'result' && record.argsHash === argsHash;
}

/**
 * The question what `left` came to, of the step that did it: if that is the very call, and no step has
 * it yet.
 */
async function heldAt(
  ctx: Context<ContextData>,
  left: LeftFor | undefined,
): Promise<HeldRecord | undefined> {
  if (left?.match !== 'same' || left.hasEnded || left.isToCome) {
    return undefined;
  }
  const { record } = await heldCallsOf(ctx.harness).prior(heldScopeOf(ctx), left.place, () =>
    mayWriteHolds(ctx),
  );
  return left.call !== undefined &&
    isResultOf(record, {
      argsHash: left.call,
    })
    ? record
    : undefined;
}

/** Where it is kept that `tool` was called and what it came to, if it must not run twice. */
function ledgerFor(tool: Tool, ctx: Context<ContextData>): StepLedger | undefined {
  return tool.durable === true && ctx instanceof ContextImpl ? ctx.ledger : undefined;
}

/** Whether a call had begun in an earlier run, or may have. */
interface Begun {
  readonly isBegun: boolean;
  /** The action on record that it may be, if it has no record of its own. */
  readonly left?: LeftFor;
}

/**
 * Whether an earlier run asked to make `left` once more, after the step that made it had failed, and
 * this run is to make it for the first time: that step was given other input, and is not known again.
 */
async function isLostTry(ctx: Context<ContextData>, left: LeftFor): Promise<boolean> {
  if (
    left.result ||
    left.hasEnded ||
    !(ctx instanceof ContextImpl) ||
    ctx.ledger?.actions.isPassed(left)
  ) {
    return false;
  }
  const { record } = await heldCallsOf(ctx.harness).prior(
    heldScopeOf(ctx),
    nameOf(left, AGAIN),
    () => false,
  );
  return record !== undefined;
}

/**
 * What is on record of the call in an earlier run.
 *
 * @throws NoeticError `turn_stuck` when that can be the call, but does not come back as it was made.
 */
async function begunOf(
  ctx: Context<ContextData>,
  tool: Tool,
  {
    callId,
    place,
    argsHash,
    name,
  }: Pick<HeldRecord, 'callId' | 'argsHash' | 'name'> & {
    place: string;
  },
): Promise<Begun> {
  if (tool.durable !== true) {
    return {
      isBegun: false,
    };
  }
  const ledger = ctx instanceof ContextImpl ? ctx.ledger : undefined;
  const own = {
    place,
    call: argsHash,
  };
  ledger?.actions.stand(own);
  if (await heldCallsOf(ctx.harness).wasStarted(heldScopeOf(ctx), callId, argsHash)) {
    ledger?.actions.ask({
      ...own,
      code: place,
    });
    return {
      isBegun: true,
    };
  }
  const left = await ledger?.leftAction(
    {
      place,
      calls: [
        argsHash,
      ],
      byOrder: ctx instanceof ContextImpl ? ctx.flowPath() : undefined,
      name,
    },
    () => assertRunning(ctx),
  );
  // Only a turn on record can be settled by a decision: any other run asks.
  if (left && ledger?.isOfTurn && (left.match === 'other' || (await isLostTry(ctx, left)))) {
    ledger.refuseOther(left, {
      op: name,
      isSame: left.match !== 'other',
    });
  }
  return {
    isBegun: left !== undefined,
    left,
  };
}

/**
 * What a person says became of the call that `question` is about, which is `left` if the ledger has it.
 *
 * @throws NoeticError `turn_stuck` if nobody hears of the question (`canWaitForPerson`).
 */
async function answerAbout(
  at: {
    harness: AgentHarnessContract;
    ctx: Context<ContextData>;
  },
  question: HeldRecord,
  left: LeftFor | undefined,
): Promise<HeldAnswer> {
  const ledger = at.ctx instanceof ContextImpl ? at.ctx.ledger : undefined;
  if (canWaitForPerson(at)) {
    return waitForAnswer(at, question);
  }
  if (!left || !ledger || isOfSameCall(left)) {
    warnWaitsUnheard(at.harness, question.name, question.callId);
    return waitForAnswer(at, question);
  }
  return waitForAnswer(at, question, {
    unanswered: () => ledger.unheard(left, question.name, howToSettle(at.ctx, question.callId)),
  });
}

/** Settle a prior intent or record this attempt before the tool can take effect. */
async function armEffect({
  tool,
  baseCtx,
  harness,
  held,
  place,
  begun: { isBegun: isAgain, left },
  refuse,
}: {
  tool: Tool;
  baseCtx: Context<ContextData>;
  harness: AgentHarnessContract;
  held: {
    callId: string;
    name: string;
    args: unknown;
    argsHash: string;
  };
  /** Where the step is, if its calls are held under another id too. */
  place: string;
  /** Where an earlier attempt had started, or may have: nobody knows what it did. */
  begun: Begun;
  refuse: (decision: SteeringDecision) => never;
}): Promise<
  | {
      kind: 'answered';
      output: unknown;
    }
  | {
      kind: 'run';
      disarm: () => Promise<void>;
      /** An earlier attempt had started, and nobody knows what it did. */
      isAgain: boolean;
    }
> {
  const holds = heldCallsOf(harness);
  const holdScope = heldScopeOf(baseCtx);
  // A durable tool is not repeated unasked (spec 23a § Tool calls in a round). An
  // intent with no result means a host died while it ran: a person says what happened.
  const durable = tool.durable === true;
  if (durable && baseCtx instanceof ContextImpl) {
    baseCtx.ledger?.noteEffect(baseCtx.currentDispatch()?.path, {
      call: held.argsHash,
    });
  }
  const ledger = durable && baseCtx instanceof ContextImpl ? baseCtx.ledger : undefined;
  const action = {
    place,
    call: held.argsHash,
  };
  /** With where the code ran if a person told what it came to: what that did is told with it. */
  const arm = async (code?: string): Promise<void> => {
    if (durable) {
      const shown = shownArgs(held.args);
      await verifyRecording(baseCtx);
      await ledger?.begin({
        ...action,
        isKept: true,
        name: held.name,
        shown,
        code,
        isAnswered: code !== undefined,
      });
      await holds.arm(
        holdScope,
        {
          ...held,
          tool: held.name,
          place: place === held.callId ? undefined : place,
          shown,
          beside: ledger?.besideOf(place),
        },
        () => mayWriteHolds(baseCtx),
        async () => {
          if (left) {
            await ledger?.claim(left, action, {
              isOwn: code !== undefined || left.match === 'same',
            });
          }
        },
      );
      // The run can have stopped meanwhile, before the intent was written.
      assertRecording(baseCtx);
    }
  };
  const asksAbout = left ?? action;
  const denied = isAgain ? ledger?.denialOf(asksAbout) : undefined;
  if (denied) {
    refuse(denied);
  }
  if (isAgain) {
    const answer = await answerAbout(
      {
        harness,
        ctx: baseCtx,
      },
      {
        ...held,
        callId: ledger?.actions.hasEndedAt(place) ? nameOf(action, AGAIN) : held.callId,
        ...(left && questionOf(left)),
        reason: 'outcome',
      },
      left,
    );
    if (answer.resolution?.hasOutput) {
      const code = codeOf(left, ledger) ?? place;
      // First: a run that is cut off here has the answer on record, and does not ask again.
      await ledger?.keepDone(
        {
          ...action,
          code,
          about: left,
        },
        answer.resolution.output,
      );
      await arm(code);
      return {
        kind: 'answered',
        output: answer.resolution.output,
      };
    }
    const said = answer.resolution?.action ?? SteeringAction.Deny;
    if (said !== SteeringAction.Allow) {
      const { guidance } = answer.resolution ?? {};
      const denial: Denial = {
        action: said === SteeringAction.Guide ? 'guide' : 'deny',
        guidance,
      };
      if (answer.resolution && mayWriteHolds(baseCtx)) {
        await ledger?.deny(asksAbout, denial);
      }
      refuse(denial);
    }
  }
  await arm();

  return {
    kind: 'run',
    isAgain,
    disarm: async () => {
      if (durable) {
        await tidyUp(async () => ledger?.giveUp(action));
        await tidyUp(() => holds.disarm(holdScope, held.callId, () => mayWriteHolds(baseCtx)));
      }
    },
  };
}

/**
 * Whether `error` says nothing of what the tool did. A run cut short was not the tool reporting back. Nor
 * is storage that failed once it had begun: it can have left a result to a person who cannot be asked.
 */
function isOutcomeUnknown(error: unknown, hasBegun: boolean): boolean {
  const kind = isNoeticError(error) ? error.noeticError.kind : undefined;
  return kind === 'cancelled' || (hasBegun && isStorageFailure(error));
}

/** Run the approved call and keep its intent until the step records its result. */
async function runApprovedTool<TContext, I, O>({
  step,
  baseCtx,
  harness,
  held,
  askedAs,
  parsedArgs,
  disarm,
  isAgain,
  emitCompleted,
}: {
  step: StepInvokeTool<TContext, I, O>;
  baseCtx: Context<ContextData>;
  harness: AgentHarnessContract;
  held: {
    callId: string;
    name: string;
    args: unknown;
    argsHash: string;
  };
  /** What questions about it go under. */
  askedAs: string;
  parsedArgs: I;
  disarm: () => Promise<void>;
  isAgain: boolean;
  emitCompleted: (error: boolean, output?: string, result?: unknown) => void;
}): Promise<O> {
  emitToolUi({
    ctx: baseCtx,
    tool: step.tool,
    callId: step.id,
    phase: 'call',
    args: parsedArgs,
  });
  let hasBegun = false;
  try {
    const stepPath = cassettePathOf(baseCtx);
    const cassettePath = stepPath ? `${stepPath}/tool:${step.tool.name}` : `tool:${step.tool.name}`;
    const outcome = await runToolWithCassette<unknown>({
      ctx: baseCtx,
      harness,
      tool: step.tool,
      parsedArgs,
      cassettePath,
      stepId: step.id,
      onRefused: isAgain ? undefined : disarm,
      awaitResultHoldReplay: (request) =>
        heldResult(
          {
            harness,
            ctx: baseCtx,
            stepId: step.id,
          },
          {
            ...held,
            callId: askedAs,
            reason: 'result',
            ...(request === undefined
              ? {}
              : {
                  request,
                }),
          },
        ),
      runLive: async (viewCtx, facadeHarness) => {
        // The step's place in the run is its key: a resumed step sends the same one.
        const lane = viewCtx instanceof ContextImpl ? viewCtx.enterCall() : viewCtx;
        const toolCtx = buildToolExecutionContext(lane, facadeHarness, {
          recordId: held.callId,
          tool: step.tool,
        });
        const end = await runToolCode(baseCtx, toolCtx, () => {
          hasBegun = true;
          const execResult = step.tool.execute(parsedArgs, toolCtx);
          return isAsyncGenerator(execResult)
            ? consumeToolGenerator({
                generator: execResult,
                stepId: step.id,
                tool: step.tool,
                ctx: baseCtx,
                args: parsedArgs,
              })
            : execResult;
        });
        if ('error' in end) {
          throw end.error;
        }
        const ran = end.result;
        // The tool did its part and left the result for a person to give.
        if (isToolHold(ran)) {
          const result = await heldResult(
            {
              harness,
              ctx: baseCtx,
              stepId: step.id,
            },
            {
              ...held,
              callId: askedAs,
              reason: 'result',
              ...(ran.dueAt === undefined
                ? {}
                : {
                    dueAt: ran.dueAt,
                  }),
              ...(ran.onDue === undefined
                ? {}
                : {
                    onDue: ran.onDue,
                  }),
              ...(ran.request === undefined
                ? {}
                : {
                    request: ran.request,
                  }),
            },
          );
          return {
            output: result,
            resultHold: {
              source: 'decision',
              request: ran.request,
              resolution: result,
            },
          };
        }
        return {
          output: ran,
        };
      },
    });
    const result = outcome.output;

    emitToolUi({
      ctx: baseCtx,
      tool: step.tool,
      callId: step.id,
      phase: 'result',
      args: parsedArgs,
      output: result,
    });
    emitCompleted(false, toolOutputText(result), result);
    return frameworkCast<O>(result);
  } catch (e) {
    emitToolUi({
      ctx: baseCtx,
      tool: step.tool,
      callId: step.id,
      phase: 'error',
      args: parsedArgs,
      error: e,
    });
    emitCompleted(true, e instanceof Error ? e.message : String(e));
    if (!isOutcomeUnknown(e, hasBegun)) {
      await disarm();
    }
    if (e instanceof NoeticErrorImpl) {
      throw e;
    }
    throw new NoeticErrorImpl({
      kind: 'step_failed',
      stepId: step.id,
      cause: e instanceof Error ? e : new Error(String(e)),
      retriesExhausted: false,
    });
  }
}

//#endregion

//#region Held results

/**
 * Wait for the answer to a result a tool left open with `hold()`.
 *
 * @throws NoeticError `step_failed` when the hold's deadline passes with no answer,
 *   `cancelled` when the context is aborted while it waits.
 */
async function heldResult(
  at: {
    harness: HoldHost;
    ctx: Context;
    stepId: string;
  },
  record: HeldRecord,
): Promise<unknown> {
  const answer = await waitForAnswer(at, record);
  if (answer.resolution?.hasOutput) {
    return answer.resolution.output;
  }
  throw new NoeticErrorImpl({
    kind: 'step_failed',
    stepId: at.stepId,
    cause: new Error(`nobody answered '${record.name}' before the hold ran out`),
    retriesExhausted: true,
  });
}

//#endregion
