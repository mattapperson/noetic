import { exportSpans } from '@noetic-tools/context';
import type { Context, ExtractOptions, ExtractResponse } from '@noetic-tools/types';
import {
  frameworkCast,
  NoeticConfigError,
  NoeticErrorImpl,
  recordUsage,
  SpendKind,
} from '@noetic-tools/types';
import type { InferOk } from 'better-result';
import { matchError, Result, TaggedError } from 'better-result';
import { z } from 'zod';
import { GenAI, NoeticAttr } from '../observability/genai-attributes';
import { drainsOf } from '../runtime/drain';
import { isErrorStatus } from '../util/status-code';
import type { HTTPClient } from './deps/adapters';
import {
  ContextImpl,
  canonicalizeValue,
  cassetteCollectorOf,
  cassettePathOf,
  cassetteTurnOf,
  fingerprintRequest,
  handleCassetteMiss,
  isCassetteTainted,
} from './deps/runtime';
import { answerSchema, ReplySchema } from './extract-reply';
import type { Spend } from './spend';

const MODEL = 'cloudflare/clairic';
const BASE_URL = 'https://openrouter.ai';

export interface ExtractClient {
  apiKey: string;
  serverURL?: string;
  http: HTTPClient;
}

export interface ExtractSource extends ExtractOptions {
  state: string;
}

class ExtractCallFailed extends TaggedError('ExtractCallFailed')<{
  message: string;
  cause?: unknown;
  statusCode?: number;
}> {}

class BadExtractReply extends TaggedError('BadExtractReply')<{
  message: string;
  raw: string;
  issue: z.ZodError;
  schema: z.ZodType;
}> {}

export function missingExtractKey(): NoeticConfigError {
  return new NoeticConfigError({
    code: 'MISSING_EXTRACT_KEY',
    message: 'The extract step needs credentials for the OpenRouter Extractions API.',
    hint: 'Set callModelDefaults.provider to "openrouter" and pass apiKey or set OPENROUTER_API_KEY.',
  });
}

/** Keep the planner prompt stable when an OpenRouter-backed run is replayed offline. */
export function planExtract(ctx: Context, stepId: string, ready: boolean): boolean {
  const turn = cassetteCollectorOf(ctx) ? undefined : cassetteTurnOf(ctx);
  if (!turn) {
    return ready;
  }
  const path = `${cassettePathOf(ctx)}/plan-extract`;
  const kind = 'plan-extract';
  const request = {};
  const tainted = isCassetteTainted(ctx);
  const lookup = turn.lookup({
    path,
    stepId,
    kind,
    request,
    tainted,
  });
  if (lookup.hit) {
    return true;
  }
  if (!tainted && turn.strict) {
    return false;
  }
  if (ready) {
    turn.record({
      path,
      stepId,
      kind,
      request,
      requestHash: fingerprintRequest(request),
      output: true,
    });
  }
  return ready;
}

/** Runs or replays one provider call and charges its reported usage to the step. */
export async function callExtract({
  stepId,
  source,
  ctx,
  client,
  spend,
}: {
  stepId: string;
  source: ExtractSource;
  ctx: Context;
  client: ExtractClient | undefined;
  spend: Spend | undefined;
}): Promise<ExtractResponse> {
  const body = requestBody(source);
  const turn = cassetteCollectorOf(ctx) ? undefined : cassetteTurnOf(ctx);
  const path = `${cassettePathOf(ctx)}/extract`;
  // Asset order affects Clairic. Canonical object keys sort, so record this map as an ordered list.
  const request = turn
    ? canonicalizeValue({
        ...body,
        assets: Object.entries(body.assets ?? {}),
      })
    : undefined;
  if (turn) {
    const lookup = turn.lookup({
      path,
      stepId,
      kind: 'extract',
      request,
      tainted: isCassetteTainted(ctx),
    });
    if (lookup.hit) {
      const reply = frameworkCast<ExtractResponse>(lookup.entry.output);
      charge(ctx, reply, 'replay');
      return reply;
    }
    handleCassetteMiss({
      turn,
      ctx,
      path,
      stepId,
      reason: lookup.reason,
      expected: lookup.expected,
      actual: request,
    });
  }
  if (!client) {
    throw missingExtractKey();
  }

  const drains = drainsOf(ctx);
  await drains?.hold(ctx);
  if (ctx.aborted) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: ctx.abortReason ?? 'context aborted',
    });
  }
  const span = ctx.harness.createSpan('extract.call', ctx.span);
  span.setAttribute(NoeticAttr.NODE_ID, stepId);
  span.setAttribute(GenAI.REQUEST_MODEL, MODEL);
  const finished = drains?.track(ctx, {
    kind: 'model_round',
    model: MODEL,
  });
  let bill: ReturnType<typeof charge> | undefined;
  try {
    const result = await send({
      ctx,
      client,
      spend,
      body,
    });
    const received = result.match<InferOk<typeof result> | Error>({
      ok: (reply) => reply,
      err: (error) =>
        matchError(error, {
          BadExtractReply: (bad) => replyError(stepId, bad),
          ExtractCallFailed: (failed) => failed,
        }),
    });
    if (received instanceof Error) {
      throw received;
    }
    const { reply, raw, pending } = received;
    bill = charge(ctx, reply, pending ? 'pending' : 'live');
    span.setAttribute(GenAI.USAGE_INPUT_TOKENS, bill.usage.inputTokens);
    span.setAttribute(GenAI.USAGE_OUTPUT_TOKENS, bill.usage.outputTokens);
    span.setAttribute(GenAI.COST, bill.cost);
    const schema = answerSchema(source.fields);
    const checked = schema.safeParse(reply.answers);
    if (!checked.success) {
      throw replyError(stepId, {
        raw,
        schema,
        issue: checked.error,
      });
    }

    const output = frameworkCast<ExtractResponse>({
      ...reply,
      answers: checked.data,
    });
    turn?.record({
      path,
      stepId,
      kind: 'extract',
      request,
      requestHash: fingerprintRequest(request),
      output,
      usage: bill.usage,
      cost: reply.usage.cost,
    });
    return output;
  } catch (error) {
    span.setAttribute('error', true);
    throw error;
  } finally {
    finished?.(bill);
    span.end();
    await exportSpans(ctx.harness.traceExporter, [
      span,
    ]);
  }
}

function requestBody(source: ExtractSource) {
  const { state, fields, assets, referenceDate, includeQuantiles, returnStateText } = source;
  return {
    model: MODEL,
    state,
    fields: Object.fromEntries(
      Object.entries(fields).map(([name, field]) => {
        const { nullThreshold, ...spec } = {
          nullThreshold: undefined,
          ...field,
        };
        return [
          name,
          {
            ...spec,
            null_threshold: nullThreshold,
          },
        ];
      }),
    ),
    assets:
      assets && Object.keys(assets).length > 0
        ? Object.fromEntries(
            Object.entries(assets).map(([name, image]) => [
              name,
              {
                format: image.format,
                data_base64: image.dataBase64,
              },
            ]),
          )
        : undefined,
    reference_date: referenceDate,
    provider:
      includeQuantiles !== undefined || returnStateText !== undefined
        ? {
            options: {
              cloudflare: {
                include_quantiles: includeQuantiles,
                return_state_text: returnStateText,
              },
            },
          }
        : undefined,
  };
}

/** Writes the dispatch before sending and keeps the bill pending if the reply is cut off. */
async function send({
  ctx,
  client,
  spend,
  body,
}: {
  ctx: Context;
  client: ExtractClient;
  spend: Spend | undefined;
  body: ReturnType<typeof requestBody>;
}) {
  const json = JSON.stringify(body);
  if (new TextEncoder().encode(json).length > 16 * 1024 * 1024) {
    return Result.err(
      new ExtractCallFailed({
        message: 'The Extractions API accepts a request body of up to 16 MiB.',
        statusCode: 413,
      }),
    );
  }
  const dispatch = await spend?.open({
    ctx,
    kind: SpendKind.Model,
    model: MODEL,
    body,
  });
  const signal = ctx instanceof ContextImpl ? ctx.abortSignal : undefined;

  try {
    return await Result.gen(async function* () {
      // The SDK operation strips unknown reply fields. Its HTTP client keeps
      // the raw reply for validation and runs the shared generation hook.
      const response = yield* Result.await(
        Result.tryPromise({
          try: () =>
            client.http.request(
              new Request(`${client.serverURL ?? BASE_URL}/api/alpha/extractions`, {
                method: 'POST',
                redirect: 'error',
                headers: {
                  Authorization: `Bearer ${client.apiKey}`,
                  'Content-Type': 'application/json',
                  ...dispatch?.headers,
                },
                body: json,
                signal,
              }),
            ),
          catch: (cause) =>
            new ExtractCallFailed({
              message: 'Could not reach the Extractions API.',
              cause,
            }),
        }),
      );
      if (
        isErrorStatus({
          statusCode: response.status,
        })
      ) {
        await dispatch?.settle();
      }

      const raw = yield* Result.await(
        Result.tryPromise({
          try: () => response.text(),
          catch: (cause) =>
            new ExtractCallFailed({
              message: `Could not read the Extractions API response (HTTP ${response.status}).`,
              cause,
              statusCode: response.status,
            }),
        }),
      );
      const parsedJson = Result.try((): unknown => JSON.parse(raw));
      if (!response.ok) {
        const failed = z
          .object({
            error: z.object({
              message: z.string(),
            }),
          })
          .safeParse(parsedJson.unwrapOr(undefined));
        const error = new ExtractCallFailed({
          message: `Extractions API HTTP ${response.status}${failed.success ? `: ${failed.data.error.message}` : ''}`,
          statusCode: response.status,
        });
        return Result.err(error);
      }

      const parsed = ReplySchema.safeParse(parsedJson.unwrapOr(undefined));
      if (!parsed.success) {
        return Result.err(
          new BadExtractReply({
            message: 'The Extractions API returned an invalid response.',
            raw,
            schema: ReplySchema,
            issue: parsed.error,
          }),
        );
      }
      if (parsed.data.id) {
        await dispatch?.noteGeneration(parsed.data.id);
      }
      if (parsed.data.usage.cost !== undefined || dispatch?.record.generationId === undefined) {
        await dispatch?.settle();
      }
      return Result.ok({
        reply: parsed.data,
        raw,
        pending:
          parsed.data.usage.cost === undefined && dispatch?.record.generationId !== undefined,
      });
    });
  } finally {
    dispatch?.end();
  }
}

function charge(
  ctx: Context,
  reply: Pick<ExtractResponse, 'usage'>,
  mode: 'live' | 'pending' | 'replay',
) {
  const { inputTokens, outputTokens, cost } = reply.usage;
  const usage = {
    inputTokens,
    outputTokens,
  };
  // A pending dispatch will charge both tokens and cost when its bill arrives.
  if (mode !== 'pending') {
    recordUsage(ctx, {
      ...usage,
      cost,
      billedCost: mode === 'replay' ? 0 : undefined,
    });
  }
  if (ctx instanceof ContextImpl) {
    ctx.lastStepMeta = {
      ...ctx.lastStepMeta,
      usage,
      cost,
    };
  }
  return {
    usage,
    cost: cost ?? 0,
  };
}

function replyError(
  stepId: string,
  { raw, schema, issue }: Pick<BadExtractReply, 'raw' | 'schema' | 'issue'>,
) {
  return new NoeticErrorImpl({
    kind: 'model_parse_error',
    stepId,
    raw,
    schema,
    zodError: issue,
  });
}
