import type { Context, ExtractOptions, ExtractResponse, StepExtract } from '@noetic-tools/types';
import {
  collectInputText,
  ExtractInputSchema,
  frameworkCast,
  isUserMessage,
  NoeticConfigError,
} from '@noetic-tools/types';
import { Panic } from 'better-result';
import { z } from 'zod';
import { outputText } from '../builders/output-text';
import { ContextImpl } from '../runtime/context-impl';
import { harnessInternal } from '../util/harness-internals';
import { wrapModelError } from './model-error';

type Extract = (
  stepId: string,
  source: ExtractOptions & {
    state: string;
  },
  ctx: Context,
) => Promise<ExtractResponse>;

export async function executeExtract<TContext, I, O>(
  step: StepExtract<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
): Promise<O> {
  const state = await sourceText(step.state, input, ctx);
  const { fields, assets, referenceDate, includeQuantiles, returnStateText } = step;
  const source = {
    state,
    fields,
    assets,
    referenceDate,
    includeQuantiles,
    returnStateText,
  };
  const checked = Source.safeParse(source);
  if (!checked.success) {
    throw new NoeticConfigError({
      code: 'INVALID_EXTRACT_SOURCE',
      message: `Extract step '${step.id}': ${checked.error.message}`,
      hint: 'Supply text, images, or state: { from: "turn" } for user text. When using text and images, name each image in the text or a field instruction.',
    });
  }
  const extract = harnessInternal<Extract>(ctx.harness, 'extract');
  if (!extract) {
    throw new NoeticConfigError({
      code: 'EXTRACT_HARNESS_REQUIRED',
      message: 'The extract step needs an AgentHarness.',
      hint: 'Run the step through AgentHarness.',
    });
  }
  try {
    return frameworkCast<O>(await extract(step.id, checked.data, frameworkCast<Context>(ctx)));
  } catch (error) {
    if (Panic.is(error)) {
      throw error;
    }
    throw wrapModelError(error, step.id, ctx);
  }
}

const Source = ExtractInputSchema.safeExtend({
  state: z.string(),
});

/** Read the selected input without falling back to earlier messages. */
function sourceText<TContext, I, O>(
  state: StepExtract<TContext, I, O>['state'],
  input: I,
  ctx: Context<TContext>,
): string | Promise<string> {
  if (typeof state === 'function') {
    return state(input, ctx);
  }
  if (typeof state === 'object') {
    return ctx instanceof ContextImpl
      ? collectInputText(ctx.namespaceOwner().namespaceInput.filter(isUserMessage)).join('\n')
      : '';
  }
  return state ?? outputText(input);
}
