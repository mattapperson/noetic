import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Client } from '@modelcontextprotocol/client';
import type { AcpToolCall, AcpToolHost } from '@noetic-tools/types';
import type { HttpToolServer } from '../src/mcp/node';
import { serveToolsOverHttp } from '../src/mcp/node';
import { agentCallIdOf } from '../src/mcp/server';
import { connectToBridge } from './fixtures/mcp-client';

const servers: HttpToolServer[] = [];
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close();
  }
  for (const server of servers.splice(0)) {
    await server.close();
  }
});

function echoHost(calls: AcpToolCall[] = []): AcpToolHost {
  return {
    serverName: 'noetic',
    tools: [
      {
        name: 'echo',
        description: 'Echo the text.',
        inputSchema: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
            },
          },
        },
        title: 'Echo',
      },
    ],
    async call(call) {
      calls.push(call);
      if (call.name === 'fail') {
        return {
          output: 'Error: nope',
          isError: true,
        };
      }
      return {
        output: JSON.stringify(call.args),
        isError: false,
      };
    },
  };
}

async function start(host: AcpToolHost | undefined): Promise<HttpToolServer> {
  const server = await serveToolsOverHttp(() => host);
  servers.push(server);
  return server;
}

async function connect(server: HttpToolServer): Promise<Client> {
  const client = await connectToBridge({
    url: server.url,
    headers: [
      {
        name: 'Authorization',
        value: `Bearer ${server.token}`,
      },
    ],
  });
  clients.push(client);
  return client;
}

/** Send one 2026-07-28 request by hand. */
function post(
  server: HttpToolServer,
  request: {
    method: string;
    params?: Record<string, unknown>;
  },
  opts: {
    version?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
): Promise<Response> {
  const version = opts.version ?? '2026-07-28';
  const name = request.params?.name;
  return fetch(server.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version,
      'Mcp-Method': request.method,
      ...(typeof name === 'string'
        ? {
            'Mcp-Name': name,
          }
        : {}),
      ...opts.headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: request.method,
      params: {
        ...request.params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
    signal: opts.signal,
  });
}

/** The one message on a response's event stream. */
async function answerOf(res: Response): Promise<unknown> {
  const data = (await res.text()).split('\n').find((line) => line.startsWith('data:'));
  assert(data);
  return JSON.parse(data.slice(5));
}

describe('serveToolsOverHttp', () => {
  it('lists host tools with the always-load and result-size hints', async () => {
    const client = await connect(await start(echoHost()));
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1);
    const [listed] = tools;
    assert(listed);
    expect(listed.name).toBe('echo');
    expect(listed.title).toBe('Echo');
    expect(listed.inputSchema.type).toBe('object');
    expect(listed._meta?.['anthropic/alwaysLoad']).toBe(true);
    expect(listed._meta?.['anthropic/maxResultSizeChars']).toBe(1e9);
  });

  it('forwards a call with the agent call id and returns the exact output', async () => {
    const calls: AcpToolCall[] = [];
    const client = await connect(await start(echoHost(calls)));
    const result = await client.callTool({
      name: 'echo',
      arguments: {
        text: 'hi',
      },
      _meta: {
        'claudecode/toolUseId': 'toolu_1',
      },
    });
    expect(result.isError).toBe(false);
    expect(result.content).toEqual([
      {
        type: 'text',
        text: '{"text":"hi"}',
      },
    ]);
    const [call] = calls;
    assert(call);
    expect(call.agentCallId).toBe('toolu_1');
  });

  it('marks an error result as isError', async () => {
    const client = await connect(await start(echoHost()));
    const result = await client.callTool({
      name: 'fail',
      arguments: {},
    });
    expect(result.isError).toBe(true);
  });

  it('answers as an unknown tool when no host is bound', async () => {
    const client = await connect(await start(undefined));
    const result = await client.callTool({
      name: 'echo',
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: 'text',
        text: "Error: unknown tool 'echo'",
      },
    ]);
  });

  it('refuses a request without the bearer token', async () => {
    const server = await start(echoHost());
    const res = await fetch(server.url, {
      method: 'POST',
      body: '{}',
    });
    expect(res.status).toBe(401);
  });

  it('refuses a request from a web origin', async () => {
    const server = await start(echoHost());
    const res = await fetch(server.url, {
      method: 'POST',
      body: '{}',
      headers: {
        Authorization: `Bearer ${server.token}`,
        Origin: 'https://evil.example',
      },
    });
    expect(res.status).toBe(403);
  });

  it('refuses a request naming another host', async () => {
    const server = await start(echoHost());
    const res = await fetch(server.url, {
      method: 'POST',
      body: '{}',
      headers: {
        Authorization: `Bearer ${server.token}`,
        Host: 'evil.example',
      },
    });
    expect(res.status).toBe(403);
  });

  it('answers server/discover and calls with no handshake and no session', async () => {
    const calls: AcpToolCall[] = [];
    const server = await start(echoHost(calls));
    const discovered = await post(server, {
      method: 'server/discover',
    });
    expect(discovered.status).toBe(200);
    expect(discovered.headers.get('mcp-session-id')).toBeNull();
    expect(await answerOf(discovered)).toMatchObject({
      result: {
        resultType: 'complete',
        supportedVersions: [
          '2026-07-28',
        ],
        capabilities: {
          tools: {},
        },
      },
    });
    const called = await post(server, {
      method: 'tools/call',
      params: {
        name: 'echo',
        arguments: {
          text: 'hi',
        },
      },
    });
    expect(called.headers.get('content-type')).toStartWith('text/event-stream');
    expect(await answerOf(called)).toMatchObject({
      result: {
        isError: false,
      },
    });
    expect(calls).toHaveLength(1);
  });

  it.each([
    '2025-11-25',
    '2025-06-18',
  ])('refuses a client that opens with initialize for %s', async (version) => {
    const server = await start(echoHost());
    const res = await fetch(server.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${server.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: version,
          capabilities: {},
          clientInfo: {
            name: 'old',
            version: '1',
          },
        },
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      id: 1,
      error: {
        code: -32022,
        data: {
          supported: [
            '2026-07-28',
          ],
          requested: version,
        },
      },
    });
  });

  it('refuses a request that names an older version', async () => {
    const calls: AcpToolCall[] = [];
    const server = await start(echoHost(calls));
    const res = await post(
      server,
      {
        method: 'tools/call',
        params: {
          name: 'echo',
        },
      },
      {
        version: '2025-11-25',
      },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: {
        code: -32022,
      },
    });
    expect(calls).toEqual([]);
  });

  it.each([
    'GET',
    'DELETE',
  ])('has no session to %s', async (method) => {
    const server = await start(echoHost());
    const res = await fetch(server.url, {
      method,
      headers: {
        Authorization: `Bearer ${server.token}`,
        'mcp-session-id': 's',
      },
    });
    expect(res.status).toBe(405);
  });

  it('tells the tool host which calls an earlier host was already given', async () => {
    const calls: AcpToolCall[] = [];
    const server = await start(echoHost(calls));
    const request = {
      method: 'tools/call',
      params: {
        name: 'echo',
      },
    };
    await answerOf(await post(server, request));
    await answerOf(
      await post(server, request, {
        headers: {
          'x-noetic-redelivered': '1',
        },
      }),
    );
    expect(calls.map((call) => call.redelivered ?? false)).toEqual([
      false,
      true,
    ]);
  });

  it('sends the head of a slow call at once, not with its first keepalive', async () => {
    const server = await start({
      ...echoHost(),
      call: () => new Promise(() => undefined),
    });
    const res = await Promise.race([
      post(server, {
        method: 'tools/call',
        params: {
          name: 'echo',
        },
      }),
      Bun.sleep(3e3),
    ]);
    assert(res);
    expect(res.status).toBe(200);
  });

  it('cancels a call whose response the agent closes', async () => {
    const asked = Promise.withResolvers<AcpToolCall>();
    const server = await start({
      ...echoHost(),
      call: (call) => {
        asked.resolve(call);
        return new Promise(() => undefined);
      },
    });
    const agent = new AbortController();
    void post(
      server,
      {
        method: 'tools/call',
        params: {
          name: 'echo',
        },
      },
      {
        signal: agent.signal,
      },
    )
      .then((res) => res.text())
      .catch(() => undefined);
    const { signal } = await asked.promise;
    expect(signal.aborted).toBe(false);
    const cancelled = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve());
    });
    agent.abort();
    await cancelled;
  });

  it('accepts its path with a query string', async () => {
    const server = await start(echoHost());
    const client = await connect({
      ...server,
      url: `${server.url}?probe=1`,
    });
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(1);
  });

  it('refuses any other path', async () => {
    const server = await start(echoHost());
    const res = await fetch(new URL('/mcp/other', server.url), {
      method: 'POST',
      body: '{}',
      headers: {
        Authorization: `Bearer ${server.token}`,
      },
    });
    expect(res.status).toBe(404);
  });
});

describe('a handed-over call no one settles', () => {
  it('does not keep the process alive once the server is closed', async () => {
    const script = `
      const { serveToolsOverHttp } = await import(${JSON.stringify(import.meta.resolve('../src/mcp/node'))});
      const asked = Promise.withResolvers();
      const server = await serveToolsOverHttp(() => ({
        serverName: 'noetic',
        tools: [],
        call: () => (asked.resolve(), new Promise(() => undefined)),
      }));
      void fetch(server.url, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + server.token,
          'content-type': 'application/json',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': 'act',
          'x-noetic-redelivered': '1',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'act', _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        } } }),
      }).then((res) => res.text()).catch(() => undefined);
      await asked.promise;
      await server.close();
    `;
    const child = Bun.spawn([
      process.execPath,
      '-e',
      script,
    ]);
    const timer = setTimeout(() => child.kill('SIGKILL'), 5e3);
    expect(await child.exited).toBe(0);
    clearTimeout(timer);
  }, 10e3);
});

describe('agentCallIdOf', () => {
  it('reads Claude and Codex call ids and ignores everything else', () => {
    expect(
      agentCallIdOf({
        'claudecode/toolUseId': 'toolu_1',
      }),
    ).toBe('toolu_1');
    expect(
      agentCallIdOf({
        callId: 'exec-1',
      }),
    ).toBe('exec-1');
    expect(
      agentCallIdOf({
        progressToken: 2,
      }),
    ).toBeUndefined();
    expect(agentCallIdOf(undefined)).toBeUndefined();
  });
});
