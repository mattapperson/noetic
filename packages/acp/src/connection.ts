/**
 * Drives the ACP agent side of a connection.
 *
 * Wraps the protocol library's `ClientSideConnection` in the Noetic
 * {@link AcpAgentConnection} / {@link AcpSession} contract, so `@noetic-tools/core`
 * can execute an ACP step without ever importing the protocol package.
 *
 * Responsibilities beyond plumbing:
 *  - negotiate `initialize` and hold the agent's advertised capabilities,
 *  - refuse, before anything hits the wire, requests the agent cannot serve
 *    (loading a session, switching mode, sending image/audio content),
 *  - route `session/update` notifications to the turn accumulator *and* the
 *    host, so both the result and the live event stream see every update,
 *  - put a message into a running turn (`steering.ts`),
 *  - translate an aborted turn into `session/cancel` plus the `cancelled`
 *    stop reason the specification requires.
 */

import type * as acp from '@agentclientprotocol/sdk';
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk';
import type {
  AcpAgentConnection,
  AcpChildInfo,
  AcpChildUpdate,
  AcpClientHost,
  AcpContentBlock,
  AcpLoadSessionOptions,
  AcpNewSessionOptions,
  AcpPromptOptions,
  AcpReattachHandle,
  AcpResumeTurnOptions,
  AcpSession,
  AcpSessionNotification,
  AcpSteerOptions,
  AcpSteerResult,
  AcpTransport,
  AcpTurnResult,
  LiveHandles,
  SubprocessHandle,
} from '@noetic-tools/types';
import { AcpCapabilityError, AcpConnectError, letsGoOfAgent } from '@noetic-tools/types';
import { z } from 'zod';
import { clientCapabilitiesFor, NoeticAcpClient } from './client';
import { isTurnOutput, KEEPER_METHODS, KEEPER_PROMPT_ID } from './keeper/relay';
import type { WatchedTransport } from './liveness';
import { watchTransport } from './liveness';
import { ABORT_ANSWER_MS, advertisesSteering, SessionSteering } from './steering';
import type { ToolBridge } from './tool-bridge';
import { AcpTurnAccumulator } from './turn';
import type { TurnUsageOf } from './turn-usage';
import { divertNewerUpdates } from './update-filter';

//#region Types

/** @public Options for {@link openAcpConnection}. */
export interface OpenAcpConnectionOptions {
  agentId: string;
  transport: AcpTransport;
  host: AcpClientHost;
  signal?: AbortSignal;
  /** The tool bridge serving `host.tools`, closed with the connection. */
  tools?: ToolBridge;
  /** How a later host reaches this agent, when it can outlive this one. */
  reattach?: AcpReattachHandle;
  /** The transport reaches an agent an earlier host started (through its keeper). */
  reattached?: boolean;
  /**
   * The agent's own way to take instructions when it does not advertise
   * `sessionCapabilities.systemPrompt`: the `_meta` to send instead.
   */
  instructionsMeta?: InstructionsMeta;
  /**
   * The agent's own session options, sent as `_meta` on every session this
   * connection opens. Its keys win over {@link instructionsMeta}'s.
   */
  sessionMeta?: Readonly<Record<string, unknown>>;
  /** The tokens each turn cost, from the agent's answer: the turn's `usage`. */
  usageOf?: TurnUsageOf;
  /**
   * Allow HTTP MCP servers even when the agent omitted
   * `agentCapabilities.mcpCapabilities.http` in `initialize`.
   *
   * Temporary workaround for agents that support `type: 'http'` in
   * `session/new` without advertising it (e.g. `agy acp` v1.5.20,
   * `google-antigravity/antigravity-cli#1604`). Remove once fixed upstream.
   */
  assumeHttpMcp?: boolean;
}

/** @public See {@link OpenAcpConnectionOptions.instructionsMeta}. */
export type InstructionsMeta = (instructions: string) => Record<string, unknown>;

/** The `_meta` and `systemPrompt` a session request carries. */
interface SessionFields {
  _meta?: Record<string, unknown>;
  systemPrompt?: acp.SystemPrompt;
}

/** Updates held for a session nobody has claimed yet, at most. */
const EARLY_UPDATE_LIMIT = 1e3;
/** Child sessions remembered per connection, at most; the oldest go first. */
const CHILD_LIMIT = 1e3;

/** Routes a session's notifications to whichever turn is currently running. */
type NotificationSink = (notification: AcpSessionNotification) => void;

//#endregion

//#region Content capability gating

/**
 * The spec requires clients to restrict prompt content to what the agent
 * advertised, so an unsupported block is a configuration error raised here
 * rather than an opaque failure on the wire.
 */
export function assertPromptContentSupported(
  agentId: string,
  content: ReadonlyArray<AcpContentBlock>,
  capabilities: acp.PromptCapabilities | undefined,
): void {
  for (const block of content) {
    if (block.type === 'image' && capabilities?.image !== true) {
      throw new AcpCapabilityError({
        agentId,
        capability: 'promptCapabilities.image',
      });
    }
    if (block.type === 'audio' && capabilities?.audio !== true) {
      throw new AcpCapabilityError({
        agentId,
        capability: 'promptCapabilities.audio',
      });
    }
    const embedded = block.type === 'resource' || block.type === 'resource_link';
    if (embedded && capabilities?.embeddedContext !== true) {
      throw new AcpCapabilityError({
        agentId,
        capability: 'promptCapabilities.embeddedContext',
      });
    }
  }
}

/** What the keeper says about a session (`_noetic/keeper/session`). */
const KeeperSessionSchema = z.object({
  known: z.boolean(),
  modes: z.custom<acp.SessionModeState>((value) => isRecord(value)).optional(),
  configOptions: z.custom<acp.SessionConfigOption[]>((value) => Array.isArray(value)).optional(),
  steersLeft: z.boolean().optional(),
  steers: z.record(z.string(), z.string()).optional(),
  turn: z.string().optional(),
});

const StopReasonSchema = z.enum([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
  'cancelled',
]);

/** How the keeper answers `_noetic/keeper/turn`. */
const KeeperTurnSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('idle'),
    neverPrompted: z.boolean().optional(),
    unseen: z.string().optional(),
  }),
  z.object({
    state: z.literal('finished'),
    promptId: z.string().optional(),
    response: z.object({
      stopReason: StopReasonSchema,
      usage: z.custom<acp.Usage>((value) => isRecord(value)).nullish(),
    }),
  }),
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What a session is set up with beyond its request, stable across hosts: the
 * tools the bridge serves (names, descriptions, schemas), the bridge's name and
 * how it is declared, and the client's path rules. Snapshotted when the
 * connection opens, which is when the agent reads its tool list.
 */
function setupOf(host: AcpClientHost, tools: ToolBridge | undefined): Record<string, unknown> {
  return {
    tools: (host.tools?.tools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
    bridge: tools
      ? {
          serverName: tools.server.name,
          declare: tools.declare ?? null,
        }
      : null,
    paths: {
      additionalDirectories: [
        ...(host.capabilities?.additionalDirectories ?? []),
      ].sort(),
      allowAnyPath: host.capabilities?.allowAnyPath === true,
    },
  };
}

/** JSON with object keys sorted, so two spellings of one value compare equal. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (!isRecord(inner)) {
      return inner;
    }
    return Object.fromEntries(
      Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

/**
 * The child session an update announces: the subagents RFD's
 * `subagent_update`, or codex-acp's earlier draft `subagent_spawned`.
 */
export function announcedChild(update: AcpSessionNotification['update']): string | undefined {
  if (update.sessionUpdate === 'subagent_update') {
    return update.sessionId;
  }
  // A draft variant the library does not know arrives as sent (update-filter).
  const draft: Record<string, unknown> = {
    ...update,
  };
  if (draft.sessionUpdate !== 'subagent_spawned') {
    return undefined;
  }
  return typeof draft.subagentSessionId === 'string' ? draft.subagentSessionId : undefined;
}

/** JSON-RPC's "method not found". */
const METHOD_NOT_FOUND = -32601;

function isMethodNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && Reflect.get(error, 'code') === METHOD_NOT_FOUND
  );
}

//#endregion

//#region Session

/** The result of a turn that was cancelled before the agent was asked. */
function cancelledTurn(): AcpTurnResult {
  return new AcpTurnAccumulator().result({
    stopReason: 'cancelled',
  });
}

class AcpSessionImpl implements AcpSession {
  /** Set for the duration of a turn; notifications fan out to it. */
  private activeTurn?: AcpTurnAccumulator;
  /**
   * Tail of the turn queue. An ACP session is one conversation, and its
   * notifications carry no turn id — so two turns in flight at once fan into
   * whichever accumulator was installed last, silently truncating one and
   * corrupting the other. Turns are therefore serialised rather than rejected:
   * a model can emit parallel `acpAgentTool` calls sharing a session, and both
   * deserve a correct answer, just not simultaneously.
   */
  private queue: Promise<unknown> = Promise.resolve();
  /** Set by the connection: how the agent's answer says what a turn cost. */
  usageOf: TurnUsageOf | undefined;
  /** Set by the connection: whether the agent advertised steering. */
  steerable = false;
  private readonly steering: SessionSteering;
  /** Settles once `resumeTurn()` has asked the keeper for the turn it left. */
  private claiming?: Promise<void>;
  /** The turn a `session/cancel` was sent for: it takes no more messages. */
  private cancelledTurn?: AcpTurnAccumulator;
  /** Set by the connection: end it, for a turn left without its agent's answer. */
  giveUp: (reason: string) => void = () => undefined;
  /** Set by the connection: whether it ended, so nothing can be asked on it. */
  ended: () => boolean = () => false;
  /** Set by the connection: answer the permission requests this session's turn still waits on. */
  withdrawPermissions: () => void = () => undefined;
  /** Set by the connection: whether `child` is a subagent below this session the agent lets a client stop. */
  stoppable: (child: string) => boolean = () => false;

  constructor(
    private readonly agentId: string,
    private readonly agent: acp.Agent,
    readonly sessionId: string,
    private modeState: acp.SessionModeState | undefined,
    private options: acp.SessionConfigOption[] | undefined,
    private commands: acp.AvailableCommand[],
    /** Rejects if the agent dies, so a request cannot outlive it. */
    private readonly death: Promise<never>,
    /** What the agent said it accepts, enforced before a turn goes on the wire. */
    private readonly promptCapabilities: acp.PromptCapabilities | undefined,
    /** What the session was opened with; undefined on a reattached session. */
    readonly fingerprint?: string,
  ) {
    this.steering = new SessionSteering({
      agentId,
      sessionId,
      request: async (method, params) => await agent.extMethod?.(method, params),
      cancel: async () => {
        this.withdrawPermissions();
        await agent.cancel({
          sessionId,
        });
      },
      death,
      giveUp: (reason) => this.giveUp(reason),
    });
  }

  /** Whether a turn no prompt asked for is being stopped, so its output is nobody's. */
  get isStoppingStray(): boolean {
    return this.steering.isStoppingStray;
  }

  /** Whether what runs was cancelled: the prompt's turn, or one a steer started. */
  get isCancelled(): boolean {
    return (
      this.isStoppingStray ||
      (this.activeTurn !== undefined && this.cancelledTurn === this.activeTurn)
    );
  }

  get modes(): acp.SessionModeState | undefined {
    return this.modeState;
  }

  get configOptions(): ReadonlyArray<acp.SessionConfigOption> {
    return this.options ?? [];
  }

  get availableCommands(): ReadonlyArray<acp.AvailableCommand> {
    return this.commands;
  }

  /**
   * Take the modes and config options a `session/load` answer advertises. The
   * session is registered before the load (so replayed updates reach it), so
   * these arrive after construction.
   */
  applySettings(settings: Pick<acp.LoadSessionResponse, 'modes' | 'configOptions'>): void {
    if (settings.modes) {
      this.modeState = settings.modes;
    }
    if (settings.configOptions) {
      this.options = settings.configOptions;
    }
  }

  /** Feed a notification to the running turn, if any. */
  receive(notification: AcpSessionNotification): void {
    const update = notification.update;
    if (update.sessionUpdate === 'available_commands_update') {
      this.commands = [
        ...update.availableCommands,
      ];
    }
    if (update.sessionUpdate === 'current_mode_update' && this.modeState) {
      this.modeState = {
        ...this.modeState,
        currentModeId: update.currentModeId,
      };
    }
    if (update.sessionUpdate === 'config_option_update') {
      this.options = update.configOptions;
    }
    this.steering.observe(update);
    this.activeTurn?.push(notification);
  }

  async steer(opts: AcpSteerOptions): Promise<AcpSteerResult> {
    // The keeper says nothing of an earlier host's steers until its turn is claimed.
    await this.claiming;
    return await this.steerTurn(this.activeTurn, opts);
  }

  /** Steer `turn` and no other; with none, only an earlier host's steer has an answer. */
  private async steerTurn(
    turn: AcpTurnAccumulator | undefined,
    opts: AcpSteerOptions,
  ): Promise<AcpSteerResult> {
    assertPromptContentSupported(this.agentId, opts.content, this.promptCapabilities);
    if (!this.steerable || (!turn && !this.steering.mayHaveSent(opts.steerId))) {
      return {
        taken: false,
      };
    }
    return await this.steering.steer(
      opts,
      () => turn !== undefined && this.activeTurn === turn && this.cancelledTurn !== turn,
    );
  }

  async prompt(opts: AcpPromptOptions): Promise<AcpTurnResult> {
    // The specification requires clients to restrict prompt content to what the
    // agent advertised, so an unsupported block is refused here rather than
    // failing opaquely inside the agent. Checked before queueing, so a bad
    // request fails immediately instead of after an unrelated turn.
    assertPromptContentSupported(this.agentId, opts.content, this.promptCapabilities);

    // A turn aborted while another holds the session ends at once.
    const queued = Promise.withResolvers<AcpTurnResult>();
    const onAbort = (): void => queued.resolve(cancelledTurn());
    if (opts.signal?.aborted) {
      onAbort();
    }
    opts.signal?.addEventListener('abort', onAbort, {
      once: true,
    });
    const run = (): Promise<AcpTurnResult> => {
      opts.signal?.removeEventListener('abort', onAbort);
      return this.runTurn(opts);
    };

    // Wait for any turn already running on this session, then take our place at
    // the tail. A failed predecessor must not poison the queue.
    const ours = this.queue.then(run, run);
    this.queue = ours.catch(() => undefined);
    return await Promise.race([
      ours,
      queued.promise,
    ]);
  }

  /** Refuse a prompt, unsent, on a connection the turn before it or a steer may have ended. */
  private assertOpen(signal: AbortSignal | undefined): void {
    if (this.ended() && !signal?.aborted) {
      throw new AcpConnectError({
        agentId: this.agentId,
        message: `The connection to ACP agent '${this.agentId}' ended before the prompt was sent.`,
        unsent: true,
      });
    }
  }

  private async runTurn(opts: AcpPromptOptions): Promise<AcpTurnResult> {
    // Aborted in the queue: it never waited for a steer, so it limits none.
    if (opts.signal?.aborted) {
      return cancelledTurn();
    }
    this.assertOpen(opts.signal);
    // A steer still unanswered may yet start a turn of its own, and updates
    // carry no turn id: this turn starts once nothing else can be running.
    if (!this.steering.isClear) {
      await this.steering.clear(opts.signal).catch((error: unknown) => {
        this.assertOpen(opts.signal);
        throw error;
      });
      this.assertOpen(opts.signal);
    }
    const result = await this.collectTurn(opts.signal, async (turn) => {
      const answer = this.agent.prompt({
        sessionId: this.sessionId,
        ...(opts.promptId === undefined
          ? {}
          : {
              _meta: {
                [KEEPER_PROMPT_ID]: opts.promptId,
              },
            }),
        prompt: [
          ...opts.content,
        ],
      });
      opts.onStart?.((steer) => this.steerTurn(turn, steer));
      return answer;
    });
    if (!result) {
      throw new Error('session/prompt returned no answer.');
    }
    return result;
  }

  /**
   * Make this a reattached session: {@link resumeTurn} collects the turn the
   * previous host left running through the keeper, and the steers it left are
   * settled before anything is sent.
   */
  enableResume(left: z.infer<typeof KeeperSessionSchema>): void {
    this.steering.takeOver(left);
    let isRunning = left.turn === 'running';
    this.resumeTurn = async (opts: AcpResumeTurnOptions) => {
      const claimed = Promise.withResolvers<void>();
      this.claiming = claimed.promise;
      const onAsked = (turn: AcpTurnAccumulator) => {
        claimed.resolve();
        if (isRunning) {
          isRunning = false;
          opts.onStart?.((steer) => this.steerTurn(turn, steer));
          return true;
        }
        return false;
      };
      const collect = () => this.collectKept(opts, onAsked).finally(claimed.resolve);
      const ours = this.queue.then(collect, collect);
      this.queue = ours.catch(() => undefined);
      const result = await ours;
      return (
        result && {
          ...result,
          promptId: opts.promptId,
        }
      );
    };
  }

  private async collectKept(
    opts: AcpResumeTurnOptions,
    onAsked: (turn: AcpTurnAccumulator) => boolean,
  ): Promise<AcpTurnResult | undefined> {
    await this.steering.quiesce(opts.signal);
    let isAnnounced = false;
    const result = await this.collectTurn(opts.signal, (turn) => {
      const answer = this.keeperTurn(opts.promptId);
      isAnnounced = onAsked(turn);
      return answer;
    });
    // A turn already over takes nothing more. With no turn at all the caller
    // prompts next, and that turn can.
    if (result && !isAnnounced) {
      opts.onStart?.((steer) => this.steerTurn(undefined, steer));
    }
    // Now, not at the next prompt: a turn an earlier host's steer started may
    // follow this one, and its output is nobody's. The next prompt settles
    // again, and reports a failure.
    if (!this.steering.isClear) {
      void this.steering.clear(opts.signal).catch(() => undefined);
    }
    return result;
  }

  /** Set on a reattached session; see `AcpSession.resumeTurn`. */
  resumeTurn?: (opts: AcpResumeTurnOptions) => Promise<AcpTurnResult | undefined>;

  /** Ask the keeper for the turn in flight: its updates arrive, then its answer. */
  private async keeperTurn(promptId?: string): Promise<acp.PromptResponse | undefined> {
    const request = this.agent.extMethod?.bind(this.agent);
    if (!request) {
      return undefined;
    }
    const answer = KeeperTurnSchema.parse(
      await request(KEEPER_METHODS.turn, {
        sessionId: this.sessionId,
        promptId,
      }),
    );
    if (answer.state === 'finished' && (promptId === undefined || answer.promptId === promptId)) {
      return answer.response;
    }
    if (
      answer.state === 'idle' &&
      (promptId === undefined ? answer.neverPrompted === true : answer.unseen === promptId)
    ) {
      return undefined;
    }
    throw new AcpConnectError({
      agentId: this.agentId,
      message: 'The keeper cannot establish whether the prompt already ran.',
      gone: true,
    });
  }

  /**
   * Run one turn: updates go to a fresh accumulator while `send` waits for
   * the agent's answer. Undefined when there was no turn to collect.
   */
  private async collectTurn(
    signal: AbortSignal | undefined,
    send: (turn: AcpTurnAccumulator) => Promise<acp.PromptResponse | undefined>,
  ): Promise<AcpTurnResult | undefined> {
    // Cancelled before it started: the agent is never asked, as one asked
    // and then cancelled would answer.
    if (signal?.aborted) {
      return cancelledTurn();
    }
    const accumulator = new AcpTurnAccumulator();
    this.activeTurn = accumulator;
    const opts = {
      signal,
    };
    const interruption = Promise.withResolvers<never>();
    let unanswered: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      const reason = opts.signal?.reason;
      if (letsGoOfAgent(reason)) {
        interruption.reject(
          new AcpConnectError({
            agentId: this.agentId,
            message: String(reason),
          }),
        );
        // The agent may still be on this prompt, so no other turn can use the session.
        this.giveUp('was let go of');
        return;
      }
      // The original prompt answers with a cancelled stop reason. The abort
      // waits for that answer, so the limit bounds the abort too.
      void this.cancel().catch(() => undefined);
      unanswered = setTimeout(() => this.giveUp('did not answer session/cancel'), ABORT_ANSWER_MS);
      this.steering.limitAnswer();
    };
    opts.signal?.addEventListener('abort', onAbort, {
      once: true,
    });
    try {
      const response = await Promise.race([
        send(accumulator),
        this.death,
        interruption.promise,
      ]);
      if (!response) {
        return undefined;
      }
      const usage = this.usageOf?.(response);
      const result = accumulator.result({
        stopReason: response.stopReason,
        ...(usage
          ? {
              usage,
            }
          : {}),
        reportedUsage: response.usage ?? undefined,
      });
      return {
        ...result,
        currentModeId: result.currentModeId ?? this.modeState?.currentModeId,
      };
    } finally {
      clearTimeout(unanswered);
      opts.signal?.removeEventListener('abort', onAbort);
      this.activeTurn = undefined;
      // The turn's owner may still wait for a steer the agent has not answered.
      this.steering.limitOnAbort(signal);
    }
  }

  async cancel(): Promise<void> {
    this.cancelledTurn = this.activeTurn;
    this.withdrawPermissions();
    await this.agent.cancel({
      sessionId: this.sessionId,
    });
  }

  async cancelChild(sessionId: string): Promise<void> {
    // Never this session itself, nor another on the connection: `session/cancel`
    // for those would stop a turn, not a subagent.
    if (!this.stoppable(sessionId)) {
      throw new AcpCapabilityError({
        agentId: this.agentId,
        capability: 'subagent cancel',
        message: `ACP agent '${this.agentId}' announced no subagent '${sessionId}' it lets a client stop below session '${this.sessionId}'.`,
      });
    }
    await this.agent.cancel({
      sessionId,
    });
  }

  async setMode(modeId: string): Promise<void> {
    if (!this.modeState || !this.agent.setSessionMode) {
      throw new AcpCapabilityError({
        agentId: this.agentId,
        capability: 'session/set_mode',
      });
    }
    await Promise.race([
      this.agent.setSessionMode({
        sessionId: this.sessionId,
        modeId,
      }),
      this.death,
    ]);
  }

  async setModel(modelId: string): Promise<void> {
    const model = this.modelOption();
    if (model && this.agent.setSessionConfigOption) {
      const response = await Promise.race([
        this.agent.setSessionConfigOption({
          sessionId: this.sessionId,
          configId: model.id,
          value: modelId,
        }),
        this.death,
      ]);
      this.options = response.configOptions;
      return;
    }
    await this.setModelDirectly(modelId);
  }

  /**
   * The `model` config option: by category, else by id, for an agent that
   * leaves the (optional, UX-only) category off.
   */
  private modelOption(): acp.SessionConfigOption | undefined {
    const selects = (this.options ?? []).filter((option) => option.type === 'select');
    return (
      selects.find((option) => option.category === 'model') ??
      selects.find((option) => option.id === 'model')
    );
  }

  /**
   * An agent that advertises no `model` config option may still take the
   * draft `session/set_model` request (it predates config options). One that
   * does not know it answers "method not found", which is the capability
   * error a step expects.
   */
  private async setModelDirectly(modelId: string): Promise<void> {
    const request = this.agent.extMethod?.bind(this.agent);
    if (!request) {
      throw new AcpCapabilityError({
        agentId: this.agentId,
        capability: 'session/set_config_option:model',
      });
    }
    try {
      await Promise.race([
        request('session/set_model', {
          sessionId: this.sessionId,
          modelId,
        }),
        this.death,
      ]);
    } catch (error) {
      if (isMethodNotFound(error)) {
        throw new AcpCapabilityError({
          agentId: this.agentId,
          capability: 'session/set_config_option:model',
        });
      }
      throw error;
    }
  }
}

//#endregion

//#region Connection

function childStatus(
  update: AcpSessionNotification['update'],
): 'running' | 'completed' | 'failed' | 'stopped' | 'stale' | undefined {
  const fields: Record<string, unknown> = {
    ...update,
  };
  const state = isRecord(fields.state) ? fields.state.state : fields.state;
  const reason = isRecord(fields.state) ? fields.state.stopReason : state;
  switch (state) {
    case 'running':
    case 'requires_action':
      return 'running';
    case 'disconnected':
      return 'stale';
    case 'cancelled':
      return 'stopped';
    case 'failed':
      return 'failed';
    case 'idle':
    case 'completed':
      if (reason === 'cancelled') {
        return 'stopped';
      }
      if (reason === 'error' || reason === 'failed' || reason === 'refusal') {
        return 'failed';
      }
      return 'completed';
    default:
      return undefined;
  }
}

class AcpAgentConnectionImpl implements AcpAgentConnection {
  private readonly sessions = new Map<string, AcpSessionImpl>();
  private readonly replayConflicts = new Map<AcpSessionImpl, Set<string>>();
  /** Each subagent's child session, to the session that announced it. */
  private readonly children = new Map<string, string>();
  /** What each child's announcements said of it. */
  private readonly childInfo = new Map<string, AcpChildInfo>();
  private readonly childHandles = new Map<string, string | null>();
  /** Updates for a session not yet known, oldest first. */
  private early: {
    notification: AcpSessionNotification;
    replayRoots: readonly string[];
  }[] = [];
  /** Set by {@link openAcpConnection}. */
  settings: {
    instructionsMeta?: InstructionsMeta;
    sessionMeta?: Readonly<Record<string, unknown>>;
    usageOf?: TurnUsageOf;
    assumeHttpMcp?: boolean;
    /** Whether the agent advertised steering. */
    steerable?: boolean;
    /** What `initialize` advertised. */
    capabilities?: acp.ClientCapabilities;
    /**
     * What else the agent was set up with when this connection opened, without
     * anything that changes from host to host (addresses, tokens): the tools
     * served to it, the bridge's name, and the client's path rules.
     */
    setup?: Readonly<Record<string, unknown>>;
    /** Where an update of one of this connection's own sessions goes. */
    deliver?: (notification: AcpSessionNotification) => void;
    /** Where a subagent's child-session traffic goes. */
    toChild?: (update: AcpChildUpdate) => void;
  } = {};

  constructor(
    private readonly agentId: string,
    private readonly agent: acp.Agent,
    private readonly transport: AcpTransport,
    private readonly client: NoeticAcpClient,
    readonly agentCapabilities: acp.AgentCapabilities,
    readonly authMethods: ReadonlyArray<acp.AuthMethod>,
    readonly protocolVersion: number,
    private readonly watch: WatchedTransport,
    private readonly tools: ToolBridge | undefined,
    readonly reattach: AcpReattachHandle | undefined,
    reattached: boolean,
    private readonly live?: LiveHandles,
  ) {
    if (live) {
      void watch.death.catch(async () => {
        this.clearSessions();
        await client.dispose();
      });
    }
    if (reattached) {
      this.attachSession = (sessionId) => this.attachTo(sessionId);
    }
    if (transport.detach) {
      this.detach = () => this.letGo();
    }
  }

  get closed(): boolean {
    return this.watch.closed;
  }

  /** Set on a reattached connection; see `AcpAgentConnection.attachSession`. */
  attachSession?: (sessionId: string) => Promise<AcpSession>;

  /** The live session `sessionId`, as the keeper last saw it. */
  private async attachTo(sessionId: string): Promise<AcpSession> {
    const request = this.agent.extMethod?.bind(this.agent);
    const info = request
      ? KeeperSessionSchema.parse(
          await Promise.race([
            request(KEEPER_METHODS.session, {
              sessionId,
            }),
            this.watch.death,
          ]),
        )
      : undefined;
    if (!info?.known) {
      throw new AcpConnectError({
        agentId: this.agentId,
        message: `ACP agent '${this.agentId}' no longer has session ${sessionId}.`,
        gone: true,
      });
    }
    const session = new AcpSessionImpl(
      this.agentId,
      this.agent,
      sessionId,
      info.modes,
      info.configOptions,
      [],
      this.watch.death,
      this.agentCapabilities.promptCapabilities,
    );
    session.enableResume(info);
    return this.track(session);
  }

  /**
   * Route one `session/update` (spec 27 § Subagents' own sessions): an update
   * of one of this connection's sessions is delivered; a subagent's child
   * session's is dropped, never the step's output; one for a session not known
   * yet is held until it is.
   */
  route(notification: AcpSessionNotification, replayRoots?: readonly string[]): void {
    const owner = notification.sessionId;
    if (replayRoots?.length && this.isPastReplay(owner, replayRoots)) {
      return;
    }
    const child = announcedChild(notification.update);
    if (this.quarantined(owner, child)) {
      if (child !== undefined) {
        this.drainChild(child);
      }
      return;
    }
    if (child !== undefined && child !== owner && this.owns(owner)) {
      if (!this.admitOrRecordConflict(owner, child)) {
        return;
      }
      this.adoptChild(child, owner);
      this.describe(child, notification.update, this.replaying(owner));
      this.trackChild(child, notification.update);
      this.settings.toChild?.({
        sessionId: child,
        update: notification.update,
        announcement: true,
        lineage: this.lineageOf(child),
      });
      this.drainChild(child);
    }
    const parent = this.children.get(owner);
    if (parent !== undefined) {
      // A child still speaking is never the oldest to forget.
      this.adoptChild(owner, parent);
      if (child === undefined || child === owner) {
        this.deliverChildUpdate(notification);
      }
      return;
    }
    if (this.sessions.has(owner)) {
      this.settings.deliver?.(notification);
      return;
    }
    this.early.push({
      notification,
      replayRoots:
        replayRoots ??
        [
          ...this.replayConflicts.keys(),
        ].map((session) => session.sessionId),
    });
    if (this.early.length > EARLY_UPDATE_LIMIT) {
      this.early.shift();
    }
  }

  private isPastReplay(owner: string, replayRoots: readonly string[]): boolean {
    const root = this.rootOf(owner);
    return root !== undefined && replayRoots.includes(root) && !this.replaying(root);
  }

  private admitOrRecordConflict(owner: string, child: string): boolean {
    if (
      !this.sessions.has(child) &&
      (!this.children.has(child) || this.rootOf(child) === this.rootOf(owner, child))
    ) {
      return true;
    }
    const root = this.rootOf(owner);
    const session = root !== undefined ? this.sessions.get(root) : undefined;
    if (session) {
      this.replayConflicts.get(session)?.add(child);
    }
    return false;
  }

  private deliverChildUpdate({ sessionId, update }: AcpSessionNotification): void {
    const id = this.childHandles.get(sessionId);
    if (
      id &&
      !this.replaying(sessionId) &&
      update.sessionUpdate === 'agent_message_chunk' &&
      update.content.type === 'text'
    ) {
      this.live?.output(id, update.content.text);
    }
    this.settings.toChild?.({
      sessionId,
      update,
      announcement: false,
      lineage: this.lineageOf(sessionId),
    });
  }

  private quarantined(owner: string, child?: string): boolean {
    let blocked = false;
    for (const conflicts of this.replayConflicts.values()) {
      if (
        conflicts.size &&
        (conflicts.has(owner) ||
          conflicts.has(this.rootOf(owner) ?? owner) ||
          this.lineageOf(owner).some((entry) => conflicts.has(entry.sessionId)))
      ) {
        blocked = true;
        if (child !== undefined) {
          conflicts.add(child);
        }
      }
    }
    return blocked;
  }

  terminalLineage(owner: string):
    | {
        sessionId: string;
        parentId?: string;
      }
    | undefined {
    const root = this.rootOf(owner);
    if (
      !this.live ||
      root === undefined ||
      !this.sessions.has(root) ||
      this.replaying(owner) ||
      this.quarantined(owner)
    ) {
      return undefined;
    }
    return {
      sessionId: root,
      parentId: this.childHandles.get(owner) ?? undefined,
    };
  }

  private replaying(owner: string): boolean {
    const root = this.rootOf(owner);
    const session = root !== undefined ? this.sessions.get(root) : undefined;
    return session !== undefined && this.replayConflicts.has(session);
  }

  private trackChild(child: string, update: AcpSessionNotification['update']): void {
    if (!this.live) {
      return;
    }
    const root = this.rootOf(child);
    const session = root && this.sessions.get(root);
    const info = this.childInfo.get(child);
    if (!session || !info) {
      return;
    }
    if (this.replayConflicts.has(session)) {
      if (!this.childHandles.has(child)) {
        this.childHandles.set(child, null);
      }
      return;
    }
    const status = childStatus(update);
    if (status && status !== 'running') {
      this.finishChild(child, status);
      this.childHandles.set(child, null);
      return;
    }
    const previous = this.childHandles.get(child);
    if (previous === null && status !== 'running') {
      return;
    }
    const parent = this.children.get(child);
    const parentId = parent === undefined ? undefined : this.childHandles.get(parent);
    const activity: SubprocessHandle['activity'] = {
      kind: 'agent',
      sessionId: session.sessionId,
      parentId: parentId ?? undefined,
      label: info.title ?? child,
    };
    const controls = {
      stop: info.cancellable ? () => session.cancelChild(child) : undefined,
    };
    const existing = previous && this.live.get(previous);
    const now = new Date().toISOString();
    if (existing) {
      this.live.update(
        {
          ...existing,
          activity,
          updatedAt: now,
        },
        controls,
      );
    } else {
      const id = `subprocess-${crypto.randomUUID()}`;
      this.childHandles.set(child, id);
      this.live.add(
        {
          id,
          status: 'running',
          startedAt: now,
          activity,
        },
        controls,
      );
    }
  }

  private finishChild(child: string, status: SubprocessHandle['status']): void {
    const id = this.childHandles.get(child);
    this.childHandles.delete(child);
    if (!id) {
      return;
    }
    const handle = this.live?.get(id);
    if (handle) {
      this.live?.settle({
        ...handle,
        status,
        updatedAt: new Date().toISOString(),
      });
    }
  }

  private clearSessions(): void {
    this.sessions.clear();
    this.children.clear();
    this.childInfo.clear();
    this.early = [];
    for (const child of this.childHandles.keys()) {
      this.finishChild(child, 'stale');
    }
  }

  private owns(sessionId: string): boolean {
    return this.sessions.has(sessionId) || this.children.has(sessionId);
  }

  /** Note a child as the most recently heard from, under its latest parent. */
  private adoptChild(child: string, parent: string): void {
    // Re-set so a child announced again, or speaking, counts as the newest.
    this.children.delete(child);
    this.children.set(child, parent);
    this.trimChildren();
  }

  /**
   * Forget the children heard from least recently past the cap, never one
   * another kept child was announced under: a grandchild must still be placed
   * under its whole chain.
   */
  private trimChildren(): void {
    if (this.children.size <= CHILD_LIMIT) {
      return;
    }
    const parents = new Set(this.children.values());
    for (const child of this.children.keys()) {
      if (this.children.size <= CHILD_LIMIT) {
        return;
      }
      if (parents.has(child)) {
        continue;
      }
      this.children.delete(child);
      this.childInfo.delete(child);
      this.finishChild(child, 'stale');
    }
  }

  /** Keep what an announcement says of a child: its title, description, and whether it can be stopped alone. */
  private describe(
    child: string,
    update: AcpSessionNotification['update'],
    replaying: boolean,
  ): void {
    const fields: Record<string, unknown> = {
      ...update,
    };
    const text = (...names: string[]): string | undefined => {
      for (const name of names) {
        const value = fields[name];
        if (typeof value === 'string') {
          return value;
        }
      }
      return undefined;
    };
    const known = this.childInfo.get(child);
    const title = text('title', 'name') ?? known?.title;
    const description = text('description', 'task') ?? known?.description;
    // The RFD: `cancel` as an object (`{}` too) grants it; omitted or null does not.
    const capabilities = replaying ? undefined : fields.capabilities;
    const cancellable =
      capabilities === undefined
        ? known?.cancellable
        : isRecord(capabilities) && isRecord(capabilities.cancel);
    this.childInfo.set(child, {
      sessionId: child,
      ...(cancellable === undefined
        ? {}
        : {
            cancellable,
          }),
      ...(title === undefined
        ? {}
        : {
            title,
          }),
      ...(description === undefined
        ? {}
        : {
            description,
          }),
    });
  }

  /** `sessionId` and the children above it, outermost first. */
  private lineageOf(sessionId: string): AcpChildInfo[] {
    const chain: AcpChildInfo[] = [];
    const seen = new Set<string>();
    for (let at: string | undefined = sessionId; at !== undefined && this.children.has(at); ) {
      if (seen.has(at)) {
        break;
      }
      seen.add(at);
      chain.unshift(
        this.childInfo.get(at) ?? {
          sessionId: at,
        },
      );
      at = this.children.get(at);
    }
    return chain;
  }

  /** The session a child was announced under, through every subagent above it. */
  private rootOf(child: string, excludedAncestor?: string): string | undefined {
    const seen = new Set<string>();
    let at: string | undefined = child;
    while (at !== undefined && this.children.has(at) && !seen.has(at)) {
      if (at === excludedAncestor) {
        return undefined;
      }
      seen.add(at);
      at = this.children.get(at);
    }
    return at;
  }

  /** A child's updates held before it was announced, routed now as its own, in order. */
  private drainChild(child: string): void {
    const held = this.early.filter(({ notification }) => notification.sessionId === child);
    if (held.length === 0) {
      return;
    }
    this.early = this.early.filter(({ notification }) => notification.sessionId !== child);
    for (const { notification, replayRoots } of held) {
      this.route(notification, replayRoots);
    }
  }

  /** Whether an update is output of a turn no prompt asked for, which is being stopped. */
  isStrayOutput({ sessionId, update }: AcpSessionNotification): boolean {
    return (
      this.sessions.get(sessionId)?.isStoppingStray === true && isTurnOutput(update.sessionUpdate)
    );
  }

  /** Whether `sessionId`, or the session its subagent works for, has a cancelled turn running. */
  isCancelled(sessionId: string): boolean {
    return this.sessions.get(this.rootOf(sessionId) ?? sessionId)?.isCancelled === true;
  }

  /** The sink the client hands every `session/update` notification. */
  get sink(): NotificationSink {
    return (notification) => {
      this.sessions.get(notification.sessionId)?.receive(notification);
    };
  }

  async authenticate(methodId: string): Promise<void> {
    await Promise.race([
      this.agent.authenticate({
        methodId,
      }),
      this.watch.death,
    ]);
  }

  fingerprintFor(opts: AcpNewSessionOptions): string {
    return canonicalJson({
      cwd: opts.cwd,
      fields: this.sessionFields(opts),
      mcpServers: (opts.mcpServers ?? []).map((server) => server.name),
      capabilities: this.settings.capabilities ?? {},
      setup: this.settings.setup ?? {},
    });
  }

  async newSession(opts: AcpNewSessionOptions): Promise<AcpSession> {
    const response = await Promise.race([
      this.agent.newSession({
        cwd: opts.cwd,
        mcpServers: this.sessionMcpServers(opts.mcpServers),
        ...this.sessionFields(opts),
      }),
      this.watch.death,
    ]);
    return this.track(
      new AcpSessionImpl(
        this.agentId,
        this.agent,
        response.sessionId,
        response.modes ?? undefined,
        response.configOptions ?? undefined,
        [],
        this.watch.death,
        this.agentCapabilities.promptCapabilities,
        this.fingerprintFor(opts),
      ),
    );
  }

  async loadSession(opts: AcpLoadSessionOptions): Promise<AcpSession> {
    if (this.agentCapabilities.loadSession !== true || !this.agent.loadSession) {
      throw new AcpCapabilityError({
        agentId: this.agentId,
        capability: 'loadSession',
      });
    }
    const fields = this.sessionFields(opts);
    // Register before the call: `session/load` replays the conversation through
    // `session/update` notifications, which must not be dropped on the floor.
    const session = new AcpSessionImpl(
      this.agentId,
      this.agent,
      opts.sessionId,
      undefined,
      undefined,
      [],
      this.watch.death,
      this.agentCapabilities.promptCapabilities,
      this.fingerprintFor(opts),
    );
    this.replayConflicts.set(session, new Set());
    try {
      this.track(session);
      const response = await Promise.race([
        this.agent.loadSession({
          sessionId: opts.sessionId,
          cwd: opts.cwd,
          mcpServers: this.sessionMcpServers(opts.mcpServers),
          ...fields,
        }),
        this.watch.death,
      ]);
      if (response) {
        session.applySettings(response);
      }
      return session;
    } catch (error) {
      // A failed load leaves nothing behind: no session, no children of it.
      if (this.sessions.get(opts.sessionId) === session) {
        this.forget(opts.sessionId);
      }
      throw error;
    } finally {
      this.replayConflicts.delete(session);
    }
  }

  /** Set when the transport can let go of an agent that outlives this host. */
  detach?: () => Promise<void>;

  /** Release this host's side, leaving the agent running for a later host. */
  async letGo(): Promise<void> {
    this.clearSessions();
    this.watch.shutdown();
    await this.transport.detach?.().catch(() => undefined);
    await this.client.dispose();
    await this.tools?.close().catch(() => undefined);
  }

  async close(): Promise<void> {
    this.clearSessions();
    // Reject anything still in flight first. Once the transport is down
    // nothing can answer it, so a pending request would hang forever.
    this.watch.shutdown();
    // Close the transport BEFORE releasing terminals, so the agent cannot ask
    // for another one during teardown.
    await this.transport.close().catch(() => undefined);
    await this.client.dispose();
    await this.tools?.close().catch(() => undefined);
  }

  //#region internals

  private track(session: AcpSessionImpl): AcpSessionImpl {
    if (this.owns(session.sessionId)) {
      throw RequestError.invalidParams({
        message: `session is already active: ${session.sessionId}`,
      });
    }
    session.usageOf = this.settings.usageOf;
    session.steerable = this.settings.steerable === true;
    session.giveUp = (reason) => this.watch.shutdown(reason);
    session.ended = () => this.closed;
    session.withdrawPermissions = () =>
      this.client.withdrawPermissions(
        (sessionId) => (this.rootOf(sessionId) ?? sessionId) === session.sessionId,
      );
    session.stoppable = (child) =>
      this.children.has(child) &&
      this.childInfo.get(child)?.cancellable === true &&
      this.rootOf(child) === session.sessionId;
    this.sessions.set(session.sessionId, session);
    // Everything held while no session was known goes through the routing
    // again, in order: the new session's own updates are delivered, a child
    // announced on it is adopted (dropping that child's held updates), and
    // the rest stays held.
    const held = this.early;
    this.early = [];
    for (const { notification, replayRoots } of held) {
      this.route(notification, replayRoots);
    }
    return session;
  }

  /** Forget a session and every descendant it announced. */
  private forget(sessionId: string): void {
    this.sessions.delete(sessionId);
    const gone = new Set([
      sessionId,
    ]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [child, parent] of this.children) {
        if (gone.has(parent) && !gone.has(child)) {
          gone.add(child);
          grew = true;
        }
      }
    }
    for (const child of gone) {
      this.finishChild(child, 'stale');
      this.children.delete(child);
      this.childInfo.delete(child);
    }
  }

  /**
   * The servers `session/new` carries: the user's plus the tool bridge, or
   * none when the agent was given them all at launch.
   */
  private sessionMcpServers(servers?: ReadonlyArray<acp.McpServer>): acp.McpServer[] {
    if (this.tools?.declare === 'launch') {
      this.checkedMcpServers(servers);
      return [];
    }
    return this.checkedMcpServers([
      ...(servers ?? []),
      ...(this.tools
        ? [
            this.tools.server,
          ]
        : []),
    ]);
  }

  /**
   * The `_meta` and system prompt a session request carries (spec 27
   * § Instructions): instructions as the protocol's `systemPrompt` when the
   * agent advertises it, else through the adapter's extension, else refused
   * rather than dropped; the adapter's `sessionMeta` over that extension.
   */
  private sessionFields(opts: AcpNewSessionOptions): SessionFields {
    const instructions = opts.instructions;
    const native = instructions !== undefined && this.advertisesInstructions();
    const fallback =
      instructions !== undefined && !native ? this.instructionsFallback(instructions) : undefined;
    const sessionMeta = this.settings.sessionMeta;
    const meta =
      fallback || sessionMeta
        ? {
            ...fallback,
            ...sessionMeta,
          }
        : undefined;
    return {
      ...(meta
        ? {
            _meta: meta,
          }
        : {}),
      ...(native && instructions !== undefined
        ? {
            systemPrompt: {
              mode: 'append',
              content: [
                {
                  type: 'text',
                  text: instructions,
                },
              ],
            },
          }
        : {}),
    };
  }

  private advertisesInstructions(): boolean {
    return Boolean(this.agentCapabilities.sessionCapabilities?.systemPrompt);
  }

  private instructionsFallback(instructions: string): Record<string, unknown> {
    const make = this.settings.instructionsMeta;
    if (!make) {
      throw new AcpCapabilityError({
        agentId: this.agentId,
        capability: 'sessionCapabilities.systemPrompt',
      });
    }
    return make(instructions);
  }

  /** Reject HTTP/SSE MCP transports the agent never advertised support for. */
  private checkedMcpServers(servers?: ReadonlyArray<acp.McpServer>): acp.McpServer[] {
    if (!servers || servers.length === 0) {
      return [];
    }
    const mcp = this.agentCapabilities.mcpCapabilities;
    for (const server of servers) {
      if (!('type' in server)) {
        continue;
      }
      if (server.type === 'http' && mcp?.http !== true && this.settings.assumeHttpMcp !== true) {
        throw new AcpCapabilityError({
          agentId: this.agentId,
          capability: 'mcpCapabilities.http',
        });
      }
      if (server.type === 'sse' && mcp?.sse !== true) {
        throw new AcpCapabilityError({
          agentId: this.agentId,
          capability: 'mcpCapabilities.sse',
        });
      }
    }
    return [
      ...servers,
    ];
  }

  //#endregion
}

//#endregion

//#region Public API

/**
 * Open a transport, run the `initialize` handshake, and return the negotiated
 * connection.
 * @public
 */
export async function openAcpConnection(
  opts: OpenAcpConnectionOptions,
): Promise<AcpAgentConnection> {
  // The sink is late-bound: the client needs it at construction, but it can
  // only dispatch once the connection exists to hold the session map. The host
  // is passed through BY REFERENCE — copying it here would freeze the per-turn
  // policy and event sink to whichever step opened the connection, silently
  // ignoring the configuration of every step that later reuses the session.
  let sink: NotificationSink | undefined;
  let connection: AcpAgentConnectionImpl | undefined;
  const host = opts.host;

  const client = new NoeticAcpClient({
    host,
    permitsBridged: opts.tools?.permits,
    terminalLineage: (owner) => connection?.terminalLineage(owner),
    isCancelled: (sessionId) => connection?.isCancelled(sessionId) === true,
    onNotify: (notification) => notify(notification),
  });
  // The protocol library never rejects pending responses when the stream ends,
  // so without this a dead agent leaves every request hanging forever.
  const watch = watchTransport(opts.agentId, opts.transport, opts.signal);
  const notify = (notification: AcpSessionNotification): void => {
    // Only this connection's own sessions produce the step's output.
    if (!connection) {
      return;
    }
    connection.route(notification);
  };
  const agent = new ClientSideConnection(
    () => client,
    ndJsonStream(opts.transport.writable, divertNewerUpdates(watch.readable, notify)),
  );

  let initialized: acp.InitializeResponse;
  try {
    initialized = await Promise.race([
      agent.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: clientCapabilitiesFor(host),
      }),
      watch.death,
    ]);
  } catch (error) {
    watch.shutdown('failed the initialize handshake');
    // An agent reached for an earlier host is let go of, never stopped.
    const release =
      opts.reattached && opts.transport.detach
        ? opts.transport.detach.bind(opts.transport)
        : opts.transport.close.bind(opts.transport);
    await release().catch(() => undefined);
    await client.dispose();
    throw new AcpConnectError({
      agentId: opts.agentId,
      message: `ACP agent '${opts.agentId}' failed the initialize handshake.`,
      cause: error,
    });
  }

  connection = new AcpAgentConnectionImpl(
    opts.agentId,
    agent,
    opts.transport,
    client,
    initialized.agentCapabilities ?? {},
    initialized.authMethods ?? [],
    initialized.protocolVersion,
    watch,
    opts.tools,
    opts.reattach,
    opts.reattached === true,
    host.subprocesses,
  );
  sink = connection.sink;
  connection.settings = {
    instructionsMeta: opts.instructionsMeta,
    sessionMeta: opts.sessionMeta,
    usageOf: opts.usageOf,
    assumeHttpMcp: opts.assumeHttpMcp,
    steerable: advertisesSteering(initialized),
    capabilities: clientCapabilitiesFor(host),
    setup: setupOf(host, opts.tools),
    deliver: (notification) => {
      sink?.(notification);
      if (connection?.isStrayOutput(notification)) {
        return;
      }
      host.onSessionUpdate(notification);
    },
    // Read at call time: the runtime rebinds it for every turn.
    toChild: (update) => host.onChildUpdate?.(update),
  };
  return connection;
}

//#endregion
