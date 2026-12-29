import type {
  BooleanQuestion,
  BoxQuestion,
  CallModelRequest,
  ChoiceQuestion,
  DecideAnswer,
  DecideQuestion,
  DecideRequest,
  DecideResponse,
  DecideStatePart,
  InputContentPart,
  LLMResponse,
  MissingDecisionFields,
  RoundUsage,
  ScoreQuestion,
} from '@noetic-tools/types';
import {
  choiceValues,
  createMessage,
  DecideOutputError,
  extractAssistantText,
  frameworkCast,
  NoeticConfigError,
  SpendKind,
  scoreLevels,
} from '@noetic-tools/types';
import type { OpenRouter } from '@openrouter/sdk';
import {
  DecisionsResponse$inboundSchema,
  DecisionsResponseUsage$inboundSchema,
} from '@openrouter/sdk/models';
import { ResponseValidationError } from '@openrouter/sdk/models/errors';
import { Result, TaggedError } from 'better-result';
import { z } from 'zod';
import { answersSchema } from '../util/decide-answers';
import { isErrorStatus, statusOf } from '../util/status-code';
import { sumUsage } from './call-spend';
import type { Spend } from './spend';

//#region Types

/** @internal The slice of the SDK client the decide caller uses. */
export type DecisionsClient = Pick<OpenRouter, 'alpha' | 'models'>;

/**
 * Cache of whether a model id supports the native Decisions API
 * (`undefined` while a failed lookup is about to be evicted).
 * Any `Map<string, Promise<boolean | undefined>>` satisfies this contract.
 * @public
 */
export interface DecisionModelCache {
  get(model: string): Promise<boolean | undefined> | undefined;
  set(model: string, value: Promise<boolean | undefined>): unknown;
  delete(model: string): unknown;
}

/** @internal */
export interface DecideCallerDeps {
  client?: DecisionsClient;
  /**
   * Where native decisions are sent, when not to OpenRouter: the client's own base
   * URL (see `decisionsServerUrl`). The SDK sends them to openrouter.ai whatever the
   * client was built with, so without this a credential for another route would go there.
   */
  serverUrl?: string;
  callModel: (request: CallModelRequest) => Promise<LLMResponse>;
  /** Per-harness or shared cache: model id → whether it is a decision model (`undefined` while unknown). */
  nativeModels: DecisionModelCache;
  /** Records each native call before it is sent. Absent without durable storage. */
  spend?: Spend;
}

/** What a native call is sent through. */
interface NativeRoute {
  client: DecisionsClient;
  serverUrl?: string;
  spend: Spend | undefined;
}

type NativeQuestion = Parameters<
  OpenRouter['alpha']['decisions']['create']
>[0]['decisionsRequest']['questions'][string];

type NativeResponse = Awaited<ReturnType<OpenRouter['alpha']['decisions']['create']>>;

type NativeAnswer = NativeResponse['answers'][string];
type EstimateQuestion = Exclude<DecideQuestion, BoxQuestion>;
type EstimateRequest = DecideRequest & {
  questions: Readonly<Record<string, EstimateQuestion>>;
};

class BadDecision extends TaggedError('BadDecision')<{
  message: string;
  issue: z.ZodError;
}> {}

//#endregion

//#region Public API

const OPENROUTER_HOST = 'openrouter.ai';

/** Whether `url` is OpenRouter's own API, however its host and port are spelled. */
function isOpenRouter(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  // `URL` lower-cases the host and drops a scheme's default port.
  return parsed.protocol === 'https:' && parsed.host === OPENROUTER_HOST;
}

/**
 * The base URL native decisions are sent to, given the one the client was built
 * with: that URL without trailing slashes, or undefined for OpenRouter's own (or
 * none), whose decisions endpoint the SDK already knows. Any other base must
 * serve `api/alpha/decisions` under its own path.
 *
 * @internal
 */
export function decisionsServerUrl(clientServerUrl: string | undefined): string | undefined {
  if (!clientServerUrl || isOpenRouter(clientServerUrl)) {
    return undefined;
  }
  return clientServerUrl.replace(/\/+$/, '');
}

/**
 * Answer a decide request. Decision models (those whose OpenRouter output
 * modality is `decisions`) answer natively with their own distributions; any
 * other model answers through a structured-output call that estimates them.
 *
 * @internal
 */
export async function callDecide(
  request: DecideRequest,
  deps: DecideCallerDeps,
): Promise<DecideResponse> {
  if (deps.client && (await isDecisionModel(request.model, deps))) {
    return callNative(request, {
      client: deps.client,
      serverUrl: deps.serverUrl,
      spend: deps.spend,
    });
  }
  if (!canEstimate(request)) {
    throw new NoeticConfigError({
      code: 'NATIVE_DECISION_REQUIRED',
      message: 'Box questions and image assets require a native decision model.',
      hint: 'Choose a native decision model that supports the requested question and media types.',
    });
  }
  return callEstimated(request, deps);
}

//#endregion

//#region Model detection

function isDecisionModel(model: string, deps: DecideCallerDeps): Promise<boolean> {
  const cached = deps.nativeModels.get(model);
  if (cached) {
    return cached.then((native) => native ?? false);
  }
  const lookup = lookupDecisionModel(model, deps.client);
  deps.nativeModels.set(model, lookup);
  // A failed lookup says nothing about the model, so the next call asks again.
  void lookup.then((native) => {
    if (native === undefined && deps.nativeModels.get(model) === lookup) {
      deps.nativeModels.delete(model);
    }
  });
  return lookup.then((native) => native ?? false);
}

/** `undefined` when the lookup itself failed, as opposed to the model not being one. */
async function lookupDecisionModel(
  model: string,
  client: DecisionsClient | undefined,
): Promise<boolean | undefined> {
  const slash = model.indexOf('/');
  if (!client || slash <= 0) {
    return false;
  }
  try {
    const { data } = await client.models.get({
      author: model.slice(0, slash),
      slug: model.slice(slash + 1),
    });
    return data.architecture.outputModalities.includes('decisions');
  } catch (e) {
    // An unknown model is not a decision model: the estimated path surfaces the
    // provider's own error for it. Anything else may pass, so it is not cached.
    return statusOf(e) === 404 ? false : undefined;
  }
}

//#endregion

//#region Native path

/** A native reply's usage. The Decisions API reports cache reads and no reasoning. */
function nativeUsage(usage: NativeResponse['usage']): RoundUsage {
  const cachedTokens = usage.inputTokensDetails?.cachedTokens;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(cachedTokens === undefined
      ? {}
      : {
          cachedTokens,
        }),
  };
}

async function callNative(request: DecideRequest, route: NativeRoute): Promise<DecideResponse> {
  const decisionsRequest = {
    model: request.model,
    state: toNativeState(request.instructions, request.state, request.assets !== undefined),
    questions: Object.fromEntries(
      Object.entries(request.questions).map(([id, question]) => [
        id,
        toNativeQuestion(question),
      ]),
    ),
    ...(request.assets && {
      assets: request.assets,
    }),
  };
  const response = await sendNative({
    ...route,
    decisionsRequest,
    request,
  });
  const usage = nativeUsage(response.usage);
  const schema = answersSchema(request.questions);
  const result = readNative(request, response, schema);
  if (result.isErr()) {
    throw new DecideOutputError({
      raw: JSON.stringify(response.answers),
      schema,
      zodError: result.error.issue,
      usage,
      cost: response.usage.cost,
    });
  }
  return {
    answers: result.value,
    source: 'native',
    modelId: response.model,
    usage,
    cost: response.usage.cost,
    ...(response.annotations && {
      citations: response.annotations.map((annotation) => annotation.urlCitation),
    }),
  };
}

function readNative(
  request: DecideRequest,
  response: NativeResponse,
  schema: z.ZodType<Record<string, DecideAnswer>>,
): Result<Record<string, DecideAnswer>, BadDecision> {
  const mapped = Object.fromEntries(
    Object.entries(request.questions).map(([id, question]) => [
      id,
      fromNativeAnswer(
        question,
        Object.hasOwn(response.answers, id) ? response.answers[id] : undefined,
      ),
    ]),
  );
  const parsed = schema.safeParse(mapped);
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(
        new BadDecision({
          message: 'Invalid native decision answers.',
          issue: parsed.error,
        }),
      );
}

/**
 * Send one native call under a dispatch record. The dispatch header lets the client's
 * response hook save the generation id when the headers arrive, so a call cut off
 * before its body finishes can still be priced.
 */
async function sendNative({
  client,
  serverUrl,
  decisionsRequest,
  request,
  spend,
}: NativeRoute & {
  decisionsRequest: Parameters<
    DecisionsClient['alpha']['decisions']['create']
  >[0]['decisionsRequest'];
  request: DecideRequest;
}): Promise<NativeResponse> {
  const dispatch = await spend?.open({
    ctx: request._billTo,
    kind: SpendKind.Decide,
    model: request.model,
    body: decisionsRequest,
  });
  try {
    if (!request.signal?.aborted) {
      request._contextObservation?.request({
        target: 'decide',
        model: request.model,
        state: decisionsRequest.state,
      });
    }
    const response = await client.alpha.decisions.create(
      {
        decisionsRequest,
      },
      {
        signal: request.signal,
        ...(serverUrl
          ? {
              serverURL: serverUrl,
            }
          : {}),
        ...nativeHeaders(dispatch?.headers, request),
      },
    );
    await dispatch?.settle();
    return response;
  } catch (e) {
    if (e instanceof ResponseValidationError && e.statusCode === 200) {
      const parsed = DecisionsResponse$inboundSchema.safeParse(e.rawValue);
      if (!parsed.success) {
        const rawUsage =
          typeof e.rawValue === 'object' && e.rawValue !== null && 'usage' in e.rawValue
            ? e.rawValue.usage
            : undefined;
        const usage = DecisionsResponseUsage$inboundSchema.safeParse(rawUsage);
        if (usage.success) {
          await dispatch?.settle();
        }
        throw new DecideOutputError({
          raw: e.body,
          schema: DecisionsResponse$inboundSchema,
          zodError: parsed.error,
          usage: usage.success ? nativeUsage(usage.data) : undefined,
          cost: usage.success ? usage.data.cost : undefined,
        });
      }
    }
    if (isErrorStatus(e)) {
      await dispatch?.settle();
    }
    throw e;
  } finally {
    dispatch?.end();
  }
}

/**
 * The request headers of a native call: the request's own, then the dispatch
 * record's. Header names are not case-sensitive, so a request header that names a
 * dispatch header in any case is dropped: sent beside it, the two values would be
 * joined into one that names no record.
 */
function nativeHeaders(
  dispatchHeaders: Record<string, string> | undefined,
  request: DecideRequest,
): {
  headers?: Record<string, string>;
} {
  if (!dispatchHeaders && !request.headers) {
    return {};
  }
  const reserved = new Set(Object.keys(dispatchHeaders ?? {}).map((name) => name.toLowerCase()));
  const own = Object.entries(request.headers ?? {}).filter(
    ([name]) => !reserved.has(name.toLowerCase()),
  );
  return {
    headers: {
      ...Object.fromEntries(own),
      ...dispatchHeaders,
    },
  };
}

/**
 * The native APIs require `instructions` on every question, while Noetic lets a
 * boolean question carry its meaning in `criteria` alone; and TypeSafe needs
 * both criteria sides or neither.
 */
function toNativeQuestion(question: DecideQuestion): NativeQuestion {
  switch (question.type) {
    case 'boolean':
      return toNativeBoolean(question);
    case 'choice': {
      const criteria = Object.fromEntries(
        choiceValues(question.choices).map((value) => [
          value,
          describeChoice(question, value) ?? null,
        ]),
      );
      return {
        type: 'choice',
        instructions: question.instructions ?? 'Pick the option that best fits the state.',
        criteria,
      };
    }
    case 'box':
      return question;
    case 'score':
      return {
        type: 'score',
        instructions: question.instructions ?? 'Place the state on this scale.',
        criteria: scoreLevels(question.levels).map((l) =>
          l.description ? `${l.label}: ${l.description}` : l.label,
        ),
      };
  }
}

function toNativeBoolean(question: BooleanQuestion): NativeQuestion {
  const yes = question.criteria?.true;
  const no = question.criteria?.false;
  if (yes && no) {
    const instructions = question.instructions ?? yes;
    return {
      type: 'noul',
      instructions,
      criteria: {
        true: yes,
        false: no,
      },
    };
  }
  // One side alone cannot be sent as criteria, so it joins the instructions.
  const side = yes ? `Yes means: ${yes}` : no ? `No means: ${no}` : '';
  return {
    type: 'noul',
    instructions: [
      question.instructions,
      side,
    ]
      .filter(Boolean)
      .join(' '),
  };
}

function describeChoice(question: ChoiceQuestion, value: string): string | undefined {
  if (Array.isArray(question.choices)) {
    return undefined;
  }
  return frameworkCast<Record<string, string>>(question.choices)[value];
}

/**
 * Keep the named text/JSON state shape for text-only calls. Most providers read
 * media only as direct entries in a top-level state array.
 */
function toNativeState(
  instructions: string | undefined,
  parts: ReadonlyArray<DecideStatePart>,
  hasAssets: boolean,
): Record<string, unknown> | unknown[] {
  if (hasAssets || parts.some((part) => part.type !== 'text' && part.type !== 'json')) {
    return [
      ...(instructions
        ? [
            instructions,
          ]
        : []),
      ...parts.map(nativePart),
    ];
  }
  const named: Array<
    [
      string,
      unknown,
    ]
  > = instructions
    ? [
        [
          'instructions',
          instructions,
        ],
      ]
    : [];
  const conversation: string[] = [];
  for (const part of parts) {
    if (part.type === 'json') {
      named.push([
        part.name,
        part.value,
      ]);
    } else if (part.type === 'text') {
      if (part.name) {
        named.push([
          part.name,
          part.text,
        ]);
      } else {
        conversation.push(part.text);
      }
    }
  }
  if (conversation.length > 0) {
    named.push([
      'conversation',
      conversation,
    ]);
  }
  return Object.fromEntries(named);
}

function nativePart(part: DecideStatePart): unknown {
  switch (part.type) {
    case 'text':
      return part.name ? `${part.name}: ${part.text}` : part.text;
    case 'json':
      return `${part.name}: ${JSON.stringify(part.value)}`;
    case 'image':
      return {
        type: 'image_url',
        image_url: {
          url: part.imageUrl,
        },
      };
    case 'audio':
      return {
        type: 'input_audio',
        input_audio: {
          data: part.data,
          format: part.format,
        },
      };
    case 'video':
      return {
        type: 'video_url',
        video_url: {
          url: part.videoUrl,
        },
      };
    case 'file':
      return {
        type: 'file',
        file: {
          file_data: part.fileData ?? part.fileUrl,
          filename: part.filename,
        },
      };
  }
}

/**
 * Map one provider answer. Only an explicit `refusal` becomes a `Refusal`; a
 * missing or mistyped answer comes back `undefined` so validation raises
 * `model_parse_error` instead of passing a provider fault off as the model
 * declining.
 */
function fromNativeAnswer(
  question: DecideQuestion,
  answer: NativeAnswer | undefined,
): DecideAnswer | undefined {
  if (answer?.type === 'refusal') {
    return {
      type: 'refusal',
    };
  }
  if (question.type === 'boolean' && answer?.type === 'noul') {
    return {
      ...booleanAnswer(question, answer.noul),
      ...(answer.confidence !== undefined && {
        confidence: answer.confidence,
      }),
    };
  }
  if (question.type === 'box' && answer?.type === 'box') {
    return answer;
  }
  if (question.type === 'choice' && answer?.type === 'choice') {
    const choices = choiceValues(question.choices);
    const distribution = readDistribution({
      labels: choices,
      keys: choices,
      selected: answer.choice,
      given: answer.probabilities,
      confidence: answer.confidence,
    });
    return (
      distribution && {
        type: 'choice',
        value: answer.choice,
        ...distribution,
      }
    );
  }
  if (question.type === 'score' && answer?.type === 'score') {
    const labels = scoreLevels(question.levels).map((level) => level.label);
    const rounded = labels[Math.round(answer.score)] ?? '';
    const keys = labels.map((_, index) => String(index));
    const distribution = readDistribution({
      labels,
      keys,
      selected: rounded,
      given: answer.probabilities,
      confidence: answer.confidence,
    });
    if (!distribution) {
      return undefined;
    }
    const scored = labels.filter(
      (_, index) => answer.probabilities && Object.hasOwn(answer.probabilities, keys[index] ?? ''),
    );
    return {
      type: 'score',
      value: answer.score,
      level: argmax(distribution.probabilities, scored) ?? rounded,
      ...distribution,
    };
  }
  return undefined;
}

/** Fill the public defaults while keeping track of the values the provider did not send. */
function readDistribution({
  labels,
  keys,
  selected,
  given,
  confidence,
}: {
  labels: readonly string[];
  keys: readonly string[];
  selected: string;
  given?: Readonly<Record<string, number>>;
  confidence?: number;
}) {
  if (given && Object.keys(given).some((key) => !keys.includes(key))) {
    return undefined;
  }
  const absent: string[] = [];
  const probabilities = Object.fromEntries(
    labels.map((label, index) => {
      const key = keys[index] ?? '';
      if (given && Object.hasOwn(given, key)) {
        return [
          label,
          given[key] ?? 0,
        ];
      }
      absent.push(label);
      return [
        label,
        given === undefined && label === selected ? 1 : 0,
      ];
    }),
  );
  const missing: MissingDecisionFields = {
    ...(confidence === undefined && {
      confidence: true,
    }),
    ...(given === undefined
      ? {
          probabilities: 'all',
        }
      : absent.length > 0 && {
          probabilities: absent,
        }),
  };
  return {
    probabilities,
    confidence: confidence ?? top(probabilities),
    ...(Object.keys(missing).length > 0 && {
      missing,
    }),
  };
}

//#endregion

//#region Estimated path

/**
 * Ask a chat model for a probability per outcome, `samples` times, and average.
 * Self-reported probabilities are not calibrated — fit for routing thresholds,
 * not for measurement.
 */
async function callEstimated(
  request: EstimateRequest,
  deps: DecideCallerDeps,
): Promise<DecideResponse> {
  const schema = estimateSchema(request.questions);
  const samples = Math.max(1, request.samples ?? 1);
  const settled = await Promise.allSettled(
    Array.from(
      {
        length: samples,
      },
      (_, sample) =>
        deps.callModel({
          model: request.model,
          instructions: estimateInstructions(request),
          items: [
            stateMessage(request.state),
          ],
          // Averaging only helps when the runs can differ.
          params: {
            temperature: samples > 1 ? 0.7 : 0,
          },
          outputSchema: schema,
          signal: request.signal,
          parentSpan: request.parentSpan,
          _billTo: request._billTo,
          _contextObservation: request._contextObservation,
          _decisionSample: sample,
        }),
    ),
  );
  const runs = settled.flatMap((r) =>
    r.status === 'fulfilled'
      ? [
          r.value,
        ]
      : [],
  );
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (runs.length === 0 && failed) {
    throw failed.reason;
  }

  const usage = sumUsage(runs.map((r) => r.usage));
  const cost = runs.some((r) => r.cost !== undefined)
    ? sum(runs.map((r) => r.cost ?? 0))
    : undefined;
  // Samples run hot, so one bad reply should cost only itself; fail only when none parse.
  const results = runs.map((run) => parseEstimate(schema, extractAssistantText(run.items)));
  const parsed = results.filter((r): r is EstimateShape => !(r instanceof DecideOutputError));
  const firstError = results.find((r): r is DecideOutputError => r instanceof DecideOutputError);
  if (parsed.length === 0 && firstError) {
    throw new DecideOutputError({
      raw: firstError.raw,
      schema: firstError.schema,
      zodError: firstError.zodError,
      usage,
      cost,
    });
  }
  const answers: Record<string, DecideAnswer> = {};
  for (const [id, question] of Object.entries(request.questions)) {
    answers[id] = averageAnswer(
      question,
      parsed.map((p) => p[id]),
    );
  }
  return {
    answers,
    source: 'estimated',
    modelId: request.model,
    usage,
    cost,
  };
}

type EstimateShape = Record<string, Record<string, number>>;

function parseEstimate(
  schema: z.ZodType<EstimateShape>,
  raw: string,
): EstimateShape | DecideOutputError {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = undefined;
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    return new DecideOutputError({
      raw,
      schema,
      zodError: result.error,
    });
  }
  return result.data;
}

function estimateSchema(questions: EstimateRequest['questions']): z.ZodType<EstimateShape> {
  const shape: Record<string, z.ZodType<Record<string, number>>> = {};
  for (const [id, question] of Object.entries(questions)) {
    const keys = outcomeKeys(question);
    shape[id] = z.object(
      Object.fromEntries(
        keys.map((k) => [
          k,
          z.number().min(0).max(1),
        ]),
      ),
    );
  }
  return frameworkCast<z.ZodType<EstimateShape>>(z.object(shape));
}

/** Booleans estimate `{ yes }`; choices and scores estimate one probability per outcome. */
function outcomeKeys(question: EstimateQuestion): string[] {
  switch (question.type) {
    case 'boolean':
      return [
        'yes',
      ];
    case 'choice':
      return choiceValues(question.choices);
    case 'score':
      return scoreLevels(question.levels).map((l) => l.label);
  }
}

function estimateInstructions(request: EstimateRequest): string {
  const lines = [
    'You answer questions about the state you are given. For each question, return a probability for every outcome.',
    'For a yes/no question, return the probability of yes. For other questions, the probabilities should sum to 1.',
  ];
  if (request.instructions) {
    lines.push('', request.instructions);
  }
  lines.push('', 'Questions:');
  for (const [id, question] of Object.entries(request.questions)) {
    lines.push(`- ${id}: ${describeQuestion(question)}`);
  }
  return lines.join('\n');
}

function describeQuestion(question: EstimateQuestion): string {
  const ask = question.instructions ?? '';
  switch (question.type) {
    case 'boolean': {
      const yes = question.criteria?.true ? ` Yes means: ${question.criteria.true}.` : '';
      const no = question.criteria?.false ? ` No means: ${question.criteria.false}.` : '';
      return `(yes/no) ${ask}${yes}${no}`.trim();
    }
    case 'choice': {
      const options = choiceValues(question.choices).map((v) => {
        const description = describeChoice(question, v);
        return description ? `${v} (${description})` : v;
      });
      return `(one of: ${options.join('; ')}) ${ask}`.trim();
    }
    case 'score':
      return `(scale, lowest first: ${describeLevels(question)}) ${ask}`.trim();
  }
}

function describeLevels(question: ScoreQuestion): string {
  return scoreLevels(question.levels)
    .map((l) => (l.description ? `${l.label} (${l.description})` : l.label))
    .join('; ');
}

function canEstimate(request: DecideRequest): request is EstimateRequest {
  return (
    !request.assets && Object.values(request.questions).every((question) => question.type !== 'box')
  );
}

function stateMessage(parts: ReadonlyArray<DecideStatePart>) {
  const content: InputContentPart[] = parts.map((part) => {
    if (part.type === 'image') {
      return {
        type: 'input_image',
        imageUrl: part.imageUrl,
      };
    }
    if (part.type === 'json') {
      return {
        type: 'input_text',
        text: `${part.name}: ${JSON.stringify(part.value)}`,
      };
    }
    if (part.type === 'video') {
      return {
        type: 'input_video',
        videoUrl: part.videoUrl,
      };
    }
    if (part.type === 'file') {
      return {
        type: 'input_file',
        fileData: part.fileData,
        fileUrl: part.fileUrl,
        filename: part.filename,
      };
    }
    if (part.type === 'audio') {
      return {
        type: 'input_audio',
        inputAudio: {
          data: part.data,
          format: part.format,
        },
      };
    }
    return {
      type: 'input_text',
      text: part.name ? `${part.name}: ${part.text}` : part.text,
    };
  });
  return {
    ...createMessage('', 'user'),
    content,
  };
}

function averageAnswer(
  question: EstimateQuestion,
  samples: ReadonlyArray<Record<string, number> | undefined>,
): DecideAnswer {
  const present = samples.filter((s): s is Record<string, number> => s !== undefined);
  if (present.length === 0) {
    return {
      type: 'refusal',
    };
  }
  const keys = outcomeKeys(question);
  const mean: Record<string, number> = {};
  for (const key of keys) {
    mean[key] = sum(present.map((s) => s[key] ?? 0)) / present.length;
  }
  if (question.type === 'boolean') {
    return booleanAnswer(question, mean.yes ?? 0);
  }
  const probabilities = normalize(mean);
  const best = argmax(probabilities, keys) ?? keys[0] ?? '';
  if (question.type === 'choice') {
    return {
      type: 'choice',
      value: best,
      confidence: top(probabilities),
      probabilities,
    };
  }
  return {
    type: 'score',
    value: sum(keys.map((k, i) => i * (probabilities[k] ?? 0))),
    level: best,
    confidence: top(probabilities),
    probabilities,
  };
}

//#endregion

//#region Helpers

function booleanAnswer(
  question: BooleanQuestion,
  probability: number,
): Extract<
  DecideAnswer,
  {
    type: 'boolean';
  }
> {
  return {
    type: 'boolean',
    value: probability >= (question.threshold ?? 0.5),
    probability,
  };
}

function normalize(probabilities: Record<string, number>): Record<string, number> {
  const keys = Object.keys(probabilities);
  const total = sum(Object.values(probabilities));
  const out: Record<string, number> = {};
  for (const key of keys) {
    out[key] = total > 0 ? (probabilities[key] ?? 0) / total : 1 / keys.length;
  }
  return out;
}

function argmax(
  probabilities: Record<string, number>,
  keys: readonly string[],
): string | undefined {
  let best: string | undefined;
  let bestP = -1;
  for (const key of keys) {
    const p = probabilities[key] ?? 0;
    if (p > bestP) {
      best = key;
      bestP = p;
    }
  }
  return best;
}

function top(probabilities: Record<string, number>): number {
  return Math.max(0, ...Object.values(probabilities));
}

function sum(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

//#endregion
