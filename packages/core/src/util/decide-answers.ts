import type { DecideAnswer, DecideQuestion, DecideQuestions } from '@noetic-tools/types';
import { choiceValues, frameworkCast, scoreLevels } from '@noetic-tools/types';
import { z } from 'zod';

const Probability = z.number().min(0).max(1);
const RefusalSchema = z.object({
  type: z.literal('refusal'),
});

/** Every question answered or refused, every choice and level known, every probability in range. */
export function answersSchema(questions: DecideQuestions): z.ZodType<Record<string, DecideAnswer>> {
  const shape = Object.fromEntries(
    Object.entries(questions).map(([id, question]) => [
      id,
      z.union([
        RefusalSchema,
        answerSchema(question),
      ]),
    ]),
  );
  return frameworkCast<z.ZodType<Record<string, DecideAnswer>>>(z.object(shape));
}

function answerSchema(question: DecideQuestion): z.ZodType<DecideAnswer> {
  switch (question.type) {
    case 'boolean':
      return z.object({
        type: z.literal('boolean'),
        value: z.boolean(),
        probability: Probability,
        confidence: Probability.optional(),
      });
    case 'choice': {
      const values = choiceValues(question.choices);
      return z.object({
        type: z.literal('choice'),
        value: z.enum(values),
        confidence: Probability,
        probabilities: knownKeys(values),
        missing: missingFields(values),
      });
    }
    case 'score': {
      const labels = scoreLevels(question.levels).map((l) => l.label);
      return z.object({
        type: z.literal('score'),
        value: z
          .number()
          .min(0)
          .max(labels.length - 1),
        level: z.enum(labels),
        confidence: Probability,
        probabilities: knownKeys(labels),
        missing: missingFields(labels),
      });
    }
    case 'box':
      return z.object({
        type: z.literal('box'),
        confidence: Probability.optional(),
        box: z
          .object({
            top: Probability,
            bottom: Probability,
            left: Probability,
            right: Probability,
          })
          .refine((box) => box.top <= box.bottom && box.left <= box.right, {
            message: 'box edges must be in order',
          }),
      });
  }
}

function missingFields(keys: readonly string[]) {
  return z
    .object({
      confidence: z.literal(true).optional(),
      probabilities: z
        .union([
          z.literal('all'),
          z.array(z.enum(keys)),
        ])
        .optional(),
    })
    .optional();
}

/** A probability for every outcome and for nothing else. */
function knownKeys(keys: readonly string[]) {
  return z
    .object(
      Object.fromEntries(
        keys.map((k) => [
          k,
          Probability,
        ]),
      ),
    )
    .strict();
}
