/**
 * ACP step handler: drives an external coding agent over the Agent Client
 * Protocol for one prompt turn and folds its output back into the Noetic
 * execution context — the ACP analogue of `executeCallModel`.
 *
 * Core reaches the agent only through the `@noetic-tools/types` contract, so no
 * protocol library or agent SDK enters its dependency graph.
 */

import type {
  AcpAgent,
  AcpReattachHandle,
  Context,
  ContextData,
  Item,
  StepAcpAgent,
} from '@noetic-tools/types';
import {
  frameworkCast,
  isAcpConnectError,
  isNoeticError,
  letsGoOfAgent,
  NoeticErrorImpl,
} from '@noetic-tools/types';
import { acpAdapterNames } from './acp-adapters';
import {
  acpCassetteEntry,
  acpCassetteTurnOf,
  noteEnclosedAcpSession,
  recordAcpStep,
  replayAcpStep,
} from './acp-cassette';
import { renderLayerContext } from './acp-layers';
import type { PromptAttempt, PromptProgress } from './acp-prompt';
import { promptAgent } from './acp-prompt';
import type { QuestionAsker } from './acp-questions';
import { questionAsker } from './acp-questions';
import type { ResolvedAcpRequest } from './acp-request';
import {
  promptTextOf,
  resolveAcpRequest,
  resolveAgent,
  resolveServedTools,
  resolveSessionSettings,
} from './acp-request';
import type { AcpSessionRecord } from './acp-resume';
import { acpRecovery, wasCut } from './acp-resume';
import type { SessionResolution } from './acp-session';
import {
  applySessionSelection,
  assertMayPrompt,
  assertReuseIsKeptAlive,
  detachSession,
  discardIfFresh,
  finalizeSession,
  leaveSession,
  openingSignal,
  openSession,
  takePlace,
} from './acp-session';
import {
  bindTranscript,
  checkTranscript,
  prepareTranscript,
  selectTranscript,
} from './acp-transcript';
import { holdingSteers, mayMove, neverSent, stepFailure } from './acp-turn';
import { AcpTurnHost } from './acp-turn-host';
import { resolveLazy } from './action-tools';
import { appendUserInput } from './context-assembly';
import type { StepKindScope } from './step-scope';

/** How a failure to open the step's session fails the step. */
function openFailure({
  step,
  cause,
  ctx,
  reattaching,
}: {
  step: {
    id: string;
  };
  cause: unknown;
  ctx: Context<ContextData>;
  reattaching: boolean;
}): Error {
  if (reattaching && isAcpConnectError(cause) && !ctx.aborted) {
    return new NoeticErrorImpl({
      kind: 'acp_link_lost',
      stepId: step.id,
      cause,
    });
  }
  return stepFailure(step, cause, ctx);
}

/**
 * Let go of the step's session once its result is recorded, or is not. An agent the
 * next attempt can still reach is left running for it.
 */
async function releaseSession(
  {
    ctx,
    ledger,
    sessions,
    resolution,
    bridgePath,
    recoverable,
  }: Pick<Awaited<ReturnType<typeof acpRecovery>>, 'ledger' | 'sessions' | 'bridgePath'> & {
    ctx: Context<ContextData>;
    resolution: SessionResolution;
    /** Whether a later host finds the agent on record and can reattach to it. */
    recoverable: boolean;
  },
  stored: boolean,
): Promise<void> {
  // A path that lost a race may end after its turn, which has handed its lease back by then.
  const isLost = await ledger?.isLeaseLost();
  // Nobody attaches to the agent of a step whose result is stored: a next host replays it.
  if (!stored && sessions && recoverable && (isLost || !ctx.aborted || wasCut(ctx))) {
    await detachSession(resolution, ctx);
    return;
  }
  // No host can take the agent over, and one let go of is not stopped by its
  // signal: stop what this step started, however long it asked to keep it.
  if (!stored && letsGoOfAgent(ctx.abortReason)) {
    await discardIfFresh(resolution, ctx);
    return;
  }
  await finalizeSession(resolution, ctx);
  if (stored && !isLost) {
    if (bridgePath?.startsWith('acp-tools:')) {
      await ledger?.dropWithin(bridgePath);
    }
    await sessions?.clear();
  }
}

/** Whether the keeper can still ask the next attachment the questions this attempt was asked. */
function mayAskAgain(error: unknown, ctx: Context<ContextData>): boolean {
  if (wasCut(ctx)) {
    return true;
  }
  return (
    isNoeticError(error) &&
    [
      'acp_link_lost',
      'lease_lost',
    ].includes(error.noeticError.kind)
  );
}

export async function executeAcpAgent<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  input: I,
  scope: StepKindScope<TContext>,
): Promise<O> {
  const { stepCtx: ctx } = scope;
  const baseCtx = frameworkCast<Context<ContextData>>(ctx);
  assertReuseIsKeptAlive(step);
  const agent = await resolveAgent(step, ctx);
  const turn = acpCassetteTurnOf(baseCtx);
  const resolved = turn ? await resolveAcpRequest(step, ctx, agent) : undefined;
  const entry =
    turn && resolved
      ? acpCassetteEntry({
          turn,
          step,
          input,
          ctx: baseCtx,
          agent,
          resolved,
        })
      : undefined;
  noteEnclosedAcpSession(baseCtx, step.id, agent.agentId);
  const replayed = entry ? replayAcpStep(entry) : undefined;
  if (replayed) {
    return frameworkCast<O>(replayed.output);
  }
  const recording = entry ? recordAcpStep(entry, ctx) : undefined;
  const acpCtx = recording?.ctx ?? ctx;

  const questions = questionAsker({
    ctx: baseCtx,
    agentId: agent.agentId,
    stepId: step.id,
  });
  // A question's answer is kept until the step ends, so a host that died after
  // taking it and before the agent got it is not asked again (spec 27
  // § Questions the agent asks). A step cut off with its host never gets here.
  try {
    const output = await holdingSteers(baseCtx, (takesSteers) =>
      runAcpStep({
        step,
        input,
        ctx: acpCtx,
        agent,
        questions,
        takesSteers,
        scope: {
          ...scope,
          stepCtx: acpCtx,
        },
        resolved,
      }),
    );
    recording?.settle();
    await questions.release().catch(() => undefined);
    recording?.save(output);
    return output;
  } catch (error) {
    if (!mayAskAgain(error, baseCtx)) {
      await questions.release().catch(() => undefined);
    }
    throw error;
  } finally {
    recording?.settle();
  }
}

interface AcpStepRun<TContext, I, O> {
  step: StepAcpAgent<TContext, I, O>;
  input: I;
  ctx: Context<TContext>;
  agent: AcpAgent;
  questions: QuestionAsker;
  takesSteers: boolean;
  scope: StepKindScope<TContext>;
  /** The step's settings, when a cassette needed them before the run. */
  resolved?: ResolvedAcpRequest;
}

/** Sessions a step opens itself before it fails for want of one that takes its prompt. */
const MAX_OPENED = 2;

/**
 * Run the step on a session, and on another one while its prompt could not be
 * sent: the agent never saw it, so nothing runs twice.
 */
async function runAcpStep<TContext, I, O>(params: AcpStepRun<TContext, I, O>): Promise<O> {
  const prepared = await prepareAcpStep(params);
  const { recorded, sessions } = prepared.recovery;
  const progress: PromptProgress = {
    prompt: {
      steering: recorded?.steering ?? 0,
      promptId: recorded?.promptId,
      guidance: recorded?.guidance,
      scopedCalls: recorded?.scopedCalls,
    },
    opened: 0,
    answered: [],
  };
  let resuming = recorded;
  for (;;) {
    try {
      return await runOnSession(params, prepared, progress, resuming);
    } catch (error) {
      if (!neverSent(error)) {
        throw error;
      }
      // The record says the prompt was sent, which would block a retry. Under
      // guidance it also says the step's own message was, which is true, and so it is
      // of a record an earlier host left.
      if (progress.prompt.guidance === undefined && resuming === undefined) {
        await sessions?.clear();
      }
      if (progress.opened >= MAX_OPENED || !mayMove(error, prepared.baseCtx)) {
        throw error;
      }
      resuming = undefined;
      progress.prompt.promptId = undefined;
    } finally {
      if (progress.session) {
        leaveSession(progress.session);
      }
    }
  }
}

/** What the step asks for, resolved once however many sessions it takes. */
async function prepareAcpStep<TContext, I, O>(params: AcpStepRun<TContext, I, O>) {
  const { step, input, ctx, agent, scope, resolved } = params;
  const baseCtx = frameworkCast<Context<ContextData>>(ctx);
  const { layers } = baseCtx;
  const prompt = resolved ? resolved.prompt : await resolveLazy(step.prompt, ctx);
  const blocks = resolved ? resolved.blocks : await resolveLazy(step.content, ctx);
  const promptText = promptTextOf(step.id, input, {
    prompt,
    blocks,
  });

  const adapters = acpAdapterNames(step, agent, baseCtx);
  const cwd = resolved
    ? resolved.cwd
    : ((await resolveLazy(step.cwd, ctx)) ?? baseCtx.cwdState.cwd);
  const settings = resolved ? resolved.settings : await resolveSessionSettings(step, ctx);
  const tools = resolved ? resolved.tools : await resolveServedTools(step, ctx, layers, agent);

  // Capture the conversation so far BEFORE appending this turn's prompt, so a
  // fresh session can be seeded with it and the agent is not left guessing at
  // what earlier steps established.
  const priorHistory: Item[] = [
    ...baseCtx.itemLog.items,
  ];
  // Through the layers' append pipeline, as `callModel` adds its input.
  const rerenderRequests = await appendUserInput({
    ctx: baseCtx,
    layers,
    input: promptText,
  });

  const policy = selectTranscript(step.session?.transcript);
  const selection = policy
    ? {
        mode: resolved ? resolved.mode : await resolveLazy(step.mode, ctx),
        model: resolved ? resolved.model : await resolveLazy(step.model, ctx),
      }
    : undefined;
  const transcriptBinding = await bindTranscript(policy, {
    cwd,
    adapters,
    settings,
    selection,
    capabilities: step.clientCapabilities,
  });
  const recovery = await acpRecovery({
    ctx: baseCtx,
    stepId: step.id,
    agentId: agent.agentId,
    ledgerKey: scope.ledgerKey,
    subprocess: adapters.subprocess,
    transcriptBinding,
    prompt: {
      text: promptText,
      blocks,
    },
  });
  const transcript = await prepareTranscript({
    ctx: baseCtx,
    session: step.session,
    policy,
    provider: agent.agentId,
    binding: transcriptBinding,
    history: priorHistory,
    prompt: promptText,
    blocks,
    sessions: recovery.sessions,
    recorded: recovery.recorded,
    servesTools: tools !== undefined,
    render: () =>
      renderLayerContext({
        ctx: baseCtx,
        layers,
        query: promptText,
        rerenderRequests,
      }),
  });
  return {
    baseCtx,
    layers,
    blocks,
    promptText,
    adapters,
    cwd,
    settings,
    tools,
    startedAt: priorHistory.length,
    rerenderRequests,
    policy,
    selection,
    transcriptBinding,
    recovery,
    transcript,
  };
}

/** How a later host reaches the agent. A shared session's last answer may belong to another step. */
function recoveryHandleOf<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  { live }: SessionResolution,
): AcpReattachHandle | undefined {
  return step.session?.reuse || live.host.subprocesses ? undefined : live.connection.reattach;
}

/** Whether a new connection of the step loads a session, whose history the agent then replays. */
function loadsSession<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  transcript: Awaited<ReturnType<typeof prepareTranscript>>,
): boolean {
  return step.session?.load !== undefined || transcript.completed !== undefined;
}

/**
 * Make the session the step's: on a shared one, wait for the step's place and bind its
 * handlers; then select its mode and model. Returns the model it selected.
 */
async function makeOwn<TContext, I, O>({
  step,
  ctx,
  baseCtx,
  resolution,
  selection,
  bind,
}: {
  step: StepAcpAgent<TContext, I, O>;
  ctx: Context<TContext>;
  baseCtx: Context<ContextData>;
  resolution: SessionResolution;
  selection: Parameters<typeof applySessionSelection>[4];
  bind: () => void;
}): Promise<string | undefined> {
  if (step.session?.reuse !== undefined) {
    await takePlace(step, resolution, baseCtx);
    bind();
  }
  // A live turn already has the mode and model under which it started.
  return resolution.reattached
    ? undefined
    : await applySessionSelection(step, ctx, resolution, baseCtx, selection);
}

/** Which calls on record the session's tool calls may be answered from. */
function callsOf(
  recorded: AcpSessionRecord | undefined,
  reattaching: boolean,
  scoped: boolean,
): 'attach' | 'fresh' | 'resume' | 'legacy' {
  if (!reattaching) {
    return 'fresh';
  }
  if (scoped) {
    return 'attach';
  }
  return recorded?.stableCalls ? 'resume' : 'legacy';
}

/** Take the step's turns on one session: a kept one, one an earlier host left, or a new one. */
async function runOnSession<TContext, I, O>(
  { step, ctx, agent, questions, takesSteers, scope }: AcpStepRun<TContext, I, O>,
  prepared: Awaited<ReturnType<typeof prepareAcpStep<TContext, I, O>>>,
  progress: PromptProgress,
  recorded: AcpSessionRecord | undefined,
): Promise<O> {
  const { baseCtx, layers, adapters, cwd, settings, tools, policy, transcript } = prepared;
  const { sessions, ledger, position, bridgePath, promptHash } = prepared.recovery;
  const attempt = progress.prompt;
  const resumeId = recorded?.sessionId;

  const turnHost = new AcpTurnHost({
    step,
    ctx: baseCtx,
    agent,
    questions,
    layers,
    tools,
  });
  const bridge = turnHost.openBridge();
  const opening = openingSignal(baseCtx);
  // Only a connection kept for the run follows its opener past the step.
  let runOwned = false;
  scope.onRecorded(async () => {
    if (!runOwned) {
      opening.release();
    }
  });
  const host = turnHost.build(bridge, {
    cwd,
    subprocess: adapters.subprocess,
    signal: opening.signal,
  });
  const reattach = host.subprocesses ? undefined : recorded?.reattach;

  turnHost.reloading = resumeId === undefined && loadsSession(step, transcript);
  if (reattach) {
    await ledger?.verifyHeld();
  }
  const scoped = reattach !== undefined && attempt.scopedCalls === true;
  tools?.setPrompt(attempt.promptId);
  // The bridge starts accepting calls during the connection handshake.
  tools?.recordCallsAt(
    bridgePath,
    callsOf(recorded, reattach !== undefined, scoped),
    attempt.scopedCalls ? attempt.steering : undefined,
  );
  const resolution = await openSession({
    step,
    agent,
    baseCtx,
    cwd,
    host,
    opening,
    tools,
    resumeId,
    reattach,
    fingerprint: recorded?.fingerprint,
    completed: transcript.completed,
    settings,
    adapters,
  })
    .catch((cause: unknown) => {
      throw openFailure({
        step,
        cause,
        ctx: baseCtx,
        reattaching: reattach !== undefined,
      });
    })
    .finally(() => {
      turnHost.reloading = false;
    });
  runOwned = resolution.keepAlive === 'run';
  progress.session = resolution;
  if (resolution.fresh) {
    progress.opened += 1;
  }
  const selectedModel = await makeOwn({
    step,
    ctx,
    baseCtx,
    resolution,
    selection: prepared.selection,
    bind: () => turnHost.bind(resolution.live.host, bridge),
  }).catch((cause: unknown) => {
    throw stepFailure(step, cause, baseCtx);
  });
  turnHost.turnError.cancel = async () => {
    // Once the step has left, the prompt that runs is another one's.
    if (resolution.live.turns.has(resolution)) {
      await resolution.live.session.cancel();
    }
  };
  const { connection, session } = resolution.live;
  const recoveryHandle = recoveryHandleOf(step, resolution);
  /** Whether a later host can take the agent over. */
  const isReachable = recoveryHandle !== undefined && connection.detach !== undefined;
  ledger?.noteEffect(position);
  let onRecord = recorded !== undefined;
  let isAnswered = false;
  scope.onRecorded(async (stored, failed) => {
    if (failed && isAnswered && !baseCtx.aborted) {
      await sessions?.fail();
    }
    await releaseSession(
      {
        ctx: baseCtx,
        ledger,
        sessions,
        resolution,
        bridgePath,
        recoverable: onRecord && isReachable,
      },
      stored,
    );
  });
  const beforePrompt = async (prompt: PromptAttempt): Promise<void> => {
    isAnswered = false;
    checkTranscript(policy);
    await assertMayPrompt(resolution, baseCtx, step.id);
    await sessions
      ?.write({
        sessionId: session.sessionId,
        agentId: agent.agentId,
        sent: true,
        promptHash,
        transcriptBinding: prepared.transcriptBinding,
        bridgePath,
        stableCalls: true,
        ...prompt,
        reattach: recoveryHandle ?? reattach,
        fingerprint: session.fingerprint ?? recorded?.fingerprint,
        subprocess: adapters.subprocess,
      })
      .catch(async (error: unknown) => {
        // The lease can be found lost with the record already written.
        const written = await sessions.load().catch(() => undefined);
        onRecord ||= written?.sessionId === session.sessionId;
        throw error;
      });
    onRecord = true;
    await ledger?.verifyHeld();
    checkTranscript(policy);
    await assertMayPrompt(resolution, baseCtx, step.id);
  };

  return promptAgent({
    step,
    baseCtx,
    layers,
    takesSteers,
    bridge,
    resolution,
    turnHost,
    tools,
    beforePrompt,
    onAnswered: () => {
      isAnswered = true;
    },
    beforeCollect: async () => {
      await ledger?.verifyHeld();
      checkTranscript(policy);
      if (scoped) {
        tools?.recordCallsAt(bridgePath, 'collect', attempt.steering);
        turnHost.bind(resolution.live.host, bridge);
      }
    },
    progress,
    startedAt: prepared.startedAt,
    bridgePath,
    sessions,
    keepPromptId: sessions !== undefined && (recoveryHandle ?? reattach) !== undefined,
    recovery: sessions && (isReachable ? 'reattach' : 'unavailable'),
    collectRequired: transcript.collectRequired,
    promptText: prepared.promptText,
    priorHistory: transcript.history(resolution.loaded),
    rendered: transcript.rendered,
    keepTranscript: (result) => transcript.keep(resolution, result),
    blocks: prepared.blocks,
    rerenderRequests: prepared.rerenderRequests,
    selectedModel,
  });
}
