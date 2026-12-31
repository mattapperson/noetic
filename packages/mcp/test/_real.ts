/** Starts the real servers the protocol tests connect to, over each transport. */

import assert from 'node:assert';
import { join } from 'node:path';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { McpOptions, McpServerTarget } from '../src/config';
import type { McpConnection } from '../src/connection';
import { mcp } from '../src/provider';
import { inMemoryServer } from '../src/server';
import type { McpProtocolVersion } from '../src/versions';
import type { CurrentState } from './_current';
import { currentServer } from './_current';
import { connectOptions } from './_helpers';

const FIXTURES = join(import.meta.dir, 'fixtures');

type Cleanup = () => Promise<void> | void;

const cleanups: Cleanup[] = [];

/** Ends everything started since the last call. */
export async function cleanup(): Promise<void> {
  for (const end of cleanups.splice(0).reverse()) {
    await end();
  }
}

export function onCleanup(end: Cleanup): void {
  cleanups.push(end);
}

/** Connects with the options, and releases the connection on cleanup. */
export async function connectTo(
  target: McpServerTarget,
  options: McpOptions = {},
): Promise<McpConnection> {
  const [connection] = await mcp({
    ...target,
    ...options,
  }).connect(connectOptions());
  assert(connection !== undefined);
  onCleanup(() => connection.release());
  return connection;
}

/** The current SDK's server in this process, over `transport`. */
export function currentTarget(
  transport: 'memory' | 'stdio' | 'http',
  state: CurrentState,
): McpServerTarget {
  if (transport === 'stdio') {
    return {
      command: process.execPath,
      args: [
        join(FIXTURES, 'current-stdio.ts'),
      ],
    };
  }
  if (transport === 'memory') {
    const server = inMemoryServer(() => currentServer(state));
    onCleanup(() => server.close());
    return {
      transport: server.transport,
    };
  }
  const handler = createMcpHandler(() => currentServer(state));
  const http = Bun.serve({
    port: 0,
    idleTimeout: 60,
    fetch: (request) => handler.fetch(request),
  });
  onCleanup(async () => {
    await handler.close();
    await http.stop(true);
  });
  return {
    type: 'http',
    url: `http://127.0.0.1:${http.port}/mcp`,
  };
}

/** The SDK release whose newest version is each older one. */
const RELEASES: Readonly<Record<Exclude<McpProtocolVersion, '2026-07-28'>, string>> = {
  '2025-11-25': '@modelcontextprotocol/sdk',
  '2025-06-18': 'mcp-sdk-2025-06-18',
  '2025-03-26': 'mcp-sdk-2025-03-26',
  '2024-11-05': 'mcp-sdk-2024-11-05',
};

export type OlderVersion = keyof typeof RELEASES;

/** A server built with the SDK of an older protocol version, in a process of its own. */
export async function olderTarget(
  version: OlderVersion,
  transport: 'stdio' | 'http' | 'sse',
): Promise<McpServerTarget> {
  const args = [
    join(FIXTURES, 'older-server.ts'),
    RELEASES[version],
    transport,
  ];
  if (transport === 'stdio') {
    return {
      command: process.execPath,
      args,
    };
  }
  const child = Bun.spawn(
    [
      process.execPath,
      ...args,
    ],
    {
      stdout: 'pipe',
      stderr: 'inherit',
    },
  );
  onCleanup(() => child.kill());
  const { value } = await child.stdout.getReader().read();
  const port = Number(new TextDecoder().decode(value));
  assert(port > 0);
  return {
    type: transport,
    url: `http://127.0.0.1:${port}/${transport === 'sse' ? 'sse' : 'mcp'}`,
  };
}
