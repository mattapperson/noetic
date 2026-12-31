/**
 * One MCP session: the SDK client, its transport, the version agreed with the
 * server under a deadline, paginated discovery of tools, resources and events,
 * the server's questions while a request is open, and a dispatcher for the
 * notifications.
 */

import type { ProgressNotification, Transport } from '@modelcontextprotocol/client';
import {
  Client,
  LOG_LEVEL_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { z } from 'zod';
import type { ChangeFilter } from './change-listener';
import { ChangeListener } from './change-listener';
import type { McpOptions, McpServerTarget } from './config';
import {
  DEFAULT_MCP_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  isStdioTarget,
  isTransportTarget,
} from './config';
import { Deadlines } from './deadlines';
import type { ServedParts } from './declaration';
import { hasDeclaration } from './declaration';
import { answeredError, isSignInRefused, UnsupportedQuestionError } from './errors';
import type { EventInfo } from './events-wire';
import { EVENTS_EXTENSION, EventListSchema, EventsMethod } from './events-wire';
import { hasValidParamHeaders } from './param-headers';
import type { McpAnswer, McpAnswerRoute, McpRequestRef } from './questions';
import { askCaller, QuestionMethod, questionCapabilities, relatedTask } from './questions';
import { signInExtensions } from './sign-in';
import { isSseTransport } from './sse-transport';
import { orAborted } from './timing';
import type { TransportHooks } from './transports';
import { createTransport } from './transports';
import { isUiUri, toolUi, UI_EXTENSION, UI_RESOURCE_MIME_TYPE } from './ui';
import type { McpProtocolVersion } from './versions';
import { CURRENT_PROTOCOL_VERSION, handshakeVersions, MCP_PROTOCOL_VERSIONS } from './versions';
import type { PromptInfo, ResourceInfo, ResourceTemplate, ToolInfo } from './wire';
import {
  EmptyResultSchema,
  McpMethod,
  McpNotification,
  PromptListSchema,
  ResourceListSchema,
  ResourceTemplateListSchema,
  TASKS_EXTENSION,
  ToolListSchema,
} from './wire';

//#region Types

/** @public A handler for one notification method. */
export type NotificationHandler = (params: Readonly<Record<string, unknown>>) => void;

/** @public A server's progress on a request. */
export type Progress = Omit<ProgressNotification['params'], 'progressToken' | '_meta'>;

/** @public Options for one raw request. */
export interface SessionRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** HTTP headers for this request alone. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly onProgress?: (progress: Progress) => void;
}

/** @public Which server a connection reached, and how it speaks. */
export interface McpServerInfo {
  /** The protocol version in use. */
  readonly protocolVersion: string;
  readonly name?: string;
  readonly version?: string;
  /** The server's instructions for a model: untrusted text. */
  readonly instructions?: string;
  /** The server's declared capabilities. */
  readonly capabilities: Readonly<Record<string, unknown>>;
  /** How this server takes an answer to a question it asks during a request. */
  readonly answers: Exclude<McpAnswerRoute, 'task-update'>;
}

/** What `McpSession.open` is told besides the target. */
export interface OpenHooks extends TransportHooks {
  /** The server is known to be an older one, so it is not asked for its versions first. */
  readonly handshake?: boolean;
}

/** A request on its way, for a question that interrupts it. */
interface Flight {
  /** The task it asks about. */
  readonly taskId: unknown;
  /** Settles when it ends. */
  readonly ended: Promise<void>;
  /** Our side ended it: its caller gave it up, or it timed out. */
  wasCut: boolean;
}

/** One resource the server was asked to report on, and who hears of it. */
interface Watch {
  readonly ready: Promise<void>;
  listeners: number;
}

//#endregion

//#region Constants

const DEFAULT_CLIENT_INFO = {
  name: 'noetic-mcp',
  version: '1.0.0',
};

/** Pages read per list before discovery gives up on a server that never stops paginating. */
const MAX_PAGES = 100;

/** Pages of `resources/list` read for the UI resources of a server that declared no profile. */
const MAX_UI_PAGES = 5;

/** The longest an older stdio server that ignores `server/discover` holds up connecting. */
const PROBE_TIMEOUT_MS = 4e3;

/** How long discovery waits for a server to confirm it will say what changes. */
const LISTEN_WAIT_MS = 2e3;

/** The longest closing waits for a server to hear that its session is over. */
const END_SESSION_MS = 1e3;

/** Tasks whose tool call is remembered, for a question that names one. */
const TASK_LIMIT = 1e3;

/** How long an ended access token that the server still takes is left before the next check. */
const RENEWAL_RETRY_MS = 30e3;

/** The longest timer a runtime keeps: the session keeps its own (`Deadlines`). */
const NEVER_MS = 2 ** 31 - 1;

//#endregion

//#region Helpers

async function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([
      work,
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @throws SdkError (`InvalidResult`) when a server's result is not what `method` answers with. */
export function checkResult<S extends z.ZodType>(
  method: string,
  schema: S,
  value: unknown,
): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new SdkError(
      SdkErrorCode.InvalidResult,
      `Invalid result for ${method}: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

/** The versions to open with: ask first, or go straight to one side of the 2026-07-28 change. */
function negotiation(
  offered: ReadonlyArray<McpProtocolVersion>,
  opts: {
    readonly handshake: boolean;
    readonly timeoutMs: number;
  },
): NonNullable<ConstructorParameters<typeof Client>[1]> {
  const older = handshakeVersions(offered);
  if (opts.handshake || !offered.includes(CURRENT_PROTOCOL_VERSION)) {
    return {
      supportedProtocolVersions: older,
      versionNegotiation: {
        mode: 'legacy',
      },
    };
  }
  if (older.length === 0) {
    return {
      supportedProtocolVersions: [
        CURRENT_PROTOCOL_VERSION,
      ],
      versionNegotiation: {
        mode: {
          pin: CURRENT_PROTOCOL_VERSION,
        },
      },
    };
  }
  return {
    supportedProtocolVersions: [
      CURRENT_PROTOCOL_VERSION,
      ...older,
    ],
    versionNegotiation: {
      mode: 'auto',
      probe: {
        timeoutMs: opts.timeoutMs,
      },
    },
  };
}

function buildClient(
  target: McpServerTarget,
  options: McpOptions,
  negotiated: NonNullable<ConstructorParameters<typeof Client>[1]>,
): Client {
  const client = new Client(options.clientInfo ?? DEFAULT_CLIENT_INFO, {
    ...negotiated,
    // Rounds are this package's own, so that a caller can record each send.
    inputRequired: {
      autoFulfill: false,
    },
    capabilities: {
      ...questionCapabilities(options.answer),
      extensions: {
        [TASKS_EXTENSION]: {},
        [EVENTS_EXTENSION]: {},
        ...signInExtensions(target),
        ...(options.enableUiExtension === true
          ? {
              [UI_EXTENSION]: {
                mimeTypes: [
                  UI_RESOURCE_MIME_TYPE,
                ],
              },
            }
          : {}),
      },
    },
  });
  client.acceptResultType(McpMethod.ToolsCall, 'task');
  return client;
}

/** The questions a caller has hooks for, by method. */
function answeredMethods(answer: McpAnswer): string[] {
  return [
    ...(answer.form === undefined && answer.url === undefined
      ? []
      : [
          QuestionMethod.Elicit,
        ]),
    ...(answer.sampling === undefined && answer.samplingWithTools === undefined
      ? []
      : [
          QuestionMethod.Sample,
        ]),
    ...(answer.roots === undefined
      ? []
      : [
          QuestionMethod.Roots,
        ]),
  ];
}

//#endregion

//#region Session

const StreamResultSchema = z.looseObject({});

/** @public A live MCP session. */
export class McpSession {
  readonly client: Client;
  readonly transport: Transport;
  readonly options: McpOptions;
  /** Resolves with the reason once the session closes. */
  readonly closed: Promise<{
    reason: string;
  }>;
  private readonly handlers = new Map<string, Set<NotificationHandler>>();
  /** What `events/list` last answered: what a server with no declaration keeps when it cannot be asked again. */
  private listedEvents: EventInfo[] = [];
  /** The `ui://` resources last listed for a server with no declaration, likewise. */
  private listedUi: ResourceInfo[] = [];
  private readonly deadlines = new Deadlines();
  private readonly lifetime = new AbortController();
  /** Requests a question may interrupt, while they wait for an answer. */
  private readonly open = new Set<McpRequestRef>();
  /** The tool call each task came from. */
  private readonly tasks = new Map<string, McpRequestRef>();
  private readonly flights = new Set<Flight>();
  private readonly watched = new Map<string, Watch>();
  /** The last subscribe or unsubscribe of each resource, as an older server must get them in order. */
  private readonly turns = new Map<string, Promise<void>>();
  private listener: ChangeListener | undefined;
  private tokenExpiresAt: number | undefined;
  private renewal: Promise<void> | undefined;
  private closeReason: string | undefined;
  /** The server said it no longer has the session. */
  private isGone = false;
  private settleClosed: (value: { reason: string }) => void = () => {};

  private constructor(client: Client, transport: Transport, options: McpOptions) {
    this.client = client;
    this.transport = transport;
    this.options = options;
    this.closed = new Promise((resolve) => {
      this.settleClosed = resolve;
    });
    client.onclose = () => {
      this.markClosed('the MCP session closed');
    };
    client.fallbackNotificationHandler = async (notification) => {
      this.dispatch(notification.method, notification.params);
    };
    this.answerQuestions(options.answer ?? {});
  }

  /**
   * @public
   * Starts a transport, agrees on a version within the budget, and returns the
   * open session. On failure the transport is closed before rethrowing.
   *
   * A server is asked for its versions first (`server/discover`), and one that
   * does not know the question is opened with `initialize` on the same
   * connection. A server that closes the connection over it is opened once
   * more, with `initialize` alone.
   */
  static async open(
    target: McpServerTarget,
    options: McpOptions,
    signal: AbortSignal,
    hooks: OpenHooks = {},
  ): Promise<McpSession> {
    const older = handshakeVersions(options.protocolVersions);
    try {
      return await McpSession.attempt(target, options, signal, hooks);
    } catch (error) {
      const undecided =
        error instanceof SdkError && error.code === SdkErrorCode.EraNegotiationFailed;
      if (!undecided || older.length === 0 || hooks.handshake === true || signal.aborted) {
        throw error;
      }
      return await McpSession.attempt(target, options, signal, {
        ...hooks,
        handshake: true,
      }).catch(() => {
        throw error;
      });
    }
  }

  private static async attempt(
    target: McpServerTarget,
    options: McpOptions,
    signal: AbortSignal,
    hooks: OpenHooks,
  ): Promise<McpSession> {
    signal.throwIfAborted();
    let session: McpSession | undefined;
    let expiresAt: number | undefined;
    const transport = await createTransport(target, {
      ...hooks,
      onAccessToken: (at) => {
        expiresAt = at;
        if (session !== undefined) {
          session.tokenExpiresAt = at;
        }
      },
    });
    const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const local = isStdioTarget(target) || isTransportTarget(target);
    const client = buildClient(
      target,
      options,
      negotiation(options.protocolVersions ?? MCP_PROTOCOL_VERSIONS, {
        // HTTP+SSE is the transport of 2024-11-05, and no later version has it.
        handshake: hooks.handshake === true || (!local && target.type === 'sse'),
        timeoutMs: local ? Math.min(PROBE_TIMEOUT_MS, timeoutMs * 0.4) : timeoutMs,
      }),
    );
    session = new McpSession(client, transport, options);
    session.tokenExpiresAt = expiresAt;
    const opened = session;
    const onAbort = (): void => {
      void opened.close('aborted');
    };
    signal.addEventListener('abort', onAbort, {
      once: true,
    });
    try {
      await withDeadline(client.connect(transport), timeoutMs, 'Connecting to the MCP server');
      opened.setLogLevel();
      return opened;
    } catch (error) {
      await opened.close('handshake failed');
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Whether the server speaks a version with no handshake: 2026-07-28 or later. */
  get isCurrent(): boolean {
    return this.client.getProtocolEra() === 'modern';
  }

  /** Whether each request is an HTTP request of its own that a proxy may route by its headers. */
  get mirrorsArguments(): boolean {
    return this.isCurrent && this.transport.hasPerRequestStream === true;
  }

  /** @public Which server this is, and how it speaks. */
  get server(): McpServerInfo {
    const info = this.client.getServerVersion();
    const instructions = this.client.getInstructions();
    return {
      protocolVersion: this.client.getNegotiatedProtocolVersion() ?? '',
      ...(info === undefined
        ? {}
        : {
            name: info.name,
            version: info.version,
          }),
      ...(instructions === undefined
        ? {}
        : {
            instructions,
          }),
      capabilities: this.capabilities,
      answers: this.isCurrent ? 'new-request' : 'open-request',
    };
  }

  /** The requests waiting for an answer that a question may interrupt. */
  get openRequests(): ReadonlyArray<McpRequestRef> {
    return [
      ...this.open,
    ];
  }

  /** Remembers which tool call a task came from. */
  tookTask(taskId: string, ref: McpRequestRef): void {
    this.tasks.set(taskId, {
      ...ref,
      taskId,
    });
    const [oldest] = this.tasks.keys();
    if (this.tasks.size > TASK_LIMIT && oldest !== undefined) {
      this.tasks.delete(oldest);
    }
  }

  /** The tool call a task came from, when this session made it. */
  taskSource(taskId: string): McpRequestRef | undefined {
    return this.tasks.get(taskId);
  }

  /**
   * Has a 2026-07-28 server say when a task changes, until the returned function
   * is called. Best effort: a task is polled for as well.
   */
  followTask(taskId: string): () => void {
    if (!this.isCurrent || !this.supportsTasks) {
      return () => {};
    }
    const following = new AbortController();
    const filter: ChangeFilter = {
      taskIds: [
        taskId,
      ],
    };
    void this.client
      .listen(filter, {
        signal: AbortSignal.any([
          following.signal,
          this.lifetime.signal,
        ]),
        timeout: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      })
      .catch(() => {});
    return () => following.abort(new Error('the task is followed no more'));
  }

  /** Tells the server that the folders are others now. 2026-07-28 has no such message: it asks each time. */
  async announceRoots(): Promise<void> {
    if (this.isCurrent || this.options.answer?.roots === undefined) {
      return;
    }
    await this.client.notification({
      method: McpNotification.RootsListChanged,
    });
  }

  /** Stops every request timeout until the returned function is called. */
  pauseTimeouts(): () => void {
    return this.deadlines.pause();
  }

  /** Takes a server's questions while a request of ours is open (2025-11-25 and before). */
  private answerQuestions(answer: McpAnswer): void {
    for (const method of answeredMethods(answer)) {
      this.client.setRequestHandler(
        method,
        {
          params: z.looseObject({}),
        },
        async (params, ctx) => {
          const taskId = relatedTask(params);
          const from = taskId === undefined ? undefined : this.tasks.get(taskId);
          const interrupted = this.interrupt(taskId);
          try {
            return await askCaller(
              answer,
              {
                method,
                params,
              },
              {
                route: 'open-request',
                open: this.openRequests,
                signal: AbortSignal.any([
                  ctx.mcpReq.signal,
                  this.lifetime.signal,
                  interrupted.signal,
                ]),
                ...(from === undefined
                  ? {}
                  : {
                      from,
                    }),
              },
            );
          } catch (error) {
            // The hook's own words are for the caller, not for the server.
            throw error instanceof UnsupportedQuestionError
              ? error
              : new ProtocolError(
                  ProtocolErrorCode.InternalError,
                  'The client did not answer the question.',
                );
          } finally {
            interrupted.end();
          }
        },
      );
    }
  }

  /**
   * Holds the timeouts while a question interrupts the requests on their way,
   * and tells when nobody waits for its answer any more: those requests have
   * all ended, and not all because the server was done with them.
   */
  private interrupt(taskId: string | undefined): {
    readonly signal: AbortSignal;
    /** The question is settled. */
    end(): void;
  } {
    const withdrawn = new AbortController();
    const resume = this.pauseTimeouts();
    const flights = [
      ...this.flights,
    ];
    void Promise.all(flights.map(({ ended }) => ended)).then(resume);
    // A task goes on without the call that started it, so only its own requests count.
    const asking = flights.filter((one) => taskId === undefined || one.taskId === taskId);
    void Promise.all(asking.map(({ ended }) => ended)).then(() => {
      if (asking.some(({ wasCut }) => wasCut)) {
        withdrawn.abort(new Error('The request the question interrupts was given up.'));
      }
    });
    return {
      signal: withdrawn.signal,
      end: resume,
    };
  }

  /**
   * Asks an older server for its log lines. A newer one is asked with every
   * request. Best effort: a server that refuses works without.
   */
  private setLogLevel(): void {
    const level = this.options.logLevel;
    if (level === undefined || this.isCurrent || this.capabilities.logging === undefined) {
      return;
    }
    void this.request(
      McpMethod.SetLogLevel,
      {
        level,
      },
      EmptyResultSchema,
      {
        signal: this.lifetime.signal,
      },
    ).catch(() => {});
  }

  /**
   * Renews an access token that has ended by a request that does nothing, so
   * that a tool call is not the one the server turns away. Calls that need it
   * at once share one renewal. Best effort: a call turned away anyway is not
   * sent again.
   *
   * @throws UnauthorizedError when a person must sign in again, or OAuthError when
   *   the client's own sign-in is refused. The call would only start a second one.
   */
  async renewSignIn(signal: AbortSignal): Promise<void> {
    const at = this.tokenExpiresAt;
    if (at === undefined || Date.now() < at) {
      return;
    }
    this.renewal ??= this.renew(at).finally(() => {
      this.renewal = undefined;
    });
    await orAborted(this.renewal, signal);
  }

  private async renew(endedAt: number): Promise<void> {
    await this.request(this.isCurrent ? 'server/discover' : 'ping', {}, EmptyResultSchema, {
      signal: this.lifetime.signal,
    }).catch((error: unknown) => {
      if (isSignInRefused(error)) {
        throw error;
      }
    });
    if (this.tokenExpiresAt === endedAt) {
      // The server took the old token, or no new one was to be had.
      this.tokenExpiresAt = Date.now() + RENEWAL_RETRY_MS;
    }
  }

  /** @public The server's declared capabilities, as a plain record. */
  get capabilities(): Readonly<Record<string, unknown>> {
    const caps = this.client.getServerCapabilities();
    return isRecord(caps) ? caps : {};
  }

  /** @public One extension capability value, or `undefined` when not declared. */
  extension(key: string): unknown {
    const extensions = this.capabilities.extensions;
    return isRecord(extensions) ? extensions[key] : undefined;
  }

  /** @public Whether the server supports the Tasks extension (or core MCP tasks). */
  get supportsTasks(): boolean {
    return this.extension(TASKS_EXTENSION) !== undefined || this.capabilities.tasks !== undefined;
  }

  /** @public Whether the session is closed, and why. */
  get closeReasonText(): string | undefined {
    return this.closeReason;
  }

  /** @public The MCP session id, when the transport has one. */
  get sessionId(): string | undefined {
    return this.transport.sessionId;
  }

  /** @public Sends a raw request and parses its result. */
  async request<S extends z.ZodType>(
    method: string,
    params: Readonly<Record<string, unknown>>,
    schema: S,
    opts: SessionRequestOptions = {},
  ): Promise<z.output<S>> {
    if (this.closeReason !== undefined) {
      throw new SdkError(
        SdkErrorCode.NotConnected,
        `The request was not sent: ${this.closeReason}`,
      );
    }
    const deadline = this.deadlines.open(
      opts.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      opts.signal,
    );
    const cut = new AbortController();
    const ended = Promise.withResolvers<void>();
    const flight: Flight = {
      taskId: params.taskId,
      ended: ended.promise,
      wasCut: false,
    };
    this.flights.add(flight);
    try {
      const sent = this.sendWatched(
        method,
        () =>
          this.client.request(
            {
              method,
              params: this.withLogLevel(params),
            },
            // Checked below, where the type is this package's own.
            z.unknown(),
            {
              signal: AbortSignal.any([
                deadline.signal,
                cut.signal,
              ]),
              timeout: NEVER_MS,
              allowInputRequired: true,
              ...(opts.headers === undefined
                ? {}
                : {
                    headers: {
                      ...opts.headers,
                    },
                  }),
              ...(opts.onProgress === undefined
                ? {}
                : {
                    onprogress: opts.onProgress,
                  }),
            },
          ),
        () => {
          // An older server may still answer on another stream.
          if (this.isCurrent) {
            cut.abort(
              new SdkError(
                SdkErrorCode.ConnectionClosed,
                'The server closed the request unanswered',
              ),
            );
          }
        },
      );
      return checkResult(method, schema, await sent.result);
    } catch (error) {
      throw this.failure(error);
    } finally {
      flight.wasCut = deadline.signal.aborted;
      this.flights.delete(flight);
      ended.resolve();
      deadline.clear();
    }
  }

  /**
   * Sends a request a question may interrupt, and lists it as open meanwhile.
   * The answer is unchecked: a result, or `input_required`.
   */
  async interruptible(
    ref: McpRequestRef,
    request: {
      readonly method: string;
      readonly params: Readonly<Record<string, unknown>>;
    },
    opts: SessionRequestOptions,
  ): Promise<unknown> {
    this.open.add(ref);
    try {
      return await this.request(request.method, request.params, z.unknown(), opts);
    } finally {
      this.open.delete(ref);
    }
  }

  /** A 2026-07-28 server is asked for its log lines with each request. */
  private withLogLevel(params: Readonly<Record<string, unknown>>): Record<string, unknown> {
    if (this.options.logLevel === undefined || !this.isCurrent) {
      return {
        ...params,
      };
    }
    return {
      ...params,
      _meta: {
        ...(isRecord(params._meta) ? params._meta : {}),
        [LOG_LEVEL_META_KEY]: this.options.logLevel,
      },
    };
  }

  /**
   * Sends a request and learns two things the SDK tells nobody: the id it gave
   * the request, and that the request's own stream ended.
   */
  private sendWatched<T>(
    method: string,
    start: () => Promise<T>,
    onEnd: () => void,
  ): {
    readonly id: string | number | undefined;
    readonly result: Promise<T>;
  } {
    // The SDK sends before `request` returns, so only this request passes here.
    const { transport } = this;
    const send = transport.send;
    let id: string | number | undefined;
    transport.send = (message, options) => {
      if (!('method' in message && 'id' in message && message.method === method)) {
        return send.call(transport, message, options);
      }
      id = message.id;
      return send.call(transport, message, {
        ...options,
        onRequestStreamEnd: onEnd,
      });
    };
    try {
      const result = start();
      return {
        id,
        result,
      };
    } finally {
      transport.send = send;
    }
  }

  /**
   * @public
   * Sends a request the server answers only when it ends the stream, as
   * `events/stream` is. `id` is the request's JSON-RPC id, which the stream's
   * notifications carry; `done` settles when the server closes or refuses it,
   * or the stream drops. Abort `signal` to end it from this side.
   */
  stream(
    method: string,
    params: Readonly<Record<string, unknown>>,
    opts: {
      readonly signal: AbortSignal;
      readonly headers?: Readonly<Record<string, string>>;
    },
  ): {
    readonly id: string | number;
    readonly done: Promise<void>;
  } {
    const dropped = Promise.withResolvers<void>();
    const { id, result } = this.sendWatched(
      method,
      () =>
        this.client.request(
          {
            method,
            params: this.withLogLevel(params),
          },
          StreamResultSchema,
          {
            signal: opts.signal,
            timeout: NEVER_MS,
            ...(opts.headers === undefined
              ? {}
              : {
                  headers: {
                    ...opts.headers,
                  },
                }),
          },
        ),
      () => dropped.resolve(),
    );
    if (id === undefined) {
      result.catch(() => {});
      throw new Error(`'${method}' was not sent`);
    }
    return {
      id,
      done: Promise.race([
        result.then(
          () => {},
          (error: unknown) => {
            throw this.failure(error);
          },
        ),
        dropped.promise,
      ]),
    };
  }

  /** @public Subscribes to a notification method; returns the unsubscribe. */
  on(method: string, handler: NotificationHandler): () => void {
    let set = this.handlers.get(method);
    if (set === undefined) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  }

  /**
   * @public
   * Asks the server to say when a resource changes
   * (`notifications/resources/updated`). Returns what ends it.
   */
  async watchResource(uri: string, signal: AbortSignal): Promise<() => Promise<void>> {
    const watch = this.watched.get(uri) ?? this.startWatch(uri);
    watch.listeners += 1;
    let watching = true;
    const stop = async (): Promise<void> => {
      if (watching) {
        watching = false;
        await this.leaveWatch(uri, watch);
      }
    };
    try {
      await orAborted(watch.ready, signal);
    } catch (error) {
      void stop();
      throw error;
    }
    return stop;
  }

  /** Subscribes once for everybody who watches the resource; a failure is everybody's. */
  private startWatch(uri: string): Watch {
    const watch: Watch = {
      ready: this.inTurn(uri, () => this.subscribe(uri)).catch((error: unknown) => {
        if (this.watched.get(uri) === watch) {
          this.watched.delete(uri);
        }
        throw error;
      }),
      listeners: 0,
    };
    this.watched.set(uri, watch);
    return watch;
  }

  private async leaveWatch(uri: string, watch: Watch): Promise<void> {
    watch.listeners -= 1;
    if (watch.listeners > 0 || this.watched.get(uri) !== watch) {
      return;
    }
    this.watched.delete(uri);
    await this.inTurn(uri, () => this.unsubscribe(uri)).catch(() => {});
  }

  /** Runs after the resource's last subscribe or unsubscribe has settled. */
  private inTurn(uri: string, work: () => Promise<void>): Promise<void> {
    const turn = (this.turns.get(uri) ?? Promise.resolve()).then(work);
    const settled = turn
      .catch(() => {})
      .then(() => {
        if (this.turns.get(uri) === settled) {
          this.turns.delete(uri);
        }
      });
    this.turns.set(uri, settled);
    return turn;
  }

  private async subscribe(uri: string): Promise<void> {
    if (this.isCurrent) {
      await this.changes().add(uri);
      return;
    }
    await this.request(
      McpMethod.ResourcesSubscribe,
      {
        uri,
      },
      EmptyResultSchema,
      {
        signal: this.lifetime.signal,
      },
    );
  }

  private async unsubscribe(uri: string): Promise<void> {
    if (this.closeReason !== undefined) {
      return;
    }
    if (this.isCurrent) {
      this.changes().remove(uri);
      return;
    }
    await this.request(
      McpMethod.ResourcesUnsubscribe,
      {
        uri,
      },
      EmptyResultSchema,
      {
        signal: this.lifetime.signal,
      },
    );
  }

  /** The stream a 2026-07-28 server sends its changes on. */
  private changes(): ChangeListener {
    this.listener ??= new ChangeListener(
      {
        listen: (filter, signal) =>
          this.client
            .listen(filter, {
              signal,
              timeout: this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
            })
            .catch((error: unknown) => {
              throw answeredError(error);
            }),
        notify: (method, params) => this.dispatch(method, params),
      },
      this.listChanges(),
      this.lifetime.signal,
    );
    return this.listener;
  }

  /** The lists the server says it announces changes to. */
  private listChanges(): ChangeFilter {
    const { tools, resources, prompts } = this.capabilities;
    const announces = (capability: unknown): boolean =>
      isRecord(capability) && capability.listChanged === true;
    return {
      ...(announces(tools)
        ? {
            toolsListChanged: true,
          }
        : {}),
      ...(announces(resources)
        ? {
            resourcesListChanged: true,
          }
        : {}),
      ...(announces(prompts)
        ? {
            promptsListChanged: true,
          }
        : {}),
      ...(announces(this.extension(EVENTS_EXTENSION))
        ? {
            eventsListChanged: true,
          }
        : {}),
    };
  }

  /** @public Lists everything the server serves, within the discovery budget. */
  async listServed(signal: AbortSignal): Promise<ServedParts> {
    if (this.isCurrent && this.listener === undefined) {
      // Listening comes first, so a change made while the lists are read is heard.
      await this.changes().start(LISTEN_WAIT_MS);
    }
    const served = await this.discovering(signal, (until) => this.listParts(until));
    if (!this.listsUiAlone(served.tools)) {
      return served;
    }
    return {
      ...served,
      resources: await this.listUiResources(signal),
    };
  }

  /** Reads lists within the discovery budget, which stands still while the timeouts do. */
  private async discovering<T>(
    signal: AbortSignal,
    work: (until: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const ms = this.options.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    const deadline = this.deadlines.open(ms, signal);
    try {
      return await orAborted(work(deadline.signal), deadline.signal);
    } catch (error) {
      if (deadline.signal.aborted && !signal.aborted) {
        throw new Error(`Capability discovery did not finish within ${ms}ms`);
      }
      throw error;
    } finally {
      deadline.clear();
    }
  }

  private async listParts(signal: AbortSignal): Promise<ServedParts> {
    const tools = this.capabilities.tools === undefined ? [] : await this.listTools(signal);
    const declared = hasDeclaration(this.capabilities);
    const resources =
      declared && this.capabilities.resources !== undefined ? await this.listResources(signal) : [];
    const events =
      this.extension(EVENTS_EXTENSION) === undefined
        ? []
        : await this.listEvents(signal).then(
            (listed) => {
              this.listedEvents = listed;
              return listed;
            },
            (error: unknown) => {
              // A server that declared a profile must list its events. One that
              // declared none keeps its tools, and the events it last listed,
              // when its event list cannot be read.
              if (declared || signal.aborted) {
                throw error;
              }
              return this.listedEvents;
            },
          );
    return {
      tools,
      resources,
      events,
    };
  }

  /** Whether the server has UI resources that discovery has not listed: one with no declaration has no reads. */
  private listsUiAlone(tools: ReadonlyArray<ToolInfo>): boolean {
    return (
      this.options.enableUiExtension === true &&
      this.capabilities.resources !== undefined &&
      !hasDeclaration(this.capabilities) &&
      (this.extension(UI_EXTENSION) !== undefined ||
        tools.some((tool) => toolUi(tool).ui?.resourceUri !== undefined))
    );
  }

  /**
   * The `ui://` resources of a server with no declaration, under a deadline of
   * their own. They only describe what its tools already name, so a list that
   * cannot be read leaves the ones last listed.
   */
  private async listUiResources(signal: AbortSignal): Promise<ResourceInfo[]> {
    try {
      const listed = await this.discovering(signal, (until) =>
        this.listResources(until, MAX_UI_PAGES),
      );
      this.listedUi = listed.filter((resource) => isUiUri(resource.uri));
    } catch {
      signal.throwIfAborted();
    }
    return this.listedUi;
  }

  /** @public Closes the session. Idempotent. */
  async close(reason = 'released'): Promise<void> {
    this.markClosed(reason);
    await this.endOnServer();
    // The client takes the transport only once it has settled on a version.
    const isClientsOwn = this.client.transport !== undefined;
    await this.client.close().catch(() => {});
    if (!isClientsOwn) {
      await this.transport.close().catch(() => {});
    }
  }

  /** Tells a server that keeps HTTP sessions that this one is over. Best effort, and brief. */
  private async endOnServer(): Promise<void> {
    const { transport } = this;
    if (this.isGone || !(transport instanceof StreamableHTTPClientTransport)) {
      return;
    }
    await withDeadline(transport.terminateSession(), END_SESSION_MS, 'Ending the session').catch(
      () => {},
    );
  }

  /**
   * What a request failed with. Before 2026-07-28, a 404 says the server no
   * longer has the session. The version calls for a new one, which the harness
   * opens once this one has ended.
   */
  private failure(error: unknown): unknown {
    const failure = answeredError(error);
    const hasSession =
      !this.isCurrent && (this.sessionId !== undefined || isSseTransport(this.transport));
    if (hasSession && failure instanceof SdkHttpError && failure.status === 404) {
      this.isGone = true;
      void this.close('the server ended the session');
    }
    return failure;
  }

  private markClosed(reason: string): void {
    if (this.closeReason !== undefined) {
      return;
    }
    this.closeReason = reason;
    this.lifetime.abort(new Error(reason));
    this.settleClosed({
      reason,
    });
  }

  private dispatch(method: string, params: unknown): void {
    const set = this.handlers.get(method);
    if (set === undefined) {
      return;
    }
    const record = isRecord(params) ? params : {};
    for (const handler of [
      ...set,
    ]) {
      try {
        handler(record);
      } catch (error) {
        // One listener's fault is not the others', nor the connection's.
        this.client.onerror?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  private async paginate<
    S extends z.ZodType<{
      nextCursor?: string | undefined;
    }>,
    T,
  >(
    method: string,
    schema: S,
    pick: (page: z.output<S>) => ReadonlyArray<T>,
    signal: AbortSignal,
    maxPages = MAX_PAGES,
  ): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const result = await this.request(method, cursorParams(cursor), schema, {
        signal,
      });
      out.push(...pick(result));
      cursor = result.nextCursor;
      if (cursor === undefined) {
        break;
      }
    }
    return out;
  }

  private async listTools(signal: AbortSignal): Promise<ToolInfo[]> {
    const tools = await this.paginate(
      McpMethod.ToolsList,
      ToolListSchema,
      (page) => page.tools,
      signal,
    );
    return this.usable(tools);
  }

  /** @public Lists the server's resources. */
  listResources(signal: AbortSignal, maxPages?: number): Promise<ResourceInfo[]> {
    return this.paginate(
      McpMethod.ResourcesList,
      ResourceListSchema,
      (page) => page.resources,
      signal,
      maxPages,
    );
  }

  /** @public Lists the server's resource templates. */
  listResourceTemplates(signal: AbortSignal): Promise<ResourceTemplate[]> {
    return this.paginate(
      McpMethod.ResourceTemplatesList,
      ResourceTemplateListSchema,
      (page) => page.resourceTemplates,
      signal,
    );
  }

  /** @public Lists the server's prompts. */
  listPrompts(signal: AbortSignal): Promise<PromptInfo[]> {
    return this.paginate(McpMethod.PromptsList, PromptListSchema, (page) => page.prompts, signal);
  }

  private async listEvents(signal: AbortSignal): Promise<EventInfo[]> {
    const events = await this.paginate(
      EventsMethod.List,
      EventListSchema,
      (page) => page.events,
      signal,
    );
    return this.usable(events);
  }

  /** Leaves out what breaks the rules for arguments sent as headers, where they are sent. */
  private usable<
    T extends {
      readonly inputSchema?: unknown;
    },
  >(items: T[]): T[] {
    return this.mirrorsArguments
      ? items.filter((item) => hasValidParamHeaders(item.inputSchema))
      : items;
  }
}

function cursorParams(cursor: string | undefined): Record<string, unknown> {
  return cursor === undefined
    ? {}
    : {
        cursor,
      };
}

//#endregion
