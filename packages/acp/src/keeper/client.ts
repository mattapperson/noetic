/**
 * The host's side of a keeper (`process.ts`): start one for a new agent, or
 * attach to the one an earlier host left running, and carry the agent's ACP
 * stream and the bridge port over its socket.
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AcpReattachHandle,
  AcpTransport,
  AcpWhenHostExits,
  SpawnCommand,
} from '@noetic-tools/types';
import { AcpConnectError } from '@noetic-tools/types';
import { z } from 'zod';
import {
  allProcessesGone,
  LIST_TIMEOUT_MS,
  listProcesses,
  STOP_TREE_BUDGET_MS,
} from './descendants';
import type { KeeperConfig, KeeperHostLine, KeeperLine, KeeperProcs } from './protocol';
import {
  isControlLine,
  KeeperLineSchema,
  KeeperProcsSchema,
  keeperProcsTag,
  keeperReceipt,
  LineSplitter,
} from './protocol';

//#region Types

/**
 * @public How a host that has no keeper script on disk runs as its own keeper. It is
 * used whenever it is given, so pass it only in a build that is such an executable.
 */
export interface KeeperEntry {
  /**
   * What to pass this process's own executable (`process.execPath`). Where that is a
   * runtime such as `bun` or `node` and not your compiled program, the script goes first.
   */
  args: readonly string[];
}

/** @public Options for starting a keeper. */
export interface KeeperStartOptions {
  /** Run this in place of the keeper script beside this module. */
  entry?: KeeperEntry;
  keeperDirectory?: string;
  signal?: AbortSignal;
  /** Persist the complete handle before spawning the keeper. Rejection cancels launch. */
  beforeKeeperStart?: (handle: KeeperHandle) => void | Promise<void>;
  /** Write detached agent stderr to the keeper log. Default true. */
  logDetachedStderr?: boolean;
  whenHostExits: AcpWhenHostExits;
  /**
   * How long the agent may run with no host attached; 0 = no limit. Left out, it is
   * stopped once it is abandoned.
   */
  detachedTimeoutMs?: number;
  /** @internal When it counts as abandoned. Shortened by tests. */
  abandonedAfter?: KeeperConfig['abandonedAfter'];
}

interface Waiter {
  resolve(line: KeeperLine): void;
  reject(error: Error): void;
}

//#endregion

//#region Handle

const KeeperHandleSchema = z.object({
  kind: z.literal('noetic-acp-keeper'),
  version: z.literal(1),
  address: z.string(),
  /** Named pipes have no filesystem parent. */
  directory: z.string().optional(),
  token: z.string(),
});

/** @public What a keeper's reattach handle holds. */
export type KeeperHandle = z.infer<typeof KeeperHandleSchema>;

/** The keeper part of a reattach handle, or undefined when it names no keeper. */
export function keeperHandleOf(handle: AcpReattachHandle): KeeperHandle | undefined {
  const parsed = KeeperHandleSchema.safeParse(handle);
  return parsed.success ? parsed.data : undefined;
}

//#endregion

//#region Constants

/**
 * When an agent with no host is abandoned. One never prompted is most often on nobody's
 * record, so a host that keeps dying as it starts one must not pile them up. One that
 * was may still be collected, by a redelivered message or a host that comes back.
 */
const ABANDONED_AFTER = {
  unpromptedMs: 6e5,
  silentMs: 8.64e7,
};
/** How long a keeper may take to start listening. */
const START_TIMEOUT_MS = 1e4;
/**
 * How long `stop` waits for the keeper to close its end. Exceeds the keeper's
 * own shutdown budget (`STOP_TREE_BUDGET_MS`) with margin for IPC and receipts.
 */
export const STOP_WAIT_MS = STOP_TREE_BUDGET_MS + 2_000;
/** Cap on `.procs` evidence file size so a tampered file cannot exhaust memory. */
const MAX_PROCS_BYTES = 1024 * 1024;

//#endregion

//#region Helpers

/**
 * The keeper's entry script beside this module, or undefined when there is
 * none on disk (a bundled single-file build), in which case agents are
 * started directly and do not outlive their host.
 */
export function keeperScript(): string | undefined {
  // A CommonJS bundle leaves `import.meta.url` undefined.
  const base: string | undefined = import.meta.url;
  if (!base) {
    return undefined;
  }
  for (const name of [
    './main.js',
    './main.ts',
  ]) {
    const url = new URL(name, base);
    if (url.protocol !== 'file:') {
      continue;
    }
    const path = fileURLToPath(url);
    if (existsSync(path)) {
      return path;
    }
  }
  return undefined;
}

/** What makes this process's executable run the keeper script, when there is one. */
function scriptArgs(): readonly string[] | undefined {
  const script = keeperScript();
  return script
    ? [
        script,
      ]
    : undefined;
}

/** Where this user's keepers listen and log (POSIX). */
function keeperDirectory(): string {
  return join(tmpdir(), `noetic-acp-${process.getuid?.() ?? 'user'}`);
}

/** The prefix of every keeper's named pipe (Windows). */
const PIPE_PREFIX = '\\\\.\\pipe\\noetic-acp-';

/**
 * Whether `handle` names a keeper this user's keepers would listen on — so a
 * runner never connects to an arbitrary socket a host names.
 */
export function isKeeperAddress(address: string): boolean {
  if (process.platform === 'win32') {
    return address.startsWith(PIPE_PREFIX);
  }
  return (
    address.startsWith(`${keeperDirectory()}/`) &&
    !address.includes('..') &&
    address.endsWith('.sock')
  );
}

/** A fresh private address for a keeper, and its log file. */
function keeperPaths(
  token: string,
  dir: string,
): {
  address: string;
  log: string;
} {
  // Bind cleanup to the secret. Never unlink a path supplied by a caller.
  const id = createHash('sha256')
    .update(token)
    .update('\0')
    .update(dir)
    .digest('base64url')
    .slice(0, 12);
  if (process.platform === 'win32') {
    return {
      address: `${PIPE_PREFIX}${id}`,
      log: join(dir, `noetic-acp-${id}.log`),
    };
  }
  return {
    address: join(dir, `${id}.sock`),
    log: join(dir, `${id}.log`),
  };
}

function requirePrivateDirectory(dir: string): void {
  const info = lstatSync(dir);
  if (
    !info.isDirectory() ||
    (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
  ) {
    throw new Error(`The keeper needs a private directory owned by this user (0700): ${dir}`);
  }
}

async function readFirstLine(stream: NodeJS.ReadableStream, ms: number): Promise<string> {
  const splitter = new LineSplitter();
  return await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The keeper did not start in time.')), ms);
    stream.on('data', (chunk: Buffer) => {
      const [first] = splitter.push(chunk);
      if (first !== undefined) {
        clearTimeout(timer);
        resolve(first);
      }
    });
    stream.once('end', () => {
      clearTimeout(timer);
      reject(new Error('The keeper exited before it was ready.'));
    });
  });
}

function connectSocket(address: string): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection(address);
    socket.once('connect', () => {
      socket.off('error', reject);
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

function definedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) {
      out[name] = value;
    }
  }
  return out;
}

//#endregion

//#region Keeper link

/**
 * One host's connection to a keeper. Control lines are answered here; every
 * other line is the agent's ACP stream.
 * @public
 */
export class KeeperLink {
  private next = 0;
  private readonly waiters = new Map<string, Waiter>();
  private readonly welcomed: Promise<'running' | 'none'>;
  private acp?: ReadableStreamDefaultController<Uint8Array>;
  /** ACP lines that arrived before the stream was taken. */
  private readonly early: Uint8Array[] = [];
  private readonly encoder = new TextEncoder();
  private closed = false;
  /** Settles once this host has stopped the agent or let go of it, whichever it did first. */
  private ending?: Promise<void>;
  /** Where the agent's stderr goes. Default: this process's stderr. */
  onStderr: (chunk: string) => void = (chunk) => {
    process.stderr.write(chunk);
  };

  constructor(
    private readonly socket: net.Socket,
    readonly handle: KeeperHandle,
    private readonly agentId: string,
  ) {
    let welcome: (agent: 'running' | 'none') => void = () => undefined;
    let refuse: (error: Error) => void = () => undefined;
    this.welcomed = new Promise((resolve, reject) => {
      welcome = resolve;
      refuse = reject;
    });
    const splitter = new LineSplitter();
    socket.on('data', (chunk: Buffer) => {
      for (const line of splitter.push(chunk)) {
        this.receive(line, welcome);
      }
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.closed = true;
      refuse(this.lost('closed the connection before welcoming this host'));
      for (const waiter of this.waiters.values()) {
        waiter.reject(this.lost('closed the connection'));
      }
      this.waiters.clear();
      try {
        this.acp?.close();
      } catch {
        // Already closed.
      }
    });
  }

  /** Say hello; resolves with whether the keeper runs an agent. */
  async hello(whenHostExits: AcpWhenHostExits): Promise<'running' | 'none'> {
    this.write({
      keeper: 'hello',
      token: this.handle.token,
      whenHostExits,
    });
    return await this.welcomed;
  }

  /** Serve the bridge at `target` on the keeper's port for `path`. */
  async reach(path: string, target: string): Promise<string> {
    const reply = await this.ask({
      keeper: 'reach',
      id: this.id(),
      path,
      target,
    });
    if (reply.keeper !== 'reached') {
      throw this.lost(`answered a reach with '${reply.keeper}'`);
    }
    return reply.url;
  }

  /** Start the agent and return its stream. */
  async launch(command: SpawnCommand): Promise<AcpTransport> {
    const reply = await this.ask({
      keeper: 'launch',
      id: this.id(),
      command: command.command,
      args: [
        ...(command.args ?? []),
      ],
      env: definedEnv(command.env ?? {}),
      cwd: command.cwd,
    });
    if (reply.keeper !== 'launched') {
      throw this.lost(`answered a launch with '${reply.keeper}'`);
    }
    return this.transport();
  }

  /** The stream of the agent the keeper already runs. */
  transport(): AcpTransport {
    const readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.acp = controller;
        for (const chunk of this.early.splice(0)) {
          controller.enqueue(chunk);
        }
        if (this.closed) {
          controller.close();
        }
      },
    });
    const writable = new WritableStream<Uint8Array>({
      write: (chunk) => {
        if (!this.closed) {
          this.socket.write(chunk);
        }
      },
    });
    return {
      readable,
      writable,
      reattach: this.handle,
      close: () => this.stop(),
      detach: () => this.release(),
    };
  }

  /**
   * Stop the agent's tree and the keeper. Shared by every caller; an agent already let go
   * of is not stopped.
   */
  stop(): Promise<void> {
    this.ending ??= this.shutdown();
    return this.ending;
  }

  /** Let go of the keeper without stopping it, as a host that goes away does. */
  detach(): void {
    this.socket.destroy();
  }

  /**
   * Let go of an agent this host did not adopt: the keeper keeps it running
   * whatever exit policy this host's hello set, then the connection drops.
   */
  release(): Promise<void> {
    this.ending ??= this.letGo();
    return this.ending;
  }

  private async letGo(): Promise<void> {
    if (this.closed) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.socket.write(
        `${JSON.stringify({
          keeper: 'release',
        })}\n`,
        () => resolve(),
      );
    });
    this.socket.destroy();
  }

  private async shutdown(): Promise<void> {
    // A socket this host already dropped (`detach`, `release`) has let go of
    // the agent: there is no one left to tell to stop.
    if (this.closed || this.socket.destroyed) {
      return;
    }
    this.write({
      keeper: 'stop',
    });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, STOP_WAIT_MS);
      timer.unref?.();
      this.socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.socket.destroy();
  }

  private receive(line: string, welcome: (agent: 'running' | 'none') => void): void {
    if (!isControlLine(line)) {
      const bytes = this.encoder.encode(`${line}\n`);
      if (this.acp) {
        this.acp.enqueue(bytes);
      } else {
        this.early.push(bytes);
      }
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = KeeperLineSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return;
    }
    const message = parsed.data;
    if (message.keeper === 'welcome') {
      welcome(message.agent);
      return;
    }
    if (message.keeper === 'stderr') {
      this.onStderr(message.data);
      return;
    }
    const waiter = this.waiters.get(message.id);
    if (!waiter) {
      return;
    }
    this.waiters.delete(message.id);
    if (message.keeper === 'error') {
      waiter.reject(this.lost(`refused: ${message.message}`));
      return;
    }
    waiter.resolve(message);
  }

  private ask(
    line: KeeperHostLine & {
      id: string;
    },
  ): Promise<KeeperLine> {
    if (this.closed) {
      return Promise.reject(this.lost('closed the connection'));
    }
    return new Promise<KeeperLine>((resolve, reject) => {
      this.waiters.set(line.id, {
        resolve,
        reject,
      });
      this.write(line);
    });
  }

  private write(line: KeeperHostLine): void {
    if (!this.closed) {
      this.socket.write(`${JSON.stringify(line)}\n`);
    }
  }

  private id(): string {
    this.next += 1;
    return `k${this.next}`;
  }

  private lost(what: string): AcpConnectError {
    return new AcpConnectError({
      agentId: this.agentId,
      message: `The keeper of ACP agent '${this.agentId}' ${what}.`,
    });
  }
}

//#endregion

//#region Public API

/**
 * Start a keeper and connect to it, or return undefined when there is no
 * keeper script to run.
 */
export async function startKeeper(
  agentId: string,
  opts: KeeperStartOptions,
): Promise<KeeperLink | undefined> {
  const args = opts.entry?.args ?? scriptArgs();
  if (!args) {
    if (opts.beforeKeeperStart) {
      throw new AcpConnectError({
        agentId,
        message: 'Cannot record a keeper without a keeper entry.',
      });
    }
    return undefined;
  }
  const token = `${randomUUID()}${randomUUID()}`;
  const dir = resolve(
    opts.keeperDirectory ?? (process.platform === 'win32' ? tmpdir() : keeperDirectory()),
  );
  const { address, log } = keeperPaths(token, dir);
  const limit = process.platform === 'linux' ? 107 : 103;
  if (process.platform !== 'win32' && Buffer.byteLength(address) > limit) {
    throw new Error(`Keeper socket path exceeds ${limit} bytes. Choose a shorter keeperDirectory.`);
  }
  mkdirSync(dir, {
    recursive: true,
    mode: 0o700,
  });
  requirePrivateDirectory(dir);
  const handle: KeeperHandle = {
    kind: 'noetic-acp-keeper',
    version: 1,
    address,
    ...(process.platform === 'win32'
      ? {
          directory: dir,
        }
      : {}),
    token,
  };
  if (opts.beforeKeeperStart) {
    const { signal } = opts;
    signal?.throwIfAborted();
    // Exactly one of launch (unlink) and cancellation (rename) can claim this file.
    const pending = `${log}.pending`;
    writeFileSync(pending, keeperReceipt(token), {
      flag: 'wx',
      mode: 0o600,
    });
    const cancelled = Promise.withResolvers<never>();
    const abort = (): void => cancelled.reject(signal?.reason);
    signal?.addEventListener('abort', abort, {
      once: true,
    });
    try {
      await Promise.race([
        cancelled.promise,
        Promise.resolve().then(() => {
          signal?.throwIfAborted();
          return opts.beforeKeeperStart?.({
            ...handle,
          });
        }),
      ]);
      signal?.throwIfAborted();
    } catch (error) {
      if (existsSync(pending)) {
        renameSync(pending, `${log}.done`);
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    requirePrivateDirectory(dir);
    if (!existsSync(pending)) {
      throw new AcpConnectError({
        agentId,
        message: 'Keeper launch was canceled before spawn.',
        gone: true,
      });
    }
  }
  const config: KeeperConfig = {
    recorded: !!opts.beforeKeeperStart,
    logDetachedStderr: opts.logDetachedStderr,
    address,
    token: handle.token,
    log,
    detachedTimeoutMs: opts.detachedTimeoutMs,
    abandonedAfter: opts.abandonedAfter ?? ABANDONED_AFTER,
  };
  // Its own process group and session: the host's Ctrl-C or crash does not
  // reach it, so it can keep the agent for the next host.
  const child = spawn(
    process.execPath,
    [
      ...args,
    ],
    {
      detached: true,
      stdio: [
        'pipe',
        'pipe',
        'ignore',
      ],
      windowsHide: true,
    },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    // Keep stdin open until hello succeeds. EOF before then means the host died.
    child.stdin?.on('error', () => undefined);
    child.stdin?.write(`${JSON.stringify(config)}\n`);
    const ready = child.stdout ? await readFirstLine(child.stdout, START_TIMEOUT_MS) : '';
    if (!ready.includes('"ready"')) {
      throw new Error('The keeper did not say it was ready.');
    }
  } catch (cause) {
    child.kill();
    throw new AcpConnectError({
      agentId,
      message: `The keeper for ACP agent '${agentId}' failed to start.`,
      cause,
    });
  }
  child.stdout?.destroy();
  child.unref();
  try {
    const link = new KeeperLink(await connectSocket(address), handle, agentId);
    await link.hello(opts.whenHostExits);
    return link;
  } finally {
    child.stdin?.end();
  }
}

/** Whether a failed connect means no keeper is there: its socket is missing or refuses. */
export function keeperIsGone(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null) {
    return false;
  }
  const code = Reflect.get(cause, 'code');
  return code === 'ENOENT' || code === 'ECONNREFUSED';
}

/**
 * Connect to the keeper `handle` names. Rejects with AcpConnectError when it
 * is gone or no longer runs its agent.
 */
export async function attachKeeper(
  agentId: string,
  handle: KeeperHandle,
  {
    whenHostExits,
    onConnected,
  }: {
    whenHostExits: AcpWhenHostExits;
    /** Called with the link before the keeper has welcomed this host, which it may never do. */
    onConnected?: (link: KeeperLink) => void;
  },
): Promise<KeeperLink> {
  let socket: net.Socket;
  try {
    socket = await connectSocket(handle.address);
  } catch (cause) {
    throw new AcpConnectError({
      agentId,
      message: `ACP agent '${agentId}' is no longer running: its keeper cannot be reached.`,
      cause,
      // No socket, or nobody listening on it: the keeper is gone. Any other
      // failure (permissions, a full table) says nothing about the agent.
      gone: keeperIsGone(cause),
    });
  }
  const link = new KeeperLink(socket, handle, agentId);
  const welcomed = link.hello(whenHostExits);
  onConnected?.(link);
  const agent = await welcomed;
  if (agent !== 'running') {
    await link.stop();
    throw new AcpConnectError({
      agentId,
      message: `ACP agent '${agentId}' is no longer running.`,
      gone: true,
    });
  }
  return link;
}

/**
 * @public `stopped` confirms the agent, its process group and known descendants
 * are gone. Detached children already reparented before discovery can escape.
 * `not_running` means canceled before launch, previously confirmed stopped, or
 * subsequently proven stopped from the keeper's recorded process identities.
 * `unknown` means the host lacks proof and must retain the handle.
 */
export type KeeperStopResult = 'stopped' | 'not_running' | 'unknown';

function recordedLog(named: KeeperHandle): string | undefined {
  const dir = named.directory ?? dirname(named.address);
  const { address, log } = keeperPaths(named.token, dir);
  if (!isAbsolute(dir) || named.address !== address) {
    return undefined;
  }
  try {
    requirePrivateDirectory(dir);
    return log;
  } catch {
    return undefined;
  }
}

function sameDigest(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function matches(path: string, token: string): boolean {
  try {
    const info = lstatSync(path);
    return (
      info.isFile() &&
      info.size === 64 &&
      sameDigest(readFileSync(path, 'utf8'), keeperReceipt(token))
    );
  } catch {
    return false;
  }
}

/** @public Retire a confirmed shutdown receipt after discarding its handle. */
export function forgetKeeper(handle: AcpReattachHandle): boolean {
  const named = keeperHandleOf(handle);
  const log = named && recordedLog(named);
  if (!named || !log || !matches(`${log}.done`, named.token)) {
    return false;
  }
  rmSync(log, {
    force: true,
  });
  rmSync(`${log}.procs`, {
    force: true,
  });
  rmSync(`${log}.done`, {
    force: true,
  });
  return true;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

function socketIdentity(address: string):
  | {
      dev: number;
      ino: number;
    }
  | undefined {
  try {
    const info = lstatSync(address);
    return info.isSocket()
      ? {
          dev: info.dev,
          ino: info.ino,
        }
      : undefined;
  } catch {
    return undefined;
  }
}

function removeStaleSocket(address: string): void {
  if (process.platform === 'win32') {
    return;
  }
  if (!socketIdentity(address)) {
    return;
  }
  try {
    rmSync(address, {
      force: true,
    });
  } catch {
    // Best-effort cleanup of a verified stale socket.
  }
}

function removeFile(path: string): void {
  try {
    rmSync(path, {
      force: true,
    });
  } catch {
    // Best-effort cleanup.
  }
}

function readProcsEvidence(procsPath: string, token: string): KeeperProcs | undefined {
  try {
    const info = lstatSync(procsPath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_PROCS_BYTES) {
      return undefined;
    }
    if (
      process.platform !== 'win32' &&
      (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    ) {
      return undefined;
    }
    const parsed = KeeperProcsSchema.safeParse(JSON.parse(readFileSync(procsPath, 'utf8')));
    if (!parsed.success) {
      return undefined;
    }
    const expectedPlatform = process.platform === 'win32' ? 'win32' : 'posix';
    if (parsed.data.platform !== expectedPlatform) {
      return undefined;
    }
    if (expectedPlatform === 'win32' && parsed.data.group !== null) {
      return undefined;
    }
    if (!sameDigest(parsed.data.tag, keeperProcsTag(token))) {
      return undefined;
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

type SocketStopOutcome = 'stopped' | 'not_running' | 'gone' | 'closed' | 'timeout';

function tryStopSocket(
  named: KeeperHandle,
  done: string,
  timeoutMs: number,
): Promise<SocketStopOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    let lastError: string | undefined;
    const finish = (result: SocketStopOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const socket = net.createConnection(named.address);
    const timer = setTimeout(() => {
      finish('timeout');
      socket.destroy();
    }, timeoutMs);
    socket.once('connect', () => {
      connected = true;
      socket.write(
        `${JSON.stringify({
          keeper: 'hello',
          token: named.token,
          whenHostExits: 'stop',
          stop: true,
        })}\n`,
      );
    });
    socket.on('error', (error: unknown) => {
      lastError = errorCode(error);
    });
    socket.once('close', () => {
      if (matches(done, named.token)) {
        finish(connected ? 'stopped' : 'not_running');
        return;
      }
      if (connected) {
        finish('closed');
        return;
      }
      finish(lastError === 'ENOENT' || lastError === 'ECONNREFUSED' ? 'gone' : 'timeout');
    });
  });
}

function cleanConfirmed(address: string, log: string): void {
  removeStaleSocket(address);
  removeFile(`${log}.procs`);
  removeFile(log);
}

async function confirmFromEvidence(params: {
  named: KeeperHandle;
  log: string;
  done: string;
  deadline: number;
}): Promise<KeeperStopResult> {
  const { named, log, done, deadline } = params;
  const procsPath = `${log}.procs`;
  if (recordedLog(named) !== log) {
    return 'unknown';
  }
  const evidence = readProcsEvidence(procsPath, named.token);
  if (!evidence) {
    if (matches(done, named.token)) {
      cleanConfirmed(named.address, log);
      return 'not_running';
    }
    return 'unknown';
  }
  let rows: Awaited<ReturnType<typeof listProcesses>>['rows'];
  try {
    ({ rows } = await listProcesses({
      deadline: Math.max(deadline, Date.now() + LIST_TIMEOUT_MS),
    }));
  } catch {
    return 'unknown';
  }
  if (!allProcessesGone(evidence, rows)) {
    return 'unknown';
  }
  if (recordedLog(named) !== log) {
    return 'unknown';
  }
  let hasReceipt = false;
  try {
    writeFileSync(done, keeperReceipt(named.token), {
      flag: 'wx',
      mode: 0o600,
    });
    hasReceipt = true;
  } catch {
    hasReceipt = matches(done, named.token);
  }
  if (!hasReceipt) {
    return 'unknown';
  }
  cleanConfirmed(named.address, log);
  return 'not_running';
}

/**
 * @public Stop by authenticated socket. A canceled launch, a shutdown receipt, or
 * verified absence of all processes recorded by an unconfirmed keeper stop
 * returns `not_running`. Never signals a saved PID.
 */
export async function stopKeeper(handle: AcpReattachHandle): Promise<KeeperStopResult> {
  const named = keeperHandleOf(handle);
  const log = named && recordedLog(named);
  if (!named || !log) {
    return 'unknown';
  }
  const { address } = named;
  const done = `${log}.done`;
  try {
    if (matches(`${log}.pending`, named.token)) {
      renameSync(`${log}.pending`, done);
    }
    if (matches(done, named.token)) {
      cleanConfirmed(address, log);
      return 'not_running';
    }
  } catch {
    return 'unknown';
  }
  // Bound connect and shutdown together. In particular, a frozen keeper can
  // accept a connection in the kernel without ever reading our request.
  const deadline = Date.now() + STOP_WAIT_MS;
  const outcome = await tryStopSocket(named, done, STOP_WAIT_MS);
  if (outcome === 'stopped') {
    return 'stopped';
  }
  if (outcome === 'not_running') {
    cleanConfirmed(address, log);
    return 'not_running';
  }
  if (outcome === 'timeout') {
    return 'unknown';
  }
  return await confirmFromEvidence({
    named,
    log,
    done,
    deadline,
  });
}

//#endregion
