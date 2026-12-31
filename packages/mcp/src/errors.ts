/**
 * Error mapping (spec 36 § Errors). A server refuses an operation with an MCP
 * tool error whose `structuredContent` is `{ code, message, details? }`; the
 * bridge passes that through as a `ConnectionErrorPayload`. A tool error
 * without one (a server that speaks no profile) and protocol failures are
 * mapped onto the nearest code, never dropped.
 */

import {
  InsufficientScopeError,
  OAuthError,
  OAuthErrorCode,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import type { ConnectionErrorPayload } from '@noetic-tools/types';
import {
  ConnectionErrorCode,
  ConnectionErrorPayloadSchema,
  NoeticErrorImpl,
} from '@noetic-tools/types';
import { z } from 'zod';
import { toolResultText } from './content';
import type { ToolResult } from './wire';

//#region Helpers

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set(Object.values(ConnectionErrorCode));

function isKnownCode(code: string): code is ConnectionErrorCode {
  return KNOWN_ERROR_CODES.has(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRawCode(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function withCandidates(payload: ConnectionErrorPayload): ConnectionErrorPayload {
  if (payload.code !== 'ambiguous' || Array.isArray(payload.details?.candidates)) {
    return payload;
  }
  return {
    ...payload,
    details: {
      ...(payload.details ?? {}),
      candidates: [],
    },
  };
}

/**
 * Parses a server-supplied structured error object (`{ code?, message?, details? }`),
 * preserving known codes, `details`, and non-retryable semantics instead of silently
 * downgrading unrecognized host error codes to `'unavailable'`.
 */
export function parseStructuredError(
  raw: unknown,
  fallbackMessage?: string,
): ConnectionErrorPayload | undefined {
  const parsed = ConnectionErrorPayloadSchema.safeParse(raw);
  if (parsed.success) {
    return withCandidates(parsed.data);
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  const ownMessage =
    typeof raw.message === 'string' && raw.message.length > 0 ? raw.message : undefined;
  const message = ownMessage ?? fallbackMessage;
  if (message === undefined) {
    return undefined;
  }
  const details = isRecord(raw.details) ? raw.details : undefined;
  const rawCode = readRawCode(raw.code);
  if (rawCode !== undefined) {
    if (isKnownCode(rawCode)) {
      return withCandidates(connectionError(rawCode, message, details));
    }
    return connectionError('outcome_unknown', message, {
      ...details,
      originalCode: rawCode,
    });
  }
  if (ownMessage !== undefined && details !== undefined) {
    return connectionError(
      details.retryable === false ? 'outcome_unknown' : 'unavailable',
      ownMessage,
      details,
    );
  }
  return undefined;
}

//#endregion

//#region Public API

/** @public Builds a `ConnectionErrorPayload`. */
export function connectionError(
  code: ConnectionErrorPayload['code'],
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ConnectionErrorPayload {
  return {
    code,
    message,
    ...(details === undefined
      ? {}
      : {
          details,
        }),
  };
}

/**
 * @public
 * The `ConnectionErrorPayload` of a tool error. A structured payload is used
 * as sent (an `ambiguous` one always carries a `details.candidates` list); an
 * unrecognized structured error code maps to `outcome_unknown` with
 * `details.originalCode` preserved; an unstructured error is `unavailable`,
 * with the server's text as the message and its content under `details.content`.
 */
export function toolErrorPayload(result: ToolResult): ConnectionErrorPayload {
  const text = toolResultText(result);
  const structured = parseStructuredError(result.structuredContent, text === '' ? undefined : text);
  if (structured !== undefined) {
    return structured;
  }
  return connectionError('unavailable', text === '' ? 'The server reported an error.' : text, {
    content: result.content ?? [],
  });
}

/**
 * @public
 * Whether a failed request may have run:
 *
 * - `'not_sent'`: it never left.
 * - `'refused'`: the server turned it away before running it.
 * - `'answered'`: the server ran it as far as answering with an error.
 * - `'unknown'`: it was sent, and no answer came. Do not send it again blindly.
 */
export type McpDelivery = 'not_sent' | 'refused' | 'answered' | 'unknown';

/** @public A `tools/call` that the transport would have sent a second time, and did not. */
export class ToolCallRefusedError extends Error {
  override readonly name = 'ToolCallRefusedError';
  /** The status the server answered the first send with, if it answered. */
  readonly status?: number;

  constructor(status?: number) {
    super(
      status === undefined
        ? 'The tool call was sent once and got no answer. It was not sent again.'
        : `The server answered the tool call with HTTP ${status}. It was sent once, and not again.`,
    );
    if (status !== undefined) {
      this.status = status;
    }
  }
}

/** The server asked for something `McpOptions.answer` has no hook for, or kept asking. */
export class UnsupportedQuestionError extends Error {
  override readonly name = 'UnsupportedQuestionError';
}

/** A hook of `McpOptions.answer` threw: the request it would have answered goes no further. */
export class UnansweredQuestionError extends Error {
  override readonly name = 'UnansweredQuestionError';
}

/**
 * A tool call failed after the server had taken an answer to an earlier
 * question, and asked again or replied with something unreadable. `cause` is the failure. What the server did with
 * the answer is unknown, so the call cannot count as one that never ran.
 */
export class PartlyAnsweredError extends Error {
  override readonly name = 'PartlyAnsweredError';
}

/** What a fetch fails with when no connection was made, in Node and in Bun. */
const UNREACHED_CODES: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ConnectionRefused',
  'FailedToOpenSocket',
]);

const HEADER_MISMATCH = -32020;

function neverReached(error: Error): boolean {
  const causes: unknown[] = [
    error,
    error.cause,
  ];
  return causes.some((cause) => isRecord(cause) && UNREACHED_CODES.has(cause.code));
}

function delivered(delivery: McpDelivery): Record<string, unknown> {
  return {
    delivery,
  };
}

const PROTOCOL_ERROR_CODES: Readonly<Record<number, ConnectionErrorCode>> = {
  [ProtocolErrorCode.InvalidParams]: 'malformed',
  [HEADER_MISMATCH]: 'malformed',
  [ProtocolErrorCode.MethodNotFound]: 'undeclared',
  [ProtocolErrorCode.ResourceNotFound]: 'not_found',
  [ProtocolErrorCode.MissingRequiredClientCapability]: 'unsupported',
  [ProtocolErrorCode.UrlElicitationRequired]: 'permission_denied',
};

/** Errors a server gives before it runs anything. */
const REFUSAL_CODES: ReadonlySet<number> = new Set([
  HEADER_MISMATCH,
  ProtocolErrorCode.MethodNotFound,
  ProtocolErrorCode.MissingRequiredClientCapability,
  ProtocolErrorCode.UnsupportedProtocolVersion,
  ProtocolErrorCode.UrlElicitationRequired,
]);

function protocolErrorPayload(error: ProtocolError): ConnectionErrorPayload {
  const elicitations =
    error.code === ProtocolErrorCode.UrlElicitationRequired && isRecord(error.data)
      ? error.data.elicitations
      : undefined;
  return connectionError(PROTOCOL_ERROR_CODES[error.code] ?? 'unavailable', error.message, {
    ...delivered(REFUSAL_CODES.has(error.code) ? 'refused' : 'answered'),
    ...(elicitations === undefined
      ? {}
      : {
          elicitations,
        }),
  });
}

/** Whether a status says the request was turned away unread: see another place, or a fault of its own. */
function isRefusal(status: number): boolean {
  // A 301, 302 or 303 may follow the work: it says where to look, not to send again.
  return status === 307 || status === 308 || (status >= 400 && status < 500 && status !== 408);
}

function httpErrorPayload(status: number, message: string): ConnectionErrorPayload {
  if (status === 401 || status === 403) {
    return connectionError('permission_denied', message, delivered('refused'));
  }
  if (status === 429) {
    return connectionError('rate_limited', message, delivered('refused'));
  }
  return connectionError(
    'unavailable',
    message,
    delivered(isRefusal(status) ? 'refused' : 'unknown'),
  );
}

const UNSENT_CODES: ReadonlySet<unknown> = new Set([
  SdkErrorCode.NotConnected,
  SdkErrorCode.NotInitialized,
  SdkErrorCode.CapabilityNotSupported,
  SdkErrorCode.MethodNotSupportedByProtocolVersion,
]);

/** The server answered, with something the bridge cannot read. */
const UNREADABLE_CODES: ReadonlySet<unknown> = new Set([
  SdkErrorCode.InvalidResult,
  SdkErrorCode.UnsupportedResultType,
]);

function sdkDelivery(code: SdkErrorCode): McpDelivery {
  if (UNSENT_CODES.has(code)) {
    return 'not_sent';
  }
  return UNREADABLE_CODES.has(code) ? 'answered' : 'unknown';
}

/** Whether the server answered with something the bridge cannot read. */
export function isUnreadable(error: SdkError): boolean {
  return UNREADABLE_CODES.has(error.code);
}

/** Whether a server answered a request because its `Mcp-Param-*` headers did not match its tool. */
export function isHeaderMismatch(error: unknown): boolean {
  const failure = error instanceof PartlyAnsweredError ? error.cause : error;
  return failure instanceof ProtocolError && failure.code === HEADER_MISMATCH;
}

/** A read has one parameter, the URI, and 2026-07-28 calls one that names nothing an invalid parameter. */
export function readFailure(error: unknown): unknown {
  return error instanceof ProtocolError && error.code === ProtocolErrorCode.InvalidParams
    ? new ProtocolError(ProtocolErrorCode.ResourceNotFound, error.message)
    : error;
}

const ErrorAnswerSchema = z.object({
  jsonrpc: z.literal('2.0'),
  error: z.object({
    code: z.number(),
    message: z.string(),
    data: z.unknown().optional(),
  }),
});

/**
 * A server's word that it does not know a method, read from the 404 that
 * 2026-07-28 sends it with over HTTP. Any other error comes back as it is.
 */
export function answeredError(error: unknown): unknown {
  if (
    !(error instanceof SdkHttpError) ||
    error.status !== 404 ||
    typeof error.data.text !== 'string'
  ) {
    return error;
  }
  try {
    const { code, message, data } = ErrorAnswerSchema.parse(JSON.parse(error.data.text)).error;
    return code === ProtocolErrorCode.MethodNotFound
      ? new ProtocolError(code, message, data)
      : error;
  } catch {
    return error;
  }
}

/** What an authorization server answers when it may take the same sign-in later. */
const TEMPORARY_CODES: ReadonlySet<string> = new Set([
  OAuthErrorCode.ServerError,
  OAuthErrorCode.TemporarilyUnavailable,
  OAuthErrorCode.TooManyRequests,
]);

/** Whether a request failed because a person must sign in, or the client's own sign-in was refused. */
export function isSignInRefused(error: unknown): boolean {
  if (error instanceof OAuthError) {
    return !TEMPORARY_CODES.has(error.code);
  }
  return (
    error instanceof UnauthorizedError || (error instanceof SdkHttpError && error.status === 401)
  );
}

/** Whether a server does not know a method. */
export function isMethodNotFound(error: unknown): boolean {
  return error instanceof ProtocolError && error.code === ProtocolErrorCode.MethodNotFound;
}

/**
 * @public
 * The `ConnectionErrorPayload` of a failed request. Invalid params are
 * `malformed`, an unknown method is `undeclared`, a missing resource is
 * `not_found`, a refused sign-in or a link to visit first
 * (`details.elicitations`) is `permission_denied`, and everything else
 * (timeouts, a closed connection, internal errors) is `unavailable`.
 * `details.delivery` says whether the request may have run (`McpDelivery`).
 *
 * A tool call that fails after the server took an answer, and asked again or
 * replied with something unreadable, is `outcome_unknown`, with the code it would have had in `details.originalCode`.
 */
export function requestErrorPayload(error: unknown): ConnectionErrorPayload {
  if (error instanceof PartlyAnsweredError) {
    const { code, message, details } = requestErrorPayload(error.cause);
    return connectionError('outcome_unknown', message, {
      ...details,
      originalCode: code,
    });
  }
  if (error instanceof ProtocolError) {
    return protocolErrorPayload(error);
  }
  if (error instanceof ToolCallRefusedError) {
    return error.status === undefined
      ? connectionError('unavailable', error.message, delivered('unknown'))
      : httpErrorPayload(error.status, error.message);
  }
  if (error instanceof SdkHttpError) {
    return httpErrorPayload(error.status, error.message);
  }
  if (error instanceof UnauthorizedError || error instanceof InsufficientScopeError) {
    return connectionError('permission_denied', error.message, delivered('refused'));
  }
  if (error instanceof OAuthError) {
    // The bridge signs in when a server has turned the request away.
    return connectionError(
      isSignInRefused(error) ? 'permission_denied' : 'unavailable',
      error.message,
      delivered('refused'),
    );
  }
  if (error instanceof UnsupportedQuestionError) {
    return connectionError('unsupported', error.message, delivered('answered'));
  }
  if (error instanceof UnansweredQuestionError) {
    return connectionError('cancelled', error.message, delivered('answered'));
  }
  if (error instanceof SdkError) {
    return connectionError('unavailable', error.message, delivered(sdkDelivery(error.code)));
  }
  if (error instanceof Error) {
    return connectionError(
      'unavailable',
      error.message,
      delivered(neverReached(error) ? 'not_sent' : 'unknown'),
    );
  }
  return connectionError('unavailable', String(error), delivered('unknown'));
}

/** @public A `connection_unavailable` NoeticError. */
export function unavailable(connection: string, reason: string): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'connection_unavailable',
    connection,
    reason,
  });
}

/** @public Rethrows the signal's reason when it is aborted. */
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
  }
}

//#endregion
