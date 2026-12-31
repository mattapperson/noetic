/**
 * Long-running operations over the Tasks extension (SEP-2663): status by
 * `tasks/get` (woken early by the server's own notifications), answers to
 * `input_required` by `tasks/update`, cancellation by `tasks/cancel`.
 *
 * A question the caller has a hook for (`McpOptions.answer`) goes to the hook.
 * Any other shows as the status's `request`, for `respond`. A 2025-11-25
 * server asks by a request of its own while `tasks/result` is open.
 */

import { ProtocolError } from '@modelcontextprotocol/client';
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
  isMethodNotFound,
  parseStructuredError,
  requestErrorPayload,
  toolErrorPayload,
} from './errors';
import type { McpAnswer, McpRequestRef } from './questions';
import { askCaller, canAnswer, QuestionMethod } from './questions';
import type { McpSession } from './session';
import { pause, Waker } from './timing';
import type { ToolResult, WireInputRequest, WireTaskStatus } from './wire';
import {
  EmptyResultSchema,
  McpMethod,
  McpNotification,
  TaskStatusSchema,
  ToolResultSchema,
} from './wire';

//#region Types

/** @public The slice of an MCP session `createTasks` uses. */
export type TaskSession = Pick<McpSession, 'request' | 'on'> &
  Partial<Pick<McpSession, 'isCurrent' | 'openRequests' | 'taskSource' | 'followTask'>>;

/** @public What the task client needs from its connection. */
export interface TaskContext {
  readonly session: TaskSession;
  readonly artifacts: ArtifactStore;
  /** `_meta` sent with every task request (the instance, when one server serves several). */
  readonly meta: Readonly<Record<string, unknown>>;
  readonly pollIntervalMs: number;
  /** Answers a waiting task's questions. */
  readonly answer?: McpAnswer;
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

/** The longest timer a runtime keeps: `tasks/result` answers when the task is done. */
const NEVER_MS = 2 ** 31 - 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A task's questions by key, in the one shape: a server may put a form straight in the map. */
function questionsOf(status: WireTaskStatus): Array<
  [
    string,
    WireInputRequest,
  ]
> {
  return Object.entries(status.inputRequests ?? {}).map(([key, request]) => {
    const { method, params } = request;
    return [
      key,
      typeof method === 'string'
        ? {
            method,
            ...(isRecord(params)
              ? {
                  params,
                }
              : {}),
          }
        : {
            method: BARE_FORM,
            params: request,
          },
    ];
  });
}

/** Marks a form put in the map without a method: it takes a bare answer. */
const BARE_FORM = '';

function describeQuestion({ method, params }: WireInputRequest): string {
  const message =
    typeof params?.message === 'string' ? params.message : `The server sent ${method}.`;
  return typeof params?.url === 'string' ? `${message} ${params.url}` : message;
}

function inputRequest(
  status: WireTaskStatus,
  answer: McpAnswer | undefined,
): ConnectionInputRequest | undefined {
  const entry = questionsOf(status).find(([, request]) => !canAnswer(answer, request));
  if (entry === undefined) {
    return undefined;
  }
  const [id, request] = entry;
  const schema = request.params?.requestedSchema;
  return {
    id,
    message: describeQuestion(request),
    ...(isRecord(schema)
      ? {
          schema,
        }
      : {}),
  };
}

/**
 * @public
 * A wire task status as a `ConnectionTaskStatus`. `request` is the first
 * question `answer` has no hook for.
 */
export function toTaskStatus(status: WireTaskStatus, answer?: McpAnswer): ConnectionTaskStatus {
  const request = status.status === 'input_required' ? inputRequest(status, answer) : undefined;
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
  opts: {
    readonly signal: AbortSignal;
    readonly timeoutMs?: number;
  },
): Promise<ToolResult | undefined> {
  if (ctx.session.isCurrent === true) {
    // 2026-07-28 has no `tasks/result`: `tasks/get` carries it.
    return undefined;
  }
  try {
    return await ctx.session.request(
      McpMethod.TasksResult,
      {
        taskId,
        _meta: ctx.meta,
      },
      ToolResultSchema,
      opts,
    );
  } catch (error) {
    if (isMethodNotFound(error)) {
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
    const result =
      status.result ??
      (await fetchDeferredResult(ctx, status.taskId, {
        signal,
      }));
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
      const deferred =
        status.result ??
        (await fetchDeferredResult(ctx, status.taskId, {
          signal,
        }));
      if (deferred !== undefined) {
        return {
          status: 'error',
          error: toolErrorPayload(deferred),
        };
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ProtocolError) {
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

//#region Questions

/** Times a server may refuse an answer it still asks for. */
const MAX_REFUSALS = 3;

interface UnsentAnswer {
  readonly answer: Readonly<Record<string, unknown>>;
  refusals: number;
  isSending: boolean;
}

/** Puts one task's questions to the caller while the task is followed. */
class TaskQuestions {
  /** Every question put to the caller, so that none is asked twice. */
  private readonly asked = new Set<string>();
  /** Answers the server has not said it took, and how often it refused each. */
  private readonly unsent = new Map<string, UnsentAnswer>();
  private readonly settled = new AbortController();
  private readonly signal: AbortSignal;
  private resultOpen = false;

  constructor(
    private readonly ctx: TaskContext,
    private readonly taskId: string,
    signal: AbortSignal,
    private readonly wake: () => void,
  ) {
    this.signal = AbortSignal.any([
      signal,
      this.settled.signal,
    ]);
  }

  /** Withdraws what is still unanswered. */
  close(): void {
    this.settled.abort(new Error('the task no longer waits for an answer'));
  }

  take(status: WireTaskStatus): void {
    if (status.status !== 'input_required' || this.ctx.answer === undefined) {
      return;
    }
    if (status.inputRequests === undefined) {
      this.openResult();
      return;
    }
    for (const [key, request] of questionsOf(status)) {
      const unsent = this.unsent.get(key);
      if (unsent !== undefined) {
        // Still listed, so the answer did not arrive.
        void this.deliver(key, unsent);
        continue;
      }
      if (!this.asked.has(key) && canAnswer(this.ctx.answer, request)) {
        this.asked.add(key);
        void this.answer(this.ctx.answer, key, request);
      }
    }
  }

  /** A 2025-11-25 server asks once `tasks/result` is open, and answers it when the task is done. */
  private openResult(): void {
    if (this.resultOpen || this.ctx.session.isCurrent === true) {
      return;
    }
    this.resultOpen = true;
    void fetchDeferredResult(this.ctx, this.taskId, {
      signal: this.signal,
      timeoutMs: NEVER_MS,
    }).then(
      (result) => {
        // Not asked for again: the task is done, or the server has no `tasks/result`.
        if (result !== undefined) {
          this.wake();
        }
      },
      () => {
        this.resultOpen = false;
      },
    );
  }

  private async answer(hooks: McpAnswer, key: string, request: WireInputRequest): Promise<void> {
    const { session } = this.ctx;
    const from: McpRequestRef | undefined = session.taskSource?.(this.taskId);
    try {
      const answered = await askCaller(hooks, request, {
        route: 'task-update',
        open: session.openRequests ?? [],
        signal: this.signal,
        ...(from === undefined
          ? {}
          : {
              from,
            }),
      });
      const unsent: UnsentAnswer = {
        answer: answered,
        refusals: 0,
        isSending: false,
      };
      this.unsent.set(key, unsent);
      await this.deliver(key, unsent);
    } catch {
      await this.giveUp();
    }
  }

  /** Sends an answer. One that may not have arrived stays, for as long as the server asks. */
  private async deliver(key: string, unsent: UnsentAnswer): Promise<void> {
    if (unsent.isSending) {
      return;
    }
    unsent.isSending = true;
    try {
      await updateTask(this.ctx, this.taskId, {
        [key]: unsent.answer,
      });
      this.unsent.delete(key);
      this.wake();
    } catch (error) {
      unsent.refusals += error instanceof ProtocolError ? 1 : 0;
      if (unsent.refusals >= MAX_REFUSALS) {
        await this.giveUp();
      }
    } finally {
      unsent.isSending = false;
    }
  }

  /** Nobody will answer the task, so it would wait for good. */
  private async giveUp(): Promise<void> {
    if (this.signal.aborted) {
      return;
    }
    await cancelTask(this.ctx, this.taskId).catch(() => {});
    this.wake();
  }
}

async function updateTask(
  ctx: TaskContext,
  taskId: string,
  inputResponses: Readonly<Record<string, unknown>>,
): Promise<void> {
  await ctx.session.request(
    McpMethod.TasksUpdate,
    {
      taskId,
      inputResponses,
      _meta: ctx.meta,
    },
    EmptyResultSchema,
  );
}

async function cancelTask(ctx: TaskContext, taskId: string): Promise<void> {
  await ctx.session.request(
    McpMethod.TasksCancel,
    {
      taskId,
      _meta: ctx.meta,
    },
    EmptyResultSchema,
  );
}

/** What a person typed in a form, as the server takes it: an `ElicitResult`. */
function elicitAnswer(answer: unknown): unknown {
  if (isRecord(answer) && typeof answer.action === 'string') {
    return answer;
  }
  if (!isRecord(answer)) {
    throw new Error('A form takes an object of answers, or { action, content }.');
  }
  return {
    action: 'accept',
    content: answer,
  };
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
      return toTaskStatus(await fetchStatus(taskId, opts.signal), ctx.answer);
    },
    async result(taskId, opts): Promise<McpResult<CallOutcome>> {
      const waker = new Waker();
      const heard = (params: Readonly<Record<string, unknown>>): void => {
        if (params.taskId === taskId) {
          waker.fire();
        }
      };
      const offs = [
        ctx.session.on(McpNotification.TaskStatus, heard),
        ctx.session.on(McpNotification.TaskChanged, heard),
      ];
      let unfollow: (() => void) | undefined;
      const questions = new TaskQuestions(ctx, taskId, opts.signal, () => waker.fire());
      try {
        let last = '';
        for (;;) {
          const { next } = waker;
          const status = await fetchStatus(taskId, opts.signal);
          const reported = toTaskStatus(status, ctx.answer);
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
          // Only now: beside the first read, both could renew an expired token with one refresh token.
          unfollow ??= ctx.session.followTask?.(taskId);
          questions.take(status);
          await pause(
            status.pollIntervalMs ?? status.pollInterval ?? ctx.pollIntervalMs,
            opts.signal,
            next,
          );
        }
      } finally {
        questions.close();
        unfollow?.();
        for (const off of offs) {
          off();
        }
      }
    },
    async cancel(taskId): Promise<void> {
      await cancelTask(ctx, taskId);
    },
    async respond(taskId, requestId, answer): Promise<void> {
      // The status says what kind of answer the question takes.
      const status = await fetchStatus(taskId, new AbortController().signal);
      const question = questionsOf(status).find(([key]) => key === requestId)?.[1];
      await updateTask(ctx, taskId, {
        [requestId]: question?.method === QuestionMethod.Elicit ? elicitAnswer(answer) : answer,
      });
    },
  };
}

//#endregion
