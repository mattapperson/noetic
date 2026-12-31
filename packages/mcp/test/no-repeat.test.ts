/** A tool call is sent once, whatever the server answers and wherever it sends it. */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Socket } from 'node:net';
import { createServer } from 'node:net';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { McpHttpServer } from '../src/config';
import type { OAuthClientProvider, OAuthTokens } from '../src/index';
import { currentServer, currentState } from './_current';
import { said } from './_helpers';
import { cleanup, connectTo, onCleanup } from './_real';

afterEach(cleanup);

const { signal } = new AbortController();

const options = {
  signal,
  idempotencyKey: 'k',
};

interface Gate {
  /** What to connect to. */
  readonly server: McpHttpServer;
  /** How many `tools/call` requests arrived. */
  calls: number;
}

/** The current server behind a gate that may answer a request itself. */
function gated(
  intercept: (
    request: Request,
    message: {
      readonly isCall: boolean;
      readonly gate: Gate;
    },
  ) => Response | undefined,
): Gate {
  const state = currentState();
  const handler = createMcpHandler(() => currentServer(state));
  const server = {
    type: 'http' as const,
    url: '',
  };
  const gate: Gate = {
    server,
    calls: 0,
  };
  const http = Bun.serve({
    port: 0,
    fetch: async (request): Promise<Response> => {
      const isCall = (await request.clone().text()).includes('"method":"tools/call"');
      if (isCall) {
        gate.calls += 1;
      }
      return (
        intercept(request, {
          isCall,
          gate,
        }) ?? handler.fetch(request)
      );
    },
  });
  server.url = `http://127.0.0.1:${http.port}/mcp`;
  onCleanup(async () => {
    await handler.close();
    await http.stop(true);
  });
  return gate;
}

/** Signed in already, and able to refresh at `tokenEndpoint` of its own server. */
function signedIn(tokens: OAuthTokens): OAuthClientProvider & {
  current: OAuthTokens;
} {
  return {
    current: tokens,
    redirectUrl: 'http://localhost/callback',
    clientMetadata: {
      redirect_uris: [
        'http://localhost/callback',
      ],
    },
    clientInformation: () => ({
      client_id: 'client',
    }),
    tokens() {
      return this.current;
    },
    saveTokens(next) {
      this.current = next;
    },
    redirectToAuthorization: () => {},
    saveCodeVerifier: () => {},
    codeVerifier: () => 'verifier',
  };
}

/** An authorization server on the MCP server's own origin that refreshes `old` to `new`. */
function authorization(request: Request): Response | undefined {
  const { origin, pathname } = new URL(request.url);
  const routes: Record<string, () => Response> = {
    '/.well-known/oauth-protected-resource/mcp': () =>
      Response.json({
        resource: `${origin}/mcp`,
        authorization_servers: [
          origin,
        ],
      }),
    '/.well-known/oauth-authorization-server': () =>
      Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        response_types_supported: [
          'code',
        ],
        code_challenge_methods_supported: [
          'S256',
        ],
      }),
    '/token': () =>
      Response.json({
        access_token: 'new-token',
        token_type: 'Bearer',
        refresh_token: 'refresh-2',
      }),
  };
  return routes[pathname]?.();
}

function unauthorized(request: Request): Response {
  return new Response(null, {
    status: 401,
    headers: {
      'www-authenticate': `Bearer resource_metadata="${new URL(request.url).origin}/.well-known/oauth-protected-resource/mcp"`,
    },
  });
}

describe('a tool call is sent once', () => {
  it('after a 401 that renewed the sign-in', async () => {
    let revoked = false;
    const gate = gated((request, { isCall }) => {
      const known = authorization(request);
      if (known !== undefined) {
        return known;
      }
      revoked ||= isCall;
      return revoked && request.headers.get('authorization') === 'Bearer old-token'
        ? unauthorized(request)
        : undefined;
    });
    const connection = await connectTo({
      ...gate.server,
      auth: {
        kind: 'oauth',
        provider: signedIn({
          access_token: 'old-token',
          token_type: 'Bearer',
          refresh_token: 'refresh-1',
        }),
      },
    });
    const refused = await connection.call(
      'echo',
      {
        text: 'hi',
      },
      options,
    );
    assert(refused.status === 'error');
    expect(refused.error).toMatchObject({
      code: 'permission_denied',
      details: {
        delivery: 'refused',
      },
    });
    expect(gate.calls).toBe(1);
    // The sign-in is new, so a call the caller makes goes through.
    expect(
      await connection.call(
        'echo',
        {
          text: 'hi',
        },
        options,
      ),
    ).toMatchObject(said('hi'));
    expect(gate.calls).toBe(2);
  });

  it('and renews a sign-in that has ended, once, before the calls that need it', async () => {
    const seen: string[] = [];
    let renewals = 0;
    const provider = signedIn({
      access_token: 'old-token',
      token_type: 'Bearer',
      refresh_token: 'refresh-1',
      expires_in: 1,
    });
    const endsAt = Date.now() + 1.2e3;
    const gate = gated((request, { isCall }) => {
      const known = authorization(request);
      if (known !== undefined) {
        renewals += request.url.endsWith('/token') ? 1 : 0;
        return known;
      }
      const token = request.headers.get('authorization') ?? '';
      if (isCall) {
        seen.push(token);
      }
      return Date.now() >= endsAt && token === 'Bearer old-token'
        ? unauthorized(request)
        : undefined;
    });
    const connection = await connectTo({
      ...gate.server,
      auth: {
        kind: 'oauth',
        provider,
      },
    });
    const say = () =>
      connection.call(
        'echo',
        {
          text: 'hi',
        },
        options,
      );
    expect(await say()).toMatchObject(said('hi'));
    await Bun.sleep(1.3e3);
    for (const result of await Promise.all([
      say(),
      say(),
    ])) {
      expect(result).toMatchObject(said('hi'));
    }
    expect(seen).toEqual([
      'Bearer old-token',
      'Bearer new-token',
      'Bearer new-token',
    ]);
    expect(renewals).toBe(1);
  });

  it('and not at all when the sign-in has ended for good', async () => {
    const provider = signedIn({
      access_token: 'old-token',
      token_type: 'Bearer',
      expires_in: 1,
    });
    let redirects = 0;
    provider.redirectToAuthorization = () => {
      redirects += 1;
    };
    let ended = false;
    const gate = gated(
      (request) => authorization(request) ?? (ended ? unauthorized(request) : undefined),
    );
    const connection = await connectTo({
      ...gate.server,
      auth: {
        kind: 'oauth',
        provider,
      },
    });
    ended = true;
    await Bun.sleep(1.1e3);
    expect(await connection.call('echo', {}, options)).toMatchObject({
      status: 'error',
      error: {
        code: 'permission_denied',
      },
    });
    expect(redirects).toBe(1);
    expect(gate.calls).toBe(0);
  });

  it('after a redirect', async () => {
    const gate = gated((request, { isCall }) =>
      isCall && !request.url.includes('moved')
        ? new Response(null, {
            status: 307,
            headers: {
              location: '/moved',
            },
          })
        : undefined,
    );
    const connection = await connectTo(gate.server);
    const result = await connection.call(
      'echo',
      {
        text: 'hi',
      },
      options,
    );
    assert(result.status === 'error');
    expect(result.error.details).toMatchObject({
      delivery: 'refused',
    });
    expect(gate.calls).toBe(1);
  });

  it('straight to where the server moved, when it moved everything', async () => {
    const gate = gated((request) =>
      request.url.includes('moved')
        ? undefined
        : new Response(null, {
            status: 307,
            headers: {
              location: '/moved',
            },
          }),
    );
    const connection = await connectTo(gate.server);
    expect(
      await connection.call(
        'echo',
        {
          text: 'hi',
        },
        options,
      ),
    ).toMatchObject(said('hi'));
    expect(gate.calls).toBe(1);
  });

  it('after a server error, a refusal and a timeout', async () => {
    let status = 500;
    const gate = gated((_request, { isCall }) =>
      isCall
        ? new Response('no', {
            status,
          })
        : undefined,
    );
    const connection = await connectTo(gate.server);
    for (const [code, delivery] of [
      [
        500,
        'unknown',
      ],
      [
        403,
        'refused',
      ],
      [
        429,
        'refused',
      ],
    ] as const) {
      status = code;
      gate.calls = 0;
      const result = await connection.call('echo', {}, options);
      assert(result.status === 'error');
      expect(result.error.details).toMatchObject({
        delivery,
      });
      expect(gate.calls).toBe(1);
    }
  });

  it('when the connection drops on a socket used before', async () => {
    // Not `Bun.serve`: a kept-alive socket that closes on a request is what HTTP clients resend on.
    const gate = gated(() => undefined);
    const upstream = Number(new URL(String(gate.server.url)).port);
    let calls = 0;
    const sockets = new Set<Socket>();
    const proxy = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      const { promise, resolve } = Promise.withResolvers<Bun.Socket>();
      void Bun.connect({
        hostname: '127.0.0.1',
        port: upstream,
        socket: {
          data: (_upstream, data) => void socket.write(data),
          open: resolve,
        },
      });
      socket.on('data', async (data) => {
        if (data.toString().includes('tools/call')) {
          calls += 1;
          socket.destroy();
          return;
        }
        (await promise).write(data);
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    onCleanup(() => {
      for (const socket of sockets) {
        socket.destroy();
      }
      proxy.close();
    });
    const address = proxy.address();
    assert(typeof address === 'object' && address !== null);
    const connection = await connectTo({
      type: 'http',
      url: `http://127.0.0.1:${address.port}/mcp`,
    });
    const result = await connection.call('echo', {}, options);
    assert(result.status === 'error');
    expect(result.error).toMatchObject({
      code: 'unavailable',
      details: {
        delivery: 'unknown',
      },
    });
    await Bun.sleep(200);
    expect(calls).toBe(1);
  });

  it('and says so when it never left', async () => {
    const gate = gated(() => undefined);
    const connection = await connectTo({
      ...gate.server,
      fetch: async (url, init) => {
        if (String(init?.body).includes('tools/call')) {
          return fetch('http://127.0.0.1:1/', init);
        }
        return fetch(url, init);
      },
    });
    const result = await connection.call('echo', {}, options);
    assert(result.status === 'error');
    expect(result.error.details).toMatchObject({
      delivery: 'not_sent',
    });
  });
});
