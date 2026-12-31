/**
 * The keeper: a small detached process that runs one local agent for its
 * host and keeps it running when the host goes away.
 *
 * It owns the agent's stdio and relays its ACP stream (`relay.ts`) to whichever
 * host is attached over a private local socket — a Unix socket in a directory
 * only its user can open, or a named pipe on Windows — that every connection
 * must open with the keeper's token. It also owns the loopback port the agent
 * reaches the host's tool bridge on, so the agent's MCP settings stay valid
 * when a later host serves the bridge.
 *
 * When the attached host's connection drops without a `stop`, the keeper
 * either stops the agent (`whenHostExits: 'stop'`) or keeps it working and
 * holds what it sends until a host attaches again, for at most
 * `detachedTimeoutMs`, or, without one, until the agent counts as abandoned
 * (`abandonedAfter`). It exits when the agent does.
 */

import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { appendFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import type { ClientRequest, IncomingMessage, Server, ServerResponse } from 'node:http';
import * as http from 'node:http';
import type { Socket } from 'node:net';
import * as net from 'node:net';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { AnswerStream, REDELIVERED_HEADER } from '../redelivery';
import type { StopAgentTreeResult } from './descendants';
import { captureLaunchEvidence, stopAgentTree } from './descendants';
import type { KeeperConfig, KeeperHostLine, KeeperLine, KeeperProcs } from './protocol';
import { isControlLine, KeeperHostLineSchema, keeperReceipt, LineSplitter } from './protocol';
import { AcpRelay } from './relay';

//#region Types

/** One request the agent sent to a bridge port. */
interface BridgeRequest {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly body: Buffer;
  /** A host was given it before and went away: it may already have acted on it. */
  redelivered: boolean;
  /** The agent no longer wants an answer. */
  cancelled: boolean;
  /** Take it back from the host it is with, unless that host has begun its answer. */
  takeBack?: () => void;
}

/** A loopback port the agent reaches the host's bridge on. */
interface Port {
  readonly server: Server;
  readonly url: string;
  /** The attached host's bridge, or none while no host serves one. */
  target?: URL;
  /** Requests that arrived while no bridge was there to answer them. */
  readonly held: BridgeRequest[];
  /** Requests a host is answering. */
  readonly open: Set<BridgeRequest>;
}

type ControlHandler<K extends KeeperHostLine['keeper']> = (
  line: Extract<
    KeeperHostLine,
    {
      keeper: K;
    }
  >,
) => void | Promise<void>;

//#endregion

//#region Constants

/** Request headers that belong to one hop. */
const HOP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
]);

/** Connection errors that mean the request never reached a bridge. */
const UNDELIVERED = new Set([
  'ECONNREFUSED',
  'ENOENT',
]);
/**
 * Connection errors that mean it ended with no response, maybe with the request sent: a
 * bridge may have acted on it. A host that dies as it is written to gives `EPIPE`, or
 * `ECONNABORTED` on Windows.
 */
const CUT_OFF = new Set([
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
]);

/** How often a call with no host to answer it says it is still waited on, as the bridge does. */
const KEEPALIVE_MS = 15e3;

//#endregion

const CancelledSchema = z.object({
  method: z.literal('notifications/cancelled'),
  params: z.object({
    requestId: z.union([
      z.string(),
      z.number(),
    ]),
  }),
});

const CallSchema = z.object({
  id: z.union([
    z.string(),
    z.number(),
  ]),
  method: z.string(),
});

//#region Helpers

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

/** The call a `notifications/cancelled` body gives up on, or undefined for any other. */
function cancelledCallOf(body: Buffer): unknown {
  if (!body.includes('notifications/cancelled')) {
    return undefined;
  }
  const message = parseJson(body.toString('utf8'));
  return CancelledSchema.safeParse(message).data?.params.requestId;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Whether `request` is in the MCP session of `from`, and, when `id` is given, is that call. */
function isCall(request: BridgeRequest, from: IncomingMessage, id: unknown): boolean {
  if (request.req.headers['mcp-session-id'] !== from.headers['mcp-session-id']) {
    return false;
  }
  return id === undefined || CallSchema.safeParse(bodyOf(request)).data?.id === id;
}

function bodyOf(request: BridgeRequest): unknown {
  return parseJson(request.body.toString('utf8'));
}

/** Tell the agent the call it waits on is still wanted, before its client gives up on it. */
function keepWaiting(request: BridgeRequest): void {
  const { res } = request;
  if (!res.headersSent) {
    const isToolCall = CallSchema.safeParse(bodyOf(request)).data?.method === 'tools/call';
    // A request no host was given may yet be refused, by its status.
    if (!request.redelivered || !isToolCall) {
      return;
    }
    // The bridge answers a call handed over so.
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    });
  }
  res.write(': keepalive\n\n');
}

/** Whether a bridge answers on an event stream, as it does every JSON-RPC call. */
function isEventStream(response: IncomingMessage): boolean {
  return (
    response.statusCode === 200 &&
    response.headers['content-type']?.startsWith('text/event-stream') === true
  );
}

/** Atomically persist process-identity evidence (mode 0600, no secret/token). */
function writeProcsEvidence(log: string, evidence: KeeperProcs): void {
  const tmp = `${log}.procs.${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify(evidence), {
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(tmp, `${log}.procs`);
  } catch {
    rmSync(tmp, {
      force: true,
    });
  }
}

//#endregion

//#region Keeper

class Keeper {
  private host?: Socket;
  private agent?: ChildProcess;
  /** Windows retains parent PIDs after exit, including across PID reuse. */
  private launched = 0;
  /** Set while the agent starts. */
  private launching?: Promise<void>;
  private whenHostExits: 'keep' | 'stop' = 'keep';
  private detachedTimer?: ReturnType<typeof setTimeout>;
  private readonly ports = new Map<string, Port>();
  /** Authenticated `hello { stop: true }` sockets waiting for shutdown to finish. */
  private readonly stoppers = new Set<Socket>();
  private stopping?: Promise<void>;
  /** The log stays after exit unless a host stopped the keeper on purpose. */
  private keepLog = true;
  private readonly relay: AcpRelay;
  private readonly control: { [K in KeeperHostLine['keeper']]: ControlHandler<K> };

  constructor(private readonly config: KeeperConfig) {
    this.relay = new AcpRelay({
      toHost: (line) => this.writeHost(line),
      toAgent: (line) => {
        this.agent?.stdin?.write(`${line}\n`);
      },
    });
    this.control = {
      hello: () => undefined,
      reach: (line) => this.reach(line),
      launch: async (line) => {
        if (this.launching) {
          throw new Error('The keeper is already starting an agent.');
        }
        this.launching = this.launch(line);
        try {
          await this.launching;
        } finally {
          this.launching = undefined;
        }
      },
      stop: () => {
        // A host that closes its agent leaves nothing to look into later.
        this.keepLog = false;
        void this.stop();
      },
      release: () => {
        this.whenHostExits = 'keep';
      },
    };
  }

  log(message: string): void {
    try {
      appendFileSync(this.config.log, `${new Date().toISOString()} ${message}\n`);
    } catch {
      // Logging must never take the keeper down.
    }
  }

  //#region Hosts

  /** A connection: it must say hello with the token before anything else. */
  accept(socket: Socket): void {
    const splitter = new LineSplitter();
    let greeted = false;
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      for (const line of splitter.push(chunk)) {
        if (!greeted) {
          greeted = this.greet(socket, line);
          if (!greeted) {
            socket.destroy();
            return;
          }
          continue;
        }
        this.fromHost(line);
      }
    });
    socket.on('close', () => {
      if (greeted && this.host === socket) {
        this.hostGone();
      }
    });
  }

  private greet(socket: Socket, line: string): boolean {
    const parsed = KeeperHostLineSchema.safeParse(parseJson(line));
    if (!parsed.success || parsed.data.keeper !== 'hello') {
      return false;
    }
    if (!sameSecret(parsed.data.token, this.config.token)) {
      this.log('refused a connection with the wrong token');
      return false;
    }
    if (parsed.data.stop) {
      // No takeover or replay. Keep the socket open until shutdown writes its
      // receipt (or process-identity evidence), then close it.
      this.config.recorded = true;
      this.keepLog = false;
      this.stoppers.add(socket);
      socket.once('close', () => {
        this.stoppers.delete(socket);
      });
      void this.stop();
      return true;
    }
    // A host that reattaches while its old connection still looks open takes over.
    const previous = this.host;
    if (previous) {
      this.host = undefined;
      this.relay.detach();
      previous.destroy();
    }
    this.host = socket;
    this.whenHostExits = parsed.data.whenHostExits;
    clearTimeout(this.detachedTimer);
    this.send({
      keeper: 'welcome',
      agent: this.agent ? 'running' : 'none',
    });
    this.relay.attach();
    this.log('host attached');
    return true;
  }

  private fromHost(line: string): void {
    if (!isControlLine(line)) {
      this.relay.fromHost(line);
      return;
    }
    const parsed = KeeperHostLineSchema.safeParse(parseJson(line));
    if (!parsed.success) {
      return;
    }
    const message = parsed.data;
    const handler = frameworkCast<ControlHandler<typeof message.keeper>>(
      this.control[message.keeper],
    );
    void Promise.resolve(handler(message)).catch((error: unknown) => {
      if ('id' in message) {
        this.send({
          keeper: 'error',
          id: message.id,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  private hostGone(): void {
    this.host = undefined;
    this.relay.detach();
    for (const port of this.ports.values()) {
      port.target = undefined;
    }
    if (!this.agent || this.whenHostExits === 'stop') {
      if (!this.agent && this.config.recorded) {
        this.keepLog = false;
      }
      this.log('host gone; stopping');
      void this.stop();
      return;
    }
    this.log('host gone; keeping the agent');
    this.limitDetached();
  }

  /** Bound how long the agent runs on with no host. Again whenever it sends something. */
  private limitDetached(): void {
    clearTimeout(this.detachedTimer);
    if (this.stopping) {
      return;
    }
    const { detachedTimeoutMs, abandonedAfter } = this.config;
    const { unpromptedMs, silentMs } = abandonedAfter;
    const limit = detachedTimeoutMs ?? (this.relay.wasPrompted ? silentMs : unpromptedMs);
    if (limit === 0) {
      return;
    }
    this.detachedTimer = setTimeout(() => {
      this.log('no host reattached in time; stopping');
      void this.stop();
    }, limit);
  }

  /** The agent sent something with no host attached: it is at work, not abandoned. */
  private heardFromAgent(): void {
    if (this.host || this.config.detachedTimeoutMs !== undefined || !this.relay.wasPrompted) {
      return;
    }
    this.limitDetached();
  }

  private send(line: KeeperLine): void {
    this.writeHost(JSON.stringify(line));
  }

  private writeHost(line: string): void {
    if (!this.host || this.host.destroyed) {
      return;
    }
    this.host.write(`${line}\n`);
  }

  //#endregion

  //#region Agent

  private async launch(
    line: Extract<
      KeeperHostLine,
      {
        keeper: 'launch';
      }
    >,
  ): Promise<void> {
    if (this.agent) {
      throw new Error('The keeper already runs an agent.');
    }
    if (this.stopping) {
      throw new Error('The keeper is stopping.');
    }
    this.launched = Date.now();
    const agent = spawn(line.command, line.args, {
      cwd: line.cwd,
      env: line.env,
      stdio: [
        'pipe',
        'pipe',
        'pipe',
      ],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    await new Promise<void>((resolve, reject) => {
      agent.once('spawn', resolve);
      agent.once('error', reject);
    });
    agent.on('error', () => undefined);
    agent.stdin?.on('error', () => undefined);
    this.agent = agent;
    const out = new LineSplitter();
    agent.stdout?.on('data', (chunk: Buffer) => {
      this.heardFromAgent();
      for (const agentLine of out.push(chunk)) {
        this.relay.fromAgent(agentLine);
      }
    });
    agent.stderr?.on('data', (chunk: Buffer) => this.stderr(chunk));
    agent.once('exit', (code, signal) => {
      this.log(`agent exited (${code ?? signal})`);
      void this.stop();
    });
    this.send({
      keeper: 'launched',
      id: line.id,
    });
    if (agent.exitCode !== null || agent.signalCode !== null) {
      this.log(`agent exited (${agent.exitCode ?? agent.signalCode})`);
      void this.stop();
      return;
    }
    if (this.config.recorded) {
      void this.recordLaunched(agent);
    }
  }

  private async recordLaunched(agent: ChildProcess): Promise<void> {
    if (this.stopping) {
      return;
    }
    try {
      const evidence = await captureLaunchEvidence(agent);
      if (!evidence || this.stopping || this.agent !== agent) {
        return;
      }
      writeProcsEvidence(this.config.log, evidence);
    } catch {
      // Background evidence recording must never take the keeper down.
    }
  }

  private stderr(chunk: Buffer): void {
    if (this.host) {
      this.send({
        keeper: 'stderr',
        data: chunk.toString('utf8'),
      });
      return;
    }
    if (this.config.logDetachedStderr !== false) {
      this.log(`agent stderr: ${chunk.toString('utf8').trimEnd()}`);
    }
  }

  /** The launching host dropped its config pipe before handing off to a socket. */
  startupEnded(): void {
    if (!this.host && !this.agent) {
      this.keepLog = false;
      void this.stop();
    }
  }

  /** Stop the agent's tree, release everything, and exit. Shared by every caller. */
  stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async shutdown(): Promise<void> {
    clearTimeout(this.detachedTimer);
    // An agent still starting is a process already: it is stopped once it can be.
    await this.launching?.catch(() => undefined);
    const agent = this.agent;
    this.agent = undefined;
    let confirmed = !agent;
    let evidence: KeeperProcs | undefined;
    if (agent) {
      const outcome = await stopAgentTree(agent, this.launched).catch(
        (error: unknown): StopAgentTreeResult => {
          this.log(`could not stop the agent: ${String(error)}`);
          return {
            confirmed: false,
          };
        },
      );
      confirmed = outcome.confirmed;
      evidence = outcome.evidence;
    }
    for (const port of this.ports.values()) {
      for (const { res } of port.held) {
        if (res.headersSent) {
          res.destroy();
        } else {
          res.writeHead(503).end();
        }
      }
      port.server.close();
      port.server.closeAllConnections();
    }
    if (!this.keepLog) {
      rmSync(this.config.log, {
        force: true,
      });
    }
    if (this.config.recorded) {
      if (confirmed) {
        // SIGKILL cannot produce this receipt. Write it before unlinking the
        // socket so no caller observes a missing socket without proof.
        try {
          writeFileSync(`${this.config.log}.done`, keeperReceipt(this.config.token), {
            flag: 'wx',
            mode: 0o600,
          });
          rmSync(`${this.config.log}.procs`, {
            force: true,
          });
        } catch {
          // The host treats a missing receipt as unknown.
        }
      } else if (evidence) {
        writeProcsEvidence(this.config.log, evidence);
      } else {
        // Without a full shutdown listing, detached children may still run:
        // drop any launch record so a later call answers an honest unknown.
        rmSync(`${this.config.log}.procs`, {
          force: true,
        });
      }
    }
    this.onStopped();
    this.host?.end();
    for (const socket of this.stoppers) {
      socket.end();
    }
    this.stoppers.clear();
  }

  /** Set by {@link runKeeper}: release the socket and exit. */
  onStopped: () => void = () => undefined;

  //#endregion

  //#region Bridge port

  private async reach(
    line: Extract<
      KeeperHostLine,
      {
        keeper: 'reach';
      }
    >,
  ): Promise<void> {
    const existing = this.ports.get(line.path);
    const port = existing ?? (await this.openPort(line.path));
    port.target = new URL(line.target);
    this.send({
      keeper: 'reached',
      id: line.id,
      url: port.url,
    });
    // The earlier host's bridge may still be there, its process stalled or shutting
    // down; this host answers from here on.
    for (const request of [
      ...port.open,
    ]) {
      request.takeBack?.();
    }
    const held = port.held.splice(0);
    for (const request of held) {
      this.forward(port, request);
    }
  }

  private async openPort(path: string): Promise<Port> {
    const held: BridgeRequest[] = [];
    let port: Port | undefined;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        if (!port) {
          res.writeHead(503).end();
          return;
        }
        const request: BridgeRequest = {
          req,
          res,
          body: Buffer.concat(chunks),
          redelivered: false,
          cancelled: false,
        };
        // A write to an agent that hung up must not take the keeper down.
        res.on('error', () => undefined);
        const cancelled = cancelledCallOf(request.body);
        const endsSession = req.method === 'DELETE' && req.headers['mcp-session-id'] !== undefined;
        if (cancelled !== undefined || endsSession) {
          this.cancel(port, req, cancelled);
        }
        this.forward(port, request);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('The bridge port did not bind.');
    }
    port = {
      server,
      url: `http://127.0.0.1:${address.port}${path}`,
      held,
      open: new Set(),
    };
    this.ports.set(path, port);
    setInterval(() => {
      for (const request of held) {
        keepWaiting(request);
      }
    }, KEEPALIVE_MS).unref();
    return port;
  }

  /**
   * The agent gave up on call `id`, or, with none, on its whole MCP session. A call's first host is told by the notification
   * itself; one handed over since knows the call only by this request.
   */
  private cancel(port: Port, from: IncomingMessage, id?: unknown): void {
    for (const request of [
      ...port.held,
      ...port.open,
    ]) {
      if (!isCall(request, from, id)) {
        continue;
      }
      request.cancelled = true;
      if (request.redelivered) {
        request.res.end();
        request.takeBack?.();
      }
    }
  }

  /** Keep a request for the next host. A GET only reopens a stream, so it is no sign of work. */
  private hold(port: Port, request: BridgeRequest): void {
    if (request.req.method === 'POST') {
      this.heardFromAgent();
    }
    port.held.push(request);
  }

  /**
   * Send one request to the host's bridge. A request whose host goes away before
   * it answered waits for the next host's bridge instead of failing.
   */
  private forward(port: Port, request: BridgeRequest): void {
    const { req, res } = request;
    if (request.cancelled || res.destroyed) {
      res.end();
      return;
    }
    const target = port.target;
    if (!target) {
      this.hold(port, request);
      return;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && !HOP_HEADERS.has(name)) {
        headers[name] = value;
      }
    }
    if (request.redelivered) {
      headers[REDELIVERED_HEADER] = '1';
    }
    const path = new URL(req.url ?? '/', target.origin);
    const outgoing = http.request(
      new URL(path.pathname + path.search, target.origin),
      {
        method: req.method,
        headers,
        // A kept-alive connection the bridge closed while idle looks like a host gone.
        agent: false,
      },
      (response) => {
        outgoing.off('error', onError);
        // A later failure is the response's to report.
        outgoing.on('error', () => undefined);
        this.answer(port, request, {
          outgoing,
          response,
        });
      },
    );
    let over = false;
    const end = (): void => {
      over = true;
      port.open.delete(request);
    };
    /** Send the request again, or drop it if the agent gave up on it. */
    const passOn = (redelivered: boolean): void => {
      request.redelivered ||= redelivered && req.method === 'POST';
      this.forward(port, request);
    };
    const onError = (error: unknown): void => {
      if (over) {
        return;
      }
      end();
      const code = errorCode(error) ?? '';
      const undelivered = UNDELIVERED.has(code);
      if (!undelivered && !CUT_OFF.has(code)) {
        if (res.headersSent) {
          res.destroy();
        } else {
          res.writeHead(502).end();
        }
        return;
      }
      if (port.target === target) {
        port.target = undefined;
      }
      passOn(!undelivered);
    };
    outgoing.on('error', onError);
    port.open.add(request);
    request.takeBack = () => {
      if (over) {
        return;
      }
      end();
      outgoing.destroy();
      passOn(true);
    };
    outgoing.end(request.body);
  }

  /** Carry a bridge's response to the agent. */
  private answer(
    port: Port,
    request: BridgeRequest,
    {
      outgoing,
      response,
    }: {
      outgoing: ClientRequest;
      response: IncomingMessage;
    },
  ): void {
    const { req, res } = request;
    const carriesCall = req.method === 'POST' && isEventStream(response);
    if (!res.headersSent) {
      res.writeHead(response.statusCode ?? 502, response.headers);
      res.flushHeaders();
    } else if (!carriesCall) {
      // The agent already has the start of an answer this one cannot continue.
      port.open.delete(request);
      response.resume();
      res.destroy();
      return;
    }
    if (!carriesCall) {
      port.open.delete(request);
      response.on('error', () => res.destroy());
      response.pipe(res);
      return;
    }
    const stream = new AnswerStream();
    let over = false;
    const finish = (): void => {
      if (over) {
        return;
      }
      over = true;
      port.open.delete(request);
      // A bridge answers every call, so a stream without an answer was cut off.
      if (stream.answered || request.cancelled) {
        res.end();
        return;
      }
      request.redelivered = true;
      this.forward(port, request);
    };
    request.takeBack = () => {
      if (!stream.answered) {
        finish();
        outgoing.destroy();
      }
    };
    response.on('data', (chunk: Buffer) => {
      if (!over) {
        res.write(stream.push(chunk));
      }
    });
    for (const event of [
      'end',
      'error',
      'aborted',
      'close',
    ]) {
      response.on(event, finish);
    }
    // An agent that hangs up on a handed-over call has no other way to say so.
    res.once('close', () => {
      if (request.redelivered && !over) {
        request.cancelled = true;
        request.takeBack?.();
      }
    });
  }

  //#endregion
}

//#endregion

//#region Public API

/**
 * Run a keeper until its agent exits or it is stopped. Resolves once it
 * listens on `config.address`.
 */
export async function runKeeper(config: KeeperConfig): Promise<{
  stopped: Promise<void>;
  startupEnded(): void;
}> {
  if (config.recorded) {
    // If stop renamed the reservation, even a late child cannot start listening.
    unlinkSync(`${config.log}.pending`);
  }
  const keeper = new Keeper(config);
  const server = net.createServer((socket) => keeper.accept(socket));
  if (process.platform !== 'win32') {
    rmSync(config.address, {
      force: true,
    });
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.address, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const stopped = new Promise<void>((resolve) => {
    keeper.onStopped = () => {
      server.close();
      if (process.platform !== 'win32') {
        rmSync(config.address, {
          force: true,
        });
      }
      resolve();
    };
  });
  keeper.log(`listening on ${config.address}`);
  return {
    stopped,
    startupEnded: () => keeper.startupEnded(),
  };
}

//#endregion
