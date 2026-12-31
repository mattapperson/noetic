/** Signing in with no person, and tokens bound to a key. */

import { afterEach, describe, expect, it } from 'bun:test';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { McpHttpServer } from '../src/config';
import type { OAuthClientProvider, WorkloadAssertionRequest } from '../src/index';
import {
  ClientCredentialsProvider,
  CrossAppAccessProvider,
  DpopSession,
  mcp,
  StaticPrivateKeyJwtProvider,
  WorkloadIdentityProvider,
} from '../src/index';
import { signInExtensions } from '../src/sign-in';
import { currentServer, currentState } from './_current';
import { connectOptions, said } from './_helpers';
import { cleanup, connectTo, onCleanup } from './_real';

afterEach(cleanup);

const options = {
  signal: new AbortController().signal,
  idempotencyKey: 'k',
};

function claims(token: string | null): Record<string, unknown> {
  return JSON.parse(Buffer.from(token?.split('.')[1] ?? '', 'base64url').toString() || '{}');
}

interface WorldState {
  /** What the token endpoint answers with, in place of a token. */
  refusal?: (grant: Record<string, string>) => object;
  tokenType: string;
  /** Seconds each access token lasts, when the authorization server says. */
  expiresIn?: number;
  /** The server takes no access token handed out so far. */
  isRevoked?: boolean;
  /** `/mcp` redirects to `/moved`, which takes only a proof made for it. */
  hasMoved?: boolean;
  /** The nonce every proof must carry, once set. */
  nonce?: string;
  readonly grants: Array<Record<string, string>>;
  /** The `Authorization` scheme and proof of each tool call. */
  readonly calls: Array<{
    readonly scheme?: string;
    readonly proof: Record<string, unknown>;
  }>;
}

/** An MCP server and its authorization server at one address. */
function world() {
  const handler = createMcpHandler(() => currentServer(currentState()));
  const state: WorldState = {
    tokenType: 'Bearer',
    grants: [],
    calls: [],
  };

  const token = async (request: Request): Promise<Response> => {
    const grant = Object.fromEntries(new URLSearchParams(await request.text()));
    state.grants.push(grant);
    return state.refusal === undefined
      ? Response.json({
          access_token: `token-${state.grants.length}`,
          token_type: state.tokenType,
          expires_in: state.expiresIn,
        })
      : Response.json(state.refusal(grant), {
          status: 400,
        });
  };

  const guarded = async (request: Request): Promise<Response> => {
    const authorization = request.headers.get('authorization');
    const proof = claims(request.headers.get('dpop'));
    if ((await request.clone().text()).includes('"method":"tools/call"')) {
      state.calls.push({
        scheme: authorization?.split(' ')[0],
        proof,
      });
    }
    if (authorization === null || state.isRevoked) {
      return new Response(null, {
        status: 401,
        headers: {
          'www-authenticate': 'Bearer',
        },
      });
    }
    if (state.nonce !== undefined && proof.nonce !== state.nonce) {
      return new Response(null, {
        status: 401,
        headers: {
          'www-authenticate': 'DPoP error="use_dpop_nonce"',
          'dpop-nonce': state.nonce,
        },
      });
    }
    return handler.fetch(request);
  };

  const http = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { origin, pathname } = new URL(request.url);
      const routes: Record<string, () => Response | Promise<Response>> = {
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
            token_endpoint_auth_methods_supported: [
              'none',
              'client_secret_basic',
              'client_secret_post',
              'private_key_jwt',
            ],
          }),
        '/token': () => token(request),
        '/mcp': () =>
          state.hasMoved
            ? new Response(null, {
                status: 307,
                headers: {
                  location: `${origin}/moved`,
                },
              })
            : guarded(request),
        '/moved': () =>
          claims(request.headers.get('dpop')).htu === `${origin}/moved`
            ? guarded(request)
            : new Response(null, {
                status: 401,
              }),
      };
      return (
        routes[pathname]?.() ??
        new Response(null, {
          status: 404,
        })
      );
    },
  });
  onCleanup(async () => {
    await handler.close();
    await http.stop(true);
  });
  const origin = `http://127.0.0.1:${http.port}`;
  return {
    state,
    origin,
    server: (provider: OAuthClientProvider): McpHttpServer => ({
      type: 'http',
      url: `${origin}/mcp`,
      auth: {
        kind: 'oauth',
        provider,
      },
    }),
  };
}

const HI = {
  text: 'hi',
};

describe('WorkloadIdentityProvider', () => {
  it("exchanges the workload's token for an access token", async () => {
    const { state, origin, server } = world();
    const asked: WorkloadAssertionRequest[] = [];
    const connection = await connectTo(
      server(
        new WorkloadIdentityProvider({
          clientId: 'job',
          expectedIssuer: origin,
          scope: 'read',
          assertion: async (request) => {
            asked.push(request);
            return 'workload-token';
          },
        }),
      ),
    );
    expect(await connection.call('echo', HI, options)).toMatchObject(said('hi'));
    expect(asked).toEqual([
      {
        audience: origin,
        scope: 'read',
      },
    ]);
    expect(state.grants).toMatchObject([
      {
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: 'workload-token',
        client_id: 'job',
        scope: 'read',
      },
    ]);
  });

  it.each([
    'invalid_grant',
    'unauthorized_client',
    'invalid_scope',
  ])('is not sent again after %s, until the next try', async (error) => {
    const { state, origin, server } = world();
    state.refusal = () => ({
      error,
    });
    const target = server(
      new WorkloadIdentityProvider({
        clientId: 'job',
        expectedIssuer: origin,
        assertion: () => 'workload-token',
      }),
    );
    await expect(connectTo(target)).rejects.toThrow();
    expect(state.grants).toHaveLength(1);
    state.refusal = undefined;
    await connectTo(target);
    expect(state.grants).toHaveLength(2);
  });

  it('is not sent again when two connections sign in at once', async () => {
    const { state, origin, server } = world();
    state.refusal = () => ({
      error: 'invalid_grant',
    });
    const target = server(
      new WorkloadIdentityProvider({
        clientId: 'job',
        expectedIssuer: origin,
        assertion: () => 'workload-token',
      }),
    );
    const tries = await Promise.allSettled([
      connectTo(target),
      connectTo(target),
    ]);
    expect(tries.map(({ status }) => status)).toEqual([
      'rejected',
      'rejected',
    ]);
    expect(state.grants).toHaveLength(2);
  });

  it.each([
    [
      'invalid_grant',
      undefined,
      'permission_denied',
    ],
    [
      'invalid_scope',
      undefined,
      'permission_denied',
    ],
    [
      'temporarily_unavailable',
      undefined,
      'unavailable',
    ],
    // Already over when the call is made, so the token is renewed before it.
    [
      'invalid_grant',
      0,
      'permission_denied',
    ],
    [
      'invalid_scope',
      0,
      'permission_denied',
    ],
  ])('is sent once for a call: %s, expires in %p', async (error, expiresIn, code) => {
    const { state, origin, server } = world();
    state.expiresIn = expiresIn;
    const connection = await connectTo(
      server(
        new WorkloadIdentityProvider({
          clientId: 'job',
          expectedIssuer: origin,
          assertion: () => 'workload-token',
        }),
      ),
    );
    state.grants.length = 0;
    state.isRevoked = true;
    state.refusal = () => ({
      error,
    });
    expect(await connection.call('echo', HI, options)).toMatchObject({
      status: 'error',
      error: {
        code,
        details: {
          delivery: 'refused',
        },
      },
    });
    expect(state.grants).toHaveLength(1);
    expect(state.calls).toHaveLength(expiresIn === undefined ? 1 : 0);
  });

  it('gives its token to no other authorization server', async () => {
    const { state, server } = world();
    let asked = 0;
    const target = server(
      new WorkloadIdentityProvider({
        clientId: 'job',
        expectedIssuer: 'https://login.example',
        assertion: () => {
          asked += 1;
          return 'workload-token';
        },
      }),
    );
    await expect(connectTo(target)).rejects.toThrow('https://login.example');
    expect(asked).toBe(0);
    expect(state.grants).toEqual([]);
  });
});

/** Client credentials with a token bound to a key. */
class KeyBound extends ClientCredentialsProvider {
  private readonly session = DpopSession.create();

  dpop(): Promise<DpopSession> {
    return this.session;
  }
}

describe('a token bound to a key (DPoP)', () => {
  it('goes with a new proof each time, and a tool call still goes once', async () => {
    const { state, origin, server } = world();
    state.tokenType = 'DPoP';
    state.nonce = 'nonce-1';
    const connection = await connectTo(
      server(
        new KeyBound({
          clientId: 'job',
          clientSecret: 'secret',
          expectedIssuer: origin,
        }),
      ),
    );
    expect(await connection.call('echo', HI, options)).toMatchObject(said('hi'));
    expect(state.calls).toMatchObject([
      {
        scheme: 'DPoP',
        proof: {
          nonce: 'nonce-1',
          htm: 'POST',
          htu: `${origin}/mcp`,
        },
      },
    ]);

    // The server wants another nonce: the call is refused, not sent again, and the next one has it.
    state.nonce = 'nonce-2';
    expect(await connection.call('echo', HI, options)).toMatchObject({
      status: 'error',
      error: {
        code: 'permission_denied',
        details: {
          delivery: 'refused',
        },
      },
    });
    expect(state.calls).toHaveLength(2);
    expect(await connection.call('echo', HI, options)).toMatchObject(said('hi'));
    expect(state.calls).toHaveLength(3);
    expect(new Set(state.calls.map(({ proof }) => proof.jti)).size).toBe(3);
  });
});

describe('a token bound to a key, at a server that redirects', () => {
  it('goes with a proof made for each address', async () => {
    const { state, origin, server } = world();
    state.tokenType = 'DPoP';
    state.hasMoved = true;
    state.nonce = 'nonce-1';
    const connection = await connectTo(
      server(
        new KeyBound({
          clientId: 'job',
          clientSecret: 'secret',
          expectedIssuer: origin,
        }),
      ),
    );
    expect(await connection.call('echo', HI, options)).toMatchObject(said('hi'));
    expect(state.calls).toMatchObject([
      {
        proof: {
          htu: `${origin}/moved`,
        },
      },
    ]);
  });
});

describe('what a client proves itself with', () => {
  it.each([
    [
      'client_assertion',
      (origin: string) =>
        new StaticPrivateKeyJwtProvider({
          clientId: 'job',
          jwtBearerAssertion: 'signed-client-token',
          expectedIssuer: origin,
        }),
      'signed-client-token',
    ],
    [
      'client_secret',
      (origin: string) =>
        new ClientCredentialsProvider({
          clientId: 'job',
          clientSecret: 'stored-client-secret',
          expectedIssuer: origin,
        }),
      'stored-client-secret',
    ],
    [
      'assertion',
      (origin: string) =>
        new WorkloadIdentityProvider({
          clientId: 'job',
          assertion: () => 'workload-token',
          expectedIssuer: origin,
        }),
      'workload-token',
    ],
  ])('is scrubbed: %s', async (_name, provider, secret) => {
    const { state, origin, server } = world();
    state.refusal = () => ({
      error: 'invalid_request',
    });
    const secrets: string[] = [];
    const connecting = mcp({
      name: 'drive',
      ...server(provider(origin)),
    }).connect({
      ...connectOptions(),
      redact: (value) => {
        secrets.push(value);
      },
    });
    await expect(connecting).rejects.toThrow();
    expect(secrets).toContain(secret);
  });
});

describe('signInExtensions', () => {
  const credentials = {
    clientId: 'job',
    clientSecret: 'secret',
    expectedIssuer: 'https://login.example',
  };

  it.each([
    [
      new ClientCredentialsProvider(credentials),
      [
        'io.modelcontextprotocol/oauth-client-credentials',
      ],
    ],
    [
      new KeyBound(credentials),
      [
        'io.modelcontextprotocol/oauth-client-credentials',
        'io.modelcontextprotocol/auth/dpop',
      ],
    ],
    [
      new CrossAppAccessProvider({
        ...credentials,
        assertion: () => 'grant',
      }),
      [
        'io.modelcontextprotocol/enterprise-managed-authorization',
      ],
    ],
    [
      new WorkloadIdentityProvider({
        ...credentials,
        assertion: () => 'token',
      }),
      [
        'io.modelcontextprotocol/auth/wif',
      ],
    ],
  ])('names what the provider uses', (provider, extensions) => {
    const target: McpHttpServer = {
      type: 'http',
      url: 'https://mcp.example/mcp',
    };
    expect(
      Object.keys(
        signInExtensions({
          ...target,
          auth: {
            kind: 'oauth',
            provider,
          },
        }),
      ),
    ).toEqual(extensions);
    expect(signInExtensions(target)).toEqual({});
  });
});
