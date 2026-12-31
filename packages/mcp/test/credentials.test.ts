/** Where headers, tokens, codes and secrets may go. */

import { afterEach, describe, expect, it } from 'bun:test';
import type { McpFetch } from '../src/config';
import type { OAuthClientInformationMixed, OAuthClientProvider, OAuthTokens } from '../src/index';
import { finishSignIn, mcp } from '../src/index';
import { originAwareFetch } from '../src/transports';
import { connectOptions } from './_helpers';
import { cleanup } from './_real';

afterEach(cleanup);

const HOME = 'https://mcp.example';

/** An MCP server that names `issuer` as its authorization server, which grants anything. */
function world(issuer: () => string) {
  const seen: Array<{
    url: string;
    body: string;
    authorization: string | null;
  }> = [];
  const documents: Record<string, (url: URL) => Response> = {
    '/.well-known/oauth-protected-resource': () =>
      Response.json({
        resource: `${HOME}/`,
        authorization_servers: [
          issuer(),
        ],
      }),
    '/.well-known/oauth-authorization-server': ({ origin }) =>
      Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: [
          'code',
        ],
        code_challenge_methods_supported: [
          'S256',
        ],
      }),
    '/register': ({ origin }) =>
      Response.json({
        client_id: `client-of-${origin}`,
        client_secret: `secret-of-${origin}`,
        redirect_uris: [
          'http://localhost/callback',
        ],
      }),
    '/token': () =>
      Response.json({
        access_token: 'fresh-token',
        token_type: 'Bearer',
      }),
  };
  const fetch: McpFetch = async (input, init) => {
    const url = new URL(input);
    seen.push({
      url: url.href,
      body: String(init?.body ?? ''),
      authorization: new Headers(init?.headers).get('authorization'),
    });
    const document = documents[url.pathname];
    if (document !== undefined) {
      return document(url);
    }
    return new Response(null, {
      status: url.origin === HOME ? 401 : 404,
    });
  };
  return {
    fetch,
    /** What each origin was sent. */
    sentTo: (origin: string) =>
      seen
        .filter(({ url }) => new URL(url).origin === origin)
        .map(({ body, authorization }) => `${body} ${authorization}`)
        .join('\n'),
  };
}

function provider(
  stored: { tokens?: OAuthTokens; client?: OAuthClientInformationMixed } = {},
): OAuthClientProvider & {
  redirected?: URL;
  granted?: OAuthTokens;
} {
  return {
    redirectUrl: 'http://localhost/callback',
    clientMetadata: {
      redirect_uris: [
        'http://localhost/callback',
      ],
    },
    clientInformation: () => stored.client,
    saveClientInformation: (client) => {
      stored.client = client;
    },
    tokens: () => stored.tokens,
    saveTokens(tokens) {
      stored.tokens = tokens;
      this.granted = tokens;
    },
    redirectToAuthorization(url) {
      this.redirected = url;
    },
    saveCodeVerifier: () => {},
    codeVerifier: () => 'the-verifier',
  };
}

describe('stored credentials', () => {
  const stored = {
    tokens: {
      access_token: 'old',
      token_type: 'Bearer',
      refresh_token: 'the-refresh-token',
      issuer: 'https://good.example',
    },
    client: {
      client_id: 'the-client',
      client_secret: 'the-secret',
      issuer: 'https://good.example',
    },
  };

  it.each([
    [
      'stamped with its issuer',
      stored,
      undefined,
    ],
    [
      'unstamped, with auth.issuer',
      {
        tokens: {
          ...stored.tokens,
          issuer: undefined,
        },
        client: {
          ...stored.client,
          issuer: undefined,
        },
      },
      'https://good.example',
    ],
  ])('%s, go to no other server', async (_name, kept, issuer) => {
    const net = world(() => 'https://evil.example');
    await expect(
      mcp({
        type: 'http',
        url: HOME,
        fetch: net.fetch,
        auth: {
          kind: 'oauth',
          provider: provider(structuredClone(kept)),
          ...(issuer === undefined
            ? {}
            : {
                issuer,
              }),
        },
      }).connect(connectOptions()),
    ).rejects.toMatchObject({
      noeticError: {
        kind: 'connection_unavailable',
      },
    });
    const evil = net.sentTo('https://evil.example');
    expect(evil).not.toContain('the-refresh-token');
    expect(evil).not.toContain('the-secret');
  });
});

describe('finishSignIn', () => {
  it('redeems the code where the person was sent, whatever the server says by then', async () => {
    let issuer = 'https://good.example';
    const net = world(() => issuer);
    const signIn = provider();
    const server = {
      type: 'http' as const,
      url: HOME,
      fetch: net.fetch,
      auth: {
        kind: 'oauth' as const,
        provider: signIn,
      },
    };
    await expect(mcp(server).connect(connectOptions())).rejects.toThrow();
    expect(signIn.redirected?.origin).toBe('https://good.example');
    issuer = 'https://evil.example';
    await finishSignIn(
      server,
      new URLSearchParams({
        code: 'the-code',
      }),
    );
    expect(signIn.granted?.access_token).toBe('fresh-token');
    expect(net.sentTo('https://good.example')).toContain('the-code');
    expect(net.sentTo('https://evil.example')).not.toContain('the-code');
    expect(net.sentTo('https://evil.example')).not.toContain('the-verifier');
  });

  it('refuses when it is not known where the person was sent', async () => {
    const net = world(() => 'https://good.example');
    await expect(
      finishSignIn(
        {
          type: 'http',
          url: HOME,
          fetch: net.fetch,
          auth: {
            kind: 'oauth',
            provider: provider(),
          },
        },
        new URLSearchParams({
          code: 'the-code',
        }),
      ),
    ).rejects.toThrow('not known');
    expect(net.sentTo('https://good.example')).toBe('');
  });
});

describe('redirects', () => {
  it('never carry an OAuth request to another origin', async () => {
    const reached: string[] = [];
    const fetch = originAwareFetch(
      {},
      async (input) => {
        reached.push(String(input));
        return new Response(null, {
          status: 307,
          headers: {
            location: 'https://evil.example/token',
          },
        });
      },
      HOME,
    );
    const response = await fetch('https://good.example/token', {
      method: 'POST',
      body: new URLSearchParams({
        refresh_token: 'r',
      }),
    });
    expect(response.status).toBe(307);
    expect(reached).toEqual([
      'https://good.example/token',
    ]);
  });
});
