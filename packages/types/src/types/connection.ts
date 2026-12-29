/**
 * The connection contract (spec 35): the values that cross a connection
 * (refs, blobs, secrets, receipts), the provider contract an MCP bridge or a
 * source implements, the harness configuration for connections and triggers,
 * and the framework events connections emit.
 *
 * `@noetic-tools/core` receives providers, profiles and a verifier from the
 * caller and resolves connections through this contract; it never imports
 * `@noetic-tools/mcp`, a profile package or `@noetic-tools/verify`.
 */

import { z } from 'zod';
import type { Expression } from '../schemas/expression';
import type { ArtifactStore } from './artifact-store';
import type { TriggerObservation } from './observation';
import type {
  AnyExtension,
  AnyProfile,
  Determinism,
  ExtensionRange,
  LookMode,
  ProfileRange,
  ReplayMode,
  SenseDescriptor,
  SenseId,
} from './profile';
import type { Spawn, SubprocessChoice } from './subprocess-adapter';

export * from './connection-values';

//#region Constants

/** @public `_meta` key carrying a call's idempotency key (spec 35 § Durability). */
export const IDEMPOTENCY_KEY_META = 'tools.noetic/idempotency-key';

/** @public `_meta` key only the harness sets, confirming a `guarded` operation was approved (spec 36 § Errors). */
export const CONFIRMED_META = 'tools.noetic/confirmed';

/** @public `_meta` key naming the instance a request targets when one server serves several connections (spec 36). */
export const INSTANCE_META = 'tools.noetic/instance';

/** @public The MCP `extensions` capability key a server declares its profiles under (spec 36 § Declaring a server). */
export const PROFILES_CAPABILITY = 'tools.noetic/profiles';

/** @public The item type a trigger's event is attached to its turn as (spec 35 § Triggers). */
export const CONNECTION_EVENT_ITEM_TYPE = 'noetic:connection_event';

/** @public Text a resolved secret value is replaced with wherever it would be stored, traced or shown. */
export const REDACTED_TEXT = '<redacted>';

/** @public How long a pool lease may go unrenewed before it is reclaimed (spec 35 § Pools and leases). */
export const LEASE_RECLAIM_MS = 12e4;

/** @public How often the holding harness renews a pool lease (spec 35 § Pools and leases). */
export const LEASE_RENEW_MS = 15e3;

/** @public How many events a wait buffers before it drops the oldest and records a gap (spec 35 § Events). */
export const WAIT_BUFFER_LIMIT = 1e4;

//#endregion

//#region Errors (wire)

/** @public The error codes a server returns in `structuredContent.code` (spec 36 § Errors). */
export const ConnectionErrorCode = {
  Undeclared: 'undeclared',
  Unsupported: 'unsupported',
  Unresolved: 'unresolved',
  Ambiguous: 'ambiguous',
  Unavailable: 'unavailable',
  Guarded: 'guarded',
  Malformed: 'malformed',
  StaleReference: 'stale_reference',
  NotFound: 'not_found',
  PermissionDenied: 'permission_denied',
  RateLimited: 'rate_limited',
  Busy: 'busy',
  Conflict: 'conflict',
  OutcomeUnknown: 'outcome_unknown',
  Cancelled: 'cancelled',
} as const;

/** @public One of `ConnectionErrorCode`. */
export type ConnectionErrorCode = (typeof ConnectionErrorCode)[keyof typeof ConnectionErrorCode];

/** @public A refused or failed operation, as a server reports it. `ambiguous` carries `details.candidates`. */
export interface ConnectionErrorPayload {
  readonly code: ConnectionErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** @public Zod schema for `ConnectionErrorPayload` (an MCP tool error's `structuredContent`). */
export const ConnectionErrorPayloadSchema: z.ZodType<ConnectionErrorPayload> = z.object({
  code: z.enum([
    'undeclared',
    'unsupported',
    'unresolved',
    'ambiguous',
    'unavailable',
    'guarded',
    'malformed',
    'stale_reference',
    'not_found',
    'permission_denied',
    'rate_limited',
    'busy',
    'conflict',
    'outcome_unknown',
    'cancelled',
  ]),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});

/** @public `NoeticConfigError` codes for connection setup and validation (spec 35 § Errors). */
export const ConnectionConfigErrorCode = {
  Unknown: 'CONNECTION_UNKNOWN',
  Unsatisfied: 'CONNECTION_UNSATISFIED',
  NotAllowed: 'CONNECTION_NOT_ALLOWED',
  Invalid: 'CONNECTION_INVALID',
  ToolCollision: 'CONNECTION_TOOL_COLLISION',
  NameTaken: 'CONNECTION_NAME_TAKEN',
} as const;

/** @public One of `ConnectionConfigErrorCode`. */
export type ConnectionConfigErrorCode =
  (typeof ConnectionConfigErrorCode)[keyof typeof ConnectionConfigErrorCode];

/** @public What a connection did not offer (`CONNECTION_UNSATISFIED`'s `missing`). */
export type ConnectionMissing =
  | {
      readonly kind: 'profile';
      readonly profile: string;
      readonly range: string;
    }
  | {
      readonly kind: 'extension';
      readonly extension: string;
      readonly range: string;
    }
  | {
      readonly kind: 'operation';
      readonly op: string;
    }
  | {
      readonly kind: 'event';
      readonly event: string;
    }
  | {
      readonly kind: 'sense';
      readonly sense: string;
    };

//#endregion

//#region Provider contract

/** @public A JSON Schema object, as a server or profile publishes it. */
export type JsonSchemaObject = Readonly<Record<string, unknown>>;

/** @public The OVP subject a connection drives: `instance` changes whenever the thing is replaced. */
export interface ConnectionIdentity {
  readonly surface: string;
  readonly instance: string;
  /** Non-negative; moves on code edits. Absent when edits cannot be seen. */
  readonly epoch?: number;
}

/** @public Where a manifest part comes from. */
export interface ConnectionPartOrigin {
  /** The profile (`'browser'`) that defines it, when it is a profile part. */
  readonly profile?: string;
  /** The extension id that defines it, when it is an extension part. */
  readonly extension?: string;
}

/**
 * @public
 * Hints a server publishes about an operation (MCP tool `annotations`). They
 * are the server's claims, not guarantees: a host may use them to pick a
 * default policy (`readOnlyHint` → allow, `destructiveHint` → approve), but
 * the gates never trust them in place of a `policy` or a profile's `guarded`.
 * `destructiveHint: true` only adds care: it counts as a lasting effect for
 * `step.call` and code calls (spec 35 § Gates).
 */
export interface ConnectionOperationAnnotations {
  /** A human-readable name for the operation. */
  readonly title?: string;
  /** The operation does not change its environment. */
  readonly readOnlyHint?: boolean;
  /** When it changes its environment, the change may be destructive (not only additive). */
  readonly destructiveHint?: boolean;
  /** Calling it again with the same arguments has no further effect. */
  readonly idempotentHint?: boolean;
  /** It reaches an open world of outside entities (the web), not a closed domain. */
  readonly openWorldHint?: boolean;
}

/** @public The server's own interface for an operation (MCP Apps, a tool's `_meta.ui`). */
export interface ConnectionOperationUi {
  /** The `ui://` page that shows the operation's result. */
  readonly resourceUri?: string;
  /**
   * Who may call the operation: the model, the server's own page (`'app'`), or
   * both. Absent means both. Without `'model'`, no model tool offers it and
   * the gates refuse a call from a model or a document. A `step.call` the
   * host's code wrote may still make one.
   */
  readonly visibility?: ReadonlyArray<'model' | 'app'>;
}

/** @public One operation a connection offers. */
export interface ConnectionOperationInfo extends ConnectionPartOrigin {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: JsonSchemaObject;
  readonly outputSchema?: JsonSchemaObject;
  readonly eager?: boolean;
  readonly effects?: boolean;
  readonly once?: boolean;
  readonly guarded?: boolean;
  readonly sense?: SenseId;
  /** The server's hints about the operation, when it publishes any. */
  readonly annotations?: ConnectionOperationAnnotations;
  /** Present when the server gives the operation an interface of its own. */
  readonly ui?: ConnectionOperationUi;
}

/** @public One readable resource (a profile `read`). */
export interface ConnectionResourceInfo extends ConnectionPartOrigin {
  readonly name: string;
  readonly description?: string;
  readonly schema?: JsonSchemaObject;
  readonly sense?: SenseId;
  readonly look?: LookMode;
}

/** @public One event a connection can deliver. */
export interface ConnectionEventInfo extends ConnectionPartOrigin {
  readonly name: string;
  readonly description?: string;
  readonly payloadSchema?: JsonSchemaObject;
  readonly argumentsSchema?: JsonSchemaObject;
  readonly sense?: SenseId;
  readonly replay: ReplayMode;
  /** The payload field naming the event's natural thread. */
  readonly thread?: string;
}

/** @public What a connection offers: profiles, extensions, operations, resources, events, senses. */
export interface ConnectionManifest {
  /** Profile name → implemented version (`{ browser: '1.2.0', ui: '1.1.0' }`). */
  readonly profiles: Readonly<Record<string, string>>;
  /** Extension id → implemented version. */
  readonly extensions: Readonly<Record<string, string>>;
  readonly operations: Readonly<Record<string, ConnectionOperationInfo>>;
  readonly resources: Readonly<Record<string, ConnectionResourceInfo>>;
  readonly events: Readonly<Record<string, ConnectionEventInfo>>;
  /** Sense → OVP channel descriptor, as the server declares it. */
  readonly senses: Readonly<Record<string, SenseDescriptor>>;
  readonly determinism?: Determinism;
  /** JSON Schema of the setup a pool accepts. */
  readonly setup?: JsonSchemaObject;
}

/** @public A question a long-running operation asked (MCP Tasks `input_required`). */
export interface ConnectionInputRequest {
  readonly id: string;
  readonly message: string;
  readonly schema?: JsonSchemaObject;
}

/** @public Options for one call. */
export interface CallOptions {
  readonly signal: AbortSignal;
  /** Sent as `_meta["tools.noetic/idempotency-key"]`. */
  readonly idempotencyKey: string;
  /** Set only by the harness after approval; sent as `_meta["tools.noetic/confirmed"]`. */
  readonly confirmed?: boolean;
  /**
   * The id of the tool call this serves, when it came through a model's tool. A
   * step that runs such a tool itself has no call, and gets an id of its own.
   */
  readonly toolCallId?: string;
}

/** @public A call's immediate outcome: a result, a refusal, or a long operation to wait on. */
export type CallResult =
  | {
      readonly status: 'ok';
      readonly output: unknown;
    }
  | {
      readonly status: 'error';
      readonly error: ConnectionErrorPayload;
    }
  | {
      readonly status: 'task';
      readonly taskId: string;
    };

/** @public A call's final outcome. */
export type CallOutcome = Exclude<
  CallResult,
  {
    status: 'task';
  }
>;

/** @public The state of a long-running operation. */
export type ConnectionTaskState =
  | 'working'
  | 'input_required'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** @public Progress of a long-running operation. */
export interface ConnectionTaskStatus {
  readonly taskId: string;
  readonly state: ConnectionTaskState;
  readonly message?: string;
  readonly progress?: {
    readonly current: number;
    readonly total?: number;
  };
  /** Present when `state` is `'input_required'`. */
  readonly request?: ConnectionInputRequest;
}

/** @public Long-running operations (MCP Tasks extension, SEP-2663). */
export interface ConnectionTasks {
  get(
    taskId: string,
    opts: {
      signal: AbortSignal;
    },
  ): Promise<ConnectionTaskStatus>;
  /** Waits for the task to finish, reporting progress as it goes. */
  result(
    taskId: string,
    opts: {
      signal: AbortSignal;
      onProgress?: (status: ConnectionTaskStatus) => void;
    },
  ): Promise<CallOutcome>;
  cancel(taskId: string): Promise<void>;
  /** Answers an `input_required` request. */
  respond(taskId: string, requestId: string, answer: unknown): Promise<void>;
}

/** @public An event as the harness sees it (SEP-3415 `eventId`, `name`, `timestamp`, `data`). */
export interface ConnectionEvent<T = unknown> {
  readonly id: string;
  readonly type: string;
  readonly time: string;
  readonly payload: T;
  readonly cursor: string | null;
  /** Stamped by the harness. */
  readonly connection: string;
  /** The action it is attributed to. */
  readonly actionId?: string;
}

/** @public An event as a provider yields it, before the harness stamps `connection`. */
export type ConnectionEventInit<T = unknown> = Omit<ConnectionEvent<T>, 'connection'>;

/** @public A request to listen for one event type. */
export interface ListenRequest {
  readonly event: string;
  /** Server-side filter arguments, validated against the event's `arguments` schema. */
  readonly arguments?: Readonly<Record<string, unknown>>;
  /** Resume after this cursor; `null` or absent listens from now. */
  readonly cursor?: string | null;
  readonly signal: AbortSignal;
  /**
   * This listener writes each event to durable storage, and calls the message's
   * `stored` when it has (spec 35 § Triggers). A source's `emit` waits for it, so
   * whoever emitted knows the event will not be lost. Triggers set it.
   */
  readonly stores?: boolean;
  /**
   * Records how far the provider has read. The stream calls it with a cursor
   * that came on its own, not on an event (the place a subscription starts
   * from or is made again at, a heartbeat, a gap, a page of a poll), once every
   * event before it is stored, and never after one that was not.
   */
  readonly checkpoint?: (cursor: string) => Promise<void>;
}

/** @public One message on an event stream: an event, a gap, or the end of the stream. */
export type EventStreamMessage<E = ConnectionEventInit> =
  | {
      readonly type: 'event';
      readonly event: E;
      /**
       * Present for a listener that asked with `stores`. Call it once the event is
       * in durable storage, or with the error that kept it out.
       */
      readonly stored?: (error?: unknown) => void;
    }
  | {
      readonly type: 'gap';
      readonly reason: string;
      readonly from?: string | null;
      readonly to?: string | null;
    }
  | {
      readonly type: 'terminated';
      readonly reason: string;
    };

/** @public A live subscription. Iterate it for messages; `ready` resolves once the server confirms. */
export interface EventStream<E = ConnectionEventInit> extends AsyncIterable<EventStreamMessage<E>> {
  /** Resolves when the server confirms the subscription, with the cursor listening starts from. */
  readonly ready: Promise<{
    cursor: string | null;
  }>;
  close(): Promise<void>;
}

/** @public What a provider is given when it connects. */
export interface ConnectOptions {
  /** The harness connection name (or pool name) being connected. */
  readonly name: string;
  readonly signal: AbortSignal;
  /** Where binary content goes; the bridge replaces it with `BlobRef`s. */
  readonly artifacts: ArtifactStore;
  /**
   * Profiles and extensions the harness knows of — the ones its handles name. A
   * provider that checks a server's declaration against profile definitions uses
   * them alongside its own, so `connection('app', browser)` alone carries the
   * profile's flags and schemas (spec 36 § Using a profile).
   */
  readonly profiles?: ReadonlyArray<AnyProfile>;
  readonly extensions?: ReadonlyArray<AnyExtension>;
  /**
   * Registers a credential the provider holds — a bearer token, an OAuth
   * access or refresh token — so the harness replaces it with `"<redacted>"`
   * wherever it would be stored, traced or shown, like a resolved secret.
   */
  readonly redact?: (value: string) => void;
  /** The harness's `environment.secrets`, for a provider that reads its credentials by name. */
  readonly secrets?: SecretResolver;
  /**
   * The harness's subprocess adapters, for a provider that starts a process
   * through a {@link Spawn}.
   */
  readonly subprocess?: SubprocessChoice;
}

/** @public A live connection, as a provider implements it. Steps and tools never hold one directly. */
export interface Connection {
  readonly id: string;
  readonly manifest: ConnectionManifest;
  /** OVP subject. */
  readonly identity: ConnectionIdentity;
  call(op: string, args: unknown, opts: CallOptions): Promise<CallResult>;
  read(
    resource: string,
    opts: {
      signal: AbortSignal;
    },
  ): Promise<unknown>;
  listen(req: ListenRequest): EventStream;
  readonly tasks: ConnectionTasks;
  reset?(opts: { signal: AbortSignal }): Promise<void>;
  /**
   * Set by a connection whose events come at times it can tell in advance, such as
   * `cron()`. A host with no process of its own between events learns from it when
   * to come back (`harness.getNextWakeTime()`).
   */
  readonly schedule?: EventSchedule;
  onChange(listener: (change: 'manifest' | 'identity') => void): () => void;
  /**
   * Set while the connection cannot be used though it is still open — a
   * server whose tools came to contradict its declared profile, or whose
   * identity could not be re-read after a change. The registry marks it
   * `unavailable` (calls fail with `connection_unavailable`) until it clears;
   * a change is signalled through `onChange('manifest')`.
   */
  readonly unavailable?: string;
  readonly closed: Promise<{
    reason: string;
  }>;
  release(): Promise<void>;
}

/** @public Backs one or more connections: an MCP server, a source, an in-memory fake. */
export interface ConnectionProvider {
  /**
   * The connection name, when the provider carries one (`mcp({ name })`). It
   * names the entry in an array of connections; a record key that disagrees
   * with it is `CONNECTION_INVALID`.
   */
  readonly name?: string;
  connect(opts: ConnectOptions): Promise<ReadonlyArray<Connection>>;
  /** Present on providers that can back a pool. */
  provision?(setup: Record<string, unknown>, opts: ConnectOptions): Promise<Connection>;
}

/** @public Whether `value` is a `ConnectionProvider` (has a `connect` function). */
export function isConnectionProvider(value: unknown): value is ConnectionProvider {
  return (
    typeof value === 'object' &&
    value !== null &&
    'connect' in value &&
    typeof value.connect === 'function'
  );
}

//#endregion

//#region Harness configuration

/** @public Makes a connection entry a pool of fresh connections. */
export interface ConnectionPoolConfig {
  readonly max: number;
  readonly warm?: number;
  /** How long a request queues when the pool is full; past it, `connection_unavailable`. */
  readonly waitMs?: number;
}

/** @public `allow`, `deny` and `approve` globs over operation names (spec 35 § Gates). */
export interface ConnectionPolicy {
  readonly allow?: ReadonlyArray<string>;
  readonly deny?: ReadonlyArray<string>;
  readonly approve?: ReadonlyArray<string>;
}

/**
 * @public
 * How a connection's operations reach the model: `'eager'` its profile's eager
 * operations plus `<name>_ops` / `<name>_call` for the rest, `'all'` every
 * operation as its own tool, `'call'` only `<name>_ops` / `<name>_call`, and
 * `'none'` no tools.
 */
export type ConnectionExpose = 'eager' | 'all' | 'call' | 'none';

/** @public Read name → when it is shown to the model. */
export type ConnectionLook = Readonly<Record<string, LookMode>>;

/** @public A harness `connections` entry in its full form. */
export interface ConnectionConfig {
  readonly provider: ConnectionProvider;
  readonly pool?: ConnectionPoolConfig;
  readonly policy?: ConnectionPolicy;
  /** Default `'eager'`. */
  readonly expose?: ConnectionExpose;
  readonly look?: ConnectionLook;
}

/** @public A connection entry: a bare provider is shorthand for `{ provider }`. */
export type ConnectionEntry = ConnectionProvider | ConnectionConfig;

/** @public Connection entries keyed by name. */
export type ConnectionsConfig = Readonly<Record<string, ConnectionEntry>>;

/**
 * @public
 * The `connections` option of the harness and of `execute()`: entries keyed by
 * name, or a list of entries each named by its provider (`mcp({ name })`).
 */
export type ConnectionEntries = ConnectionsConfig | ReadonlyArray<ConnectionEntry>;

/** @public Whether `value` is a connection entry: a provider, or `{ provider }`. */
export function isConnectionEntry(value: unknown): value is ConnectionEntry {
  if (isConnectionProvider(value)) {
    return true;
  }
  return (
    typeof value === 'object' &&
    value !== null &&
    'provider' in value &&
    isConnectionProvider(value.provider)
  );
}

/**
 * @public
 * Part of one connection's model tools, as `connectionTools()` returns it. A
 * step that lists it is offered the tools the turn built for that connection —
 * under the same names — narrowed to the operations matching `ops`.
 */
export interface ConnectionPick {
  readonly kind: 'connection-pick';
  /** The connection name. */
  readonly connection: string;
  /** Operation globs; absent picks every tool of the connection. */
  readonly ops?: ReadonlyArray<string>;
  /** Present when picked from an entry: the step attaches it, as listing the entry would. */
  readonly entry?: ConnectionEntry;
  /** Present when picked from a handle with a profile: what the connection must offer. */
  readonly requirement?: ConnectionRequirement;
  /** The handle's profile, whose ref kinds the harness registers. */
  readonly profile?: AnyProfile;
}

/** @public Whether `value` is a `ConnectionPick`. */
export function isConnectionPick(value: unknown): value is ConnectionPick {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    value.kind === 'connection-pick'
  );
}

/** @public Expands a bare provider to `{ provider }`. */
export function normalizeConnectionEntry(entry: ConnectionEntry): ConnectionConfig {
  if ('provider' in entry) {
    return entry;
  }
  return {
    provider: entry,
  };
}

/** @public Resolves `secret()` names (`environment.secrets`). */
export interface SecretResolver {
  resolve(
    name: string,
    opts: {
      signal: AbortSignal;
    },
  ): Promise<string>;
}

/**
 * @public
 * Starts or joins a turn when a connection reports an event.
 *
 * `filter`, `input` and `thread` each take a function or an expression
 * (spec 33): JSONata over `{ event }`. A trigger written with expressions only is
 * plain data, so it can be added while the harness runs and is kept in storage
 * (spec 35 § Triggers).
 *
 * `connection` and `event` may hold `*`, which matches any run of characters:
 * `connection: '*'` is every harness connection, including one that becomes
 * ready later, and `event: '*'` or `'message.*'` every event that matches. On
 * a connection that has no event the trigger matches, the harness reads its
 * records instead and reports each change as `record.created`,
 * `record.updated` or `record.deleted` (spec 35 § Observed connections).
 */
export interface ConnectionTrigger<P = unknown> {
  readonly id: string;
  /** A harness connection name, or a pattern with `*`. */
  readonly connection: string;
  /** An event name, or a pattern with `*`. */
  readonly event: string;
  /** How the trigger watches a connection that has no event for it. */
  readonly observation?: TriggerObservation;
  /** Filter on the server. */
  readonly arguments?: Readonly<Record<string, unknown>>;
  /**
   * The payload the turn expects: a zod schema, or a JSON Schema. When the
   * harness starts it is checked against what the connection declares for the
   * event, and each event is checked against it before a turn starts.
   */
  readonly payload?: z.ZodType<P> | JsonSchemaObject;
  /** Filter here: a predicate, or an expression that gives `true` to let the event through. */
  readonly filter?: ((event: ConnectionEvent<P>) => boolean) | Expression;
  /** The message the turn starts with: a function, or an expression that gives it. */
  readonly input: ((event: ConnectionEvent<P>) => string) | Expression;
  /**
   * The thread the turn runs on: a function, or an expression that gives its id.
   * Default: the profile's natural thread for the event, else the trigger id.
   */
  readonly thread?: ((event: ConnectionEvent<P>) => string) | Expression;
}

//#endregion

//#region Sources and cron

/** @public An event a source emits. */
export interface SourceEmitEvent<T extends string = string, P = unknown> {
  readonly type: T;
  readonly id: string;
  readonly payload: P;
  readonly cursor?: string | null;
  /** ISO timestamp; defaults to now. */
  readonly time?: string;
}

/** @public Event type → payload schema. */
export type SourceEventSchemas = Readonly<Record<string, z.ZodType>>;

/** @public The union of events a source with schemas `E` can emit. */
export type SourceEventOf<E extends SourceEventSchemas> = {
  [K in keyof E & string]: SourceEmitEvent<K, z.output<E[K]>>;
}[keyof E & string];

/** @public What a source's `start` receives. */
export interface SourceStartContext<E extends SourceEventSchemas> {
  /** As `ConnectionSource.emit`: resolves once the event is stored by every trigger listening. */
  emit(event: SourceEventOf<E>): Promise<void>;
  /** The last durable cursor a trigger recorded, or `null` on a first start. */
  readonly cursor: string | null;
  readonly signal: AbortSignal;
}

/** @public `defineSource()`'s argument. */
export interface SourceDefinition<E extends SourceEventSchemas> {
  readonly events: E;
  start?(ctx: SourceStartContext<E>): Promise<void> | void;
  /** When the source's events are due, for a source that can tell in advance. */
  readonly schedule?: EventSchedule;
}

/**
 * @public
 * When a connection's next event is due, worked out from a listener's cursor.
 */
export interface EventSchedule {
  /**
   * Epoch ms of the first event after `cursor`, or undefined when there is none.
   * With no cursor, the first event after `now`.
   */
  next(cursor: string | null, now: number): number | undefined;
  /**
   * The cursor a listener that has none starts from at `now`. It is stored, so a
   * host that is not running when the first event falls due still gets it.
   */
  begin(now: number): string;
}

/** @public An in-process event stream registered as a connection. */
export interface ConnectionSource<E extends SourceEventSchemas = SourceEventSchemas>
  extends ConnectionProvider {
  readonly kind: 'source';
  readonly events: E;
  /**
   * Pushes an event from host code. Resolves once every trigger listening for it
   * has written it to its durable inbox, and rejects if one could not. So a host
   * that got the event from somewhere that retries (a webhook, a queue) can
   * acknowledge it only after this resolves. With no trigger listening, the event
   * is held in memory for the next listener and this resolves at once.
   */
  emit(event: SourceEventOf<E>): Promise<void>;
}

/** @public The signature of `defineSource()` (implemented in `@noetic-tools/core`). */
export type DefineSource = <const E extends SourceEventSchemas>(
  definition: SourceDefinition<E>,
) => ConnectionSource<E>;

/** @public `cron()` options. */
export interface CronOptions {
  /** IANA timezone; default UTC. */
  readonly timezone?: string;
}

/** @public The payload of a cron `tick`. */
export interface CronTick {
  /** The scheduled time this tick is for (ISO). */
  readonly scheduledFor: string;
}

/** @public The event schemas of a cron source: one event, `tick`. */
export type CronEvents = {
  readonly tick: z.ZodType<CronTick>;
};

/** @public The signature of `cron()` (implemented in `@noetic-tools/core`). */
export type Cron = (schedule: string, options?: CronOptions) => ConnectionSource<CronEvents>;

//#endregion

//#region Handles and requirements

/** @public How long a fresh connection lives: one per run, or one per parallel path. */
export type FreshScope = 'run' | 'path';

/** @public `connection()`'s options. */
export interface ConnectionHandleOptions {
  /** The harness connection (or pool) to bind to; default the handle's name. */
  readonly from?: string;
  readonly fresh?: FreshScope;
  /** Passed to the pool's provider; validated against the profile's setup schema. */
  readonly setup?: Readonly<Record<string, unknown>>;
  /** Extensions required, each with a range or an `Extension`/`ExtensionRange`. */
  readonly extensions?: ReadonlyArray<AnyExtension | ExtensionRange>;
}

/** @public A connection a workflow needs, as `connection(name, profile?, options?)` returns it. */
export interface ConnectionHandle<P extends AnyProfile | undefined = AnyProfile | undefined> {
  readonly kind: 'connection-handle';
  readonly name: string;
  readonly profile: P;
  /** The profile range required; defaults to `^<installed profile version>`. */
  readonly range?: string;
  readonly options: ConnectionHandleOptions;
}

/** @public The signature of `connection()` (implemented in `@noetic-tools/core`). */
export interface ConnectionFn {
  (
    name: string,
    profile?: undefined,
    options?: ConnectionHandleOptions,
  ): ConnectionHandle<undefined>;
  <P extends AnyProfile>(
    name: string,
    profile: P | ProfileRange<P>,
    options?: ConnectionHandleOptions,
  ): ConnectionHandle<P>;
}

/** @public What a handle or manifest entry requires of a connection, checked at negotiation. */
export interface ConnectionRequirement {
  /** Profile name and semver range (implies its parents' ranges). */
  readonly profile?: {
    readonly name: string;
    readonly range: string;
  };
  /** Extension id → semver range. */
  readonly extensions?: Readonly<Record<string, string>>;
  /** Optional operations derived from use. */
  readonly operations?: ReadonlyArray<string>;
  readonly events?: ReadonlyArray<string>;
  readonly senses?: ReadonlyArray<string>;
}

/** @public What a host lets a document use of one connection (`dynamicWorkflow({ connections })`). */
export interface ConnectionAllowlistEntry {
  /** Operation globs. */
  readonly ops?: ReadonlyArray<string>;
  /** Event globs. */
  readonly events?: ReadonlyArray<string>;
  /** Setup field → allowed value patterns (`*` globs). */
  readonly setup?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Secret name → the one `op.field` it may fill (`'ui.fill.text'`). */
  readonly secrets?: Readonly<Record<string, string>>;
}

/** @public Harness connection name → what a document may use of it. */
export type ConnectionAllowlist = Readonly<Record<string, ConnectionAllowlistEntry>>;

/**
 * @public
 * The MCP servers a document may connect (`dynamicWorkflow({ mcp })`,
 * `parseAndRunWorkflow({ mcp })`): its `{ "mcp": … }` entries, in a node's
 * `tools` or the document's `connections`. A server no grant matches fails
 * with `CONNECTION_NOT_ALLOWED`.
 */
export interface McpAllowlist {
  /** HTTP and SSE servers, by URL pattern. */
  readonly urls?: ReadonlyArray<McpUrlGrant>;
  /** Stdio servers, each named by its exact command line. */
  readonly commands?: ReadonlyArray<McpCommandGrant>;
  /**
   * Builds the provider for a granted server, with its secrets resolved:
   * `mcp` from `@noetic-tools/mcp`, since a granted server is already the
   * shape `mcp()` takes. A stdio server is the exact command a grant names.
   * Without it, a document that names a server fails with `CONNECTION_INVALID`.
   */
  readonly provider?: (server: GrantedMcpServer) => ConnectionProvider;
}

/** @public An HTTP or SSE server a document may name. */
export interface McpUrlGrant {
  /**
   * `<scheme>://<host>[:<port>]<path>`, matched part by part
   * (`https://*.example.com/mcp/*`). The scheme is `http` or `https`; the host
   * matches case-insensitively and may start with `*.` for any subdomain; the
   * port is a number or `*`, and when left out is the scheme's default; in the
   * path, which defaults to `/`, `*` matches any run of characters. The query
   * is not matched.
   */
  readonly url: string;
  /** Secret name → the one header it may fill (names match case-insensitively). Headers take no other values. */
  readonly secrets?: Readonly<Record<string, string>>;
  /** The gates' policy for a matching server. A document never sets one. */
  readonly policy?: ConnectionPolicy;
}

/** @public A stdio server a document may name: this command with exactly these args. */
export interface McpCommandGrant {
  readonly command: string;
  /** Default: none. */
  readonly args?: ReadonlyArray<string>;
  /** Secret name → the one environment variable it may fill. The environment takes no other values. */
  readonly secrets?: Readonly<Record<string, string>>;
  /** The gates' policy for this server. A document never sets one. */
  readonly policy?: ConnectionPolicy;
}

/**
 * @public
 * A header or environment variable, as ACP's `HttpHeader` and `EnvVariable`
 * (and `mcp()`) write it.
 */
export interface McpNamedValue {
  readonly name: string;
  readonly value: string;
}

/**
 * @public
 * A server a grant allows, as `McpAllowlist.provider` receives it: ACP's
 * `McpServer` shape with each `$secret` resolved, which `mcp()` takes as it
 * stands.
 */
export type GrantedMcpServer =
  | {
      readonly name: string;
      readonly type: 'http' | 'sse';
      readonly url: string;
      readonly headers: ReadonlyArray<McpNamedValue>;
    }
  | {
      readonly name: string;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly env: ReadonlyArray<McpNamedValue>;
      /** Starts the server where the ACP agent that lists it runs; absent runs it here. */
      readonly spawn?: Spawn;
    };

//#endregion

//#region Status and framework events

/** @public A connection's state. */
export type ConnectionState = 'connecting' | 'ready' | 'unavailable' | 'closed';

/** @public A pool lease. */
export interface ConnectionLease {
  readonly id: string;
  readonly pool: string;
  readonly scope: FreshScope;
  /** The run (and, for `'path'`, the parallel path) holding it. */
  readonly holder: string;
  readonly expiresAt: number;
}

/** @public `harness.getConnectionStatus(name?)`'s entries. */
export interface ConnectionStatus {
  readonly name: string;
  readonly state: ConnectionState;
  readonly identity?: ConnectionIdentity;
  readonly reason?: string;
  /** Present for pools. */
  readonly pool?: {
    readonly max: number;
    readonly leased: number;
    readonly idle: number;
  };
}

/** @public The framework event types connections emit on `getFullStream()` (as `<agent>:<type>`). */
export const ConnectionFrameworkEvent = {
  ConnectionChanged: 'connection_changed',
  ConnectionEvent: 'connection_event',
  ConnectionTask: 'connection_task',
  StreamChanged: 'stream_changed',
  TriggerGaveUp: 'trigger_gave_up',
  TriggerUnobservable: 'trigger_unobservable',
} as const;

/** @public One of `ConnectionFrameworkEvent`. */
export type ConnectionFrameworkEvent =
  (typeof ConnectionFrameworkEvent)[keyof typeof ConnectionFrameworkEvent];

/**
 * @public
 * `trigger_gave_up` data: a trigger will not try this event again. Either its turn
 * failed on every try, or the trigger's own `filter`, `input` or `thread` threw.
 * Nothing about the event is kept; a host that wants it handled sends it again.
 */
export interface TriggerGaveUpEventData {
  readonly connection: string;
  readonly trigger: string;
  readonly event: ConnectionEventInit;
  /** How many times its turn was tried; 0 when the trigger itself threw. */
  readonly attempts: number;
  /** Why the last try failed. */
  readonly error: string;
}

/**
 * @public
 * `trigger_unobservable` data: a trigger cannot hear from a connection it
 * names. The connection has no event the trigger matches, and its records
 * cannot be read instead; `reason` says why. Sent once each time the reason
 * changes. The trigger's other connections are not affected.
 */
export interface TriggerUnobservableEventData {
  readonly connection: string;
  readonly trigger: string;
  /** The trigger's `event`, as written. */
  readonly event: string;
  readonly reason: string;
}

/** @public `connection_changed` data: state, identity or lease changed. */
export interface ConnectionChangedEventData {
  readonly connection: string;
  readonly state: ConnectionState;
  readonly identity?: ConnectionIdentity;
  readonly lease?: ConnectionLease & {
    readonly change: 'acquired' | 'renewed' | 'released' | 'reclaimed';
  };
  readonly reason?: string;
}

/** @public `connection_event` data: an event received. */
export interface ConnectionEventEventData {
  readonly connection: string;
  /** The trigger that matched it, when it came through one. */
  readonly trigger?: string;
  readonly stepId?: string;
  readonly event: ConnectionEvent;
}

/** @public `connection_task` data: progress of a long operation. */
export interface ConnectionTaskEventData {
  readonly connection: string;
  readonly op: string;
  readonly stepId?: string;
  readonly status: ConnectionTaskStatus;
}

/** @public `stream_changed` data: a gap in, or the end of, an event stream. */
export interface StreamChangedEventData {
  readonly connection: string;
  readonly event: string;
  readonly change: 'gap' | 'ended';
  readonly reason: string;
  readonly stepId?: string;
}

//#endregion
