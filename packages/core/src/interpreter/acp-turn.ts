import type {
  AcpContentBlock,
  AcpSession,
  AcpTurnResult,
  AcpTurnSteer,
  Context,
  ContextData,
  ContextLayer,
  LLMResponse,
  RoundUsage,
  StepAcpAgent,
  StepMeta,
} from '@noetic-tools/types';
import {
  extractAssistantText,
  frameworkCast,
  isAcpCapabilityError,
  isAcpConnectError,
  isNoeticError,
  letsGoOfAgent,
  NoeticConfigError,
  NoeticErrorImpl,
} from '@noetic-tools/types';
import { ContextImpl } from '../runtime/context-impl';
import { holdSteers } from '../runtime/steer-inbox';
import { isRpcError, RpcFailure } from '../util/error-message';
import { isHarnessClosing } from '../util/harness-internals';
import { modelOf } from './acp-activity';
import type { AcpEventBridge } from './acp-events';
import { AcpSteers } from './acp-steers';
import type { AcpToolRunner } from './acp-tools';
import { mergeBridgedItems } from './acp-tools';
import { trackUsage } from './message-helpers';
import { parseStructuredOutput } from './structured-output';
import { runStopIn, turnEndingIn } from './turn-ending';
import { abortSignalOf, isFunctionCall, isMutableContext } from './typeguards';

//#region Turn input and result

/**
 * Build the turn's prompt content. Plain text comes first (seeded with the
 * conversation so far on a fresh session), then any explicit content blocks.
 */
export function buildContent(opts: {
  text: string;
  blocks?: ReadonlyArray<AcpContentBlock>;
}): AcpContentBlock[] {
  const content: AcpContentBlock[] = [];
  if (opts.text.length > 0) {
    content.push({
      type: 'text',
      text: opts.text,
    });
  }
  if (opts.blocks) {
    content.push(...opts.blocks);
  }
  return content;
}

/**
 * The turn's tokens as a model round reports them, from the adapter (its
 * `usageOf`). The protocol makes what a `session/prompt` answer reports the
 * session's running total, so without the adapter nothing is charged.
 */
function turnUsage(result: AcpTurnResult): RoundUsage | undefined {
  return result.usage;
}

/** The turn as a model call's response, for usage accounting and `afterModelCall` layers. */
export function toLlmResponse(result: AcpTurnResult): LLMResponse {
  return {
    items: result.items,
    usage: turnUsage(result) ?? {
      inputTokens: 0,
      outputTokens: 0,
    },
    cost: result.cost,
  };
}

/**
 * The model the session runs with: its `model` config option's current value —
 * found as the session finds it to set it, by category, else by id — else the
 * model the step selected.
 */
export function currentModel(
  session: AcpSession,
  selected: string | undefined,
): string | undefined {
  return modelOf(session.configOptions) ?? selected;
}

/** Record a turn's items and charge its spend: every attempt, as every model call is. */
export function applyTurnResult(ctx: Context<ContextData>, result: AcpTurnResult): void {
  for (const item of result.items) {
    ctx.itemLog.append(item);
  }
  trackUsage(ctx, toLlmResponse(result));
}

/** Publish the accepted turn's metadata, as a `callModel` step does once its outcome is settled. */
export function publishStepMeta(
  ctx: Context<ContextData>,
  result: AcpTurnResult,
  model: string | undefined,
): void {
  const toolCalls = result.items.filter(isFunctionCall);
  const stopReason = result.stopReason;
  const meta: StepMeta = {
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    usage: turnUsage(result),
    cost: result.cost,
    responseItems: result.items,
    // Only a turn that returned is accepted: a refusal or a cancellation fails the step.
    ...(stopReason === 'end_turn' ||
    stopReason === 'max_tokens' ||
    stopReason === 'max_turn_requests'
      ? {
          stopReason,
        }
      : {}),
    ...(model === undefined
      ? {}
      : {
          model,
        }),
  };
  if (isMutableContext(ctx)) {
    ctx.lastStepMeta = meta;
  }
}

/** Whether the turn was stopped because another host has it. */
function hasLostLease(ctx: Context<ContextData>): boolean {
  return ctx.abortReason?.startsWith('lease_lost: ') === true;
}

/** What a turn that was cut short failed with: the lost lease, when that is why, else `cancelled`. */
function cancellation(ctx: Context<ContextData>, fallback: string): NoeticErrorImpl {
  if (ctx instanceof ContextImpl && hasLostLease(ctx)) {
    try {
      ctx.ledger?.assertHeld();
    } catch (error) {
      if (error instanceof NoeticErrorImpl) {
        return error;
      }
      throw error;
    }
  }
  return new NoeticErrorImpl({
    kind: 'cancelled',
    reason: ctx.abortReason ?? fallback,
  });
}

/**
 * Turn a stop reason into the step's outcome. A refusal and a cancellation are
 * genuine failures with dedicated error kinds; a token or turn cap is a normal
 * return whose reason is recorded on `lastStepMeta` for the caller to inspect.
 */
export function assertTurnSucceeded(
  stepId: string,
  result: AcpTurnResult,
  ctx: Context<ContextData>,
): void {
  if (result.stopReason === 'cancelled') {
    throw cancellation(ctx, 'the ACP agent reported a cancelled turn');
  }
  if (result.stopReason === 'refusal') {
    throw new NoeticErrorImpl({
      kind: 'model_refused',
      stepId,
      refusal: result.text.length > 0 ? result.text : 'the ACP agent refused to continue',
    });
  }
}

/**
 * Whatever went wrong, as a Noetic error (spec 27 § Failures are Noetic errors):
 * a host never sees a protocol error. A missing capability is the workflow's
 * configuration; everything else the agent did, or failed to do, is the step
 * failing, with the agent's own message.
 */
export function stepFailure(
  step: {
    id: string;
  },
  cause: unknown,
  baseCtx: Context<ContextData>,
): NoeticErrorImpl | NoeticConfigError {
  if (cause instanceof NoeticErrorImpl || cause instanceof NoeticConfigError) {
    return cause;
  }
  if (isAcpCapabilityError(cause)) {
    return new NoeticConfigError({
      code: 'AGENT_CAPABILITY_MISSING',
      message: `step.acpAgent(${JSON.stringify(step.id)}): ${cause.message}`,
      hint: `The agent does not support '${cause.capability}'. Leave that setting off this step, or use an agent that supports it.`,
    });
  }
  if (baseCtx.aborted) {
    return cancellation(baseCtx, 'context aborted');
  }
  return new NoeticErrorImpl({
    kind: 'step_failed',
    stepId: step.id,
    // A JSON-RPC rejection keeps its detail (`data`) in the message, so a
    // failure reads "Internal error: Authentication required (-32603)", never
    // "[object Object]" or a bare "Internal error".
    cause: cause instanceof Error && !isRpcError(cause) ? cause : new RpcFailure(cause),
    retriesExhausted: false,
  });
}

function isUnsent(cause: unknown): boolean {
  return isAcpConnectError(cause) && cause.unsent;
}

/** Whether the step failed with its prompt never sent, so another session can take it. */
export function neverSent(failure: unknown): boolean {
  return (
    isNoeticError(failure) &&
    failure.noeticError.kind === 'step_failed' &&
    isUnsent(failure.noeticError.cause)
  );
}

/** Whether a prompt never sent may go to another session: not once the harness is closing. */
export function mayMove(failure: unknown, ctx: Context<ContextData>): boolean {
  return neverSent(failure) && runStopIn(failure, ctx) === undefined;
}

export interface TurnError {
  error?: unknown;
  cancel?: () => Promise<void>;
}

//#endregion

//#region Turn execution

/** Why a shared session's prompt ends with its turn, whatever ended the turn. */
const SHARED_TURN_STOPPED = 'the turn on the shared session ended';

/**
 * Hold the turn's steers while `run` does an ACP step: from before the agent can
 * call a tool until its last call is over, so a model or an agent one of them runs
 * takes none. `takesSteers` is false when a call further out has them.
 */
export async function holdingSteers<T>(
  ctx: Context<ContextData>,
  run: (takesSteers: boolean) => Promise<T>,
): Promise<T> {
  const hold = holdSteers(ctx, true);
  try {
    return await run(hold?.mayTake === true);
  } finally {
    hold?.release();
  }
}

/** Announce the turn, able to name the step's tools and to stop the agent's subagents. */
function beginTurn(
  bridge: AcpEventBridge,
  session: AcpSession,
  tools: AcpToolRunner | undefined,
): void {
  if (tools) {
    bridge.nameToolCalls(
      (title: string) => tools.wireNameOf(title),
      (wireName, input) => tools.identityOf(wireName, input),
    );
  }
  bridge.begin();
  bridge.announceSettings(session);
  const cancelChild = session.cancelChild?.bind(session);
  if (cancelChild) {
    bridge.offerChildStops(cancelChild);
  }
}

/**
 * What stops the turn's prompt. An agent let go of works on for the next host, but
 * none can take over a shared session (`session.reuse`): there the prompt is
 * cancelled, as by any other abort.
 */
function promptSignal<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  ctx: Context<ContextData>,
): AbortSignal | undefined {
  const signal = abortSignalOf(ctx);
  if (!signal || step.session?.reuse === undefined) {
    return signal;
  }
  const own = new AbortController();
  const stop = (): void => own.abort(SHARED_TURN_STOPPED);
  if (signal.aborted) {
    stop();
  }
  signal.addEventListener('abort', stop, {
    once: true,
  });
  return own.signal;
}

/**
 * One agent turn: prompt, wait for every bridged call the turn started, and
 * fold the bridge's records into the turn's items.
 */
export async function runTurn<TContext, I, O>(params: {
  step: StepAcpAgent<TContext, I, O>;
  baseCtx: Context<ContextData>;
  session: AcpSession;
  beforePrompt(): Promise<void>;
  beforeCollect(): Promise<void> | undefined;
  collectId?: string;
  promptId?: string;
  recovery?: 'reattach' | 'unavailable';
  /** Whether an earlier host started the agent. */
  isReattached: boolean;
  collectRequired: boolean;
  layers: ContextLayer[] | undefined;
  /** Whether the messages sent into the turn are this step's to take. */
  takesSteers: boolean;
  bridge: AcpEventBridge;
  tools: AcpToolRunner | undefined;
  turnError: TurnError;
  content: AcpContentBlock[];
  onPrompt?: (content: AcpContentBlock[]) => void;
  /**
   * Collect the turn an earlier host left running on a reattached session
   * before prompting; prompt only when no turn was running.
   */
  collect?: boolean;
}): Promise<AcpTurnResult> {
  const { step, baseCtx, session, bridge, tools, turnError } = params;
  beginTurn(bridge, session, tools);
  const steers = params.takesSteers
    ? AcpSteers.open({
        ctx: baseCtx,
        layers: params.layers,
        session,
        bridge,
      })
    : undefined;
  const onStart = (steer: AcpTurnSteer) => steers?.start(steer);
  let result: AcpTurnResult;
  let sent = false;
  try {
    // Per-turn signal, so a session reused across turns is cancelled by the
    // context running the CURRENT turn rather than the one that opened it.
    const signal = promptSignal(step, baseCtx);
    if (params.collect) {
      await params.beforeCollect();
    }
    sent = params.collect === true;
    const collected =
      params.collect && session.resumeTurn
        ? await session.resumeTurn({
            signal,
            promptId: params.collectId,
            onStart,
          })
        : undefined;
    if (collected) {
      if (params.collectId !== undefined && collected.promptId !== params.collectId) {
        throw new NoeticErrorImpl({
          kind: 'acp_outcome_unknown',
          stepId: step.id,
          sessionId: session.sessionId,
        });
      }
      result = collected;
    } else {
      if (params.collectRequired && params.collect) {
        throw new NoeticErrorImpl({
          kind: 'acp_outcome_unknown',
          stepId: step.id,
          sessionId: session.sessionId,
        });
      }
      sent = false;
      await params.beforePrompt();
      if (!signal?.aborted) {
        params.onPrompt?.(params.content);
      }
      sent = true;
      result = await session.prompt({
        content: params.content,
        promptId: params.promptId,
        signal,
        onStart,
      });
    }
    await steers?.finish();
  } catch (e) {
    steers?.stop();
    bridge.withdrawChildStops();
    const cause = turnError.error ?? e;
    const failure = (sent ? sendFailure : setupFailure)({
      step,
      ctx: baseCtx,
      session,
      cause,
      recovery: params.recovery,
      isReattached: params.isReattached,
    });
    await endCalls(tools, baseCtx, {
      failure,
      cause,
    });
    tools?.takeFinished();
    bridge.abort(failure);
    throw failure;
  }
  // The agent answered: its turn is over, whatever its bridged calls still do.
  bridge.withdrawChildStops();
  const isSettled = await settle(tools, baseCtx, params.recovery !== 'reattach');
  if (turnError.error !== undefined || !isSettled) {
    tools?.takeFinished();
    const failure = promptFailure({
      step,
      ctx: baseCtx,
      session,
      cause: turnError.error ?? cancellation(baseCtx, 'the turn was let go of'),
    });
    bridge.abort(failure);
    throw failure;
  }
  if (tools) {
    const merged = mergeBridgedItems(result.items, tools.takeFinished());
    result = {
      ...result,
      items: merged.items,
    };
  }
  bridge.finalize(result);
  return result;
}

interface TurnFailure {
  step: {
    id: string;
  };
  ctx: Context<ContextData>;
  session: AcpSession;
  cause: unknown;
  recovery?: 'reattach' | 'unavailable';
  isReattached?: boolean;
}

/** A failure before the prompt was handed to the session. */
function setupFailure({ step, cause, ctx }: TurnFailure): NoeticErrorImpl | NoeticConfigError {
  return stepFailure(step, cause, ctx);
}

/**
 * A failure once it was. A prompt the session never sent can go to another one,
 * unless a later attempt can reattach to the agent and prompt it there. None can once
 * the harness that started the agent is closing.
 */
function sendFailure(failure: TurnFailure): NoeticErrorImpl | NoeticConfigError {
  const canReattach =
    failure.recovery === 'reattach' &&
    (failure.isReattached || !isHarnessClosing(failure.ctx.harness));
  return isUnsent(failure.cause) && !canReattach ? setupFailure(failure) : promptFailure(failure);
}

/** A failure after dispatch leaves the agent's effects in doubt. */
function promptFailure({
  step,
  ctx,
  session,
  cause,
  recovery,
}: TurnFailure): NoeticErrorImpl | NoeticConfigError {
  const failure = stepFailure(step, cause, ctx);
  const ending = turnEndingIn(failure);
  if (ending) {
    return ending;
  }
  if (!isNoeticError(failure) || failure.noeticError.kind === 'cancelled' || ctx.aborted) {
    return failure;
  }
  if (recovery === 'reattach' && isAcpConnectError(cause) && !cause.gone) {
    return new NoeticErrorImpl({
      kind: 'acp_link_lost',
      stepId: step.id,
      cause,
    });
  }
  return new NoeticErrorImpl({
    kind: 'acp_outcome_unknown',
    stepId: step.id,
    sessionId: session.sessionId,
    cause: failure.noeticError.kind === 'step_failed' ? failure.noeticError.cause : failure,
  });
}

/** End the bridged calls of a turn that failed with `failure`, because of `cause`. */
async function endCalls(
  tools: AcpToolRunner | undefined,
  ctx: Context<ContextData>,
  {
    failure,
    cause,
  }: {
    failure: unknown;
    cause: unknown;
  },
): Promise<void> {
  if (isNoeticError(failure) && failure.noeticError.kind === 'acp_link_lost') {
    tools?.letGo();
    return;
  }
  if (isAcpConnectError(cause)) {
    tools?.cancelCalls();
  }
  await settle(tools, ctx, false);
}

/**
 * Let every bridged call the turn started finish, then stop taking calls. A turn that leaves
 * its agent to another host waits for none: they are the next host's to answer. With
 * `isRecordable`, the agent answered and no other host can collect that, so a cut turn waits:
 * its result can still be recorded here.
 * Returns whether all of them finished.
 */
async function settle(
  tools: AcpToolRunner | undefined,
  ctx: Context<ContextData>,
  isRecordable: boolean,
): Promise<boolean> {
  if (!tools || tools.isIdle) {
    tools?.unbind();
    return true;
  }
  const letGo = Promise.withResolvers<false>();
  const onAbort = (): void => {
    if (hasLostLease(ctx) || (!isRecordable && letsGoOfAgent(ctx.abortReason))) {
      letGo.resolve(false);
    }
  };
  const signal = abortSignalOf(ctx);
  signal?.addEventListener('abort', onAbort, {
    once: true,
  });
  if (ctx.aborted) {
    onAbort();
  }
  const isIdle = await Promise.race([
    letGo.promise,
    tools.idle().then(() => true),
  ]);
  signal?.removeEventListener('abort', onAbort);
  tools.unbind();
  return isIdle;
}

export async function stepOutput<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  result: AcpTurnResult,
): Promise<O> {
  const lastText = result.text.trim().length > 0 ? result.text : extractAssistantText(result.items);
  if (step.output) {
    return await parseStructuredOutput<O>({
      schema: step.output,
      rawText: lastText,
      stepId: step.id,
    });
  }
  return frameworkCast<O>(lastText);
}

//#endregion
