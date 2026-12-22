/**
 * Shared test scaffolding: an in-process ACP agent wired to a Noetic ACP client
 * through the loopback transport, plus in-memory fs/shell adapters.
 *
 * The agent side is a real `AgentSideConnection` from the protocol library, so
 * these tests exercise the actual JSON-RPC wire format in both directions
 * rather than a hand-rolled stand-in.
 */

import type * as acp from '@agentclientprotocol/sdk';
import { AgentSideConnection, ndJsonStream, RequestError } from '@agentclientprotocol/sdk';
import { createInMemorySubprocessAdapter } from '@noetic-tools/core';
import type {
  AcpAgentConnection,
  AcpBoundPermissionHandler,
  AcpClientActivity,
  AcpClientHost,
  AcpPermissionPolicy,
  AcpPermissionSteerer,
  AcpSessionNotification,
  FsAdapter,
  FsStats,
  ShellAdapter,
  ShellExecOptions,
  ShellExecResult,
  SubprocessAdapter,
  SubprocessChoice,
} from '@noetic-tools/types';
import { adapterSet, frameworkCast } from '@noetic-tools/types';
import type { InstructionsMeta } from '../src/connection';
import { openAcpConnection } from '../src/connection';
import { createAcpLoopbackPair, loopbackLink } from '../src/transport-loopback';
import type { TurnUsageOf } from '../src/turn-usage';

//#region Adapters

/** @public A minimal in-memory filesystem covering what the ACP client uses. */
export class MemoryFs implements FsAdapter {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();

  async readFile(path: string): Promise<Buffer> {
    return Buffer.from(await this.readFileText(path), 'utf8');
  }

  async readFileText(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) {
      throw new Error(`ENOENT: ${path}`);
    }
    return content;
  }

  async writeFile(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }

  async writeFileBytes(path: string, content: Buffer): Promise<void> {
    this.files.set(path, content.toString('utf8'));
  }

  async appendFile(path: string, content: string): Promise<void> {
    this.files.set(path, `${this.files.get(path) ?? ''}${content}`);
  }

  async mkdir(dir: string): Promise<void> {
    this.dirs.add(dir);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const content = await this.readFileText(oldPath);
    this.files.delete(oldPath);
    this.files.set(newPath, content);
  }

  async rm(path: string): Promise<void> {
    this.files.delete(path);
  }

  async access(path: string): Promise<void> {
    await this.readFileText(path);
  }

  async lstat(path: string): Promise<FsStats> {
    return await this.stat(path);
  }

  async stat(path: string): Promise<FsStats> {
    const content = await this.readFileText(path);
    return frameworkCast<FsStats>({
      isFile: () => true,
      isDirectory: () => false,
      size: content.length,
      mtime: new Date(0),
    });
  }

  async readdir(): Promise<string[]> {
    return [
      ...this.files.keys(),
    ];
  }

  async realpath(path: string): Promise<string> {
    return path;
  }

  async copyFile(src: string, dest: string): Promise<void> {
    this.files.set(dest, await this.readFileText(src));
  }
}

/** @public Records shell invocations and replays scripted results. */
export class RecordingShell implements ShellAdapter {
  readonly calls: Array<{
    command: string;
    options: ShellExecOptions;
  }> = [];
  /** Per-command scripted behaviour, matched by exact command line. */
  readonly script = new Map<
    string,
    {
      stdout?: string;
      exitCode?: number;
      /** Resolve only when this promise settles, so cancellation can be tested. */
      hold?: Promise<void>;
    }
  >();

  async exec(command: string, options: ShellExecOptions): Promise<ShellExecResult> {
    this.calls.push({
      command,
      options,
    });
    const scripted = this.script.get(command);
    if (scripted?.hold) {
      // Race the hold against cancellation so `kill()` is observable without
      // the test having to guess when the abort lands.
      await Promise.race([
        scripted.hold,
        abortSignalPromise(options.signal),
      ]);
    }
    // Matches the shipped local adapter: a signal-driven abort RESOLVES, and
    // only a timeout rejects. A double that threw here would let the registry
    // pass by inferring "killed" from a rejection — which fails against every
    // real adapter.
    if (options.signal?.aborted === true) {
      return {
        stdout: '',
        stderr: '',
        exitCode: null,
      };
    }
    const stdout = scripted?.stdout ?? '';
    if (stdout.length > 0) {
      options.onData?.(Buffer.from(stdout, 'utf8'));
    }
    return {
      stdout,
      stderr: '',
      exitCode: scripted?.exitCode ?? 0,
    };
  }
}

//#endregion

/** Resolves when the signal aborts; never resolves when there is no signal. */
function abortSignalPromise(signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise<void>(() => undefined);
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), {
      once: true,
    });
  });
}

//#region Where agents run

/**
 * What a harness whose only subprocess adapter is `adapter` hands an agent's
 * `connect` and `spawn`, for a test that calls them with no harness.
 */
export function through(adapter: SubprocessAdapter): SubprocessChoice {
  return {
    adapters: adapterSet({
      kind: 'subprocess',
      method: 'spawn',
      config: adapter,
    }),
  };
}

type ToAgent = (conn: AgentSideConnection) => acp.Agent;

const scripts = new Map<string, ToAgent>();

/**
 * Runs in this process the agent whose command {@link scripted} handed out.
 * A test builds its harness in one place and its agents in another, so the
 * harness takes this one adapter: `environment: { subprocess: scriptedSubprocess }`.
 */
export const scriptedSubprocess = createInMemorySubprocessAdapter({
  open: loopbackLink((conn, command) => {
    const toAgent = scripts.get(command.command);
    if (!toAgent) {
      throw new Error(`No scripted agent starts with '${command.command}'.`);
    }
    return toAgent(conn);
  }),
});

/** A command that starts `toAgent` when run through {@link scriptedSubprocess}. */
export function scripted(toAgent: ToAgent): string {
  const command = `scripted-${scripts.size}`;
  scripts.set(command, toAgent);
  return command;
}

//#endregion

//#region Fake agent

/** Everything the fake agent should do during one prompt turn. */
export interface FakeAgentScript {
  /** Capabilities the agent advertises during `initialize`. */
  capabilities?: acp.AgentCapabilities;
  authMethods?: acp.AuthMethod[];
  /** The `_meta` of the `initialize` answer. */
  initializeMeta?: Record<string, unknown>;
  /** Answers `_session/steering`; without it the agent does not know the method. */
  onSteer?: (
    conn: AgentSideConnection,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  /** Runs when the agent is sent `session/cancel`. */
  onCancel?: (conn: AgentSideConnection, params: acp.CancelNotification) => Promise<void>;
  /** Mode state returned from `session/new`. */
  modes?: acp.SessionModeState;
  /** Config options returned from `session/new` (model, effort, …). */
  configOptions?: acp.SessionConfigOption[];
  /** The `session/load` answer. Defaults to `{}`. */
  loadResponse?: acp.LoadSessionResponse;
  /** `session/load` rejects with this instead of answering. */
  loadRejects?: unknown;
  /** Runs before `session/new` answers, with the id it will answer: send early updates. */
  beforeNewSessionAnswer?: (conn: AgentSideConnection, sessionId: string) => Promise<void>;
  beforeLoadSessionAnswer?: (conn: AgentSideConnection, sessionId: string) => Promise<void>;
  /** The `usage` the `session/prompt` answer reports. */
  usage?: acp.Usage;
  /** The `_meta` the `session/prompt` answer carries. */
  responseMeta?: Record<string, unknown>;
  /** Answer the draft `session/set_model` request (agents that predate config options). */
  acceptsSetModel?: boolean;
  /** Stop reason returned from `session/prompt`. Defaults to `end_turn`. */
  stopReason?: acp.PromptResponse['stopReason'];
  /**
   * Driven on every prompt turn. Receives the live connection so it can push
   * `session/update` notifications and call back into the client.
   */
  onPrompt?: (
    conn: AgentSideConnection,
    params: acp.PromptRequest,
    // biome-ignore lint/suspicious/noConfusingVoidType: an async callback with no `return` infers Promise<void>, which TS 5.x will not assign to `| undefined`.
  ) => Promise<acp.PromptResponse['stopReason'] | void>;
}

/** Observable record of what the client asked the agent to do. */
export interface FakeAgentCalls {
  initialize: acp.InitializeRequest[];
  newSession: acp.NewSessionRequest[];
  loadSession: acp.LoadSessionRequest[];
  prompt: acp.PromptRequest[];
  cancel: acp.CancelNotification[];
  setMode: acp.SetSessionModeRequest[];
  setConfigOption: acp.SetSessionConfigOptionRequest[];
  /** Draft `session/set_model` requests, as sent. */
  setModel: Record<string, unknown>[];
  /** `_session/steering` requests, as sent. */
  steer: Record<string, unknown>[];
  authenticate: acp.AuthenticateRequest[];
}

function emptyCalls(): FakeAgentCalls {
  return {
    initialize: [],
    newSession: [],
    loadSession: [],
    prompt: [],
    cancel: [],
    setMode: [],
    setConfigOption: [],
    setModel: [],
    steer: [],
    authenticate: [],
  };
}

/** @public A live ACP test rig: connected client + agent-side observations. */
export interface AcpTestRig {
  connection: AcpAgentConnection;
  /** The very host object handed to the connection — rebind it to simulate a step change. */
  host: AcpClientHost;
  calls: FakeAgentCalls;
  /** Every notification the host observed. */
  updates: AcpSessionNotification[];
  /** Every `fs/*` and `terminal/*` call the host observed, allowed and refused. */
  activity: AcpClientActivity[];
  fs: MemoryFs;
  shell: RecordingShell;
  close(): Promise<void>;
}

/** @public Host overrides for {@link createAcpTestRig}. */
export interface AcpTestRigOptions {
  script?: FakeAgentScript;
  policy?: AcpPermissionPolicy;
  steer?: AcpPermissionSteerer;
  handler?: AcpBoundPermissionHandler;
  capabilities?: AcpClientHost['capabilities'];
  fs?: MemoryFs;
  shell?: RecordingShell;
  subprocesses?: AcpClientHost['subprocesses'];
  cwd?: string;
  signal?: AbortSignal;
  /** Additionally observe the agent's `fs/*` and `terminal/*` calls. */
  onActivity?: (activity: AcpClientActivity) => void;
  onElicitation?: AcpClientHost['onElicitation'];
  onChildUpdate?: AcpClientHost['onChildUpdate'];
  instructionsMeta?: InstructionsMeta;
  sessionMeta?: Readonly<Record<string, unknown>>;
  usageOf?: TurnUsageOf;
}

/**
 * Stand up a real ACP connection between a Noetic client and an in-process
 * agent. Nothing is mocked below the protocol layer.
 * @public
 */
export async function createAcpTestRig(opts: AcpTestRigOptions = {}): Promise<AcpTestRig> {
  const script = opts.script ?? {};
  const calls = emptyCalls();
  const updates: AcpSessionNotification[] = [];
  const activity: AcpClientActivity[] = [];
  const fs = opts.fs ?? new MemoryFs();
  const shell = opts.shell ?? new RecordingShell();
  const cwd = opts.cwd ?? '/workspace';

  const pair = createAcpLoopbackPair();
  let sessionCounter = 0;

  const agentConnection = new AgentSideConnection(
    (conn) => ({
      async initialize(params) {
        calls.initialize.push(params);
        return {
          protocolVersion: params.protocolVersion,
          agentCapabilities: script.capabilities ?? {},
          authMethods: script.authMethods ?? [],
          ...(script.initializeMeta
            ? {
                _meta: script.initializeMeta,
              }
            : {}),
        };
      },
      async newSession(params) {
        calls.newSession.push(params);
        sessionCounter += 1;
        await script.beforeNewSessionAnswer?.(conn, `session-${sessionCounter}`);
        return {
          sessionId: `session-${sessionCounter}`,
          modes: script.modes,
          configOptions: script.configOptions,
        };
      },
      async loadSession(params) {
        calls.loadSession.push(params);
        await script.beforeLoadSessionAnswer?.(conn, params.sessionId);
        if (script.loadRejects !== undefined) {
          throw script.loadRejects;
        }
        return script.loadResponse ?? {};
      },
      async authenticate(params) {
        calls.authenticate.push(params);
        return {};
      },
      async setSessionMode(params) {
        calls.setMode.push(params);
        return {};
      },
      async extMethod(method, params) {
        if (method === 'session/set_model' && script.acceptsSetModel) {
          calls.setModel.push(params);
          return {};
        }
        if (method === '_session/steering' && script.onSteer) {
          calls.steer.push(params);
          return await script.onSteer(conn, params);
        }
        throw RequestError.methodNotFound(method);
      },
      async setSessionConfigOption(params) {
        calls.setConfigOption.push(params);
        const configOptions = (script.configOptions ?? []).map((option) =>
          option.id === params.configId &&
          option.type === 'select' &&
          typeof params.value === 'string'
            ? {
                ...option,
                currentValue: params.value,
              }
            : option,
        );
        return {
          configOptions,
        };
      },
      async prompt(params) {
        calls.prompt.push(params);
        const stopReason = await script.onPrompt?.(conn, params);
        return {
          stopReason: stopReason ?? script.stopReason ?? 'end_turn',
          ...(script.usage
            ? {
                usage: script.usage,
              }
            : {}),
          ...(script.responseMeta
            ? {
                _meta: script.responseMeta,
              }
            : {}),
        };
      },
      async cancel(params) {
        calls.cancel.push(params);
        await script.onCancel?.(conn, params);
      },
    }),
    ndJsonStream(pair.agent.writable, pair.agent.readable),
  );
  // Referenced so the connection is not garbage-collected mid-test.
  void agentConnection;

  const host: AcpClientHost = {
    cwd,
    fs,
    shell,
    threadId: 'thread-test',
    subprocesses: opts.subprocesses,
    signal: opts.signal,
    capabilities: opts.capabilities,
    permissions: opts.policy,
    steerPermission: opts.steer,
    onPermissionRequest: opts.handler,
    onElicitation: opts.onElicitation,
    onChildUpdate: opts.onChildUpdate,
    onSessionUpdate: (notification) => {
      updates.push(notification);
    },
    onClientActivity: (entry) => {
      activity.push(entry);
    },
  };

  const connection = await openAcpConnection({
    agentId: 'fake-agent',
    transport: pair.client,
    host,
    signal: opts.signal,
    instructionsMeta: opts.instructionsMeta,
    sessionMeta: opts.sessionMeta,
    usageOf: opts.usageOf,
  });

  return {
    connection,
    host,
    calls,
    updates,
    activity,
    fs,
    shell,
    async close() {
      await connection.close();
    },
  };
}

/** @public Build a text `session/update` notification. */
export function textChunk(
  sessionId: string,
  text: string,
  kind:
    | 'agent_message_chunk'
    | 'agent_thought_chunk'
    | 'user_message_chunk' = 'agent_message_chunk',
): acp.SessionNotification {
  return {
    sessionId,
    update: {
      sessionUpdate: kind,
      content: {
        type: 'text',
        text,
      },
    },
  };
}

//#endregion
