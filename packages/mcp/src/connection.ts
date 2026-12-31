/**
 * One connection over an MCP session (spec 35 § The provider contract):
 * operations are tools (or declared aliases onto tools), reads are resources,
 * long operations are tasks, events come through the Events extension, and
 * the identity is `noetic://identity` — or, for a server with no profile
 * declaration, the MCP session itself.
 *
 * When one server serves several connections (`instances` in its
 * declaration), each connection's requests carry
 * `_meta["tools.noetic/instance"]`.
 */

import type {
  ArtifactStore,
  CallOptions,
  CallResult,
  Connection,
  ConnectionErrorPayload,
  ConnectionIdentity,
  ConnectionManifest,
  EventStream,
  ListenRequest,
} from '@noetic-tools/types';
import {
  CONFIRMED_META,
  IDEMPOTENCY_KEY_META,
  INSTANCE_META,
  NoeticErrorImpl,
} from '@noetic-tools/types';
import type { Anomaly, BlindSpot } from '@noetic-tools/types/verify';
import type { z } from 'zod';
import type { McpOptions } from './config';
import { DEFAULT_POLL_INTERVAL_MS } from './config';
import { resourceValue } from './content';
import type { Catalog, Discovery, ServedParts } from './declaration';
import { discover } from './declaration';
import {
  connectionError,
  isHeaderMismatch,
  readFailure,
  requestErrorPayload,
  toolErrorPayload,
} from './errors';
import { openEventStream, terminatedEventStream } from './events';
import { EventsNotification } from './events-wire';
import { coverageUri, parseAnomalies, parseCoverage } from './evidence';
import { paramHeaders } from './param-headers';
import type { McpInputRequired, McpRequestOptions, RoundOutcome, RoundRequest } from './rounds';
import { StoppedSendError, sendRounds } from './rounds';
import type { McpServerInfo, McpSession } from './session';
import type { McpResult, McpTasks } from './tasks';
import { createTasks, okResult } from './tasks';
import { isUiUri } from './ui';
import type {
  Completion,
  PromptInfo,
  PromptResult,
  ResourceContent,
  ResourceInfo,
  ResourceTemplate,
  ToolResult,
} from './wire';
import {
  CallResponseSchema,
  COVERAGE_URI,
  CompletionResultSchema,
  IDENTITY_CHANGED_EVENT,
  IDENTITY_URI,
  IdentitySchema,
  McpMethod,
  McpNotification,
  PromptResultSchema,
  ReadResourceResultSchema,
  ToolResultSchema,
  UniversalTool,
} from './wire';

//#region Types

/** @public What a connection is built from. */
export interface McpConnectionInit {
  /** The harness connection (or pool) name. */
  readonly name: string;
  readonly session: McpSession;
  readonly served: ServedParts;
  readonly discovery: Discovery;
  readonly identity: ConnectionIdentity;
  readonly artifacts: ArtifactStore;
  readonly options: McpOptions;
  readonly catalog: Catalog;
  /** The instance this connection targets, when the server serves several. */
  readonly instance?: string;
  /** Called once by `release()`. */
  readonly onRelease: () => Promise<void>;
}

/** @public Options for one `McpConnection` call. */
export interface McpCallOptions extends CallOptions, McpRequestOptions {
  /** Return the MCP result beside the output (`raw`), as an MCP App's host needs it. */
  readonly includeRaw?: boolean;
  /**
   * Hand a 2026-07-28 server's questions back as an `input_required` result, for
   * the caller to answer in a later call (`resume`), instead of putting them to
   * `McpOptions.answer`. The server is still told only of the kinds that have a
   * hook there. An older server never answers with one.
   */
  readonly returnInputRequired?: boolean;
}

/** @public A call the server ended to ask for input (`McpCallOptions.returnInputRequired`). */
export interface McpInputRequiredResult extends McpInputRequired {
  readonly status: 'input_required';
}

/** @public What an argument to complete belongs to. */
export type McpCompletionRef =
  | {
      readonly type: 'ref/prompt';
      readonly name: string;
    }
  | {
      readonly type: 'ref/resource';
      /** The resource template. */
      readonly uri: string;
    };

/** @public An argument to suggest values for. */
export interface McpCompletionRequest {
  readonly ref: McpCompletionRef;
  readonly argument: {
    readonly name: string;
    /** What has been typed so far. */
    readonly value: string;
  };
  /** The arguments already chosen. */
  readonly context?: {
    readonly arguments: Readonly<Record<string, string>>;
  };
}

type ChangeListener = (change: 'manifest' | 'identity') => void;

//#endregion

//#region Helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameIdentity(a: ConnectionIdentity, b: ConnectionIdentity): boolean {
  return a.surface === b.surface && a.instance === b.instance && a.epoch === b.epoch;
}

function taskTools(served: ServedParts): ReadonlySet<string> {
  return new Set(
    served.tools
      .filter(
        (tool) =>
          tool.execution?.taskSupport === 'required' || tool.execution?.taskSupport === 'optional',
      )
      .map((tool) => tool.name),
  );
}

/** The result of a request that hands no question back. */
function settled<T>(outcome: RoundOutcome<T>): T {
  if (outcome.kind === 'input') {
    throw new Error('The server asked for input, and the request did not say to return it.');
  }
  return outcome.value;
}

function failed(connection: string, op: string, error: ConnectionErrorPayload): NoeticErrorImpl {
  return new NoeticErrorImpl({
    kind: 'connection_failed',
    connection,
    op,
    error,
  });
}

//#endregion

//#region Public API

/**
 * @public
 * The identity of a session: `noetic://identity` for a declaring server, else
 * the MCP session (its transport session id, or a fresh id per session).
 */
export async function readIdentity(source: {
  session: McpSession;
  discovery: Discovery;
  meta: Readonly<Record<string, unknown>>;
  signal: AbortSignal;
}): Promise<ConnectionIdentity> {
  const { session, discovery, meta, signal } = source;
  if (discovery.declaration === undefined) {
    return {
      surface: 'mcp',
      instance: session.sessionId ?? crypto.randomUUID(),
    };
  }
  const result = await session.request(
    McpMethod.ResourcesRead,
    {
      uri: IDENTITY_URI,
      _meta: meta,
    },
    ReadResourceResultSchema,
    {
      signal,
    },
  );
  const text = result.contents[0]?.text;
  const parsed = IdentitySchema.safeParse(text === undefined ? undefined : JSON.parse(text));
  if (!parsed.success) {
    throw new Error(`${IDENTITY_URI} is malformed`);
  }
  return {
    surface: parsed.data.surface,
    instance: parsed.data.instance,
    ...(parsed.data.epoch === undefined
      ? {}
      : {
          epoch: parsed.data.epoch,
        }),
  };
}

/** @public A connection over one MCP session. */
export class McpConnection implements Connection {
  readonly id: string;
  readonly tasks: McpTasks;
  readonly closed: Promise<{
    reason: string;
  }>;
  /** Present when the server serves `noetic.reset`. */
  readonly reset?: (opts: { signal: AbortSignal }) => Promise<void>;
  /** Present when the server serves `noetic://coverage`. */
  readonly coverage?: (
    since: string | null,
    opts: {
      signal: AbortSignal;
    },
  ) => Promise<ReadonlyArray<BlindSpot>>;
  /** Present when the server serves `noetic.detect`. */
  readonly detect?: (
    since: string | null,
    opts: {
      signal: AbortSignal;
    },
  ) => Promise<ReadonlyArray<Anomaly>>;

  private readonly init: McpConnectionInit;
  private discovery: Discovery;
  private served: ServedParts;
  private currentIdentity: ConnectionIdentity;
  private unavailableReason: string | undefined;
  /** Set when a re-read of `noetic://identity` failed; cleared by the next successful one. */
  private identityUnreadable = false;
  /** Manifest re-lists started, and the latest of them that has been applied. */
  private refreshes = 0;
  private appliedRefresh = 0;
  private readonly listeners = new Set<ChangeListener>();
  private readonly lifetime = new AbortController();
  private readonly offs = new Set<() => void>();
  private released = false;
  private settleClosed: (value: { reason: string }) => void = () => {};

  constructor(init: McpConnectionInit) {
    this.init = init;
    this.id = init.instance === undefined ? init.name : `${init.name}/${init.instance}`;
    this.discovery = init.discovery;
    this.served = init.served;
    this.currentIdentity = init.identity;
    this.closed = new Promise((resolve) => {
      this.settleClosed = resolve;
    });
    void init.session.closed.then(({ reason }) => this.finish(reason));
    this.tasks = createTasks({
      session: init.session,
      artifacts: init.artifacts,
      meta: this.meta(),
      pollIntervalMs: init.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      ...(init.options.answer === undefined
        ? {}
        : {
            answer: init.options.answer,
          }),
    });
    if (init.discovery.universal.has(UniversalTool.Reset)) {
      this.reset = (opts) => this.runReset(opts.signal);
    }
    if (init.discovery.hasCoverage) {
      this.coverage = (since, opts) => this.readCoverage(since, opts.signal);
    }
    if (init.discovery.universal.has(UniversalTool.Detect)) {
      this.detect = (since, opts) => this.runDetect(since, opts.signal);
    }
    this.watch();
  }

  /** @public What the connection offers. */
  get manifest(): ConnectionManifest {
    return this.discovery.manifest;
  }

  /**
   * @public
   * The `ui://` resources the server listed, by URI: every one of a declaring
   * server, and with `enableUiExtension` those of any server that has a UI.
   */
  get uiResources(): ReadonlyMap<string, ResourceInfo> {
    return this.discovery.uiResources;
  }

  /** @public The OVP subject it drives. */
  get identity(): ConnectionIdentity {
    return this.currentIdentity;
  }

  /** @public Why the connection is unavailable, if it is. */
  get unavailable(): string | undefined {
    return this.unavailableReason ?? this.init.session.closeReasonText;
  }

  /** @public Which server this is, the protocol version in use, and how it takes answers. */
  get server(): McpServerInfo {
    return this.init.session.server;
  }

  /**
   * @public
   * Stops every request timeout of this connection's session until the
   * returned function is called: for while a person is answering. The bridge
   * does it itself while a hook answers an older server's question.
   */
  pauseTimeouts(): () => void {
    return this.init.session.pauseTimeouts();
  }

  /**
   * @public
   * Tells the server that the folders `McpOptions.answer.roots` returns are
   * others now, so that it asks again. A 2026-07-28 server asks each time it
   * needs them, and is sent nothing.
   *
   * @throws NoeticError `connection_failed` when it cannot be sent.
   */
  announceRootsChanged(): Promise<void> {
    return this.ask(McpNotification.RootsListChanged, this.lifetime.signal, () =>
      this.init.session.announceRoots(),
    );
  }

  /**
   * @public
   * Hears a notification the server sends: `McpNotification` and
   * `EventsNotification` have the names. Returns what ends it.
   */
  onNotification(
    method: string,
    handler: (params: Readonly<Record<string, unknown>>) => void,
  ): () => void {
    const unsubscribe = this.init.session.on(method, handler);
    const off = (): void => {
      this.offs.delete(off);
      unsubscribe();
    };
    this.offs.add(off);
    return off;
  }

  /** @public Runs one operation. */
  call(
    op: string,
    args: unknown,
    opts: McpCallOptions & {
      readonly returnInputRequired: true;
    },
  ): Promise<McpResult<CallResult> | McpInputRequiredResult>;
  call(
    op: string,
    args: unknown,
    opts: McpCallOptions & {
      readonly returnInputRequired?: false;
    },
  ): Promise<McpResult<CallResult>>;
  async call(
    op: string,
    args: unknown,
    opts: McpCallOptions,
  ): Promise<McpResult<CallResult> | McpInputRequiredResult> {
    const down = this.unavailable;
    if (down !== undefined) {
      return {
        status: 'error',
        error: connectionError('unavailable', `The connection is unavailable: ${down}`),
      };
    }
    const route = this.discovery.routes.get(op);
    if (route === undefined || !Object.hasOwn(this.manifest.operations, op)) {
      return {
        status: 'error',
        error: connectionError('undeclared', `'${op}' is not an operation of this connection.`),
      };
    }
    if (args !== undefined && !isRecord(args)) {
      return {
        status: 'error',
        error: connectionError('malformed', `'${op}' takes an object of arguments.`),
      };
    }
    return this.send(route.tool, {
      args: {
        ...(args ?? {}),
        ...route.fixed,
      },
      opts,
    });
  }

  /**
   * @public
   * Calls a tool by its MCP name, bypassing the operation table — for the
   * conformance suite, which must see how a server answers names it does not
   * declare.
   */
  callTool(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    opts: McpCallOptions & {
      readonly returnInputRequired: true;
    },
  ): Promise<McpResult<CallResult> | McpInputRequiredResult>;
  callTool(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    opts: McpCallOptions & {
      readonly returnInputRequired?: false;
    },
  ): Promise<McpResult<CallResult>>;
  async callTool(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    opts: McpCallOptions,
  ): Promise<McpResult<CallResult> | McpInputRequiredResult> {
    return this.send(tool, {
      args,
      opts,
    });
  }

  /** @public Lists every resource the server has, whether or not a profile declares it. */
  listResources(opts: { signal: AbortSignal }): Promise<ReadonlyArray<ResourceInfo>> {
    return this.ask(McpMethod.ResourcesList, opts.signal, () =>
      this.init.session.listResources(opts.signal),
    );
  }

  /** @public Lists the server's resource templates. */
  listResourceTemplates(opts: { signal: AbortSignal }): Promise<ReadonlyArray<ResourceTemplate>> {
    return this.ask(McpMethod.ResourceTemplatesList, opts.signal, () =>
      this.init.session.listResourceTemplates(opts.signal),
    );
  }

  /**
   * @public
   * Reads any resource by URI: one listed, or one a template makes. The
   * contents are as the server sent them, not scrubbed of secrets.
   *
   * @throws NoeticError `connection_failed` when the read fails.
   */
  readResource(uri: string, opts: McpRequestOptions): Promise<ReadonlyArray<ResourceContent>> {
    return this.readContents(uri, uri, {
      ...opts,
      as: async (contents) => contents,
    });
  }

  /**
   * @public
   * Calls `listener` each time the server says a resource changed. Returns what
   * ends it. After a time out of touch with a 2026-07-28 server it is called
   * once, as the resource may have changed meanwhile.
   *
   * @throws NoeticError `connection_failed` when the server takes no
   *   subscriptions, or not this one.
   */
  async subscribeResource(
    uri: string,
    listener: () => void,
    opts: {
      signal: AbortSignal;
    },
  ): Promise<() => Promise<void>> {
    const { session } = this.init;
    const { resources } = session.capabilities;
    if (!isRecord(resources) || resources.subscribe !== true) {
      throw failed(
        this.init.name,
        McpMethod.ResourcesSubscribe,
        connectionError('undeclared', 'The server takes no resource subscriptions.'),
      );
    }
    const off = this.onNotification(McpNotification.ResourceUpdated, (params) => {
      if (params.uri === uri) {
        listener();
      }
    });
    try {
      const stop = await this.ask(McpMethod.ResourcesSubscribe, opts.signal, () =>
        session.watchResource(uri, opts.signal),
      );
      const end = (): void => void stop();
      this.offs.add(end);
      return async () => {
        this.offs.delete(end);
        off();
        await stop();
      };
    } catch (error) {
      off();
      throw error;
    }
  }

  /** @public Lists the server's prompts. */
  listPrompts(opts: { signal: AbortSignal }): Promise<ReadonlyArray<PromptInfo>> {
    return this.ask(McpMethod.PromptsList, opts.signal, () =>
      this.init.session.listPrompts(opts.signal),
    );
  }

  /**
   * @public
   * Fills in a prompt. Its messages are the server's: untrusted text.
   *
   * @throws NoeticError `connection_failed` when the server refuses it.
   */
  getPrompt(
    name: string,
    args: Readonly<Record<string, string>>,
    opts: McpRequestOptions,
  ): Promise<PromptResult> {
    return this.ask(McpMethod.PromptsGet, opts.signal, async () =>
      settled(
        await sendRounds(
          this.init.session,
          {
            method: McpMethod.PromptsGet,
            params: {
              name,
              arguments: args,
            },
            meta: () => this.meta(),
            schema: PromptResultSchema,
            ref: {
              kind: 'prompt',
              name,
            },
          },
          opts,
        ),
      ),
    );
  }

  /**
   * @public
   * Suggests values for a prompt's argument or a resource template's variable.
   *
   * @throws NoeticError `connection_failed` when the server offers none.
   */
  complete(
    request: McpCompletionRequest,
    opts: {
      signal: AbortSignal;
    },
  ): Promise<Completion> {
    return this.ask(McpMethod.Complete, opts.signal, async () => {
      const result = await this.init.session.request(
        McpMethod.Complete,
        {
          ...request,
          _meta: this.meta(),
        },
        CompletionResultSchema,
        {
          signal: opts.signal,
        },
      );
      return result.completion;
    });
  }

  /** Runs a request whose failure is a `connection_failed`. */
  private async ask<T>(name: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const down = this.unavailable;
    if (down !== undefined) {
      throw failed(
        this.init.name,
        name,
        connectionError('unavailable', `The connection is unavailable: ${down}`),
      );
    }
    try {
      return await work();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof StoppedSendError) {
        throw error.cause;
      }
      throw failed(this.init.name, name, requestErrorPayload(error));
    }
  }

  /** @public Reads a resource by read name (or by URI). */
  async read(
    resource: string,
    opts: {
      signal: AbortSignal;
    },
  ): Promise<unknown> {
    // A read is a declared read by name, or the universal coverage resource
    // (spec 36 § Parts every server provides) — never an arbitrary URI.
    const uri =
      this.discovery.readUris.get(resource) ??
      (resource.startsWith(COVERAGE_URI) ? resource : undefined);
    if (uri === undefined) {
      throw failed(
        this.init.name,
        resource,
        connectionError('undeclared', `'${resource}' is not a read of this connection.`),
      );
    }
    return this.readContents(resource, uri, {
      signal: opts.signal,
      as: (contents) => resourceValue(contents, this.init.artifacts),
    });
  }

  /**
   * @public
   * Reads an MCP App's page: a `ui://` resource a tool names or the server
   * listed. The contents are as the server sent them, not scrubbed of secrets.
   *
   * @throws NoeticError `connection_failed` for any other URI, or when the
   *   read fails.
   */
  async readUiResource(
    uri: string,
    opts: {
      signal: AbortSignal;
    },
  ): Promise<ReadonlyArray<ResourceContent>> {
    const known =
      isUiUri(uri) &&
      (this.uiResources.has(uri) ||
        Object.values(this.manifest.operations).some((op) => op.ui?.resourceUri === uri));
    if (!known) {
      throw failed(
        this.init.name,
        uri,
        connectionError('undeclared', `'${uri}' is not a UI resource of this connection.`),
      );
    }
    return this.readContents(uri, uri, {
      signal: opts.signal,
      as: async (contents) => contents,
    });
  }

  private async readContents<T>(
    name: string,
    uri: string,
    opts: McpRequestOptions & {
      readonly as: (contents: ReadonlyArray<ResourceContent>) => Promise<T>;
    },
  ): Promise<T> {
    const { as, ...request } = opts;
    return this.ask(name, opts.signal, async () => {
      const result = settled(
        await sendRounds(
          this.init.session,
          {
            method: McpMethod.ResourcesRead,
            params: {
              uri,
            },
            meta: () => this.meta(),
            schema: ReadResourceResultSchema,
            ref: {
              kind: 'resource',
              name: uri,
            },
          },
          request,
        ).catch((error: unknown) => {
          throw readFailure(error);
        }),
      );
      return as(result.contents);
    });
  }

  /** @public Listens for one event type. */
  listen(req: ListenRequest): EventStream {
    if (!Object.hasOwn(this.manifest.events, req.event)) {
      return terminatedEventStream(`'${req.event}' is not an event of this connection`);
    }
    return this.openStream(req);
  }

  /** @public Subscribes to manifest and identity changes. */
  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** @public Gives the connection back. Idempotent. */
  async release(): Promise<void> {
    if (this.released) {
      return;
    }
    this.released = true;
    this.lifetime.abort();
    for (const off of [
      ...this.offs,
    ]) {
      off();
    }
    this.offs.clear();
    await this.init.onRelease();
    this.finish('released');
  }

  private finish(reason: string): void {
    this.lifetime.abort();
    this.settleClosed({
      reason,
    });
  }

  private meta(extra: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
    return {
      ...(this.init.instance === undefined
        ? {}
        : {
            [INSTANCE_META]: this.init.instance,
          }),
      ...extra,
    };
  }

  private openStream(req: ListenRequest): EventStream {
    const event = this.served.events.find(({ name }) => name === req.event);
    return openEventStream(
      {
        session: this.init.session,
        artifacts: this.init.artifacts,
        meta: this.meta(),
        delivery: event?.delivery ?? [],
        ...(event?.inputSchema === undefined
          ? {}
          : {
              inputSchema: event.inputSchema,
            }),
        pollIntervalMs: this.init.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
        ...(this.init.options.webhooks === undefined
          ? {}
          : {
              webhooks: this.init.options.webhooks,
            }),
      },
      req,
    );
  }

  private async send(
    tool: string,
    call: {
      args: Readonly<Record<string, unknown>>;
      opts: McpCallOptions & {
        readonly returnInputRequired?: false;
      };
    },
  ): Promise<McpResult<CallResult>>;
  private async send(
    tool: string,
    call: {
      args: Readonly<Record<string, unknown>>;
      opts: McpCallOptions;
    },
  ): Promise<McpResult<CallResult> | McpInputRequiredResult>;
  private async send(
    tool: string,
    call: {
      args: Readonly<Record<string, unknown>>;
      opts: McpCallOptions;
    },
  ): Promise<McpResult<CallResult> | McpInputRequiredResult> {
    const { opts } = call;
    const { session } = this.init;
    let outcome: RoundOutcome<z.output<typeof CallResponseSchema>>;
    try {
      outcome = await sendRounds(session, this.toolRequest(tool, call), opts);
    } catch (error) {
      opts.signal.throwIfAborted();
      if (error instanceof StoppedSendError) {
        throw error.cause;
      }
      if (isHeaderMismatch(error)) {
        // The tool is not what it was when it was listed.
        void this.refreshManifest();
      }
      return {
        status: 'error',
        error: requestErrorPayload(error),
      };
    }
    if (outcome.kind === 'input') {
      return {
        status: 'input_required',
        ...outcome.input,
      };
    }
    const response = outcome.value;
    const taskId =
      response.task?.taskId ?? (response.resultType === 'task' ? response.taskId : undefined);
    if (taskId !== undefined) {
      session.tookTask(taskId, outcome.ref);
      return {
        status: 'task',
        taskId,
      };
    }
    if (response.isError === true) {
      return {
        status: 'error',
        error: toolErrorPayload(response),
      };
    }
    return okResult(response, this.init.artifacts, opts.includeRaw);
  }

  private toolRequest(
    tool: string,
    call: {
      readonly args: Readonly<Record<string, unknown>>;
      readonly opts: McpCallOptions;
    },
  ): RoundRequest<typeof CallResponseSchema> {
    const { args, opts } = call;
    const { session } = this.init;
    return {
      method: McpMethod.ToolsCall,
      params: {
        name: tool,
        arguments: args,
        // A 2026-07-28 server decides itself; an older one runs a task only when asked to.
        ...(!session.isCurrent && taskTools(this.served).has(tool)
          ? {
              task: {},
            }
          : {}),
      },
      // Each round is a call of its own, and one repeated later is that same round.
      meta: (round) =>
        this.meta({
          [IDEMPOTENCY_KEY_META]:
            round === 0 ? opts.idempotencyKey : `${opts.idempotencyKey}#${round}`,
          ...(opts.confirmed === true
            ? {
                [CONFIRMED_META]: true,
              }
            : {}),
        }),
      schema: CallResponseSchema,
      ref: {
        kind: 'tool',
        name: tool,
        idempotencyKey: opts.idempotencyKey,
        ...(opts.toolCallId === undefined
          ? {}
          : {
              toolCallId: opts.toolCallId,
            }),
      },
      ...(session.mirrorsArguments
        ? {
            headers: paramHeaders(
              this.served.tools.find(({ name }) => name === tool)?.inputSchema,
              args,
            ),
          }
        : {}),
    };
  }

  /**
   * @public
   * Calls a tool by its MCP name and waits for its outcome, following a task
   * to completion.
   * @throws NoeticError `connection_failed` when the server refuses or fails it.
   */
  async runTool(
    tool: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const result = await this.send(tool, {
      args,
      opts: {
        signal,
        idempotencyKey: `${tool}:${crypto.randomUUID()}`,
      },
    });
    if (result.status === 'error') {
      throw failed(this.init.name, tool, result.error);
    }
    if (result.status === 'task') {
      const outcome = await this.tasks.result(result.taskId, {
        signal,
      });
      if (outcome.status === 'error') {
        throw failed(this.init.name, tool, outcome.error);
      }
      return outcome.output;
    }
    return result.output;
  }

  private async runReset(signal: AbortSignal): Promise<void> {
    await this.runTool(UniversalTool.Reset, {}, signal);
    await this.refreshIdentity();
  }

  private async readCoverage(
    since: string | null,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<BlindSpot>> {
    const value = await this.read(coverageUri(since), {
      signal,
    });
    const spots = parseCoverage(value);
    if (spots === undefined) {
      throw failed(
        this.init.name,
        'noetic://coverage',
        connectionError('malformed', 'Coverage is malformed.'),
      );
    }
    return spots;
  }

  private async runDetect(
    since: string | null,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<Anomaly>> {
    const output = await this.runTool(
      UniversalTool.Detect,
      {
        since,
      },
      signal,
    );
    const anomalies = parseAnomalies(output);
    if (anomalies === undefined) {
      throw failed(
        this.init.name,
        UniversalTool.Detect,
        connectionError('malformed', 'Anomalies are malformed.'),
      );
    }
    return anomalies;
  }

  private emit(change: 'manifest' | 'identity'): void {
    for (const listener of [
      ...this.listeners,
    ]) {
      listener(change);
    }
  }

  private async refreshIdentity(): Promise<void> {
    if (this.discovery.declaration === undefined) {
      return;
    }
    try {
      const next = await readIdentity({
        session: this.init.session,
        discovery: this.discovery,
        meta: this.meta(),
        signal: this.lifetime.signal,
      });
      if (this.identityUnreadable) {
        this.identityUnreadable = false;
        this.unavailableReason = undefined;
        this.emit('manifest');
      }
      if (sameIdentity(next, this.currentIdentity)) {
        return;
      }
      this.currentIdentity = next;
      this.emit('identity');
    } catch (error) {
      if (this.lifetime.signal.aborted) {
        return;
      }
      // The thing may have been replaced: until its identity reads again, the
      // connection cannot be trusted with refs or recorded results.
      this.identityUnreadable = true;
      this.unavailableReason = `its identity could not be re-read after a change: ${error instanceof Error ? error.message : String(error)}`;
      this.emit('manifest');
    }
  }

  private async refreshManifest(): Promise<void> {
    this.refreshes += 1;
    const order = this.refreshes;
    try {
      const served = await this.init.session.listServed(this.lifetime.signal);
      if (order < this.appliedRefresh) {
        // One that started later has already been applied.
        return;
      }
      this.appliedRefresh = order;
      const outcome = discover(this.init.session.capabilities, served, this.init.catalog);
      this.served = served;
      if (!outcome.ok) {
        this.unavailableReason = `the server ${outcome.reason}`;
        this.emit('manifest');
        return;
      }
      this.unavailableReason = this.identityUnreadable ? this.unavailableReason : undefined;
      this.discovery = outcome.discovery;
      this.emit('manifest');
    } catch {
      // A failed re-list leaves the last manifest in place; a closed session ends the connection.
    }
  }

  private watch(): void {
    const relist = (): void => {
      void this.refreshManifest();
    };
    this.onNotification(McpNotification.ToolsListChanged, relist);
    this.onNotification(McpNotification.ResourcesListChanged, relist);
    this.onNotification(EventsNotification.ListChanged, relist);
    this.onNotification(McpNotification.ResourceUpdated, (params) => {
      if (params.uri === IDENTITY_URI) {
        void this.refreshIdentity();
      }
    });
    if (this.served.events.some((event) => event.name === IDENTITY_CHANGED_EVENT)) {
      void this.followIdentityEvents();
    }
    void this.followIdentityResource();
  }

  /** Has the server say when its identity changes, where it takes subscriptions. */
  private async followIdentityResource(): Promise<void> {
    const { session } = this.init;
    const { resources } = session.capabilities;
    const offered =
      this.discovery.declaration !== undefined &&
      isRecord(resources) &&
      resources.subscribe === true;
    if (!offered) {
      return;
    }
    // One that refuses still says so by `identity.changed` or not at all, as before.
    const stop = await session
      .watchResource(IDENTITY_URI, this.lifetime.signal)
      .catch(() => undefined);
    if (stop === undefined) {
      return;
    }
    if (this.released) {
      await stop();
      return;
    }
    this.offs.add(() => void stop());
  }

  private async followIdentityEvents(): Promise<void> {
    const stream = this.openStream({
      event: IDENTITY_CHANGED_EVENT,
      signal: this.lifetime.signal,
    });
    for await (const message of stream) {
      if (message.type === 'event') {
        await this.refreshIdentity();
      }
    }
  }
}

/** @public Parses a tool result loosely (exposed for the conformance runner). */
export function parseToolResult(value: unknown): ToolResult | undefined {
  const parsed = ToolResultSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

//#endregion
