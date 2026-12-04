import type { ExtractField, ExtractFields } from '@noetic-tools/types';
import { z } from 'zod';

const TextSchema = z.string();
const NumberSchema = z.number();
const Probability = NumberSchema.min(0).max(1);
const Count = NumberSchema.int().nonnegative();
const Span = z.tuple([
  Count,
  Count,
]);

export const ReplySchema = z
  .looseObject({
    id: TextSchema.optional(),
    model: TextSchema,
    provider: TextSchema.optional(),
    answers: z.record(TextSchema, z.unknown()),
    truncated: z.boolean().optional(),
    state_text: TextSchema.nullable().optional(),
    usage: z
      .looseObject({
        input_tokens: Count,
        output_tokens: Count,
        cost: NumberSchema.nonnegative().optional(),
        state_tokens: Count.optional(),
        image_tokens: Count.optional(),
        schema_tokens: Count.optional(),
        passes: Count.optional(),
      })
      .transform(
        ({ input_tokens, output_tokens, state_tokens, schema_tokens, image_tokens, ...usage }) => ({
          ...usage,
          inputTokens: input_tokens,
          outputTokens: output_tokens,
          stateTokens: state_tokens,
          schemaTokens: schema_tokens,
          imageTokens: image_tokens,
        }),
      ),
  })
  .transform(({ state_text, ...reply }) => ({
    ...reply,
    stateText: state_text,
  }));

/** Checks each answer against its requested type, including when the value is null. */
export function answerSchema(fields: ExtractFields) {
  return z.strictObject(
    Object.fromEntries(
      Object.entries(fields).map(([key, field]) => [
        key,
        fieldReply(field),
      ]),
    ),
  );
}

function fieldReply(field: ExtractField) {
  const value = valueSchema(field);
  const bound = 'min' in field && typeof field.min === 'string' ? TextSchema : NumberSchema;
  return z
    .looseObject({
      type: z.literal(field.type),
      value: value.nullable(),
      guess: value.optional(),
      confidence: Probability.optional(),
      p_null: Probability.optional(),
      span: Span.optional(),
      spans: z.array(Span.nullable()).optional(),
      confidences: z.array(Probability).optional(),
      source: z
        .enum([
          'state',
          'image',
          'document',
        ])
        .optional(),
      spell_confidence: Probability.optional(),
      unit: TextSchema.optional(),
      ...distribution(value, bound),
      steps: z
        .array(
          z
            .looseObject({
              value: bound.nullable(),
              ...distribution(bound, bound),
            })
            .transform(readDistribution),
        )
        .optional(),
    })
    .transform(({ p_null, spell_confidence, ...answer }) => ({
      ...readDistribution(answer),
      pNull: p_null,
      spellConfidence: spell_confidence,
    }));
}

function valueSchema(field: ExtractField): z.ZodType {
  switch (field.type) {
    case 'number':
    case 'duration':
      return NumberSchema;
    case 'list':
      return z.array(field.items === 'number' ? NumberSchema : TextSchema);
    case 'estimate':
      return typeof field.min === 'number' ? NumberSchema : TextSchema;
    case 'forecast':
      return z.array(typeof field.min === 'number' ? NumberSchema : TextSchema);
    default:
      return TextSchema;
  }
}

function distribution(value: z.ZodType, bound: z.ZodType) {
  return {
    mean: value.optional(),
    median: value.optional(),
    p10: value.optional(),
    p90: value.optional(),
    p_below: Probability.optional(),
    p_above: Probability.optional(),
    quantiles: z.array(bound).optional(),
  };
}

function readDistribution<
  T extends {
    p_below?: number;
    p_above?: number;
  },
>({ p_below, p_above, ...value }: T) {
  return {
    ...value,
    pBelow: p_below,
    pAbove: p_above,
  };
}
