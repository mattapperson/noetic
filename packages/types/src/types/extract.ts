import { z } from 'zod';

const DateText = z.iso.date();
const Probability = z.number().min(0).max(1);
const common = {
  instructions: z.string().optional(),
  unit: z.string().min(1).optional(),
};
const scalar = {
  ...common,
  nullThreshold: Probability.positive().optional(),
};
const precision = {
  integer: z.boolean().optional(),
  decimals: z.number().int().min(0).max(6).optional(),
};
const DurationUnit = z.enum([
  'seconds',
  'minutes',
  'hours',
  'days',
  'weeks',
  'months',
  'years',
]);
const ListField = z.strictObject({
  type: z.literal('list'),
  items: z.enum([
    'text',
    'number',
    'date',
  ]),
  ...common,
  ...precision,
});
const bounds = {
  ...common,
  min: z.union([
    z.number(),
    DateText,
  ]),
  max: z.union([
    z.number(),
    DateText,
  ]),
  step: z
    .union([
      z.number().positive(),
      z.enum([
        'month',
        'year',
      ]),
    ])
    .optional(),
  scale: z
    .enum([
      'linear',
      'log',
    ])
    .optional(),
};

/** @internal Field specs accepted by Clairic on OpenRouter. */
export const ExtractFieldSchema = z
  .discriminatedUnion('type', [
    z.strictObject({
      type: z.literal([
        'text',
        'date',
        'time',
        'datetime',
      ]),
      ...scalar,
    }),
    z.strictObject({
      type: z.literal('number'),
      ...scalar,
      ...precision,
    }),
    z.strictObject({
      type: z.literal('duration'),
      ...scalar,
      ...precision,
      unit: DurationUnit.optional(),
    }),
    ListField,
    z.strictObject({
      type: z.literal('estimate'),
      ...bounds,
    }),
    z.strictObject({
      type: z.literal('forecast'),
      ...bounds,
      horizon: z.number().int().min(1).max(64),
      interval: z.enum([
        'step',
        'minute',
        'hour',
        'day',
        'week',
        'month',
        'quarter',
        'year',
      ]),
    }),
  ])
  .superRefine((field, check) => {
    if (
      field.type === 'list' &&
      field.items !== 'number' &&
      (field.integer !== undefined || field.decimals !== undefined)
    ) {
      check.addIssue({
        code: 'custom',
        message: 'Only a list of numbers takes integer or decimals.',
      });
    }
    if ('integer' in field && field.integer && field.decimals) {
      check.addIssue({
        code: 'custom',
        path: [
          'decimals',
        ],
        message: 'Integer fields need zero decimal places.',
      });
    }
    if (field.type !== 'estimate' && field.type !== 'forecast') {
      return;
    }
    if (typeof field.min !== typeof field.max || field.min >= field.max) {
      check.addIssue({
        code: 'custom',
        path: [
          'max',
        ],
        message: 'Use matching bounds with max greater than min.',
      });
    }
    if (field.step !== undefined && !stepFits(field.min, field.max, field.step)) {
      check.addIssue({
        code: 'custom',
        path: [
          'step',
        ],
        message: 'Use a step that fits inside the bounds.',
      });
    }
    if (field.scale === 'log' && (typeof field.min !== 'number' || field.min <= 0)) {
      check.addIssue({
        code: 'custom',
        path: [
          'scale',
        ],
        message: 'Log scale needs positive numeric bounds.',
      });
    }
  });

/** @public One field to extract from text or images with Clairic. */
export type ExtractField = z.infer<typeof ExtractFieldSchema>;

/** @public Fields keyed by the names returned in the extraction answers. */
export type ExtractFields = Readonly<Record<string, ExtractField>>;

// Zod drops this key from a record during parsing; reject it before the map is read.
const NamedMap = z
  .unknown()
  .refine(
    (value) => typeof value !== 'object' || value === null || !Object.hasOwn(value, '__proto__'),
    'The name __proto__ cannot appear in this map.',
  );

/** @internal */
export const ExtractFieldsSchema = NamedMap.pipe(
  z
    .record(z.string().regex(/^(?!__proto__$)[A-Za-z_][A-Za-z0-9_.-]{0,63}$/), ExtractFieldSchema)
    .refine((fields) => Object.keys(fields).length > 0, 'Specify at least one extraction field.')
    .meta({
      minProperties: 1,
    }),
);

const Image = z.strictObject({
  format: z.enum([
    'png',
    'jpg',
    'jpeg',
    'webp',
  ]),
  dataBase64: z.base64().min(1),
});

const BYTES_PER_MIB = 1024 * 1024;

/** @internal */
export const ExtractAssetsSchema = NamedMap.pipe(
  z
    .record(
      z
        .string()
        .min(1)
        .regex(/^(?!\d+$)/, 'Image names cannot be all digits.'),
      Image,
    )
    .superRefine((assets, check) => {
      const entries = Object.entries(assets);
      if (entries.length > 4) {
        check.addIssue({
          code: 'custom',
          message: 'Clairic accepts up to four images.',
        });
      }
      let bytes = 0;
      for (const [key, { dataBase64 }] of entries) {
        const padding = dataBase64.endsWith('==') ? 2 : dataBase64.endsWith('=') ? 1 : 0;
        const size = (dataBase64.length * 3) / 4 - padding;
        if (size > 4 * BYTES_PER_MIB) {
          check.addIssue({
            code: 'custom',
            path: [
              key,
            ],
            message: 'An image may contain up to 4 MiB.',
          });
        }
        bytes += size;
      }
      if (bytes > 8 * BYTES_PER_MIB) {
        check.addIssue({
          code: 'custom',
          message: 'Clairic accepts up to 8 MiB of images in total.',
        });
      }
    })
    .meta({
      maxProperties: 4,
    }),
);

/** @public Named PNG, JPEG, or WebP images. Use bare base64 without a data URL prefix. */
export type ExtractAssets = Readonly<Record<string, z.infer<typeof Image>>>;

/** @internal Shared options for a TypeScript step and a JSON node. */
export const ExtractOptionsSchema = z.strictObject({
  fields: ExtractFieldsSchema,
  assets: ExtractAssetsSchema.optional(),
  referenceDate: DateText.optional(),
  includeQuantiles: z.boolean().optional(),
  returnStateText: z.boolean().optional(),
});

/** @public Options sent to Clairic, shared by both workflow authoring APIs. */
export interface ExtractOptions<F extends ExtractFields = ExtractFields> {
  fields: F;
  assets?: ExtractAssets;
  /** Date in YYYY-MM-DD for resolving dates without a year. */
  referenceDate?: string;
  includeQuantiles?: boolean;
  returnStateText?: boolean;
}

type BoundValue<F> = F extends {
  min: string;
}
  ? string
  : F extends {
        min: number;
      }
    ? number
    : string | number;

type FieldValue<F extends ExtractField> = F extends {
  type: 'number' | 'duration';
}
  ? number
  : F extends {
        type: 'list';
        items: infer Item;
      }
    ? Array<Item extends 'number' ? number : string>
    : F extends {
          type: 'estimate';
        }
      ? BoundValue<F>
      : F extends {
            type: 'forecast';
          }
        ? Array<BoundValue<F>>
        : string;

type Distribution<V> = {
  mean?: V;
  median?: V;
  p10?: V;
  p90?: V;
};

/** @public One field answer, with the metadata supplied by the extraction model. */
export type ExtractAnswer<F extends ExtractField = ExtractField> = {
  type: F['type'];
  value: FieldValue<F> | null;
  guess?: FieldValue<F>;
  confidence?: number;
  pNull?: number;
  span?: [
    number,
    number,
  ];
  spans?: Array<
    | [
        number,
        number,
      ]
    | null
  >;
  confidences?: number[];
  source?: 'state' | 'image' | 'document';
  spellConfidence?: number;
  unit?: string;
  pBelow?: number;
  pAbove?: number;
  quantiles?: Array<BoundValue<F>>;
  steps?: Array<
    {
      value: BoundValue<F> | null;
      pBelow?: number;
      pAbove?: number;
      quantiles?: Array<BoundValue<F>>;
    } & Distribution<BoundValue<F>>
  >;
} & Distribution<FieldValue<F>>;

/** @public The Extractions API response. Answer keys and value types follow the field map. */
export interface ExtractResponse<F extends ExtractFields = ExtractFields> {
  id?: string;
  model: string;
  provider?: string;
  answers: { [K in keyof F]: ExtractAnswer<F[K]> };
  stateText?: string | null;
  truncated?: boolean;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cost?: number;
    stateTokens?: number;
    imageTokens?: number;
    schemaTokens?: number;
    passes?: number;
  };
}

const TurnSource = z.strictObject({
  from: z.literal('turn'),
});

/** @public Read the current turn's user text from the context. */
export type ExtractTurnSource = z.infer<typeof TurnSource>;

/** @internal Checks how Clairic takes text and named images together. */
export function checkExtractSource(
  source: ExtractOptions & {
    state?: string | ExtractTurnSource;
  },
  check: z.RefinementCtx,
): void {
  const { state, fields, assets } = source;
  const names = Object.keys(assets ?? {});
  if (typeof state === 'string' && !state.trim() && names.length === 0) {
    check.addIssue({
      code: 'custom',
      path: [
        'state',
      ],
      message: 'Supply text or at least one image.',
    });
    return;
  }

  const instructions = Object.values(fields).map((field) => field.instructions ?? '');
  for (const name of names) {
    if (names.length > 1 && (state === name || instructions.includes(name))) {
      check.addIssue({
        code: 'custom',
        path: [
          'assets',
          name,
        ],
        message: 'Refer to each of several images inside longer text.',
      });
    } else if (
      typeof state === 'string' &&
      state &&
      !state.includes(name) &&
      !instructions.some((text) => text.includes(name))
    ) {
      check.addIssue({
        code: 'custom',
        path: [
          'assets',
          name,
        ],
        message: 'Name this image in the state or a field instruction.',
      });
    }
  }
}

/** @internal Extraction options with an optional source selected by the workflow. */
export const ExtractInputSchema = ExtractOptionsSchema.extend({
  state: z
    .union([
      z.string(),
      TurnSource,
    ])
    .optional(),
}).superRefine(checkExtractSource);

/** Clairic counts distinct calendar buckets for a month or year step. */
function stepFits(
  lo: string | number,
  hi: string | number,
  step: number | 'month' | 'year',
): boolean {
  if (typeof lo === 'number' && typeof hi === 'number') {
    return typeof step === 'number' && step <= hi - lo;
  }
  if (typeof lo === 'string' && typeof hi === 'string') {
    if (typeof step === 'number') {
      const days = (Date.parse(hi) - Date.parse(lo)) / 86_400_000;
      return Number.isInteger(step) && step <= days;
    }
    const length = step === 'month' ? 7 : 4;
    return lo.slice(0, length) < hi.slice(0, length);
  }
  return false;
}
