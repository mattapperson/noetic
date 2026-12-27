/**
 * Node stdio transport — the standard way to reach a local ACP agent.
 *
 * Lives behind the `@noetic-tools/acp/stdio` subpath so the package's main
 * entry stays runtime-neutral: nothing in `.` imports `node:*`, and a browser
 * bundle never pulls in `child_process`.
 */

import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import type {
  AcpTransport,
  AcpTransportFactory,
  AcpWhenHostExits,
  SpawnCommand,
  SubprocessLink,
  SubprocessOpenOptions,
  ToolBridgeAddress,
} from '@noetic-tools/types';
import { AcpConnectError, frameworkCast, letsGoOfAgent } from '@noetic-tools/types';
import type { KeeperEntry, KeeperLink, KeeperStartOptions } from './keeper/client';
import { attachKeeper, keeperHandleOf, startKeeper } from './keeper/client';
import { serverEnv } from './server-env';
import { stopProcessTree, stopWithHost } from './stdio-process';

export type { KeeperEntry, KeeperHandle, KeeperStopResult } from './keeper/client';
export { forgetKeeper, stopKeeper } from './keeper/client';
export type { StopProcessTreeOptions } from './stdio-process';
export { stopProcessTree, TERM_GRACE_MS } from './stdio-process';

/** @public How to launch an ACP agent as a child process. */
export interface StdioAgentSpec {
  /** Identifier used in error messages. */
  agentId: string;
  /** Executable to run (often `npx` or a globally installed CLI). */
  command: string;
  args?: ReadonlyArray<string>;
  /** Environment overrides layered onto the parent environment. */
  env?: Record<string, string | undefined>;
}

/**
 * Build a transport factory that spawns `spec.command` and speaks ACP over its
 * stdin/stdout. The child's stderr is inherited so agent diagnostics reach the
 * host's logs instead of vanishing. Closing the transport (or aborting its
 * signal) closes the pipes and stops the agent's whole process group —
 * SIGTERM, a grace period, then SIGKILL; on Windows, its process tree. Close
 * is idempotent: every call shares one shutdown.
 * @public
 */
export function stdioAcpTransport(spec: StdioAgentSpec): AcpTransportFactory {
  return async (opts): Promise<AcpTransport> =>
    spawnStdio(
      spec.agentId,
      {
        command: spec.command,
        args: spec.args,
        env: {
          ...process.env,
          ...spec.env,
          ...opts.env,
        },
        cwd: opts.cwd,
      },
      {
        signal: opts.signal,
        whenHostExits: opts.whenHostExits,
      },
    );
}

/** @public Options for {@link openLocalLink}. */
export interface LocalLinkOptions {
  /** Names the link's processes in errors. Default `'local'`. */
  agentId?: string;
  /**
   * Run the agent through a keeper, so it can outlive this host and a later
   * host can reattach to it (`AcpTransport.reattach`). Default `true`. Without
   * one — or where no keeper script is on disk, as in a single-file bundle —
   * the agent is a child process that ends with its host.
   *
   * A single-file executable passes `{ args }`: the arguments that make it run
   * as the keeper, by importing `@noetic-tools/acp/keeper` and nothing else. They
   * replace the keeper script, so pass them only in the compiled build.
   */
  keeper?: boolean | KeeperEntry;
  /** Private folder for the keeper socket and files. Defaults to per-user temporary storage. */
  keeperDirectory?: string;
  /** Save the handle before the keeper starts. Rejection prevents launch. */
  beforeKeeperStart?: KeeperStartOptions['beforeKeeperStart'];
  /** Set false to discard detached agent stderr. Attached stderr is unchanged. */
  logDetachedStderr?: boolean;
  /**
   * How long a kept agent may run with no host attached before its keeper
   * stops it; `0` for no limit. By default only an abandoned agent is stopped: one that
   * was prompted once it has sent nothing for a day, one that never was after ten minutes.
   */
  detachedTimeoutMs?: number;
  /**
   * Rewrite the agent's command just before it starts — wrap it in a sandbox
   * (`sandbox-exec`, `bwrap`), swap in a binary the host ships. `command.env`
   * is the complete environment the agent would get; `bridges` are the tool
   * bridge addresses this link handed out, so a sandbox can let their
   * ports through. The returned command runs with exactly its own `args`,
   * `env` (the given one when it names none) and `cwd`, as the leader of its
   * own process group, with or without a keeper.
   */
  wrap?: (command: LocalAgentCommand, info: LocalWrapInfo) => SpawnCommand | Promise<SpawnCommand>;
  /** The agent's stderr. Default: this process's stderr. */
  onStderr?: (chunk: string) => void;
  /**
   * Told of each agent this link starts as its own child, once it runs: a
   * host that tracks its processes (to list them, or to stop what is left
   * when it shuts down) learns them here. Only with `keeper: false`: a kept
   * agent is its keeper's child, not this process's, and is not reported;
   * nor is an MCP server. The launch waits for a promise it returns. If it
   * throws or its promise rejects, the agent is stopped and the launch fails.
   */
  onLaunch?: (agent: LocalAgentProcess) => void | Promise<void>;
}

/** @public An agent process {@link LocalLinkOptions.onLaunch} reports. */
export interface LocalAgentProcess {
  /**
   * The command's own process, which leads the agent's process group (POSIX):
   * signal `-pid` to reach everything it started, a wrapper's grandchildren
   * included.
   */
  readonly pid: number;
  /** Settles once that process has exited; what it started may outlive it. */
  readonly exited: Promise<void>;
}

/** @public The command {@link LocalLinkOptions.wrap} receives: `env` is complete. */
export interface LocalAgentCommand extends SpawnCommand {
  readonly env: Readonly<Record<string, string>>;
}

/** @public What {@link LocalLinkOptions.wrap} is told besides the command. */
export interface LocalWrapInfo {
  /** Every tool bridge address `reach` handed out on this link, in order. */
  readonly bridges: ReadonlyArray<ToolBridgeAddress>;
  /**
   * The variables the agent itself sets — its definition's and its tool
   * wiring's (`CODEX_CONFIG`, `MCP_TOOL_TIMEOUT`, …) — without this process's
   * environment under them: what a wrapper that builds the agent's
   * environment itself must add to it.
   */
  readonly agentEnv: Readonly<Record<string, string>>;
}

/** The variables that are set, so a wrapper sees plain strings. */
function definedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) {
      out[name] = value;
    }
  }
  return out;
}

/**
 * Open a link to this machine. A launched process (an agent) runs through a
 * keeper (see {@link LocalLinkOptions.keeper}), which also serves the tool
 * bridge to it on a port that outlives the host; a spawned one is a child
 * process. A launched process gets this process's environment; a spawned
 * one, as the MCP SDK starts a server, only `serverEnv`'s short list.
 * `createLocalSubprocessAdapter()` from `@noetic-tools/platform-node` opens
 * its links with this.
 * @public
 */
export async function openLocalLink(
  options: LocalLinkOptions = {},
  { signal, whenHostExits = 'keep' }: SubprocessOpenOptions = {},
): Promise<SubprocessLink> {
  const agentId = options.agentId ?? 'local';
  const started = new Set<AcpTransport>();
  const bridges: ToolBridgeAddress[] = [];
  const useKeeper = options.keeper !== false;
  let keeper: Promise<KeeperLink | undefined> | undefined;
  const starting = new AbortController();
  const keeperOptions = {
    signal: starting.signal,
    whenHostExits,
    entry: typeof options.keeper === 'object' ? options.keeper : undefined,
    keeperDirectory: options.keeperDirectory,
    detachedTimeoutMs: options.detachedTimeoutMs,
    beforeKeeperStart: options.beforeKeeperStart,
    logDetachedStderr: options.logDetachedStderr,
  };
  const withStderr = (link: KeeperLink | undefined): KeeperLink | undefined => {
    if (link && options.onStderr) {
      link.onStderr = options.onStderr;
    }
    return link;
  };
  const openKeeper = (): Promise<KeeperLink | undefined> => {
    if (!keeper && useKeeper) {
      const opening = startKeeper(agentId, keeperOptions).then(withStderr);
      keeper = opening;
      opening.catch(() => {
        if (keeper === opening) {
          keeper = undefined;
        }
      });
    }
    keeper ??= Promise.resolve(undefined);
    return keeper;
  };
  /** The command as it will run: the host's wrapper applied, env complete. */
  const prepare = async (command: SpawnCommand): Promise<SpawnCommand> => {
    const env = definedEnv({
      ...process.env,
      ...command.env,
    });
    if (!options.wrap) {
      return {
        ...command,
        env,
      };
    }
    const wrapped = await options.wrap(
      {
        ...command,
        env,
      },
      {
        bridges: [
          ...bridges,
        ],
        agentEnv: definedEnv(command.env ?? {}),
      },
    );
    return {
      ...wrapped,
      env: wrapped.env ?? env,
    };
  };
  const onAbort = (end: () => void): void => {
    if (signal?.aborted) {
      end();
      return;
    }
    signal?.addEventListener('abort', end, {
      once: true,
    });
  };
  onAbort(() => {
    starting.abort(signal?.reason);
    // Let go of, a running agent is the next host's: the connection detaches from
    // it, or closes it when no host can reach it again.
    if (!letsGoOfAgent(signal?.reason)) {
      void keeper?.then((link) => link?.stop()).catch(() => undefined);
    }
  });
  const start = async (
    command: SpawnCommand,
    env: Record<string, string | undefined>,
    onLaunch?: (agent: LocalAgentProcess) => void | Promise<void>,
  ): Promise<AcpTransport> => {
    const transport = await spawnStdio(
      agentId,
      {
        ...command,
        env,
      },
      {
        signal,
        whenHostExits,
        onStderr: options.onStderr,
        onLaunch,
      },
    );
    started.add(transport);
    return transport;
  };
  return {
    reach: async (bridge) => {
      const link = await openKeeper();
      if (!link) {
        bridges.push(bridge);
        return bridge;
      }
      const url = await link.reach(new URL(bridge.url).pathname, bridge.url);
      const reached = {
        ...bridge,
        url,
      };
      bridges.push(reached);
      return reached;
    },
    launch: async (command) => {
      const prepared = await prepare(command);
      const link = await openKeeper();
      if (!link) {
        return await start(prepared, prepared.env ?? {}, options.onLaunch);
      }
      const transport = await link.launch(prepared);
      started.add(transport);
      return transport;
    },
    attach: async (handle) => {
      const named = keeperHandleOf(handle);
      if (!named) {
        throw new AcpConnectError({
          agentId,
          message: `ACP agent '${agentId}' cannot be reattached: its handle names no keeper.`,
        });
      }
      let isWelcome = false;
      const link = attachKeeper(agentId, named, {
        whenHostExits,
        onConnected: (connected) =>
          onAbort(() => {
            if (!letsGoOfAgent(signal?.reason)) {
              void connected.stop();
              return;
            }
            // Its keeper may never answer. Once it has, the connection decides, as above.
            if (!isWelcome) {
              void connected.release();
            }
          }),
      });
      keeper = link.then(withStderr);
      // Reported by the attach itself; nobody else may be waiting on it.
      keeper.catch(() => undefined);
      const transport = (await link).transport();
      isWelcome = true;
      started.add(transport);
      return transport;
    },
    spawn: (command) => start(command, serverEnv(command.env)),
    async close() {
      starting.abort();
      // In parallel: each stop may take its whole grace period.
      const closing = [
        ...started,
      ].map((transport) => transport.close().catch(() => undefined));
      started.clear();
      closing.push(
        (keeper ?? Promise.resolve(undefined)).then((link) => link?.stop()).catch(() => undefined),
      );
      await Promise.all(closing);
    },
  };
}

/**
 * Spawn `command` with exactly its `env` and carry its stdin/stdout as a byte
 * stream. The child leads its own process group (POSIX), so closing or
 * aborting stops everything it started — a wrapper's native grandchild
 * included — and releases the pipes; see `stopProcessTree`. A missing binary
 * or a signal that is already aborted rejects here, not at `close()`.
 */
async function spawnStdio(
  agentId: string,
  command: SpawnCommand,
  {
    signal,
    whenHostExits = 'keep',
    onStderr,
    onLaunch,
  }: {
    signal: AbortSignal | undefined;
    whenHostExits?: AcpWhenHostExits;
    onStderr?: (chunk: string) => void;
    onLaunch?: (agent: LocalAgentProcess) => void | Promise<void>;
  },
): Promise<AcpTransport> {
  const fail = (message: string, cause: unknown): AcpConnectError =>
    new AcpConnectError({
      agentId,
      message: `ACP agent '${agentId}' (${command.command}) ${message}.`,
      cause,
    });
  if (signal?.aborted) {
    throw fail('was not started: the launch was already aborted', signal.reason);
  }
  const child = spawn(
    command.command,
    [
      ...(command.args ?? []),
    ],
    {
      cwd: command.cwd,
      env: command.env,
      stdio: [
        'pipe',
        'pipe',
        onStderr ? 'pipe' : 'inherit',
      ],
      // Its own process group, so shutdown can signal the whole tree without
      // ever signalling the host's group. Windows stops the tree by pid.
      detached: process.platform !== 'win32',
      windowsHide: true,
    },
  );
  // Listened for at once: a child that dies at start still settles it.
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });

  const forgetOnExit = whenHostExits === 'stop' ? stopWithHost(child) : () => undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    signal?.removeEventListener('abort', onAbort);
    forgetOnExit();
    closing ??= stopProcessTree(child).catch((error: unknown) => {
      throw fail('could not be stopped', error);
    });
    return closing;
  };
  const onAbort = (): void => {
    // An explicit close() still observes a failure; this only keeps it handled.
    void close().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, {
    once: true,
  });

  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
  } catch (error) {
    await close().catch(() => undefined);
    throw fail('failed to start', error);
  }
  // A late error (a broken pipe after spawn) must not escape as an unhandled
  // 'error' event; the stream ending reports it to the connection.
  child.on('error', () => undefined);
  // Shutdown destroys our ends of the pipes, possibly mid-read; the web
  // streams report that to their reader, so the Node-side error is handled.
  child.stdin?.on('error', () => undefined);
  child.stdout?.on('error', () => undefined);
  if (onStderr) {
    child.stderr?.on('error', () => undefined);
    child.stderr?.on('data', (chunk: Buffer) => onStderr(chunk.toString('utf8')));
  }
  if (signal?.aborted) {
    await close().catch(() => undefined);
    throw fail('was aborted while starting', signal.reason);
  }

  const stdin = child.stdin;
  const stdout = child.stdout;
  if (!stdin || !stdout) {
    await close().catch(() => undefined);
    throw fail('was spawned without usable stdio pipes', undefined);
  }
  if (onLaunch && child.pid !== undefined) {
    try {
      await onLaunch({
        pid: child.pid,
        exited: exited.then(() => undefined),
      });
    } catch (error) {
      // No one holds the agent yet: stop it rather than leave it running.
      await close().catch(() => undefined);
      throw fail('was stopped: the onLaunch callback threw', error);
    }
  }

  return {
    // `node:stream`'s web-stream types are structurally the same as the
    // global ones but nominally distinct, so the bridge is cast once here
    // rather than leaking a Node-specific type through the transport contract.
    readable: frameworkCast<ReadableStream<Uint8Array>>(Readable.toWeb(stdout)),
    writable: frameworkCast<WritableStream<Uint8Array>>(Writable.toWeb(stdin)),
    close,
    exited,
  };
}
