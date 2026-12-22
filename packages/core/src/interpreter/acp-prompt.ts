/** An ACP step's turns: its prompt, then one more for each time a layer asks for a better answer. */

import type {
  AcpContentBlock,
  AcpTurnResult,
  Context,
  ContextData,
  ContextLayer,
  Item,
  StepAcpAgent,
} from '@noetic-tools/types';
import { createMessage, NoeticErrorImpl, SteeringAction } from '@noetic-tools/types';
import type { AcpEventBridge } from './acp-events';
import { withHistoryPrompt } from './acp-history';
import { renderLayerContext } from './acp-layers';
import type { AcpSessionRecords } from './acp-resume';
import { ACP_RESUME_NOTICE, wasCut } from './acp-resume';
import type { SessionResolution } from './acp-session';
import { finalizeSession } from './acp-session';
import type { AcpToolRunner } from './acp-tools';
import {
  applyTurnResult,
  assertTurnSucceeded,
  buildContent,
  currentModel,
  publishStepMeta,
  runTurn,
  stepOutput,
  toLlmResponse,
} from './acp-turn';
import type { AcpTurnHost } from './acp-turn-host';
import { MAX_STEERING_RETRIES } from './action-tools';
import type { appendUserInput } from './context-assembly';

/** The prompt a step is on: its first, or one carrying a layer's guidance. */
export interface PromptAttempt {
  steering: number;
  promptId?: string;
  guidance?: string;
  scopedCalls?: true;
}

/** How far a step got with its prompts, kept when another session takes over. */
export interface PromptProgress {
  prompt: PromptAttempt;
  /** The session the step is on. */
  session?: SessionResolution;
  /** Sessions the step opened itself. */
  opened: number;
  /** What the step added to the conversation before the guidance it is on. */
  answered: readonly Item[];
}

/** Prompt the agent until the layers accept its answer, and return the step's output. */
export async function promptAgent<TContext, I, O>(params: {
  step: StepAcpAgent<TContext, I, O>;
  baseCtx: Context<ContextData>;
  layers: ContextLayer[] | undefined;
  takesSteers: boolean;
  bridge: AcpEventBridge;
  resolution: SessionResolution;
  turnHost: AcpTurnHost<TContext, I, O>;
  tools: AcpToolRunner | undefined;
  beforePrompt(prompt: PromptAttempt): Promise<void>;
  beforeCollect(): Promise<void> | undefined;
  /** Called once the agent has answered a prompt. */
  onAnswered(): void;
  progress: PromptProgress;
  /** How long the conversation was before the step added to it. */
  startedAt: number;
  bridgePath: string | undefined;
  keepPromptId: boolean;
  sessions?: AcpSessionRecords;
  recovery?: 'reattach' | 'unavailable';
  collectRequired: boolean;
  promptText: string;
  priorHistory: readonly Item[];
  blocks: ReadonlyArray<AcpContentBlock> | undefined;
  rerenderRequests: Awaited<ReturnType<typeof appendUserInput>>;
  selectedModel: string | undefined;
  rendered?: Awaited<ReturnType<typeof renderLayerContext>>;
  keepTranscript?(result: AcpTurnResult): Promise<void>;
}): Promise<O> {
  const {
    step,
    baseCtx,
    layers,
    resolution,
    turnHost,
    tools,
    beforePrompt,
    beforeCollect,
    recovery,
    collectRequired,
    promptText,
    priorHistory,
    blocks,
    selectedModel,
  } = params;
  let { bridge, rerenderRequests } = params;
  // History seeds only a session no turn has prompted yet; any other already
  // owns its conversation on the agent side.
  // A reloaded session has its conversation too, and the work it had done.
  const { progress } = params;
  const { prompt } = progress;
  let turnPrompt = firstPrompt({
    resolution,
    prompt,
    promptText,
    history: [
      ...priorHistory,
      ...progress.answered,
    ],
  });
  let turnBlocks = prompt.guidance === undefined ? blocks : undefined;
  let collect = resolution.reattached;
  let freshPrompt = takesOverGuidance(prompt, resolution);
  let rendered = params.rendered;
  for (;;) {
    // Recall runs before every turn, as before every model call; its output
    // leads the prompt.
    const observation = baseCtx.harness._observeContext?.(baseCtx, step.id);
    const context =
      rendered ??
      (await renderLayerContext({
        ctx: baseCtx,
        layers,
        query: promptText,
        rerenderRequests,
        observation,
      }).catch((error: unknown) => {
        observation?.end();
        throw error;
      }));
    rendered = undefined;
    rerenderRequests = [];
    const collectId = collect ? prompt.promptId : undefined;
    if (params.keepPromptId && prompt.promptId === undefined) {
      prompt.promptId = crypto.randomUUID();
    }
    const result = await runTurn({
      step,
      baseCtx,
      layers,
      takesSteers: params.takesSteers,
      session: resolution.live.session,
      bridge,
      tools,
      turnError: turnHost.turnError,
      collect,
      collectId,
      promptId: prompt.promptId,
      collectRequired,
      recovery,
      isReattached: resolution.reattached,
      beforeCollect,
      beforePrompt: () =>
        preparePrompt({
          collect,
          tools,
          prompt,
          save: beforePrompt,
        }),
      content: buildContent({
        text: [
          context.text,
          turnPrompt,
        ]
          .filter((part) => part.length > 0)
          .join('\n\n'),
        blocks: turnBlocks,
      }),
      onPrompt: (content) => {
        resolution.live.prompted = true;
        observation?.request({
          target: 'acp',
          content,
          layerText: context.layerText,
        });
        bindPrompt({
          tools,
          path: params.bridgePath,
          prompt,
          freshPrompt,
          collect,
          rebind: () => turnHost.bind(resolution.live.host, bridge),
        });
      },
    }).finally(() => observation?.end());
    collect = false;
    params.onAnswered();
    applyTurnResult(baseCtx, result);
    try {
      assertTurnSucceeded(step.id, result, baseCtx);
    } catch (e) {
      if (!wasCut(baseCtx)) {
        await finalizeSession(resolution, baseCtx);
      }
      throw e;
    }

    const response = toLlmResponse(result);
    const steer = () =>
      layers?.length
        ? baseCtx.harness.afterModelCall(layers, response, baseCtx)
        : Promise.resolve(undefined);
    const decision =
      layers?.length && params.sessions && prompt.promptId
        ? await params.sessions.decide(prompt.promptId, steer)
        : await steer();
    if (decision?.action === SteeringAction.Deny) {
      await finalizeSession(resolution, baseCtx);
      throw new NoeticErrorImpl({
        kind: 'steering_denied',
        guidance: decision.guidance,
      });
    }
    // A layer asking for a better answer gets another turn carrying its
    // guidance, as a `callModel` step retries its call. The agent keeps its
    // first answer in its own history, so it stays in the log as well.
    if (decision?.action === SteeringAction.Guide && prompt.steering < MAX_STEERING_RETRIES) {
      const guidance = decision.guidance ?? 'Please adjust your response.';
      progress.answered = baseCtx.itemLog.items.slice(params.startedAt);
      baseCtx.itemLog.append(createMessage(guidance, 'developer'));
      turnPrompt = guidance;
      turnBlocks = undefined;
      prompt.steering += 1;
      prompt.guidance = guidance;
      prompt.promptId = undefined;
      prompt.scopedCalls = true;
      freshPrompt = true;
      bridge = turnHost.openBridge();
      continue;
    }
    publishStepMeta(baseCtx, result, currentModel(resolution.live.session, selectedModel));
    if (layers && layers.length > 0) {
      await baseCtx.harness.storeLayers(layers, response, baseCtx);
    }
    const output = await stepOutput(step, result);
    if (!freshPrompt && !resolution.reattached) {
      await params.keepTranscript?.(result);
    }
    return output;
  }
}

/** Whether the session starts on guidance the one before it never got. */
function takesOverGuidance(prompt: PromptAttempt, { reattached }: SessionResolution): boolean {
  return prompt.guidance !== undefined && !reattached;
}

/** The text a session's first turn sends: with the conversation, unless the agent has it. */
function firstPrompt({
  resolution,
  prompt,
  promptText,
  history,
}: {
  resolution: SessionResolution;
  prompt: PromptAttempt;
  promptText: string;
  history: readonly Item[];
}): string {
  if (resolution.reattached) {
    return prompt.guidance ?? `${ACP_RESUME_NOTICE}\n\n${promptText}`;
  }
  const text = prompt.guidance ?? promptText;
  return resolution.live.prompted
    ? text
    : withHistoryPrompt({
        prompt: text,
        history,
      });
}

/** A keeper-confirmed unsent legacy guidance prompt can start with its own records. */
function preparePrompt({
  collect,
  tools,
  prompt,
  save,
}: {
  collect: boolean;
  tools: AcpToolRunner | undefined;
  prompt: PromptAttempt;
  save: (prompt: PromptAttempt) => Promise<void>;
}): Promise<void> {
  if (collect) {
    tools?.unbind();
    if (prompt.guidance !== undefined) {
      prompt.scopedCalls = true;
    }
  }
  return save(prompt);
}

function bindPrompt({
  tools,
  path,
  prompt,
  freshPrompt,
  collect,
  rebind,
}: {
  tools: AcpToolRunner | undefined;
  path: string | undefined;
  prompt: PromptAttempt;
  freshPrompt: boolean;
  collect: boolean;
  rebind: () => void;
}): void {
  tools?.setPrompt(prompt.promptId);
  if (freshPrompt || (collect && prompt.scopedCalls)) {
    tools?.recordCallsAt(path, freshPrompt ? 'fresh' : 'resume', prompt.steering);
  }
  if (freshPrompt || collect) {
    rebind();
  }
}
