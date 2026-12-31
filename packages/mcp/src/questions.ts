/**
 * What a server may ask of its client: a form, a visit to a link, a model's
 * reply, the client's folders. The caller answers through `McpOptions.answer`;
 * the bridge never asks a person or calls a model itself, and tells a server
 * only of the kinds that have an answer.
 *
 * How the answer goes back depends on the version. A 2026-07-28 server ends
 * the request with `input_required`, and the answer goes in a new request. An
 * older one asks while the request is open, and the answer goes back to it. A
 * task takes its answer by `tasks/update`.
 */

import type {
  ClientCapabilities,
  CreateMessageRequestParams,
  CreateMessageResult,
  CreateMessageResultWithTools,
  ElicitRequestFormParams,
  ElicitRequestURLParams,
  ElicitResult,
  Root,
} from '@modelcontextprotocol/client';
import { RELATED_TASK_META_KEY } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { UnansweredQuestionError, UnsupportedQuestionError } from './errors';
import { orAborted } from './timing';
import type { WireInputRequest } from './wire';

//#region Types

/** @public A request a question can interrupt. */
export interface McpRequestRef {
  readonly kind: 'tool' | 'prompt' | 'resource';
  /** The tool's or prompt's name, or the resource's URI. */
  readonly name: string;
  /** 0 for the first send, one more for each answer sent as a new request. */
  readonly round: number;
  /** The call's `CallOptions.idempotencyKey`, for a tool. */
  readonly idempotencyKey?: string;
  /** The call's `CallOptions.toolCallId`, for a tool. */
  readonly toolCallId?: string;
  /** The task the tool call became. */
  readonly taskId?: string;
}

/**
 * @public
 * How an answer reaches the server:
 *
 * - `'new-request'`: the request ended to ask. The answer is a new request with
 *   `inputResponses` and `requestState`, so a tool is called again.
 * - `'open-request'`: the request is still open. The answer goes back to it,
 *   and the tool is not called again.
 * - `'task-update'`: a task is waiting. The answer is a `tasks/update`.
 */
export type McpAnswerRoute = 'new-request' | 'open-request' | 'task-update';

/** @public One question from a server. */
export interface McpQuestion<P> {
  /** The question, as the server sent it: untrusted text. */
  readonly params: P;
  readonly route: McpAnswerRoute;
  /** The request that asked. Absent when an older server did not say which it was. */
  readonly from?: McpRequestRef;
  /**
   * The requests open when the question arrived. With no `from`, any of them,
   * or none, may have asked.
   */
  readonly open: ReadonlyArray<McpRequestRef>;
  /**
   * Aborts when nobody waits for the answer any more: the server withdrew the
   * question, or the request it interrupts was given up. An answer given later
   * goes nowhere.
   */
  readonly signal: AbortSignal;
}

/**
 * @public
 * Answers a server's questions. Each kind given is one the server is told it
 * may ask; with none, it is told of none. An answer that throws refuses the
 * question.
 */
export interface McpAnswer {
  /** Shows a form and returns what a person entered, declined or cancelled. */
  readonly form?: (question: McpQuestion<ElicitRequestFormParams>) => Promise<ElicitResult>;
  /** Shows a link and returns whether the person agreed to open it. */
  readonly url?: (question: McpQuestion<ElicitRequestURLParams>) => Promise<ElicitResult>;
  /** Runs a model on the server's messages. */
  readonly sampling?: (
    question: McpQuestion<CreateMessageRequestParams>,
  ) => Promise<CreateMessageResult>;
  /**
   * Runs a model on the server's messages, with the tools the server gives it
   * (`params.tools`, `params.toolChoice`). A tool the model picks is returned,
   * not run: the server runs its own tools and asks again with the results.
   * Also takes requests with no tools when there is no `sampling`.
   */
  readonly samplingWithTools?: (
    question: McpQuestion<CreateMessageRequestParams>,
  ) => Promise<CreateMessageResultWithTools>;
  /** Returns the folders the server may work in. */
  readonly roots?: (question: McpQuestion<undefined>) => Promise<ReadonlyArray<Root>>;
}

/** What a question comes with besides its own fields. */
export type QuestionContext = Omit<McpQuestion<undefined>, 'params'>;

//#endregion

//#region Constants

/** @public The methods a server asks by. */
export const QuestionMethod = {
  Elicit: 'elicitation/create',
  Sample: 'sampling/createMessage',
  Roots: 'roots/list',
} as const;

//#endregion

//#region Schemas

const UrlParamsSchema = z.looseObject({
  mode: z.literal('url'),
  url: z.string(),
  message: z.string(),
});

const FormParamsSchema = z.looseObject({
  message: z.string(),
  requestedSchema: z.looseObject({
    type: z.literal('object'),
  }),
});

const SamplingParamsSchema = z.looseObject({
  messages: z.array(z.unknown()),
  maxTokens: z.number(),
});

const UrlSchema = z.custom<ElicitRequestURLParams>((v) => UrlParamsSchema.safeParse(v).success);
const FormSchema = z.custom<ElicitRequestFormParams>((v) => FormParamsSchema.safeParse(v).success);
const SamplingSchema = z.custom<CreateMessageRequestParams>(
  (v) => SamplingParamsSchema.safeParse(v).success,
);

const RelatedTaskSchema = z.looseObject({
  _meta: z.looseObject({
    [RELATED_TASK_META_KEY]: z.looseObject({
      taskId: z.string(),
    }),
  }),
});

//#endregion

//#region Helpers

function notOffered(what: string): UnsupportedQuestionError {
  return new UnsupportedQuestionError(
    `The server asked for ${what}, which this client does not offer.`,
  );
}

/** Checks the fields a hook relies on. The rest is as untrusted as any server's data. */
function checked<T>(schema: z.ZodType<T>, params: unknown, what: string): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) {
    throw new Error(`The server sent a malformed ${what}.`);
  }
  return parsed.data;
}

const ToolSamplingSchema = z.union([
  z.looseObject({
    tools: z.array(z.unknown()),
  }),
  z.looseObject({
    toolChoice: z.looseObject({}),
  }),
]);

/** The hook that runs a model on a request, which must be one for tools when the request has them. */
function samplingHook(
  answer: McpAnswer,
  params: unknown,
): McpAnswer['samplingWithTools'] | McpAnswer['sampling'] {
  return ToolSamplingSchema.safeParse(params).success
    ? answer.samplingWithTools
    : (answer.sampling ?? answer.samplingWithTools);
}

function elicit(
  answer: McpAnswer,
  params: unknown,
  context: QuestionContext,
): Promise<ElicitResult> {
  if (UrlParamsSchema.safeParse(params).success) {
    if (answer.url === undefined) {
      throw notOffered('a link to be opened');
    }
    return answer.url({
      ...context,
      params: checked(UrlSchema, params, 'link'),
    });
  }
  if (answer.form === undefined) {
    throw notOffered('a form');
  }
  return answer.form({
    ...context,
    params: checked(FormSchema, params, 'form'),
  });
}

//#endregion

//#region Public API

/** The capabilities a server is told of: only the kinds that have an answer. */
export function questionCapabilities(answer: McpAnswer | undefined): ClientCapabilities {
  if (answer === undefined) {
    return {};
  }
  const { form, url, sampling, samplingWithTools, roots } = answer;
  return {
    ...(form === undefined && url === undefined
      ? {}
      : {
          elicitation: {
            ...(form === undefined
              ? {}
              : {
                  form: {},
                }),
            ...(url === undefined
              ? {}
              : {
                  url: {},
                }),
          },
        }),
    ...(sampling === undefined && samplingWithTools === undefined
      ? {}
      : {
          sampling: {
            ...(samplingWithTools === undefined
              ? {}
              : {
                  tools: {},
                }),
          },
        }),
    ...(roots === undefined
      ? {}
      : {
          roots: {
            listChanged: true,
          },
        }),
  };
}

/** Whether the caller has a hook for a question. */
export function canAnswer(answer: McpAnswer | undefined, request: WireInputRequest): boolean {
  if (request.method === QuestionMethod.Elicit) {
    return UrlParamsSchema.safeParse(request.params).success
      ? answer?.url !== undefined
      : answer?.form !== undefined;
  }
  if (request.method === QuestionMethod.Sample) {
    return answer !== undefined && samplingHook(answer, request.params) !== undefined;
  }
  return request.method === QuestionMethod.Roots && answer?.roots !== undefined;
}

/** The task a server says its question belongs to (2025-11-25 tasks). */
export function relatedTask(params: unknown): string | undefined {
  const parsed = RelatedTaskSchema.safeParse(params);
  return parsed.success ? parsed.data._meta[RELATED_TASK_META_KEY].taskId : undefined;
}

/**
 * Puts one question to the caller and returns the answer as the server takes it.
 *
 * @throws UnsupportedQuestionError when there is no hook for its kind.
 * @throws UnansweredQuestionError when the hook threw, the question is
 *   malformed, or nobody waits for the answer any more, whether or not the hook
 *   heeds its signal.
 */
export async function askCaller(
  answer: McpAnswer,
  request: WireInputRequest,
  context: QuestionContext,
): Promise<Record<string, unknown>> {
  try {
    context.signal.throwIfAborted();
    return await orAborted(ask(answer, request, context), context.signal);
  } catch (error) {
    if (error instanceof UnsupportedQuestionError) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new UnansweredQuestionError(`The server's question was not answered: ${reason}`, {
      cause: error,
    });
  }
}

async function ask(
  answer: McpAnswer,
  request: WireInputRequest,
  context: QuestionContext,
): Promise<Record<string, unknown>> {
  if (request.method === QuestionMethod.Elicit) {
    return elicit(answer, request.params, context);
  }
  if (request.method === QuestionMethod.Sample) {
    const hook = samplingHook(answer, request.params);
    if (hook === undefined) {
      throw notOffered(
        answer.sampling === undefined ? "a model's reply" : "a model's reply with tools",
      );
    }
    return hook({
      ...context,
      params: checked(SamplingSchema, request.params, 'sampling request'),
    });
  }
  if (request.method === QuestionMethod.Roots && answer.roots !== undefined) {
    return {
      roots: await answer.roots({
        ...context,
        params: undefined,
      }),
    };
  }
  throw notOffered(request.method === QuestionMethod.Roots ? 'its folders' : `'${request.method}'`);
}

//#endregion
