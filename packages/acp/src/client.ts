/**
 * Noetic's implementation of the ACP **Client** side.
 *
 * ACP inverts the usual control flow: rather than reaching for the machine
 * itself, the agent asks the client to read files, write files, and run
 * terminals. Serving those requests here means every file and
 * shell operation a sub-agent performs flows through Noetic's own
 * {@link FsAdapter} and {@link ShellAdapter} — the same sandboxing, virtual
 * filesystem, and audit path as first-party steps.
 *
 * Capabilities are advertised from what the host can actually back, narrowed by
 * the step's config. A withdrawn capability is answered with a JSON-RPC
 * method-not-found rather than silently doing the work anyway.
 */

import type * as acp from '@agentclientprotocol/sdk';
import { RequestError } from '@agentclientprotocol/sdk';
import type { AcpClientActivity, AcpClientHost } from '@noetic-tools/types';
import { isAbsolutePath, isWithinRoots } from './paths';
import type { AcpPermissionResolverOptions } from './permissions';
import { resolvePermission, selectPermissionOption } from './permissions';
import { buildCommandLine, TerminalRegistry } from './terminals';
import type { BridgedPermissionCheck } from './tool-permissions';
import { allowOnceOption } from './tool-permissions';
import { untagElicitation } from './update-filter';

//#region Capability advertisement

/** Build the `ClientCapabilities` sent during `initialize`. */
export function clientCapabilitiesFor(host: AcpClientHost): acp.ClientCapabilities {
  const config = host.capabilities;
  return {
    fs: {
      readTextFile: config?.readTextFile !== false,
      writeTextFile: config?.writeTextFile !== false,
    },
    terminal: config?.terminal !== false,
    // An agent's questions are held for a person (spec 27 § Questions the agent
    // asks); URL questions are not advertised, since nothing here opens a page.
    ...(config?.elicitation === false
      ? {}
      : {
          elicitation: {
            form: {},
          },
        }),
    // Always: each subagent runs in its own child session and is shown as a
    // nested agent, never mixed into the step's output (spec 27 § Subagents).
    subagents: {},
  };
}

//#endregion

//#region Helpers

/**
 * Apply ACP's `line` / `limit` window. Line numbers are 1-indexed per the
 * specification; `limit` counts lines, not bytes.
 */
export function sliceLines(content: string, line?: number | null, limit?: number | null): string {
  const start = typeof line === 'number' && line > 1 ? line - 1 : 0;
  // A negative `limit` is out of schema, but passing it through would become a
  // negative slice bound and quietly mean "all but the last N lines" — a
  // plausible-looking answer to a malformed request. Read it as zero lines.
  const count = typeof limit === 'number' ? Math.max(0, limit) : undefined;
  if (start === 0 && count === undefined) {
    return content;
  }
  const lines = content.split('\n');
  const end = count === undefined ? lines.length : start + count;
  return lines.slice(start, end).join('\n');
}

/** Directory portion of an absolute POSIX path, or `undefined` at the root. */
function parentDir(path: string): string | undefined {
  const index = path.lastIndexOf('/');
  if (index <= 0) {
    return undefined;
  }
  return path.slice(0, index);
}

//#endregion

//#region Client

const ANNOUNCED_LIMIT = 1e3;

/** @public Options for {@link NoeticAcpClient}. */
export interface NoeticAcpClientOptions {
  /**
   * The live host. Held by reference, never copied: the runtime rebinds its
   * per-turn fields when a session is reused, and a copy would freeze every
   * later step to the policy of the step that opened the connection.
   */
  host: AcpClientHost;
  /**
   * Where `session/update` notifications go. Separate from the host so the
   * connection can fan them out to its own turn accumulator as well, without
   * having to wrap (and thereby copy) the host.
   */
  onNotify: (notification: acp.SessionNotification) => void;
  terminalLineage?: (sessionId: string) =>
    | {
        sessionId: string;
        parentId?: string;
      }
    | undefined;
  /** Recognizes this agent's permission requests for bridged tools. */
  permitsBridged?: BridgedPermissionCheck;
  /** Whether the turn running in this session was cancelled and has not ended. */
  isCancelled?: (sessionId: string) => boolean;
}

/**
 * The `Client` handed to the ACP connection. One instance per connection; it
 * owns the terminal registry, so closing the connection kills every command the
 * agent started.
 * @public
 */
export class NoeticAcpClient implements acp.Client {
  private readonly host: AcpClientHost;
  private readonly onNotify: (notification: acp.SessionNotification) => void;
  private readonly terminals: TerminalRegistry;
  private readonly terminalLineage: NoeticAcpClientOptions['terminalLineage'];
  /** Each `tool_call` the agent announced, by id, to recognize bridged calls. */
  private readonly announced = new Map<string, acp.RequestPermissionRequest['toolCall']>();
  private readonly permitsBridged?: BridgedPermissionCheck;
  /** The permission requests not answered yet: whose they are, and how to end the wait. */
  private readonly asking = new Map<() => void, string>();
  private readonly isCancelled: NoeticAcpClientOptions['isCancelled'];

  constructor(opts: NoeticAcpClientOptions) {
    this.permitsBridged = opts.permitsBridged;
    this.isCancelled = opts.isCancelled;
    this.host = opts.host;
    this.onNotify = opts.onNotify;
    this.terminalLineage = opts.terminalLineage;
    this.terminals = new TerminalRegistry(opts.host.shell, opts.host.cwd, opts.host.subprocesses);
  }

  /**
   * Read the permission tiers off the host at CALL time, never snapshot them.
   * A connection outlives the step that opened it, and the host is rebound
   * per turn — snapshotting would answer every later step with the first
   * step's policy.
   */
  private get permissions(): AcpPermissionResolverOptions {
    return {
      policy: this.host.permissions,
      steer: this.host.steerPermission,
      approve: this.host.approvePermission,
      handler: this.host.onPermissionRequest,
    };
  }

  /** Release every terminal this connection created. */
  async dispose(): Promise<void> {
    await this.terminals.releaseAll();
  }

  //#region Baseline

  async requestPermission(
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    // Sent before the agent read the cancel: nobody is asked for a turn that is over.
    if (this.isCancelled?.(params.sessionId)) {
      return {
        outcome: {
          outcome: 'cancelled',
        },
      };
    }
    const bridged = this.bridgedAllow(params);
    if (bridged) {
      return {
        outcome: {
          outcome: 'selected',
          optionId: bridged.optionId,
        },
      };
    }
    const withdrawn = Promise.withResolvers<undefined>();
    const withdraw = (): void => withdrawn.resolve(undefined);
    this.asking.set(withdraw, params.sessionId);
    const outcome = await Promise.race([
      resolvePermission(params, this.permissions),
      withdrawn.promise,
    ]).finally(() => this.asking.delete(withdraw));
    if (!outcome) {
      return {
        outcome: {
          outcome: 'cancelled',
        },
      };
    }
    const selected = selectPermissionOption(
      outcome,
      params.options,
      this.permissions.policy?.persist === true,
    );
    if (!selected) {
      // Answering `cancelled` here would tell a conforming agent the whole turn
      // was cancelled, killing the step over one tool. Fail loudly on our side
      // instead of lying on the wire.
      throw RequestError.invalidParams({
        reason: `no permission option matches the '${outcome.decision}' decision`,
        offered: params.options.map((option) => option.kind),
      });
    }
    return {
      outcome: selected,
    };
  }

  /**
   * Answer the permission requests still open in the sessions `of` accepts as
   * cancelled, as the protocol asks of a client that cancels a turn: the agent
   * must not wait for one before it answers the cancelled prompt.
   */
  withdrawPermissions(of: (sessionId: string) => boolean): void {
    for (const [withdraw, sessionId] of this.asking) {
      if (of(sessionId)) {
        withdraw();
      }
    }
  }

  /**
   * Ask the current step's handler. With none, or when it throws, the answer
   * is `cancel`: the agent stops asking rather than waiting forever.
   */
  async createElicitation(
    params: acp.CreateElicitationRequest,
  ): Promise<acp.CreateElicitationResponse> {
    const { request, requestId } = untagElicitation(params);
    const handler = this.host.onElicitation;
    // A withdrawn capability is refused here too: an agent that asks anyway
    // must not reach a person nobody set up to answer.
    if (!handler || this.host.capabilities?.elicitation === false) {
      return {
        action: 'cancel',
      };
    }
    try {
      return await handler(request, {
        requestId,
      });
    } catch {
      return {
        action: 'cancel',
      };
    }
  }

  /** A URL-mode elicitation finished; nothing waits on it here. */
  async completeElicitation(_params: acp.CompleteElicitationNotification): Promise<void> {
    return;
  }

  async sessionUpdate(params: acp.SessionNotification): Promise<void> {
    this.trackAnnounced(params.update);
    this.onNotify(params);
  }

  /**
   * Keep each `tool_call` until it settles; a permission request can only
   * precede that. A call that never settles (cancelled) ages out once the
   * map holds `ANNOUNCED_LIMIT`.
   */
  private trackAnnounced(update: acp.SessionNotification['update']): void {
    if (update.sessionUpdate === 'tool_call') {
      this.announced.set(update.toolCallId, update);
      const oldest = this.announced.keys().next().value;
      if (this.announced.size > ANNOUNCED_LIMIT && oldest !== undefined) {
        this.announced.delete(oldest);
      }
      return;
    }
    if (
      update.sessionUpdate === 'tool_call_update' &&
      (update.status === 'completed' || update.status === 'failed')
    ) {
      this.announced.delete(update.toolCallId);
    }
  }

  /** The allow option for a request on a bridged tool, which the bridge gates itself. */
  private bridgedAllow(params: acp.RequestPermissionRequest): acp.PermissionOption | undefined {
    const tools = this.host.tools;
    if (!tools || !this.permitsBridged) {
      return undefined;
    }
    const announced = this.announced.get(params.toolCall.toolCallId);
    if (!this.permitsBridged(params, tools, announced)) {
      return undefined;
    }
    return allowOnceOption(params.options);
  }

  //#endregion

  //#region File system

  async readTextFile(params: acp.ReadTextFileRequest): Promise<acp.ReadTextFileResponse> {
    return this.audited(
      {
        method: 'fs/read_text_file',
        sessionId: params.sessionId,
        path: params.path,
      },
      async () => {
        this.assertCapability(this.host.capabilities?.readTextFile !== false, 'fs/read_text_file');
        this.assertPathAllowed(params.path);
        const content = await this.host.fs.readFileText(params.path);
        return {
          content: sliceLines(content, params.line, params.limit),
        };
      },
    );
  }

  async writeTextFile(params: acp.WriteTextFileRequest): Promise<acp.WriteTextFileResponse> {
    return this.audited(
      {
        method: 'fs/write_text_file',
        sessionId: params.sessionId,
        path: params.path,
      },
      async () => {
        this.assertCapability(
          this.host.capabilities?.writeTextFile !== false,
          'fs/write_text_file',
        );
        this.assertPathAllowed(params.path);
        const dir = parentDir(params.path);
        if (dir) {
          await this.host.fs.mkdir(dir);
        }
        await this.host.fs.writeFile(params.path, params.content);
        return {};
      },
    );
  }

  //#endregion

  //#region Terminals

  async createTerminal(params: acp.CreateTerminalRequest): Promise<acp.CreateTerminalResponse> {
    return this.audited(
      {
        method: 'terminal/create',
        sessionId: params.sessionId,
        command: buildCommandLine(params.command, params.args),
        path: params.cwd ?? undefined,
      },
      async () => {
        this.assertTerminalCapability('terminal/create');
        // Confines where a command STARTS, not where it can go — a shell can
        // `cd` anywhere the host user can. Withdrawing the terminal capability
        // is the only hard boundary; this just stops the obvious case.
        if (typeof params.cwd === 'string') {
          this.assertPathAllowed(params.cwd);
        }
        return {
          terminalId: this.terminals.create({
            ...this.terminalLineage?.(params.sessionId),
            command: params.command,
            args: params.args,
            cwd: params.cwd,
            env: params.env,
            outputByteLimit: params.outputByteLimit,
          }),
        };
      },
    );
  }

  async terminalOutput(params: acp.TerminalOutputRequest): Promise<acp.TerminalOutputResponse> {
    this.assertTerminalCapability('terminal/output');
    const snapshot = this.terminals.output(params.terminalId);
    if (!snapshot) {
      throw unknownTerminal(params.terminalId);
    }
    return {
      output: snapshot.output,
      truncated: snapshot.truncated,
      exitStatus: snapshot.exitStatus,
    };
  }

  async waitForTerminalExit(
    params: acp.WaitForTerminalExitRequest,
  ): Promise<acp.WaitForTerminalExitResponse> {
    this.assertTerminalCapability('terminal/wait_for_exit');
    const status = await this.terminals.waitForExit(params.terminalId);
    if (!status) {
      throw unknownTerminal(params.terminalId);
    }
    return {
      exitCode: status.exitCode,
      signal: status.signal,
    };
  }

  async killTerminal(params: acp.KillTerminalRequest): Promise<acp.KillTerminalResponse> {
    this.assertTerminalCapability('terminal/kill');
    const killed = await this.terminals.kill(params.terminalId);
    if (!killed) {
      throw unknownTerminal(params.terminalId);
    }
    return {};
  }

  async releaseTerminal(params: acp.ReleaseTerminalRequest): Promise<acp.ReleaseTerminalResponse> {
    this.assertTerminalCapability('terminal/release');
    await this.terminals.release(params.terminalId);
    return {};
  }

  //#endregion

  //#region internals

  /**
   * Run a client method, reporting it either way. A refusal is the more
   * interesting record of the two — it is the moment an agent reached for
   * something it was not allowed to have.
   *
   * Read the observer at call time, never snapshot it: the host is rebound per
   * turn, so a session shared across steps must report to the CURRENT step.
   */
  private async audited<T>(
    activity: Omit<AcpClientActivity, 'allowed'>,
    run: () => Promise<T>,
  ): Promise<T> {
    const observer = this.host.onClientActivity;
    // The caller has already built the descriptor by the time we get here, so
    // this only skips the two spreads below — not the descriptor itself. It
    // matters for embedders that drive the client directly; the interpreter
    // always installs an observer, so in-harness this branch never fires.
    if (!observer) {
      return await run();
    }
    try {
      const result = await run();
      observer({
        ...activity,
        allowed: true,
      });
      return result;
    } catch (e) {
      observer({
        ...activity,
        allowed: false,
        reason: e instanceof Error ? e.message : String(e),
      });
      throw e;
    }
  }

  /**
   * The roots an agent may reach: the session working directory plus whatever
   * the step explicitly added.
   */
  private get allowedRoots(): string[] {
    return [
      this.host.cwd,
      ...(this.host.capabilities?.additionalDirectories ?? []),
    ];
  }

  /**
   * Reject a path outside the workspace before it reaches the adapter.
   *
   * The specification requires absolute paths, so a relative one is malformed
   * input rather than something to resolve against a guessed base.
   */
  private assertPathAllowed(path: string): void {
    if (!isAbsolutePath(path)) {
      throw RequestError.invalidParams({
        path,
        reason: 'the Agent Client Protocol requires absolute paths',
      });
    }
    if (this.host.capabilities?.allowAnyPath === true) {
      return;
    }
    if (!isWithinRoots(path, this.allowedRoots)) {
      throw RequestError.invalidParams({
        path,
        reason: 'path is outside the session working directory',
        allowedRoots: this.allowedRoots,
      });
    }
  }

  private assertTerminalCapability(method: string): void {
    this.assertCapability(this.host.capabilities?.terminal !== false, method);
  }

  /** A withdrawn capability must fail loudly, not quietly do the work anyway. */
  private assertCapability(enabled: boolean, method: string): void {
    if (!enabled) {
      throw RequestError.methodNotFound(method);
    }
  }

  //#endregion
}

function unknownTerminal(terminalId: string): RequestError {
  return RequestError.invalidParams({
    terminalId,
    reason: 'unknown terminal id',
  });
}

//#endregion
