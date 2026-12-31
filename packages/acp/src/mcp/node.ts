/**
 * Serves a tool host over MCP streamable HTTP on the loopback interface.
 *
 * It speaks MCP 2026-07-28 only: no handshake and no session, every request
 * names its version, and an agent cancels a call by closing its response.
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
import type { NodeMcpRequestHandler } from '@modelcontextprotocol/node';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { AcpToolHost } from '@noetic-tools/types';
import { REDELIVERED_HEADER } from '../redelivery';
import { createToolServer } from './server';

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

//#region Response

/**
 * `res`, sending its head as soon as it is written. Node otherwise holds the
 * head for the body's first byte, which for a slow call is its first keepalive.
 */
function headFirst(res: ServerResponse): Parameters<NodeMcpRequestHandler>[1] {
  return {
    writeHead: (status, headers) => {
      res.writeHead(status, headers);
      res.flushHeaders();
    },
    write: (chunk) => res.write(chunk),
    end: (chunk) => res.end(chunk),
    on: (event, listener) => res.on(event, listener),
    get destroyed() {
      return res.destroyed;
    },
  };
}

//#endregion

/** The path and token a bridge serves under, kept so a later host can serve the same. */
export interface BridgeCredentials {
  readonly path: string;
  readonly token: string;
}

//#region Public API

/**
 * Start a tool server on `127.0.0.1` at a random port and path. Each request
 * gets its own protocol server over the same host.
 */
export async function serveToolsOverHttp(
  getHost: () => AcpToolHost | undefined,
  reuse?: BridgeCredentials,
): Promise<HttpToolServer> {
  // A reattached agent keeps the path and token an earlier host gave it.
  const token = reuse?.token ?? randomUUID();
  const path = reuse?.path ?? `/mcp/${randomUUID()}`;
  const mcp = createMcpHandler(
    ({ requestInfo }) =>
      createToolServer(getHost, {
        redelivered: requestInfo?.headers.has(REDELIVERED_HEADER),
      }),
    {
      legacy: 'reject',
      // The keeper tells an answer from a cut-off one by its event stream.
      responseMode: 'sse',
    },
  );
  const handle = toNodeHandler(mcp);

  let hosts: ReadonlySet<string> = new Set();
  const http = createServer((req: IncomingMessage, res: ServerResponse) => {
    const status = refusal(req, {
      path,
      token,
      hosts,
    });
    if (status !== undefined) {
      res.writeHead(status).end();
      return;
    }
    void handle(req, headFirst(res));
  });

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
      await mcp.close();
      await closed;
    },
  };
}

//#endregion
