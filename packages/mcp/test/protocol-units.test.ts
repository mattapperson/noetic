/** The parts of the protocol layer that a real server does not exercise on demand. */

import { afterEach, describe, expect, it } from 'bun:test';
import type { McpSubscription } from '@modelcontextprotocol/client';
import {
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  UrlElicitationRequiredError,
} from '@modelcontextprotocol/client';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ChangeFilter } from '../src/change-listener';
import { ChangeListener } from '../src/change-listener';
import { Deadlines } from '../src/deadlines';
import { answeredError, requestErrorPayload, ToolCallRefusedError } from '../src/errors';
import { hasValidParamHeaders, paramHeaders } from '../src/param-headers';
import { CURRENT_PROTOCOL_VERSION, handshakeVersions } from '../src/versions';
import { McpNotification } from '../src/wire';
import { said, waitFor } from './_helpers';
import { cleanup, connectTo, onCleanup } from './_real';

afterEach(cleanup);

describe('paramHeaders', () => {
  const schema = {
    type: 'object',
    properties: {
      region: {
        type: 'string',
        'x-mcp-header': 'Region',
      },
      job: {
        type: 'object',
        properties: {
          dry: {
            type: 'boolean',
            'x-mcp-header': 'Dry-Run',
          },
        },
      },
    },
  };

  it('sends marked arguments, however deep, and encodes what a header cannot hold', () => {
    expect(
      paramHeaders(schema, {
        region: 'eu',
        job: {
          dry: true,
        },
      }),
    ).toEqual({
      'Mcp-Param-Region': 'eu',
      'Mcp-Param-Dry-Run': 'true',
    });
    expect(
      paramHeaders(schema, {
        region: 'Zürich',
      }),
    ).toEqual({
      'Mcp-Param-Region': `=?base64?${Buffer.from('Zürich').toString('base64')}?=`,
    });
    expect(paramHeaders(schema, {})).toEqual({});
  });

  it.each([
    [
      'an empty name',
      {
        type: 'string',
        'x-mcp-header': '',
      },
    ],
    [
      'a name with a space',
      {
        type: 'string',
        'x-mcp-header': 'My Region',
      },
    ],
    [
      'an object',
      {
        type: 'object',
        'x-mcp-header': 'Region',
      },
    ],
    [
      'a mark inside an array',
      {
        type: 'array',
        items: {
          type: 'string',
          'x-mcp-header': 'Region',
        },
      },
    ],
  ])('refuses %s', (_name, region) => {
    expect(
      hasValidParamHeaders({
        type: 'object',
        properties: {
          region,
        },
      }),
    ).toBe(false);
  });

  it('refuses one name twice, in any case', () => {
    expect(
      hasValidParamHeaders({
        type: 'object',
        properties: {
          a: {
            type: 'string',
            'x-mcp-header': 'Region',
          },
          b: {
            type: 'string',
            'x-mcp-header': 'region',
          },
        },
      }),
    ).toBe(false);
  });
});

describe('Deadlines', () => {
  it('stands still while anything holds it', async () => {
    const deadlines = new Deadlines();
    const deadline = deadlines.open(60);
    const first = deadlines.pause();
    const second = deadlines.pause();
    await Bun.sleep(120);
    first();
    first();
    await Bun.sleep(80);
    expect(deadline.signal.aborted).toBe(false);
    second();
    await waitFor(() => deadline.signal.aborted);
    expect(deadline.signal.reason).toBeInstanceOf(SdkError);
  });

  it('holds a request opened while paused', async () => {
    const deadlines = new Deadlines();
    const resume = deadlines.pause();
    const deadline = deadlines.open(20);
    await Bun.sleep(60);
    expect(deadline.signal.aborted).toBe(false);
    resume();
    await waitFor(() => deadline.signal.aborted);
  });
});

describe('handshakeVersions', () => {
  it('is what opens with initialize, newest first', () => {
    expect(
      handshakeVersions([
        '2024-11-05',
        CURRENT_PROTOCOL_VERSION,
        '2025-11-25',
      ]),
    ).toEqual([
      '2025-11-25',
      '2024-11-05',
    ]);
  });
});

describe('requestErrorPayload', () => {
  it.each([
    [
      new ProtocolError(-32602, 'bad'),
      'malformed',
      'answered',
    ],
    [
      new ProtocolError(-32601, 'what'),
      'undeclared',
      'refused',
    ],
    [
      new ProtocolError(-32603, 'oops'),
      'unavailable',
      'answered',
    ],
    [
      new SdkError(SdkErrorCode.RequestTimeout, 'late'),
      'unavailable',
      'unknown',
    ],
    [
      new SdkError(SdkErrorCode.NotConnected, 'no'),
      'unavailable',
      'not_sent',
    ],
    [
      new ToolCallRefusedError(),
      'unavailable',
      'unknown',
    ],
    [
      new ToolCallRefusedError(401),
      'permission_denied',
      'refused',
    ],
    [
      new ToolCallRefusedError(303),
      'unavailable',
      'unknown',
    ],
    [
      new ToolCallRefusedError(307),
      'unavailable',
      'refused',
    ],
    [
      new SdkError(SdkErrorCode.InvalidResult, 'what is this'),
      'unavailable',
      'answered',
    ],
    [
      new Error('gone'),
      'unavailable',
      'unknown',
    ],
  ])('%s is %s, %s', (error, code, delivery) => {
    expect(requestErrorPayload(error)).toMatchObject({
      code,
      details: {
        delivery,
      },
    });
  });

  it('carries the links to visit first', () => {
    const link = {
      mode: 'url' as const,
      elicitationId: 'e1',
      url: 'https://example.com',
      message: 'Sign in',
    };
    expect(
      requestErrorPayload(
        new UrlElicitationRequiredError([
          link,
        ]),
      ),
    ).toMatchObject({
      code: 'permission_denied',
      details: {
        delivery: 'refused',
        elicitations: [
          link,
        ],
      },
    });
  });
});

describe('ChangeListener', () => {
  interface Stream {
    readonly filter: ChangeFilter;
    end(cause: 'graceful' | 'remote'): void;
    open: boolean;
  }

  function listening(
    lists: ChangeFilter,
    refuse?: () => Error | undefined,
    honored = (filter: ChangeFilter): ChangeFilter => filter,
  ) {
    const streams: Stream[] = [];
    const told: Array<
      [
        string,
        unknown,
      ]
    > = [];
    const lifetime = new AbortController();
    onCleanup(() => lifetime.abort());
    const listener = new ChangeListener(
      {
        listen: async (filter): Promise<McpSubscription> => {
          const refusal = refuse?.();
          if (refusal !== undefined) {
            throw refusal;
          }
          const closed = Promise.withResolvers<'local' | 'graceful' | 'remote'>();
          const stream: Stream = {
            filter,
            open: true,
            end: (cause) => {
              stream.open = false;
              closed.resolve(cause);
            },
          };
          streams.push(stream);
          return {
            honoredFilter: honored(filter),
            closed: closed.promise,
            close: async () => {
              await Bun.sleep(20);
              stream.open = false;
              closed.resolve('local');
            },
          };
        },
        notify: (method, params) =>
          told.push([
            method,
            params,
          ]),
      },
      lists,
      lifetime.signal,
    );
    return {
      listener,
      streams,
      told,
    };
  }

  it('opens a stream again when it drops, and says what may have changed', async () => {
    const { listener, streams, told } = listening({
      toolsListChanged: true,
    });
    await listener.start(1e3);
    await listener.add('note://a');
    expect(streams).toHaveLength(2);
    expect(streams.map(({ open }) => open)).toEqual([
      false,
      true,
    ]);
    expect(told).toEqual([]);
    streams[1]?.end('remote');
    await waitFor(() => told.length === 2, 3e3);
    expect(streams).toHaveLength(3);
    expect(told).toEqual([
      [
        McpNotification.ToolsListChanged,
        {},
      ],
      [
        McpNotification.ResourceUpdated,
        {
          uri: 'note://a',
        },
      ],
    ]);
  });

  it('asks a server that does not know the method once', async () => {
    let asked = 0;
    const { listener, streams } = listening(
      {
        toolsListChanged: true,
      },
      () => {
        asked += 1;
        return new ProtocolError(-32601, 'Method not found');
      },
    );
    await listener.start(1e3);
    expect(asked).toBe(1);
    expect(streams).toEqual([]);
  });

  it('opens nothing for a server that announces nothing', async () => {
    const { listener, streams } = listening({});
    await listener.start(1e3);
    expect(streams).toEqual([]);
    await listener.add('note://a');
    expect(streams).toHaveLength(1);
    listener.remove('note://a');
    await waitFor(() => streams[0]?.open === false);
  });

  it('hears a resource added while its last stream closes', async () => {
    const { listener, streams } = listening({});
    await listener.add('note://a');
    listener.remove('note://a');
    await Bun.sleep(5);
    expect(streams[0]?.open).toBe(true);
    await listener.add('note://b');
    expect(streams.at(-1)).toMatchObject({
      open: true,
      filter: {
        resourceSubscriptions: [
          'note://b',
        ],
      },
    });
  });

  it('says when the server does not take a resource', async () => {
    const { listener } = listening(
      {
        toolsListChanged: true,
      },
      undefined,
      ({ resourceSubscriptions, ...rest }) => ({
        ...rest,
        resourceSubscriptions: resourceSubscriptions?.filter((uri) => uri !== 'note://no'),
      }),
    );
    await listener.add('note://yes');
    await expect(listener.add('note://no')).rejects.toThrow("'note://no'");
  });

  it('says when no stream opens, and tries again at once for the next resource', async () => {
    let failing = true;
    const { listener } = listening({}, () => (failing ? new Error('down') : undefined));
    await expect(listener.add('note://a')).rejects.toThrow('down');
    failing = false;
    await listener.add('note://b');
  });

  it('waits longer each time a stream drops at once', async () => {
    const { listener, streams } = listening({
      toolsListChanged: true,
    });
    await listener.start(1e3);
    const dropping = setInterval(() => streams.at(-1)?.end('remote'), 20);
    await Bun.sleep(2.5e3);
    clearInterval(dropping);
    expect(streams).toHaveLength(2);
  });
});

describe('answeredError', () => {
  function notFound(code: number): SdkHttpError {
    return new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Error POSTing to endpoint', {
      status: 404,
      text: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: {
          code,
          message: 'no',
        },
      }),
    });
  }

  it('reads an unknown method from a 404, and nothing else', () => {
    expect(requestErrorPayload(answeredError(notFound(-32601)))).toMatchObject({
      code: 'undeclared',
    });
    const gone = notFound(-32001);
    expect(answeredError(gone)).toBe(gone);
  });
});

describe('a method the server does not know', () => {
  it('is undeclared over HTTP, where it is a 404', async () => {
    const handler = createMcpHandler(
      () =>
        new McpServer({
          name: 'bare',
          version: '1.0.0',
        }),
    );
    const http = Bun.serve({
      port: 0,
      fetch: (request) => handler.fetch(request),
    });
    onCleanup(async () => {
      await handler.close();
      await http.stop(true);
    });
    const connection = await connectTo({
      type: 'http',
      url: `http://127.0.0.1:${http.port}/mcp`,
    });
    await expect(
      connection.listPrompts({
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      noeticError: {
        error: {
          code: 'undeclared',
          details: {
            delivery: 'refused',
          },
        },
      },
    });
  });
});

describe('arguments sent as headers', () => {
  it('go with the call', async () => {
    const seen: Array<string | null> = [];
    const handler = createMcpHandler(() => {
      const server = new McpServer({
        name: 'regions',
        version: '1.0.0',
      });
      server.registerTool(
        'deploy',
        {
          inputSchema: z.object({
            region: z.string().meta({
              'x-mcp-header': 'Region',
            }),
          }),
        },
        async ({ region }) => ({
          content: [
            {
              type: 'text',
              text: region,
            },
          ],
        }),
      );
      return server;
    });
    const http = Bun.serve({
      port: 0,
      fetch: async (request) => {
        seen.push(request.headers.get('mcp-param-region'));
        return handler.fetch(request);
      },
    });
    onCleanup(async () => {
      await handler.close();
      await http.stop(true);
    });
    const connection = await connectTo({
      type: 'http',
      url: `http://127.0.0.1:${http.port}/mcp`,
    });
    expect(
      await connection.call(
        'deploy',
        {
          region: 'eu west',
        },
        {
          signal: new AbortController().signal,
          idempotencyKey: 'k',
        },
      ),
    ).toMatchObject(said('eu west'));
    expect(seen).toContain('eu west');
  });
});
