/**
 * Serves a tool host over MCP streamable HTTP on the loopback interface.
 *
 * Needs `node:http`, so the tool bridge loads it on first use and the
 * package's main entry stays runtime-neutral.
 *
 * Any local process can reach a loopback port, so every request must carry
 * the server's bearer token, name it by its own host, and come from no web
 * origin (the MCP spec's guard against DNS rebinding).
 */

import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import type { AcpToolHost } from '@noetic-tools/types';
import { z } from 'zod';
import { REDELIVERED_HEADER } from '../redelivery';
import { createToolServer, runToolCall } from './server';

//#region Types

/** Where an agent reaches a running tool server. */
export interface HttpToolServer {
  /** Full endpoint URL, path included. */
  readonly url: string;
  /** Sent by the agent as `Authorization: Bearer <token>`. */
  readonly token: string;
  close(): Promise<void>;
}

//#endregion

//#region Request guard

function allowedHosts(port: number): ReadonlySet<string> {
  return new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
  ]);
}

function pathOf(url: string | undefined): string {
  return new URL(url ?? '/', 'http://127.0.0.1').pathname;
}

function sameSecret(given: string | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The status to refuse a request with, or `undefined` to let it through. */
function refusal(
  req: IncomingMessage,
  expect: {
    path: string;
    token: string;
    hosts: ReadonlySet<string>;
  },
): number | undefined {
  if (pathOf(req.url) !== expect.path) {
    return 404;
  }
  if (!sameSecret(req.headers.authorization, `Bearer ${expect.token}`)) {
    return 401;
  }
  if (!req.headers.host || !expect.hosts.has(req.headers.host)) {
    return 403;
  }
  if (req.headers.origin !== undefined) {
    return 403;
  }
  return undefined;
}

//#endregion

//#region Calls handed over from another host

/** A `tools/call` as the agent sent it. Ids and names are checked; the rest is the tool's to check. */
const ToolCallMessageSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([
    z.string(),
    z.number(),
  ]),
  method: z.literal('tools/call'),
  params: z.object({
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()).optional(),
    _meta: z.record(z.string(), z.unknown()).optional(),
  }),
});

type ToolCallMessage = z.infer<typeof ToolCallMessageSchema>;

/** How often an unanswered call says it is still being worked on, as the MCP transport does. */
const KEEPALIVE_MS = 15e3;

/** JSON-RPC's code for a request that failed on the server's side. */
const INTERNAL_ERROR = -32603;

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

/**
 * Answer a call an earlier host was cut off from. The MCP session it was made in
 * ended with that host, so it is answered here, on the stream the agent still
 * reads: the call itself says all the session would.
 */
async function answerHandedOver(
  host: AcpToolHost | undefined,
  message: ToolCallMessage,
  res: ServerResponse,
): Promise<void> {
  const gone = new AbortController();
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  });
  res.write(': keepalive\n\n');
  const alive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
  // A host that lets go of the turn never settles the call: the closed response ends the wait.
  res.on('close', () => {
    clearInterval(alive);
    gone.abort('the agent stopped waiting for the call');
  });
  const outcome = await runToolCall(host, message.params, {
    signal: gone.signal,
    redelivered: true,
  }).then(
    (result) => ({
      result,
    }),
    // An answer all the same: ending with none would hand the call over again.
    (error: unknown) => ({
      error: {
        code: INTERNAL_ERROR,
        message: error instanceof Error ? error.message : String(error),
      },
    }),
  );
  const answer = {
    jsonrpc: '2.0',
    id: message.id,
    ...outcome,
  };
  res.end(`event: message\ndata: ${JSON.stringify(answer)}\n\n`);
}

//#endregion

/** The path and token a bridge serves under, kept so a later host can serve the same. */
export interface BridgeCredentials {
  readonly path: string;
  readonly token: string;
}

//#region Public API

/**
 * Start a tool server on `127.0.0.1` at a random port and path. Each MCP
 * session the agent opens gets its own protocol server over the same host.
 */
export async function serveToolsOverHttp(
  getHost: () => AcpToolHost | undefined,
  reuse?: BridgeCredentials,
): Promise<HttpToolServer> {
  // A reattached agent keeps the path and token an earlier host gave it.
  const token = reuse?.token ?? randomUUID();
  const path = reuse?.path ?? `/mcp/${randomUUID()}`;
  const sessions = new Map<string, NodeStreamableHTTPServerTransport>();

  const open = async (): Promise<NodeStreamableHTTPServerTransport> => {
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
      }
    };
    await createToolServer(getHost).connect(transport);
    return transport;
  };

  let hosts: ReadonlySet<string> = new Set();
  const http = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const status = refusal(req, {
      path,
      token,
      hosts,
    });
    if (status !== undefined) {
      res.writeHead(status).end();
      return;
    }
    try {
      await route(req, res);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    }
  });

  /**
   * A request naming a session goes to it. Only a POST may open a new one, and
   * a transport the request did not initialize is closed at once.
   */
  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let body: unknown;
    if (req.headers[REDELIVERED_HEADER] !== undefined) {
      body = await bodyOf(req);
      const call = ToolCallMessageSchema.safeParse(body);
      if (call.success) {
        await answerHandedOver(getHost(), call.data, res);
        return;
      }
    }
    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string') {
      const existing = sessions.get(sessionId);
      if (!existing) {
        res.writeHead(404).end();
        return;
      }
      await existing.handleRequest(req, res, body);
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const transport = await open();
    await transport.handleRequest(req, res, body);
    if (!transport.sessionId) {
      await transport.close();
    }
  };

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject);
      resolve();
    });
  });
  const address = http.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The tool server did not bind a TCP port.');
  }
  const port = address.port;
  hosts = allowedHosts(port);

  return {
    url: `http://127.0.0.1:${port}${path}`,
    token,
    async close() {
      // Connections first: a call still running is cut off, which its agent's
      // keeper can tell from an answer, not ended with none.
      const closed = new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
      for (const transport of sessions.values()) {
        await transport.close().catch(() => undefined);
      }
      sessions.clear();
      await closed;
    },
  };
}

//#endregion
