/** What an ACP step asks its agent for: the agent, its tools, and the prompt it sends. */

import type {
  AcpAgent,
  AcpContentBlock,
  Context,
  ContextData,
  ContextLayer,
  StepAcpAgent,
} from '@noetic-tools/types';
import { frameworkCast, NoeticConfigError } from '@noetic-tools/types';
import { assertAgentTakesTools } from '../builders/acp-agent-checks';
import type { AcpToolRunner } from './acp-tools';
import { resolveAcpTools } from './acp-tools';
import { resolveLazy } from './action-tools';

/** What the step opens its session with, beside its cwd. */
export interface SessionSettings {
  instructions?: string;
}

/** A step's settings, all resolved before it runs so a cassette can match on them. */
export interface ResolvedAcpRequest {
  prompt: string | undefined;
  blocks: readonly AcpContentBlock[] | undefined;
  /** The cwd the step itself gives; absent when it runs in the context's. */
  givenCwd: string | undefined;
  cwd: string;
  mode: string | undefined;
  model: string | undefined;
  settings: SessionSettings;
  tools: AcpToolRunner | undefined;
}

export async function resolveAgent<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  ctx: Context<TContext>,
): Promise<AcpAgent> {
  const resolved = await resolveLazy(step.agent, ctx);
  if (!resolved) {
    throw new NoeticConfigError({
      code: 'MISSING_ACP_AGENT',
      message: `step.acpAgent(${JSON.stringify(step.id)}) resolved no agent adapter.`,
      hint: 'Pass an agent factory result, e.g. agent: claudeCode() from @noetic-tools/acp.',
    });
  }
  return resolved;
}

/**
 * The tools the agent is served. No `tools` offers every tool the run has,
 * as on `callModel`, and an agent that cannot take tools then simply gets
 * none; tools given explicitly to such an agent are a configuration error.
 */
export async function resolveServedTools<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  ctx: Context<TContext>,
  layers: ContextLayer[] | undefined,
  agent: AcpAgent,
): Promise<AcpToolRunner | undefined> {
  const given = gives(step.tools);
  if (given) {
    assertAgentTakesTools(step.id, agent);
  }
  const tools = await resolveAcpTools(step, ctx, layers);
  if (given || agent.refusesTools === undefined) {
    return tools;
  }
  return undefined;
}

function gives(setting: unknown): boolean {
  return typeof setting === 'function' || (Array.isArray(setting) && setting.length > 0);
}

export async function resolveSessionSettings<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  ctx: Context<TContext>,
): Promise<SessionSettings> {
  const instructions = await resolveLazy(step.instructions, ctx);
  if (instructions === undefined || instructions.trim().length === 0) {
    return {};
  }
  return {
    instructions,
  };
}

export async function resolveAcpRequest<TContext, I, O>(
  step: StepAcpAgent<TContext, I, O>,
  ctx: Context<TContext>,
  agent: AcpAgent,
): Promise<ResolvedAcpRequest> {
  const baseCtx = frameworkCast<Context<ContextData>>(ctx);
  const prompt = await resolveLazy(step.prompt, ctx);
  const blocks = await resolveLazy(step.content, ctx);
  const givenCwd = step.cwd !== undefined ? await resolveLazy(step.cwd, ctx) : undefined;
  const mode = await resolveLazy(step.mode, ctx);
  const model = await resolveLazy(step.model, ctx);
  const settings = await resolveSessionSettings(step, ctx);
  const tools = await resolveServedTools(step, ctx, baseCtx.layers, agent);
  return {
    prompt,
    blocks,
    givenCwd,
    cwd: givenCwd ?? baseCtx.cwdState.cwd,
    mode,
    model,
    settings,
    tools,
  };
}

/** The text to prompt with: the step's own prompt, else a string input. */
export function promptTextOf(
  stepId: string,
  input: unknown,
  given: {
    prompt: string | undefined;
    blocks: readonly AcpContentBlock[] | undefined;
  },
): string {
  const { prompt, blocks } = given;
  const text = prompt && prompt.length > 0 ? prompt : typeof input === 'string' ? input : '';
  if (text.trim() === '' && (!blocks || blocks.length === 0)) {
    throw new NoeticConfigError({
      code: 'MISSING_PROMPT',
      message: `step.acpAgent(${JSON.stringify(stepId)}) resolved an empty prompt.`,
      hint: 'Provide a non-empty `prompt` or `content`, or pass a string input to the step.',
    });
  }
  return text;
}
