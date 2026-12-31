/**
 * A request that may take several sends (2026-07-28 multi round-trip
 * requests). A server that needs input ends the request with `input_required`;
 * the answer goes in a new request, with the same parameters plus
 * `inputResponses` and the server's `requestState`. Each send of a tool call is
 * a call of the tool, so a caller can stop or record every one (`beforeSend`).
 */

import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { isUnreadable, PartlyAnsweredError, UnsupportedQuestionError } from './errors';
import type { McpAnswer, McpRequestRef } from './questions';
import { askCaller } from './questions';
import type { McpSession, Progress } from './session';
import { checkResult } from './session';
import { pause } from './timing';
import type { WireInputRequest } from './wire';
import { InputRequiredSchema } from './wire';

//#region Types

/** @public One send of a request, as `beforeSend` is told of it. */
export interface McpSend {
  readonly method: 'tools/call' | 'prompts/get' | 'resources/read';
  /** 0 for the first send, one more for each answer. */
  readonly round: number;
  /** The parameters as they go out, answers included, without `_meta`. */
  readonly params: Readonly<Record<string, unknown>>;
  readonly idempotencyKey?: string;
}

/** @public Answers to an `input_required` result, for sending the request on. */
export interface McpResume {
  /** `McpInputRequired.round`. */
  readonly round: number;
  /** One answer for each of the result's `inputRequests`, under the same key. */
  readonly inputResponses?: Readonly<Record<string, unknown>>;
  /** The result's `requestState`, as it came. */
  readonly requestState?: string;
}

/** @public A server's questions, when the caller asked for them as a result (`returnInputRequired`). */
export interface McpInputRequired {
  /** The round the answers go in: pass it to `resume`. */
  readonly round: number;
  readonly inputRequests: Readonly<Record<string, WireInputRequest>>;
  /** Pass it back unread. */
  readonly requestState?: string;
}

/** @public How one request is sent. */
export interface McpRequestOptions {
  readonly signal: AbortSignal;
  /**
   * Runs before every send, the first included, and is awaited: save a record
   * here. A throw stops the send, and the call rejects with it.
   */
  readonly beforeSend?: (send: McpSend) => void | Promise<void>;
  /** Sends the request on from where `input_required` left it, in place of a first send. */
  readonly resume?: McpResume;
  /** The server's progress on the request. */
  readonly onProgress?: (progress: Progress) => void;
}

/** One request to send in rounds. */
export interface RoundRequest<S extends z.ZodType> {
  readonly method: McpSend['method'];
  readonly params: Readonly<Record<string, unknown>>;
  readonly meta: (round: number) => Readonly<Record<string, unknown>>;
  readonly schema: S;
  readonly ref: Omit<McpRequestRef, 'round'>;
  readonly headers?: Readonly<Record<string, string>>;
}

/** What the rounds came to. */
export type RoundOutcome<T> =
  | {
      readonly kind: 'result';
      readonly value: T;
      readonly ref: McpRequestRef;
    }
  | {
      readonly kind: 'input';
      readonly input: McpInputRequired;
    };

//#endregion

//#region Constants

/** Answers a request sends before the bridge stops answering. */
const MAX_ROUNDS = 10;

/** The wait before a send that only returns the server's state, which may be its way of being polled. */
const STATE_ONLY_WAIT_MS = 250;

const AsksSchema = z.looseObject({
  resultType: z.literal('input_required'),
});

//#endregion

//#region Helpers

/** `beforeSend` threw. `cause` is what it threw, which the call rejects with. */
export class StoppedSendError extends Error {
  override readonly name = 'StoppedSendError';
}

async function announceSend(opts: McpRequestOptions, send: McpSend): Promise<void> {
  try {
    await opts.beforeSend?.(send);
  } catch (error) {
    throw new StoppedSendError('beforeSend stopped the request.', {
      cause: error,
    });
  }
}

function answersOf(resume: McpResume | undefined): Record<string, unknown> {
  return {
    ...(resume?.inputResponses === undefined
      ? {}
      : {
          inputResponses: resume.inputResponses,
        }),
    ...(resume?.requestState === undefined
      ? {}
      : {
          requestState: resume.requestState,
        }),
  };
}

/** Puts a round's questions to the caller, one after the other. */
async function gather(
  input: McpInputRequired,
  context: {
    readonly session: McpSession;
    readonly answer: McpAnswer;
    readonly ref: McpRequestRef;
    readonly signal: AbortSignal;
  },
): Promise<McpResume> {
  const inputResponses: Record<string, unknown> = {};
  for (const [key, request] of Object.entries(input.inputRequests)) {
    context.signal.throwIfAborted();
    inputResponses[key] = await askCaller(context.answer, request, {
      route: 'new-request',
      from: context.ref,
      open: context.session.openRequests,
      signal: context.signal,
    });
  }
  const asked = Object.keys(inputResponses).length > 0;
  if (!asked) {
    await pause(STATE_ONLY_WAIT_MS, context.signal);
  }
  return {
    round: input.round,
    ...(asked
      ? {
          inputResponses,
        }
      : {}),
    ...(input.requestState === undefined
      ? {}
      : {
          requestState: input.requestState,
        }),
  };
}

/** Sends the request once, and reads whether the server answered or asked. */
async function sendRound<S extends z.ZodType>(
  session: McpSession,
  request: RoundRequest<S>,
  opts: McpRequestOptions & {
    readonly ref: McpRequestRef;
  },
): Promise<RoundOutcome<z.output<S>>> {
  const { ref } = opts;
  const params = {
    ...request.params,
    ...answersOf(opts.resume),
  };
  if (request.method === 'tools/call') {
    await session.renewSignIn(opts.signal);
  }
  opts.signal.throwIfAborted();
  await announceSend(opts, {
    method: request.method,
    round: ref.round,
    params,
    ...(ref.idempotencyKey === undefined
      ? {}
      : {
          idempotencyKey: ref.idempotencyKey,
        }),
  });
  opts.signal.throwIfAborted();
  const answered = await session.interruptible(
    ref,
    {
      method: request.method,
      params: {
        ...params,
        _meta: request.meta(ref.round),
      },
    },
    {
      signal: opts.signal,
      ...(request.headers === undefined
        ? {}
        : {
            headers: request.headers,
          }),
      ...(opts.onProgress === undefined
        ? {}
        : {
            onProgress: opts.onProgress,
          }),
    },
  );
  const asked = InputRequiredSchema.safeParse(answered);
  if (!asked.success) {
    if (AsksSchema.safeParse(answered).success) {
      // Not a result: the request did not finish.
      throw new SdkError(
        SdkErrorCode.InvalidResult,
        `The server asked for input in a form that cannot be read: ${asked.error.message}`,
      );
    }
    return {
      kind: 'result',
      value: checkResult(request.method, request.schema, answered),
      ref,
    };
  }
  return {
    kind: 'input',
    input: {
      round: ref.round + 1,
      inputRequests: asked.data.inputRequests ?? {},
      ...(asked.data.requestState === undefined
        ? {}
        : {
            requestState: asked.data.requestState,
          }),
    },
  };
}

//#endregion

//#region Public API

/**
 * Sends a request and answers what the server asks, until it has a result.
 *
 * @throws PartlyAnsweredError when a tool call fails after the server took an
 *   answer, and asked again or replied with something unreadable.
 */
export async function sendRounds<S extends z.ZodType>(
  session: McpSession,
  request: RoundRequest<S>,
  opts: McpRequestOptions & {
    readonly returnInputRequired?: boolean;
  },
): Promise<RoundOutcome<z.output<S>>> {
  let { resume } = opts;
  /** An answer went out before, and the server asked again. */
  let tookAnswer = (resume?.round ?? 0) > 1;
  let round = 0;
  try {
    for (let answers = 0; ; answers++) {
      const ref: McpRequestRef = {
        ...request.ref,
        round: resume?.round ?? 0,
      };
      round = ref.round;
      const outcome = await sendRound(session, request, {
        ...opts,
        ref,
        resume,
      });
      if (outcome.kind === 'result' || opts.returnInputRequired === true) {
        return outcome;
      }
      tookAnswer ||= ref.round > 0;
      if (answers === MAX_ROUNDS) {
        throw new UnsupportedQuestionError(
          `The server still asked for input after ${MAX_ROUNDS} answers.`,
        );
      }
      resume = await gather(outcome.input, {
        session,
        answer: session.options.answer ?? {},
        ref,
        signal: opts.signal,
      });
    }
  } catch (error) {
    // An answered round whose reply cannot be read may have taken the answer too.
    tookAnswer ||= round > 0 && error instanceof SdkError && isUnreadable(error);
    if (!tookAnswer || request.method !== 'tools/call' || error instanceof StoppedSendError) {
      throw error;
    }
    throw new PartlyAnsweredError('The tool call failed after an answer was taken.', {
      cause: error,
    });
  }
}

//#endregion
