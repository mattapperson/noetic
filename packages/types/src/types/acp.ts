/**
 * Agent Client Protocol (ACP) contract.
 *
 * Noetic drives external coding agents — Claude Code, Codex, Gemini CLI, any
 * ACP-speaking binary — as an **ACP Client**. The agent is a JSON-RPC 2.0 peer
 * reached over a duplex byte stream, so there is no vendor SDK per agent and no
 * closed set of supported agents.
 *
 * This file is the direct analogue of the `ContextLayer` contract: defined in
 * the foundation package so both `@noetic-tools/core` (which executes ACP steps)
 * and `@noetic-tools/acp` (which implements the protocol) depend on it without
 * forming a cycle. Core calls only the methods declared here — the ACP library's
 * `ClientSideConnection` never enters core's dependency graph.
 *
 * Protocol types are re-used verbatim from `@agentclientprotocol/sdk`
 * (spec version 1) rather than mirrored, so the wire surface cannot drift from
 * the specification.
 *
 * @see https://agentclientprotocol.com/
 */

import type * as acp from '@agentclientprotocol/sdk';
import type { RoundUsage } from './common';
import type { Context } from './context';
import type { FsAdapter } from './fs-adapter';
import type { Item } from './items';
import type { ShellAdapter } from './shell-adapter';
import type {
  AcpReattachHandle,
  AcpTransport,
  AcpWhenHostExits,
  LiveHandles,
  Spawn,
  SubprocessChoice,
} from './subprocess-adapter';
import type { ToolIdentity } from './tool-activity';

//#region Step-kind discriminator

/**
 * The single step kind backing every ACP agent. Unlike the closed harness enum
 * it replaces, the *agent* is identified by a free-form `agentId` on the
 * adapter — so adding an agent never touches core or the published JSON Schema.
 * @public
 */
export const ACP_AGENT_STEP_KIND = 'acp-agent';

//#endregion

//#region Transport

/** @public Options a transport factory receives when a step opens a connection. */
export interface AcpTransportOptions {
  /** Working directory the agent process should start in. */
  cwd: string;
  /** Environment overrides layered onto the host environment. */
  env?: Record<string, string | undefined>;
  /** Aborting this signal closes the transport. */
  signal?: AbortSignal;
  /** See {@link AcpWhenHostExits}. */
  whenHostExits?: AcpWhenHostExits;
}

/**
 * Opens a transport on demand. Local agents use a stdio transport over a child
 * process; tests use an in-memory loopback; remote agents can use anything that
 * yields a duplex byte stream.
 * @public
 */
export type AcpTransportFactory = (opts: AcpTransportOptions) => Promise<AcpTransport>;

//#endregion

//#region Permissions

/** @public How a permission request was resolved. */
export const AcpPermissionDecision = {
  Allow: 'allow',
  Deny: 'deny',
  Cancel: 'cancel',
} as const;

/** @public Union of permission decisions. */
export type AcpPermissionDecision =
  (typeof AcpPermissionDecision)[keyof typeof AcpPermissionDecision];

/**
 * The resolved answer to an ACP `session/request_permission` call. The client
 * translates it into the concrete {@link acp.PermissionOption} the agent
 * offered — `optionId` pins an exact option when the resolver picked one.
 * @public
 */
export interface AcpPermissionOutcome {
  decision: AcpPermissionDecision;
  /** Exact option id to select. When omitted the client picks by `decision`. */
  optionId?: string;
  /** Why this decision was made — surfaced on framework events and the steering ledger. */
  reason?: string;
}

/**
 * Matches a tool call the agent wants to run. An omitted field matches anything;
 * all present fields must match.
 * @public
 */
export interface AcpPermissionRule {
  /** ACP tool classification (`read`, `edit`, `execute`, …). */
  kind?: acp.ToolKind;
  /** Matches the tool call title — substring (case-insensitive) or pattern. */
  title?: string | RegExp;
}

/**
 * Declarative permission policy evaluated before the steering pipeline and the
 * `onPermissionRequest` handler.
 * @public
 */
export interface AcpPermissionPolicy {
  /**
   * Decision when no rule matches and no later resolver decides. Defaults to
   * `'deny'` — an unattended agent must not get blanket approval by omission.
   */
  default?: AcpPermissionDecision;
  /** Rules granting permission. Evaluated before {@link deny}. */
  allow?: ReadonlyArray<AcpPermissionRule>;
  /** Rules refusing permission. */
  deny?: ReadonlyArray<AcpPermissionRule>;
  /**
   * Prefer the agent's `allow_always` / `reject_always` options over the
   * `*_once` variants, so a decision persists for the rest of the session.
   */
  persist?: boolean;
}

/**
 * Async escape hatch for decisions a declarative policy cannot express —
 * human-in-the-loop approval, a remote policy service, an LLM judge.
 *
 * Receives the executing {@link Context} because reaching a human almost always
 * means reaching a channel: `ctx.send` the request out, `ctx.recv` the decision
 * back. Without it a handler could only answer from what it closed over.
 * @public
 */
export type AcpPermissionHandler = (
  request: acp.RequestPermissionRequest,
  ctx: Context,
  info: AcpPermissionRequestInfo,
) => Promise<AcpPermissionOutcome>;

/**
 * Which agent and step raised a permission request. The protocol request says
 * what the agent wants to do but not who is asking, and a human answering
 * needs both to make sense of the prompt.
 * @public
 */
export interface AcpPermissionRequestInfo {
  /** `agentId` of the adapter whose turn raised the request. */
  agentId: string;
  /** Id of the step whose turn raised it. */
  stepId: string;
}

/**
 * The handler as the protocol client sees it — already bound to the executing
 * context by the runtime. Keeps `Context` out of the client, which only needs
 * to ask the question and get an answer.
 * @public
 */
export type AcpBoundPermissionHandler = (
  request: acp.RequestPermissionRequest,
) => Promise<AcpPermissionOutcome>;

/**
 * The steering tier of permission resolution. Returning `undefined` abstains,
 * handing the decision to the next tier. The runtime wires this to the same
 * `beforeToolCall` pipeline that governs first-party tool calls, so one rule set
 * covers both.
 * @public
 */
export type AcpPermissionSteerer = (
  request: acp.RequestPermissionRequest,
) => Promise<AcpPermissionOutcome | undefined>;

//#endregion

//#region Questions

/**
 * Answers an agent's `elicitation/create` request. The runtime binds it to the
 * harness's held-question seam (spec 27 § Questions the agent asks); the
 * protocol client only asks and relays the answer. A throw answers `cancel`.
 * @public
 */
export type AcpBoundElicitationHandler = (
  request: acp.CreateElicitationRequest,
  info: AcpElicitationInfo,
) => Promise<acp.CreateElicitationResponse>;

/**
 * @public One update about a subagent's child session: its announcement on the
 * session that started it, or the child's own update.
 */
export interface AcpChildUpdate {
  /** The child session. */
  readonly sessionId: string;
  readonly update: acp.SessionNotification['update'];
  /** True for the announcement (`subagent_update` / `subagent_spawned`) on the parent. */
  readonly announcement: boolean;
  /**
   * The child and every subagent above it, outermost first, as last announced:
   * enough to place it under its whole parent chain on its first activity.
   */
  readonly lineage: ReadonlyArray<AcpChildInfo>;
}

/** @public One subagent as its announcements describe it. */
export interface AcpChildInfo {
  readonly sessionId: string;
  readonly title?: string;
  readonly description?: string;
  /** The agent lets a client stop this subagent alone (`capabilities.cancel`). */
  readonly cancellable?: boolean;
}

/** @public What identifies an agent's question beyond its params. */
export interface AcpElicitationInfo {
  /**
   * The agent's JSON-RPC id for the request. A keeper asks a reattached host
   * again with the same id, so it ties the question to its earlier asking.
   */
  readonly requestId?: string | number;
}

//#endregion

//#region Client host

/**
 * Which ACP client capabilities to advertise during `initialize`. Every flag
 * defaults to enabled when the host can back it; setting one to `false`
 * withdraws it, so the agent never attempts the call.
 * @public
 */
export interface AcpClientCapabilityConfig {
  /** Serve `fs/read_text_file` from the host's {@link FsAdapter}. */
  readTextFile?: boolean;
  /** Serve `fs/write_text_file` from the host's {@link FsAdapter}. */
  writeTextFile?: boolean;
  /** Serve the `terminal/*` family from the host's {@link ShellAdapter}. */
  terminal?: boolean;
  /**
   * Directories the agent may reach in addition to the session working
   * directory, which is always allowed. Use for a monorepo sibling, a shared
   * cache, or a scratch dir outside the workspace.
   */
  additionalDirectories?: ReadonlyArray<string>;
  /**
   * Lift filesystem confinement entirely, letting the agent read and write any
   * absolute path the host process can.
   *
   * Off by default, and worth leaving off: ACP places boundary enforcement on
   * the client, and a `permissions` policy does not substitute for it — that
   * answers `session/request_permission`, which covers the agent's tool calls,
   * not the `fs/*` methods it invokes on the client directly.
   */
  allowAnyPath?: boolean;
  /**
   * Advertise form elicitation (`elicitation: { form: {} }`), so the agent may
   * ask a person questions; each is held for a person (spec 27 § Questions the
   * agent asks). Default `true`; `false` withdraws it.
   */
  elicitation?: boolean;
}

/**
 * The client methods an agent can invoke on us. Closed by ACP spec version 1,
 * so a literal union rather than `string`: a typo in a descriptor is a compile
 * error, and consumers narrowing on `activity.method` get exhaustiveness.
 * @public
 */
export type AcpClientMethod =
  | 'fs/read_text_file'
  | 'fs/write_text_file'
  | 'terminal/create'
  | 'terminal/output'
  | 'terminal/wait_for_exit'
  | 'terminal/kill'
  | 'terminal/release';

/**
 * One client-side operation an agent performed — or was refused. Emitted for
 * every `fs/*` and `terminal/*` call the agent makes.
 *
 * This is an *observed* record, not the agent's self-report: `tool_call`
 * updates say what the agent claims it did, while this says what it actually
 * asked the client to do, including the calls that were turned down.
 * @public
 */
export interface AcpClientActivity {
  /** The ACP client method invoked, e.g. `fs/read_text_file`. */
  method: AcpClientMethod;
  /** The session that made the call: the step's own, or a subagent's. */
  sessionId?: string;
  /** Path involved, for the `fs/*` family and `terminal/create`'s cwd. */
  path?: string;
  /** Command line, for `terminal/create`. */
  command?: string;
  /** Terminal handle, for the `terminal/*` family. */
  terminalId?: string;
  /** False when the call was refused — by a withdrawn capability or confinement. */
  allowed: boolean;
  /** Why it was refused. */
  reason?: string;
}

/**
 * The runtime surface an ACP connection is given to satisfy client-side
 * requests. Because file reads/writes and terminal commands are served from
 * Noetic's own adapters, everything the sub-agent touches passes through the
 * same sandboxing, virtual-filesystem, and audit machinery as first-party steps.
 * @public
 */
export interface AcpClientHost {
  /** Connection-scoped live handles for client terminals and announced child agents. */
  readonly subprocesses?: LiveHandles;
  /** Working directory for the session (resolved from `ctx.cwdState.cwd`). */
  readonly cwd: string;
  readonly fs: FsAdapter;
  readonly shell: ShellAdapter;
  /** Conversation thread id, for hosts that scope state per thread. */
  readonly threadId: string;
  /**
   * Aborting it ends the connection. It follows the execution that opens the
   * connection, and for a session kept past its run only until that session is
   * open: from then on each turn is cancelled by its own signal.
   */
  readonly signal?: AbortSignal;
  /**
   * Capability advertisement overrides. Connection-level: ACP negotiates the
   * client capability set once during `initialize`, so this cannot change for
   * the life of a connection.
   */
  readonly capabilities?: AcpClientCapabilityConfig;
  /**
   * Permission resolution, in the order it is consulted: the declarative
   * policy, then steering, then the async handler. The protocol client owns the
   * resolution logic; the host only supplies the inputs.
   *
   * These are **per-turn**, and deliberately mutable: a session reused across
   * several steps must answer with the CURRENT step's policy, not the one that
   * happened to open the connection. The client reads them at call time, so
   * the runtime updates them before each turn.
   */
  permissions?: AcpPermissionPolicy;
  steerPermission?: AcpPermissionSteerer;
  /**
   * The harness's approval seam, asked when no policy rule, steering decision or
   * handler settled a permission request and the policy names no default
   * (spec 08 § Held tool calls). Set by the runtime.
   */
  approvePermission?: AcpPermissionSteerer;
  onPermissionRequest?: AcpBoundPermissionHandler;
  /** Answers `elicitation/create`. Per-turn; none answers `cancel`. */
  onElicitation?: AcpBoundElicitationHandler;
  /**
   * Receives a subagent's child-session traffic and each announcement of a
   * child, which the runtime shows as a nested agent. Per-turn. Child-session
   * updates never reach {@link onSessionUpdate}.
   */
  onChildUpdate?: (update: AcpChildUpdate) => void;
  /**
   * Receive every `session/update` notification for the active session. Also
   * per-turn — it routes to the running step's event bridge, so a reused
   * session's output is attributed to the step that actually asked for it.
   */
  onSessionUpdate: (notification: acp.SessionNotification) => void;
  /**
   * Receive every `fs/*` and `terminal/*` call the agent makes, allowed or
   * refused. Per-turn like {@link onSessionUpdate}, so activity is attributed
   * to the step that actually caused it.
   */
  onClientActivity?: (activity: AcpClientActivity) => void;
  /**
   * Noetic tools to serve to the agent over MCP. Set before `connect`: agents
   * that read their MCP settings at launch need the bridge to exist first.
   */
  tools?: AcpToolHost;
}

//#endregion

//#region Bridged tools

/**
 * A Noetic tool as an ACP agent sees it: one entry in the `tools/list` answer
 * of the MCP server the bridge serves to the agent.
 * @public
 */
export interface AcpTool {
  /** Wire name, already reduced to `[A-Za-z0-9_-]` so every agent keeps it as-is. */
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the arguments. Always `type: "object"` at the root, as MCP requires. */
  readonly inputSchema: Record<string, unknown>;
  /** Display title, from the tool's `acp.title` when it is a plain string. */
  readonly title?: string;
}

/** @public One `tools/call` the agent made, as the bridge hands it to the host. */
export interface AcpToolCall {
  /** Wire name the agent called. */
  readonly name: string;
  readonly args: unknown;
  /**
   * The agent's own id for the call, when it sends one in the MCP request
   * `_meta`. It equals the `toolCallId` of the ACP `tool_call` update for the
   * same call, which is how the two records are joined.
   */
  readonly agentCallId?: string;
  /** Set by a transport that can prove which prompt originated the call. */
  readonly promptId?: string;
  /**
   * An earlier host was already given this very request and went away before it
   * answered: whether the tool ran there is for the host's records to say.
   */
  readonly redelivered?: boolean;
  /** Aborted when the agent cancels the call. */
  readonly signal: AbortSignal;
}

/** @public What a bridged tool call returns to the agent. */
export interface AcpToolResult {
  /** The exact string a model would receive for the same call. */
  readonly output: string;
  readonly isError: boolean;
}

/**
 * The Noetic tools a connection serves to its agent over MCP.
 *
 * `tools` is fixed for the life of a connection: agents fetch the list once.
 * `call` is per-turn and mutable, like the permission fields on
 * {@link AcpClientHost}: a session reused by several steps runs each call in
 * the context of the step whose turn is in flight.
 * @public
 */
export interface AcpToolHost {
  /** MCP server name the agent sees, and the prefix it puts on tool names. */
  readonly serverName: string;
  readonly tools: ReadonlyArray<AcpTool>;
  call: (call: AcpToolCall) => Promise<AcpToolResult>;
}

/**
 * The exact titles agents give a call to `wireName` on the MCP server
 * `serverName`: Claude Code's `mcp__<server>__<tool>`, Codex's
 * `mcp.<server>.<tool>`, opencode's `<server>_<tool>`, and Antigravity's
 * `Run mcp_<server>_<tool>` (workaround while `agy acp` sends no `callId` in
 * MCP `tools/call` `_meta` — revisit once Antigravity propagates `toolCallId`).
 * @public
 */
export function bridgedToolTitles(serverName: string, wireName: string): ReadonlyArray<string> {
  return [
    `mcp__${serverName}__${wireName}`,
    `mcp.${serverName}.${wireName}`,
    `${serverName}_${wireName}`,
    `Run mcp_${serverName}_${wireName}`,
  ];
}

/**
 * True when an agent's tool call is a call to `wireName` on the MCP server
 * `serverName`, by what the agent itself puts in the call: one of
 * {@link bridgedToolTitles}, or Gemini CLI's id `mcp_<server>_<tool>__call_<n>`.
 * Gemini shortens a long `mcp_<server>_<tool>` with `...` in the middle; the
 * shortened form matches when the tool name starts and ends as it does.
 * @public
 */
export function namesBridgedToolCall(
  serverName: string,
  wireName: string,
  call: {
    toolCallId: string;
    title?: string | null;
  },
): boolean {
  if (call.title && bridgedToolTitles(serverName, wireName).includes(call.title)) {
    return true;
  }
  return geminiToolNameMatches(serverName, wireName, call.toolCallId);
}

/** Whether a Gemini CLI tool call id names `wireName` on `serverName`. */
export function geminiToolNameMatches(
  serverName: string,
  wireName: string,
  toolCallId: string,
): boolean {
  const prefix = `mcp_${serverName}_`;
  const end = toolCallId.lastIndexOf('__call_');
  if (!toolCallId.startsWith(prefix) || end < prefix.length) {
    return false;
  }
  const registered = toolCallId.slice(prefix.length, end);
  if (registered === wireName) {
    return true;
  }
  const gap = registered.indexOf('...');
  if (gap < 0) {
    return false;
  }
  const head = registered.slice(0, gap);
  const tail = registered.slice(gap + 3);
  return (
    wireName.length > head.length + tail.length &&
    wireName.startsWith(head) &&
    wireName.endsWith(tail)
  );
}

//#endregion

//#region Turn IO

/**
 * Why the agent stopped a turn. Derived from `PromptResponse` because the
 * protocol package inlines the union rather than exporting it by name.
 * @public
 */
export type AcpStopReason = acp.PromptResponse['stopReason'];

/** @public Input for one `session/prompt` turn. */
export interface AcpPromptOptions {
  /**
   * Prompt content blocks. Validated against the agent's advertised
   * `promptCapabilities` before sending — the spec requires clients to restrict
   * content types to what the agent accepts.
   */
  content: ReadonlyArray<acp.ContentBlock>;
  /**
   * Aborting this signal issues `session/cancel` and awaits the `cancelled`
   * stop reason. An agent that does not answer the cancel in a few seconds has
   * its connection given up, so the turn always ends.
   */
  signal?: AbortSignal;
  /** The keeper's identity for this prompt when a host may need to collect it later. */
  promptId?: string;
  /**
   * Called when the prompt has been sent, after any turn queued before it, with
   * a `steer` for this turn alone. On a session several callers prompt,
   * {@link AcpSession.steer} reaches whichever turn is running.
   */
  onStart?: (steer: AcpTurnSteer) => void;
}

/** @public {@link AcpSession.steer} for one turn; once that turn is over it sends nothing. */
export type AcpTurnSteer = (opts: AcpSteerOptions) => Promise<AcpSteerResult>;

/** @public Input for {@link AcpSession.steer}. */
export interface AcpSteerOptions {
  /** Content blocks, held to the same `promptCapabilities` as {@link AcpPromptOptions.content}. */
  content: ReadonlyArray<acp.ContentBlock>;
  /**
   * The keeper's identity for this message. On a reattached session, call
   * `resumeTurn()` and steer again with it, during that turn or after it, to
   * learn what became of the message an earlier host sent; one its turn took
   * is not sent twice.
   */
  steerId?: string;
}

/** @public What became of a message given to {@link AcpSession.steer}. */
export interface AcpSteerResult {
  /**
   * `true`: the running turn took the message, and the `prompt()` that runs it
   * collects what follows. `false`: no turn took it, and none is running on it;
   * send it with `prompt()`.
   */
  taken: boolean;
}

/**
 * Result of a completed turn. The interpreter appends `items` to the item log,
 * charges `usage`/`cost`, records `stopReason`, and returns `text` (or parses it
 * through the step's output schema).
 * @public
 */
export interface AcpTurnResult {
  /** The identity of a collected prompt, when requested by the replacement host. */
  promptId?: string;
  /** Why the agent stopped — drives the interpreter's success/error decision. */
  stopReason: AcpStopReason;
  /** Noetic Items produced this turn (assistant message, tool calls, tool results). */
  items: Item[];
  /** The agent's final message: its text after the last tool call of the turn. */
  text: string;
  /**
   * The turn's tokens, as a model round reports them, supplied by an adapter
   * (`usageOf`): billed tokens, never context-window occupancy.
   */
  usage?: RoundUsage;
  cost?: number;
  /**
   * The `usage` the agent's `session/prompt` answer reported, verbatim. The
   * protocol makes it the session's running total, so the runtime never
   * charges it as it is: an adapter whose agent reports each turn's own
   * figures reads them into `usage` (`usageOf`).
   * Context-window occupancy (`usage_update`) is not here.
   */
  reportedUsage?: acp.Usage;
  /** Plan entries reported via `plan` updates, latest snapshot wins. */
  plan?: ReadonlyArray<acp.PlanEntry>;
  /** Slash commands the agent advertised during the turn. */
  availableCommands?: ReadonlyArray<acp.AvailableCommand>;
  /** Mode the session ended the turn in, when the agent reports modes. */
  currentModeId?: string;
}

//#endregion

//#region Session + connection

/** @public Options for creating a session. */
export interface AcpNewSessionOptions {
  /** Absolute working directory for the session. */
  cwd: string;
  /** MCP servers the agent should connect to, gated by its `mcpCapabilities`. */
  mcpServers?: ReadonlyArray<acp.McpServer>;
  /**
   * Trusted instructions added to the agent's own system prompt: the protocol
   * `systemPrompt` (append) when the agent advertises
   * `sessionCapabilities.systemPrompt`, else the adapter's extension; with
   * neither, the request is refused with {@link AcpCapabilityError}.
   */
  instructions?: string;
}

/** @public Options for resuming a previously created session via `session/load`. */
export interface AcpLoadSessionOptions extends AcpNewSessionOptions {
  sessionId: string;
}

/**
 * One ACP session: a conversation with its own history and state, living on the
 * far side of a connection.
 * @public
 */
export interface AcpSession {
  readonly sessionId: string;
  /**
   * What the session was opened with — instructions and `_meta` as sent, cwd,
   * MCP servers, client capabilities — as canonical JSON. Absent on a
   * reattached session, which no request opened here.
   */
  readonly fingerprint?: string;
  /** Mode state when the agent supports session modes. */
  readonly modes?: acp.SessionModeState;
  /**
   * Config options the agent advertises (model, reasoning effort, …), from
   * `session/new` or `session/load`, refreshed by `config_option_update`.
   */
  readonly configOptions?: ReadonlyArray<acp.SessionConfigOption>;
  /** Slash commands currently offered, refreshed by `available_commands_update`. */
  readonly availableCommands: ReadonlyArray<acp.AvailableCommand>;
  /** Run one prompt turn to completion. */
  prompt(opts: AcpPromptOptions): Promise<AcpTurnResult>;
  /** Whether the agent advertised, on `initialize`, that a running turn can be steered. */
  readonly steerable?: boolean;
  /**
   * Put a message into the turn that is running, at once: it does not wait
   * behind queued prompts. The `prompt()` (or `resumeTurn()`) in flight stays
   * the one request that collects the turn. Resolves `taken: false`, and the
   * message is the caller's to send as a prompt, when the agent cannot be
   * steered, no turn is in flight, or the turn ended first. Rejects on a
   * transport or agent error, when the agent may have received the message.
   * Absent where the session has no way to steer.
   */
  steer?(opts: AcpSteerOptions): Promise<AcpSteerResult>;
  /** Send `session/cancel` for an in-flight turn. */
  cancel(): Promise<void>;
  /**
   * Stop one subagent: `session/cancel` for its child session, which the
   * agent announced as cancellable. The session's turn goes on. Absent where
   * the session cannot reach its subagents' sessions.
   */
  cancelChild?(sessionId: string): Promise<void>;
  /**
   * Switch mode. Throws when the agent advertised no modes — on `session/new`
   * or on `session/load`.
   */
  setMode(modeId: string): Promise<void>;
  /**
   * On a reattached session ({@link AcpAgentConnection.attachSession}): collect
   * the turn that was running when the previous host went away. Every update
   * of that turn — those the previous host saw and those sent while no host
   * was attached — arrives again as this turn's output, and any request the
   * agent is still waiting on is asked again. Resolves with the turn's result,
   * including a result delivered to an earlier attachment. Resolves
   * `undefined` if there is no turn for this attachment to collect.
   */
  resumeTurn?(opts: AcpResumeTurnOptions): Promise<AcpTurnResult | undefined>;
  /**
   * Select a model through the `model` config option
   * (`session/set_config_option`). Throws when the agent advertised none.
   */
  setModel(modelId: string): Promise<void>;
}

/**
 * A negotiated connection to an ACP agent — one `initialize` handshake and one
 * transport, able to carry several sessions.
 * @public
 */
export interface AcpAgentConnection {
  /** Everything the agent advertised during `initialize`. */
  readonly agentCapabilities: acp.AgentCapabilities;
  /** Authentication methods the agent offers, empty when it needs none. */
  readonly authMethods: ReadonlyArray<acp.AuthMethod>;
  /** Protocol version agreed with the agent. */
  readonly protocolVersion: number;
  /** Run the `authenticate` flow for one of {@link authMethods}. */
  authenticate(methodId: string): Promise<void>;
  /** Create a session (`session/new`). */
  newSession(opts: AcpNewSessionOptions): Promise<AcpSession>;
  /**
   * The {@link AcpSession.fingerprint} a session opened with `opts` on this
   * connection would have: compare it with a stored one before adopting a
   * session.
   */
  fingerprintFor(opts: AcpNewSessionOptions): string;
  /**
   * Resume a session (`session/load`). Throws {@link AcpCapabilityError} when
   * the agent did not advertise `loadSession`.
   */
  loadSession(opts: AcpLoadSessionOptions): Promise<AcpSession>;
  /**
   * Restore a known-completed transcript into this new step-owned keeper. The
   * adapter owns the transcript namespace and checks the binding before load.
   * Return undefined only when it is safe to open a cold session before dispatch.
   */
  loadCompletedSession?(
    opts: AcpLoadSessionOptions & {
      binding: string;
    },
  ): Promise<AcpSession | undefined>;
  /**
   * Set when the agent can outlive this host and be reattached: store it, and
   * pass it as {@link AcpConnectOptions.reattach} to reach the same agent.
   */
  readonly reattach?: AcpReattachHandle;
  /**
   * True once no request can be answered on this connection any more: it was
   * closed, its agent's stream ended, or the agent never answered a cancel. A
   * kept session on such a connection is replaced, never given to a later turn.
   */
  readonly closed?: boolean;
  /**
   * The live session `sessionId` on a reattached connection, with the modes
   * and config options the agent last advertised — no `session/new` or
   * `session/load`. Rejects with {@link AcpConnectError} when the agent has no
   * such session. Present only on a reattached connection.
   */
  attachSession?(sessionId: string): Promise<AcpSession>;
  /** Close the connection and release the transport. */
  close(): Promise<void>;
  /**
   * Release this host's side of the connection and leave the agent running for
   * a later host: what a host does when it must not adopt a reattached
   * session. Present only when the agent can outlive this host.
   */
  detach?(): Promise<void>;
}

/** @public Options for {@link AcpSession.resumeTurn}. */
export interface AcpResumeTurnOptions {
  /** Aborting it cancels the turn, as for {@link AcpSession.prompt}. */
  signal?: AbortSignal;
  /** Collect this prompt only. Returning no result certifies it was never accepted. */
  promptId?: string;
  /**
   * As {@link AcpPromptOptions.onStart}. With the turn already over, its `steer`
   * sends nothing new: it says what became of an earlier host's messages. Not
   * called when there was no turn to collect.
   */
  onStart?: (steer: AcpTurnSteer) => void;
}

/** @public Options handed to {@link AcpAgent.connect}. */
export interface AcpConnectOptions {
  /** The runtime surface backing client-side ACP methods. */
  host: AcpClientHost;
  /**
   * Aborting it ends the connection. When its reason only lets go of the
   * agent (`letsGoOfAgent`), one reached with {@link reattach} keeps running for another host.
   */
  signal?: AbortSignal;
  /**
   * The MCP servers the step will attach. Agents that must declare servers at
   * launch (to give the tool bridge its settings) read them here; every other
   * agent receives them in `session/new` as usual.
   */
  mcpServers?: ReadonlyArray<acp.McpServer>;
  /**
   * Reach the agent an earlier host started, from its
   * {@link AcpAgentConnection.reattach}, instead of starting one. Rejects with
   * {@link AcpConnectError} when that agent is gone.
   */
  reattach?: AcpReattachHandle;
  /**
   * The session of an earlier completed turn that
   * {@link AcpAgentConnection.loadCompletedSession} may be asked to restore on
   * this connection. An adapter whose agent starts on a clean disk puts that
   * session's transcript in place before it starts the agent.
   */
  completedSessionId?: string;
  /** See {@link AcpWhenHostExits}. Default `'keep'`. */
  whenHostExits?: AcpWhenHostExits;
  /**
   * Where an agent started by a command may run: through the harness adapter
   * the step names, else the one the agent names, else the default. The one
   * it lands on must have `open`.
   */
  subprocess?: SubprocessChoice;
}

/**
 * An ACP agent adapter. `@noetic-tools/acp` exports presets (`claudeCode()`,
 * `codex()`, `gemini()`, `customAcpAgent()`) that return one of these.
 * @public
 */
export interface AcpAgent {
  /** Spec tag for forward-compatibility. */
  readonly specificationVersion: 'acp-v1';
  /**
   * Stable identifier for the agent (`'claude-code'`, `'codex'`, …). Free-form:
   * the set of agents is open, and this is only used for registry lookup,
   * observability, and error messages.
   */
  readonly agentId: string;
  /**
   * The harness subprocess adapter this agent names
   * (`claudeCode({ subprocess: 'builder' })`). A step's own `subprocess` comes
   * before it. A name only: adapters are given once, on the harness, so the
   * name a session record stores is the adapter the agent was started on.
   */
  readonly subprocess?: string;
  /** Open a transport, run `initialize`, and return the negotiated connection. */
  connect(opts: AcpConnectOptions): Promise<AcpAgentConnection>;
  /**
   * Why this agent cannot take tools — an agent attached through a transport
   * the bridge cannot reach, or Gemini CLI in a folder it does not trust. A
   * step that gives it `tools` fails with this error before anything spawns.
   * Otherwise `connect` serves {@link AcpClientHost.tools} to the agent.
   */
  readonly refusesTools?: AcpToolRefusal;
  /**
   * Starts a process where this agent runs and carries its stdio back. A stdio `mcp()` server in the step's `tools` starts through it, so
   * it runs where the agent runs while noetic stays its MCP client. Absent
   * for an agent attached through a transport, which names no such place.
   */
  readonly spawn?: Spawn;
  /**
   * Which of this agent's tools a call of its own is to, read from the
   * agent's update for it (Claude Code's `_meta.claudeCode.toolName`, an MCP
   * call's server and tool). Undefined when the update does not say; the
   * call is then identified by its title. Becomes the call's `toolId` and
   * `toolServer` on its events (spec 08 § Tool calls, plans and agent settings).
   */
  toolIdOf?(update: AcpToolCallUpdate): ToolIdentity | undefined;
}

/**
 * A `tool_call` or `tool_call_update` notification's update.
 * @public
 */
export type AcpToolCallUpdate = Extract<
  acp.SessionUpdate,
  {
    sessionUpdate: 'tool_call' | 'tool_call_update';
  }
>;

/**
 * Why an agent cannot take tools, and the fix it is missing.
 * @public
 */
export interface AcpToolRefusal {
  readonly code:
    | 'ACP_TRANSPORT_CANNOT_REACH'
    | 'ACP_TRANSPORT_CANNOT_LAUNCH'
    | 'ACP_AGENT_CANNOT_TAKE_TOOLS';
  /** Completes "the agent cannot take tools: …". */
  readonly reason: string;
  readonly hint: string;
}

//#endregion

//#region Session policy

/**
 * Controls how an ACP connection is reused and torn down across steps.
 * @public
 */
/**
 * How long an ACP connection outlives the step that opened it.
 *
 * A connection owns a live agent — usually a child process whose stdio keeps
 * the event loop alive — so keeping one is never inferred. Every level beyond
 * the default is something the step asks for explicitly.
 * @public
 */
export const AcpKeepAlive = {
  /** Closed when the step finishes. The default. */
  Step: 'step',
  /** Kept for the rest of the root run, then closed by the harness. */
  Run: 'run',
  /** Kept until `harness.close()`, capped at `run` for activity-enabled subprocess adapters. */
  Harness: 'harness',
} as const;

/** @public Union of connection keep-alive scopes. */
export type AcpKeepAlive = (typeof AcpKeepAlive)[keyof typeof AcpKeepAlive];

/**
 * Controls how an ACP connection is shared and how long it is kept alive.
 * @public
 */
export interface AcpSessionPolicy {
  /**
   * Share one live connection + session under this id, so later steps take
   * their turns against the same agent. Requires {@link keepAlive} `'run'` or
   * `'harness'` — a connection closed at the end of its step has nothing left
   * to share. The steps take the session one at a time, each until it ends, so a
   * tool must not run a step on the session of the step that called it.
   */
  reuse?: string;
  /**
   * How long to keep the connection alive. Defaults to `'step'`: the
   * connection is closed as soon as the step finishes, so nothing is
   * maintained unless the step says so.
   *
   * With an activity-enabled subprocess adapter, `'harness'` is capped at
   * `'run'`: the owning job closes the connection on every outcome. Otherwise
   * `'harness'` hands ownership to the caller. Call `harness.close()` when
   * done, since an undisposed connection can keep the host process running.
   */
  keepAlive?: AcpKeepAlive;
  /**
   * Resume this ACP session id via `session/load` instead of creating a new one.
   * Requires the agent's `loadSession` capability.
   */
  load?: string;
  /**
   * Opt in to completed transcript reuse in a durable named context or recipient invocation.
   * The binding covers the host, worktree, mode, and effective access policy.
   * Change the generation when the projected history is compacted or redacted.
   */
  transcript?: {
    binding: string;
    generation: string;
    project(items: readonly Item[]): readonly Item[] | Promise<readonly Item[]>;
  };
}

//#endregion

//#region Document grants

/**
 * @public
 * The most a document's `acp-agent` nodes may ask of each agent, keyed by
 * agent id (`dynamicWorkflow({ acp })`, `parseAndRunWorkflow({ acp })`). An
 * agent without an entry gets the defaults each field names. A node asking for
 * more fails validation with `CONNECTION_NOT_ALLOWED`.
 */
export type AcpAllowlist = Readonly<Record<string, AcpAgentGrant>>;

/** @public The most a document's `acp-agent` nodes may ask of one agent. */
export interface AcpAgentGrant {
  /** The widest `permissions` policy a node may set. Default: a node may only deny. */
  readonly permissions?: AcpPermissionGrant;
  /**
   * The absolute directory a node's `cwd` must be or sit under. Default: the
   * harness's working directory.
   */
  readonly cwd?: string;
  /**
   * The client capabilities a node may turn on. A capability the node leaves
   * out takes the grant's value. Default: `{ readTextFile: true }`.
   */
  readonly clientCapabilities?: AcpCapabilityGrant;
  /** How a node may keep and resume sessions. Default: `keepAlive` up to `'run'`, no `load`. */
  readonly session?: AcpSessionGrant;
  /**
   * The session modes a node may set. A mode can lift the agent's own
   * permission prompts (`bypassPermissions`, `acceptEdits`), so the default is
   * none: a node may not set `mode`.
   */
  readonly modes?: ReadonlyArray<string>;
  /** The models a node may select. Default: any, since a model changes no permission. */
  readonly models?: ReadonlyArray<string>;
  /**
   * The harness subprocess adapters a node may name. A name moves the agent
   * to another host, so the default is none: a node runs on the default.
   */
  readonly subprocess?: ReadonlyArray<string>;
  /** The harness filesystem adapters a node may name. Default: none. */
  readonly fs?: ReadonlyArray<string>;
  /** The harness shell adapters a node may name. Default: none. */
  readonly shell?: ReadonlyArray<string>;
}

/** @public The widest permission policy a node may set. */
export interface AcpPermissionGrant {
  /** `'allow'` lets a node set `default: 'allow'`; anything else lets it deny or cancel only. */
  readonly default?: AcpPermissionDecision;
  /**
   * Each of a node's `allow` rules must fall within one of these: the same
   * `kind` when this sets one, and a `title` containing this one when this
   * sets one. Default: none, so a node may set no `allow` rules.
   */
  readonly allow?: ReadonlyArray<{
    readonly kind?: acp.ToolKind;
    readonly title?: string;
  }>;
  /** Lets a node set `persist`. */
  readonly persist?: boolean;
}

/** @public The client capabilities a node may turn on. Each defaults to off. */
export interface AcpCapabilityGrant {
  readonly readTextFile?: boolean;
  readonly writeTextFile?: boolean;
  readonly terminal?: boolean;
  /**
   * Whether the agent may ask a person questions (held for a person, spec 27
   * § Questions the agent asks). Granted by default; `false` for a host with
   * nobody to answer.
   */
  readonly elicitation?: boolean;
}

/**
 * @public
 * How a node may keep and resume sessions. A document's sessions never join
 * the host's: their `reuse` keys live in a namespace of their own, one per run
 * of the document. That namespace dies with the run, so a node may keep a
 * session no longer than `'run'`: a `'harness'` session would only leak its
 * agent process.
 */
export interface AcpSessionGrant {
  /** The longest `keepAlive` a node may set. Default: `'run'`. */
  readonly keepAlive?: Exclude<AcpKeepAlive, 'harness'>;
  /** Lets a node resume an agent session by id with `session.load`. */
  readonly load?: boolean;
}

//#endregion

//#region Errors

/**
 * Thrown when an ACP agent is asked for a capability it did not advertise
 * during `initialize` — loading a session, switching mode, sending image
 * content. Raised before anything reaches the wire.
 * @public
 */
export class AcpCapabilityError extends Error {
  readonly agentId: string;
  readonly capability: string;

  constructor(opts: {
    agentId: string;
    capability: string;
    message?: string;
  }) {
    super(
      opts.message ??
        `ACP agent '${opts.agentId}' did not advertise the '${opts.capability}' capability.`,
    );
    this.name = 'AcpCapabilityError';
    this.agentId = opts.agentId;
    this.capability = opts.capability;
  }
}

/** @public Type guard for {@link AcpCapabilityError}. */
export function isAcpCapabilityError(e: unknown): e is AcpCapabilityError {
  return e instanceof AcpCapabilityError;
}

/**
 * Thrown when a connection cannot be established — the agent binary is missing,
 * the handshake fails, or authentication is required and unsatisfied.
 * @public
 */
export class AcpConnectError extends Error {
  readonly agentId: string;
  readonly connectCause?: unknown;
  /**
   * The agent, session, or prompt result is permanently unavailable through
   * this link. The prompt may have had external effects.
   * Recovery reports an unknown outcome if the original prompt may have run.
   */
  readonly gone: boolean;
  /**
   * The connection ended before the prompt was sent on it, so the agent never
   * saw the prompt and another session can take it.
   */
  readonly unsent: boolean;

  constructor(opts: {
    agentId: string;
    message: string;
    cause?: unknown;
    gone?: boolean;
    unsent?: boolean;
  }) {
    super(opts.message);
    this.name = 'AcpConnectError';
    this.agentId = opts.agentId;
    this.connectCause = opts.cause;
    this.gone = opts.gone === true;
    this.unsent = opts.unsent === true;
  }
}

/** @public Type guard for {@link AcpConnectError}. */
export function isAcpConnectError(e: unknown): e is AcpConnectError {
  return e instanceof AcpConnectError;
}

//#endregion

//#region Re-exported protocol types

/**
 * The ACP protocol surface, re-exported so consumers get the wire types without
 * taking a direct dependency on the protocol package.
 * @public
 */
export type {
  AgentCapabilities as AcpAgentCapabilities,
  AuthMethod as AcpAuthMethod,
  AvailableCommand as AcpAvailableCommand,
  ContentBlock as AcpContentBlock,
  CreateElicitationRequest as AcpCreateElicitationRequest,
  CreateElicitationResponse as AcpCreateElicitationResponse,
  McpServer as AcpMcpServer,
  PermissionOption as AcpPermissionOption,
  PlanEntry as AcpPlanEntry,
  PromptCapabilities as AcpPromptCapabilities,
  RequestPermissionRequest as AcpRequestPermissionRequest,
  SessionConfigOption as AcpSessionConfigOption,
  SessionMode as AcpSessionMode,
  SessionModeState as AcpSessionModeState,
  SessionNotification as AcpSessionNotification,
  SessionUpdate as AcpSessionUpdate,
  ToolCallContent as AcpToolCallContent,
  ToolCallStatus as AcpToolCallStatus,
  ToolKind as AcpToolKind,
  Usage as AcpUsage,
  UsageUpdate as AcpUsageUpdate,
} from '@agentclientprotocol/sdk';

//#endregion
