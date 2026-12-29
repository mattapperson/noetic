/**
 * Long-running operations over the Tasks extension (SEP-2663): status by
 * `tasks/get` (woken early by `notifications/tasks/status`), answers to
 * `input_required` by `tasks/update`, cancellation by `tasks/cancel`.
 */

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type {
  ArtifactStore,
  CallOutcome,
  CallResult,
  ConnectionErrorPayload,
  ConnectionInputRequest,
  ConnectionTaskStatus,
  ConnectionTasks,
} from '@noetic-tools/types';
import { toolResultOutput } from './content';
import {
  connectionError,
  parseStructuredError,
  requestErrorPayload,
  toolErrorPayload,
} from './errors';
import type { McpSession } from './session';
import { pause, Waker } from './timing';
import type { ToolResult, WireTaskStatus } from './wire';
import {
  EmptyResultSchema,
  McpMethod,
  McpNotification,
  TaskStatusSchema,
  ToolResultSchema,
} from './wire';

//#region Types

/** @public The slice of an MCP session `createTasks` uses. */
export type TaskSession = Pick<McpSession, 'request' | 'on'>;

/** @public What the task client needs from its connection. */
export interface TaskContext {
  readonly session: TaskSession;
  readonly artifacts: ArtifactStore;
  /** `_meta` sent with every task request (the instance, when one server serves several). */
  readonly meta: Readonly<Record<string, unknown>>;
  readonly pollIntervalMs: number;
}

/** @public A connection's result that may carry the MCP result it was read from. */
export type McpResult<T extends CallResult> =
  | Exclude<
      T,
      {
        readonly status: 'ok';
      }
    >
  | {
      readonly status: 'ok';
      readonly output: unknown;
      /** The tool result as the server sent it, not scrubbed of secrets. Present when `includeRaw` asked for it. */
      readonly raw?: ToolResult;
    };

/** @public `ConnectionTasks` whose results can carry the raw MCP result. */
export interface McpTasks extends ConnectionTasks {
  result(
    taskId: string,
    opts: Parameters<ConnectionTasks['result']>[1] & {
      readonly includeRaw?: boolean;
    },
  ): Promise<McpResult<CallOutcome>>;
}

//#endregion

//#region Helpers

function inputRequest(status: WireTaskStatus): ConnectionInputRequest | undefined {
  const [entry] = Object.entries(status.inputRequests ?? {});
  if (entry === undefined) {
    return undefined;
  }
  const [id, request] = entry;
  return {
    id,
    message: request.message,
    ...(request.requestedSchema === undefined
      ? {}
      : {
          schema: request.requestedSchema,
        }),
  };
}

/** @public A wire task status as a `ConnectionTaskStatus`. */
export function toTaskStatus(status: WireTaskStatus): ConnectionTaskStatus {
  const request = status.status === 'input_required' ? inputRequest(status) : undefined;
  return {
    taskId: status.taskId,
    state: status.status,
    ...(status.statusMessage === undefined
      ? {}
      : {
          message: status.statusMessage,
        }),
    ...(status.progress === undefined
      ? {}
      : {
          progress: status.progress,
        }),
    ...(request === undefined
      ? {}
      : {
          request,
        }),
  };
}

/** A successful tool result as an `ok` result, with the MCP result beside it when `includeRaw`. */
export async function okResult(
  result: ToolResult,
  artifacts: ArtifactStore,
  includeRaw = false,
): Promise<McpResult<never>> {
  return {
    status: 'ok',
    output: await toolResultOutput(result, artifacts),
    ...(includeRaw
      ? {
          raw: result,
        }
      : {}),
  };
}

function failedTaskError(status: WireTaskStatus): ConnectionErrorPayload {
  const fallback = status.error?.message ?? status.statusMessage ?? 'The task failed.';
  return parseStructuredError(status.error, fallback) ?? connectionError('unavailable', fallback);
}

async function fetchDeferredResult(
  ctx: TaskContext,
  taskId: string,
  signal: AbortSignal,
): Promise<ToolResult | undefined> {
  try {
    return await ctx.session.request(
      McpMethod.TasksResult,
      {
        taskId,
        _meta: ctx.meta,
      },
      ToolResultSchema,
      {
        signal,
      },
    );
  } catch (error) {
    if (error instanceof McpError && error.code === ErrorCode.MethodNotFound) {
      return undefined;
    }
    throw error;
  }
}

async function outcomeOf(params: {
  ctx: TaskContext;
  status: WireTaskStatus;
  signal: AbortSignal;
  includeRaw: boolean | undefined;
}): Promise<McpResult<CallOutcome>> {
  const { ctx, status, signal, includeRaw } = params;
  if (status.status === 'completed') {
    const result = status.result ?? (await fetchDeferredResult(ctx, status.taskId, signal));
    if (result?.isError === true) {
      return {
        status: 'error',
        error: toolErrorPayload(result),
      };
    }
    if (result === undefined) {
      return {
        status: 'ok',
        output: null,
      };
    }
    return okResult(result, ctx.artifacts, includeRaw);
  }
  if (status.status === 'failed') {
    if (status.error !== undefined) {
      return {
        status: 'error',
        error: failedTaskError(status),
      };
    }
    try {
      const deferred = status.result ?? (await fetchDeferredResult(ctx, status.taskId, signal));
      if (deferred !== undefined) {
        return {
          status: 'error',
          error: toolErrorPayload(deferred),
        };
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof McpError) {
        const structured = parseStructuredError(error.data, error.message);
        return {
          status: 'error',
          error: structured ?? requestErrorPayload(error),
        };
      }
      throw error;
    }
    return {
      status: 'error',
      error: failedTaskError(status),
    };
  }
  return {
    status: 'error',
    error: connectionError('cancelled', status.statusMessage ?? 'The task was cancelled.'),
  };
}

function isTerminal(status: WireTaskStatus): boolean {
  return (
    status.status === 'completed' || status.status === 'failed' || status.status === 'cancelled'
  );
}

function progressKey(status: ConnectionTaskStatus): string {
  return JSON.stringify(status);
}

//#endregion

//#region Public API

/** @public `ConnectionTasks` over one MCP session. */
export function createTasks(ctx: TaskContext): McpTasks {
  const fetchStatus = async (taskId: string, signal: AbortSignal): Promise<WireTaskStatus> =>
    ctx.session.request(
      McpMethod.TasksGet,
      {
        taskId,
        _meta: ctx.meta,
      },
      TaskStatusSchema,
      {
        signal,
      },
    );

  return {
    async get(taskId, opts): Promise<ConnectionTaskStatus> {
      return toTaskStatus(await fetchStatus(taskId, opts.signal));
    },
    async result(taskId, opts): Promise<McpResult<CallOutcome>> {
      const waker = new Waker();
      const off = ctx.session.on(McpNotification.TaskStatus, (params) => {
        if (params.taskId === taskId) {
          waker.fire();
        }
      });
      try {
        let last = '';
        for (;;) {
          const status = await fetchStatus(taskId, opts.signal);
          const reported = toTaskStatus(status);
          const key = progressKey(reported);
          if (key !== last) {
            last = key;
            opts.onProgress?.(reported);
          }
          if (isTerminal(status)) {
            return outcomeOf({
              ctx,
              status,
              signal: opts.signal,
              includeRaw: opts.includeRaw,
            });
          }
          await pause(status.pollInterval ?? ctx.pollIntervalMs, opts.signal, waker.next);
        }
      } finally {
        off();
      }
    },
    async cancel(taskId): Promise<void> {
      await ctx.session.request(
        McpMethod.TasksCancel,
        {
          taskId,
          _meta: ctx.meta,
        },
        EmptyResultSchema,
      );
    },
    async respond(taskId, requestId, answer): Promise<void> {
      await ctx.session.request(
        McpMethod.TasksUpdate,
        {
          taskId,
          inputResponses: {
            [requestId]: answer,
          },
          _meta: ctx.meta,
        },
        EmptyResultSchema,
      );
    },
  };
}

//#endregion
