import type { ContextData, StorageAdapter } from '@noetic-tools/context';
import { storageGetMany } from '@noetic-tools/context';
import type { Context, Step, Steps } from '@noetic-tools/types';
import { DecideOutputError, isNoeticError, NoeticErrorImpl, trackUsage } from '@noetic-tools/types';
import { z } from 'zod';
import { toStep } from '../builders/sequence';
import type { EmbedFn } from '../types/embed';
import { chargeSpent } from '../util/spent';
import { cosineSimilarity } from './cosine-similarity';

//#region Types

export type Condition<I> = (input: I, ctx: Context) => Promise<boolean>;

export interface WhenClause<TContext = ContextData, I = unknown, O = unknown> {
  readonly kind: 'when';
  readonly condition: Condition<I>;
  readonly step: Step<TContext, I, O>;
}

export interface OtherwiseClause<TContext = ContextData, I = unknown, O = unknown> {
  readonly kind: 'otherwise';
  readonly step: Step<TContext, I, O>;
}

type Clause<TContext, I, O> = WhenClause<TContext, I, O> | OtherwiseClause<TContext, I, O>;

interface VectorCache {
  memory: readonly number[][] | null;
  storage?: StorageAdapter;
}

//#endregion

//#region Helpers

function serializeInput(input: unknown): string {
  return typeof input === 'string' ? input : JSON.stringify(input);
}

function hashLabel(label: string): string {
  return `embed:${encodeURIComponent(label)}`;
}

async function getLabelVectors(
  embed: EmbedFn,
  labels: readonly string[],
  ref: VectorCache,
): Promise<readonly number[][]> {
  if (ref.storage) {
    const storage = ref.storage;
    const keys = labels.map(hashLabel);
    // One batch read where the adapter supports it, a parallel `get` sweep where
    // it does not — either way, not one round trip per label.
    const cached = await storageGetMany<number[]>(storage, keys);

    const missingIndices: number[] = [];
    for (let i = 0; i < keys.length; i++) {
      if (!cached.has(keys[i])) {
        missingIndices.push(i);
      }
    }

    let freshEmbeddings: readonly number[][] = [];
    if (missingIndices.length > 0) {
      const missingLabels = missingIndices.map((i) => labels[i]);
      // embed returns readonly number[][], spread each row into a mutable copy
      freshEmbeddings = (await embed(missingLabels)).map((v) => Array.from(v));
      await Promise.all(missingIndices.map((idx, j) => storage.set(keys[idx], freshEmbeddings[j])));
    }

    const results: number[][] = new Array(labels.length);
    let freshIndex = 0;
    for (let i = 0; i < keys.length; i++) {
      results[i] = cached.get(keys[i]) ?? freshEmbeddings[freshIndex++];
    }
    return results;
  }

  if (ref.memory) {
    return ref.memory;
  }

  const vectors = await embed(labels);
  ref.memory = vectors;
  return vectors;
}

function memoizedEmbed(ctx: Context, embed: EmbedFn): EmbedFn {
  if (!ctx.memoizeEmbed) {
    return embed;
  }
  const memoize = ctx.memoizeEmbed;
  return (texts) =>
    memoize(
      [
        ...texts,
      ],
      (missing) => embed(missing).then((vecs) => vecs.map((v) => Array.from(v))),
    );
}

//#endregion

//#region Clause Builders

/**
 * Creates a conditional clause that routes to the given step when the condition is true.
 *
 * @public
 * @param condition - Async predicate evaluated against the input and context.
 * @param step - Step to execute when the condition matches, or an array of steps run in sequence.
 * @returns A `WhenClause` for use in `semanticRoute`.
 * @throws `NoeticConfigError` `EMPTY_STEP_ARRAY` or `INVALID_STEP_IN_ARRAY` for a bad array.
 */
export function when<TContext = ContextData, I = unknown, O = unknown>(
  condition: Condition<I>,
  step: Steps<TContext, I, O>,
): WhenClause<TContext, I, O> {
  return {
    kind: 'when',
    condition,
    step: toStep(step),
  };
}

/**
 * Creates a fallback clause that always matches, used as the last clause in `semanticRoute`.
 *
 * @public
 * @param step - Step to execute when no prior `when` clause matches, or an array of steps run in sequence.
 * @returns An `OtherwiseClause` for use in `semanticRoute`.
 * @throws `NoeticConfigError` `EMPTY_STEP_ARRAY` or `INVALID_STEP_IN_ARRAY` for a bad array.
 */
export function otherwise<TContext = ContextData, I = unknown, O = unknown>(
  step: Steps<TContext, I, O>,
): OtherwiseClause<TContext, I, O> {
  return {
    kind: 'otherwise',
    step: toStep(step),
  };
}

//#endregion

//#region Route Builders

function isOtherwise<TContext, I, O>(
  clause: Clause<TContext, I, O>,
): clause is OtherwiseClause<TContext, I, O> {
  return clause.kind === 'otherwise';
}

/**
 * Builds a route function from an ordered list of `when`/`otherwise` clauses.
 * Evaluates clauses sequentially, returning the first matching step or `null`.
 *
 * @public
 * @param clauses - Ordered `WhenClause` and optional trailing `OtherwiseClause`.
 * @returns A route function suitable for `conditional({ route })`.
 */
export function semanticRoute<TContext = ContextData, I = unknown, O = unknown>(
  ...clauses: Clause<TContext, I, O>[]
): (input: I, ctx: Context) => Promise<Step<TContext, I, O> | null> {
  return async (input: I, ctx: Context): Promise<Step<TContext, I, O> | null> => {
    for (const clause of clauses) {
      if (isOtherwise(clause)) {
        return clause.step;
      }
      const matched = await clause.condition(input, ctx);
      if (matched) {
        return clause.step;
      }
    }
    return null;
  };
}

//#endregion

//#region semanticSwitch

interface SemanticSwitchSimple<TContext, I, O> {
  embed: EmbedFn;
  cases: Record<string, Step<TContext, I, O>>;
  default?: Step<TContext, I, O>;
  threshold?: number;
  cache?: StorageAdapter;
}

interface SemanticSwitchAdvanced<TContext, I, O> {
  embed: EmbedFn;
  cases: {
    labels: string | string[];
    step: Step<TContext, I, O>;
  }[];
  default?: Step<TContext, I, O>;
  threshold?: number;
  cache?: StorageAdapter;
}

/**
 * Builds a route function that selects the best-matching case via embedding cosine similarity.
 *
 * @public
 * @param opts - Simple form with `Record<string, Step>` cases, or advanced form with multi-label cases.
 * @returns A route function suitable for `conditional({ route })`.
 */
export function semanticSwitch<TContext = ContextData, I = unknown, O = unknown>(
  opts: SemanticSwitchSimple<TContext, I, O>,
): (input: I, ctx: Context) => Promise<Step<TContext, I, O> | null>;

/** @public */
export function semanticSwitch<TContext = ContextData, I = unknown, O = unknown>(
  opts: SemanticSwitchAdvanced<TContext, I, O>,
): (input: I, ctx: Context) => Promise<Step<TContext, I, O> | null>;

export function semanticSwitch<TContext = ContextData, I = unknown, O = unknown>(
  opts: SemanticSwitchSimple<TContext, I, O> | SemanticSwitchAdvanced<TContext, I, O>,
): (input: I, ctx: Context) => Promise<Step<TContext, I, O> | null> {
  const threshold = opts.threshold ?? 0.7;

  // Normalize to advanced form
  const cases: {
    labels: string[];
    step: Step<TContext, I, O>;
  }[] = Array.isArray(opts.cases)
    ? opts.cases.map((c) => ({
        labels: Array.isArray(c.labels)
          ? c.labels
          : [
              c.labels,
            ],
        step: c.step,
      }))
    : Object.entries(opts.cases).map(([label, step]) => ({
        labels: [
          label,
        ],
        step,
      }));

  const allLabels = cases.flatMap((c) => c.labels);
  const labelToCaseIndex: number[] = cases.flatMap((c, i) => c.labels.map(() => i));

  const vectorCache: VectorCache = {
    memory: null,
    storage: opts.cache,
  };

  return async (input: I, ctx: Context): Promise<Step<TContext, I, O> | null> => {
    const embedFn = memoizedEmbed(ctx, opts.embed);
    const text = serializeInput(input);
    const [inputVector] = await embedFn([
      text,
    ]);

    const labelVectors = await getLabelVectors(embedFn, allLabels, vectorCache);

    let bestScore = Number.NEGATIVE_INFINITY;
    let bestCaseIndex = -1;

    for (let i = 0; i < allLabels.length; i++) {
      const score = cosineSimilarity(inputVector, labelVectors[i]);
      if (score > bestScore) {
        bestScore = score;
        bestCaseIndex = labelToCaseIndex[i];
      }
    }

    if (bestScore < threshold) {
      return opts.default ?? null;
    }

    return cases[bestCaseIndex].step;
  };
}

//#endregion

//#region embeddingMatch

/**
 * Creates a condition that matches when the input embedding is within a cosine similarity threshold of a label.
 *
 * @public
 * @param embed - Embedding function or advanced options object.
 * @param label - Label string (simple form).
 * @param threshold - Minimum cosine similarity score to match.
 * @returns A `Condition` usable in `when()` clauses.
 */
export function embeddingMatch<I>(embed: EmbedFn, label: string, threshold: number): Condition<I>;

/** @public */
export function embeddingMatch<I>(opts: {
  embed: EmbedFn;
  labels: string[];
  threshold: number;
  match?: 'any' | 'all';
  cache?: StorageAdapter;
}): Condition<I>;

export function embeddingMatch<I>(
  embedOrOpts:
    | EmbedFn
    | {
        embed: EmbedFn;
        labels: string[];
        threshold: number;
        match?: 'any' | 'all';
        cache?: StorageAdapter;
      },
  label?: string,
  threshold?: number,
): Condition<I> {
  // Simple form
  if (typeof embedOrOpts === 'function') {
    const embed = embedOrOpts;
    if (label === undefined || threshold === undefined) {
      throw new Error('embeddingMatch: label and threshold are required in simple form');
    }
    const singleLabel = label;
    const thresh = threshold;
    const vectorCache: VectorCache = {
      memory: null,
    };

    return async (input: I, ctx: Context): Promise<boolean> => {
      const embedFn = memoizedEmbed(ctx, embed);
      const text = serializeInput(input);

      // On first call, batch input + label into one embed request
      if (!vectorCache.memory) {
        const [inputVector, labelVector] = await embedFn([
          text,
          singleLabel,
        ]);
        vectorCache.memory = [
          labelVector,
        ];
        return cosineSimilarity(inputVector, labelVector) >= thresh;
      }

      const [inputVector] = await embedFn([
        text,
      ]);
      return cosineSimilarity(inputVector, vectorCache.memory[0]) >= thresh;
    };
  }

  // Advanced form
  const opts = embedOrOpts;
  const matchMode = opts.match ?? 'any';
  const vectorCache: VectorCache = {
    memory: null,
    storage: opts.cache,
  };

  return async (input: I, ctx: Context): Promise<boolean> => {
    const embedFn = memoizedEmbed(ctx, opts.embed);
    const text = serializeInput(input);
    const [inputVector] = await embedFn([
      text,
    ]);

    const labelVectors = await getLabelVectors(embedFn, opts.labels, vectorCache);

    if (matchMode === 'any') {
      return labelVectors.some((vec) => cosineSimilarity(inputVector, vec) >= opts.threshold);
    }
    return labelVectors.every((vec) => cosineSimilarity(inputVector, vec) >= opts.threshold);
  };
}

//#endregion

//#region Combinators

/**
 * Combines conditions with OR semantics; returns true on the first truthy condition.
 *
 * @public
 * @param conditions - Conditions to evaluate.
 * @returns A `Condition` that short-circuits on the first match.
 */
export function anyCondition<I>(...conditions: Condition<I>[]): Condition<I> {
  return async (input: I, ctx: Context): Promise<boolean> => {
    for (const condition of conditions) {
      if (await condition(input, ctx)) {
        return true;
      }
    }
    return false;
  };
}

/**
 * Combines conditions with AND semantics; returns false on the first falsy condition.
 *
 * @public
 * @param conditions - Conditions to evaluate.
 * @returns A `Condition` that short-circuits on the first non-match.
 */
export function allCondition<I>(...conditions: Condition<I>[]): Condition<I> {
  return async (input: I, ctx: Context): Promise<boolean> => {
    for (const condition of conditions) {
      if (!(await condition(input, ctx))) {
        return false;
      }
    }
    return true;
  };
}

//#endregion

//#region aiCondition

/**
 * Creates a condition that asks a model a yes/no question about the input — a
 * one-question `decide`. Works with decision models natively and with chat
 * models through estimated probabilities.
 *
 * @public
 * @param opts.model - Decision or chat model id.
 * @param opts.prompt - The yes/no question.
 * @param opts.threshold - Probability of yes at or above which the condition holds. Default 0.5.
 * @returns A `Condition` that is true when the model answers yes. A refusal counts as no.
 * @throws `NoeticError` `model_parse_error` when the response is not a boolean answer.
 */
export function aiCondition<I>(opts: {
  model: string;
  prompt: string;
  threshold?: number;
}): Condition<I> {
  return async (input: I, ctx: Context): Promise<boolean> => {
    const response = await askDecide(ctx, {
      model: opts.model,
      state: [
        {
          type: 'text',
          name: 'input',
          text: serializeInput(input),
        },
      ],
      questions: {
        answer: {
          type: 'boolean',
          instructions: opts.prompt,
          threshold: opts.threshold,
        },
      },
      _billTo: ctx,
    });
    trackUsage(ctx, {
      items: [],
      usage: response.usage,
      cost: response.cost,
    });
    const answer = response.answers.answer;
    if (answer?.type === 'refusal') {
      return false;
    }
    const parsed = AiConditionAnswerSchema.safeParse(answer);
    if (!parsed.success) {
      throw new NoeticErrorImpl({
        kind: 'model_parse_error',
        stepId: 'aiCondition',
        raw: JSON.stringify(answer),
        schema: AiConditionAnswerSchema,
        zodError: parsed.error,
      });
    }
    return parsed.data.value;
  };
}

async function askDecide(
  ctx: Context,
  request: Parameters<Context['harness']['decide']>[0],
): ReturnType<Context['harness']['decide']> {
  try {
    return await ctx.harness.decide(request);
  } catch (e) {
    chargeSpent(ctx, e);
    if (isNoeticError(e)) {
      throw e;
    }
    if (ctx.aborted) {
      throw new NoeticErrorImpl({
        kind: 'cancelled',
        reason: ctx.abortReason ?? 'context aborted',
      });
    }
    if (e instanceof DecideOutputError) {
      if (e.usage) {
        trackUsage(ctx, {
          items: [],
          usage: e.usage,
          cost: e.cost,
        });
      }
      throw new NoeticErrorImpl({
        kind: 'model_parse_error',
        stepId: 'aiCondition',
        raw: e.raw,
        schema: e.schema,
        zodError: e.zodError,
      });
    }
    throw new NoeticErrorImpl({
      kind: 'step_failed',
      stepId: 'aiCondition',
      cause: e instanceof Error ? e : new Error(String(e)),
      retriesExhausted: false,
    });
  }
}

const AiConditionAnswerSchema = z.object({
  type: z.literal('boolean'),
  value: z.boolean(),
  probability: z.number().min(0).max(1),
});

//#endregion
