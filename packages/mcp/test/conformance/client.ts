/**
 * The client the official MCP conformance suite runs: `mcp()` and nothing
 * else. `argv`: the server's URL. The suite names the scenario in
 * `MCP_CONFORMANCE_SCENARIO` and the version in
 * `MCP_CONFORMANCE_PROTOCOL_VERSION`.
 */

import assert from 'node:assert';
import type {
  McpAnswer,
  McpConnection,
  McpHttpServer,
  OAuthClientInformationMixed,
  OAuthClientProvider,
  OAuthTokens,
} from '../../src/index';
import {
  ClientCredentialsProvider,
  CrossAppAccessProvider,
  createMemoryArtifactStore,
  DpopSession,
  finishSignIn,
  mcp,
  PrivateKeyJwtProvider,
  requestJwtAuthorizationGrant,
  WorkloadIdentityProvider,
} from '../../src/index';

const [url] = process.argv.slice(2);
assert(url !== undefined);

const scenario = process.env.MCP_CONFORMANCE_SCENARIO ?? '';
const context: Record<string, unknown> = JSON.parse(process.env.MCP_CONFORMANCE_CONTEXT ?? '{}');
const { signal } = new AbortController();

//#region Signing in

/** Signs in with nobody there: the suite's authorization server redirects at once. */
class Provider implements OAuthClientProvider {
  readonly redirectUrl = 'http://localhost:3000/callback';
  readonly clientMetadataUrl = 'https://conformance-test.local/client-metadata.json';
  readonly clientMetadata = {
    client_name: 'noetic-mcp',
    redirect_uris: [
      this.redirectUrl,
    ],
  };
  callback: URLSearchParams | undefined;
  private client: OAuthClientInformationMixed | undefined;
  private current: OAuthTokens | undefined;
  private verifier = '';

  constructor(client?: OAuthClientInformationMixed) {
    this.client = client;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.client;
  }

  saveClientInformation(client: OAuthClientInformationMixed): void {
    this.client = client;
  }

  tokens(): OAuthTokens | undefined {
    return this.current;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.current = tokens;
  }

  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    return this.verifier;
  }

  async redirectToAuthorization(to: URL): Promise<void> {
    const response = await fetch(to, {
      redirect: 'manual',
    });
    const location = response.headers.get('location');
    assert(location !== null, `no redirect from ${to}`);
    this.callback = new URL(location).searchParams;
  }
}

function preRegistered(): OAuthClientInformationMixed | undefined {
  return typeof context.client_id === 'string'
    ? {
        client_id: context.client_id,
        ...(typeof context.client_secret === 'string'
          ? {
              client_secret: context.client_secret,
            }
          : {}),
        ...(typeof context.issuer === 'string'
          ? {
              issuer: context.issuer,
            }
          : {}),
      }
    : undefined;
}

/** Signs in as a person does, with a token bound to a key. */
class KeyBoundProvider extends Provider {
  private readonly session = DpopSession.create();

  dpop(): Promise<DpopSession> {
    return this.session;
  }
}

function given(name: string): string {
  const value = context[name];
  assert(typeof value === 'string', `the suite gave no ${name}`);
  return value;
}

/** The authorization server a signed token is for. */
function audienceOf(token: string): string {
  const [, claims = ''] = token.split('.');
  return JSON.parse(Buffer.from(claims, 'base64url').toString()).aud;
}

/** The providers that sign in with no person, by scenario. */
const MACHINES: Readonly<Record<string, () => OAuthClientProvider>> = {
  'auth/client-credentials-jwt': () =>
    new PrivateKeyJwtProvider({
      clientId: given('client_id'),
      privateKey: given('private_key_pem'),
      algorithm: given('signing_algorithm'),
    }),
  'auth/client-credentials-basic': () =>
    new ClientCredentialsProvider({
      clientId: given('client_id'),
      clientSecret: given('client_secret'),
    }),
  'auth/enterprise-managed-authorization': () =>
    new CrossAppAccessProvider({
      clientId: given('client_id'),
      clientSecret: given('client_secret'),
      assertion: async ({ authorizationServerUrl, resourceUrl, scope, fetchFn }) => {
        const { jwtAuthGrant } = await requestJwtAuthorizationGrant({
          tokenEndpoint: given('idp_token_endpoint'),
          audience: authorizationServerUrl,
          resource: resourceUrl,
          idToken: given('idp_id_token'),
          clientId: given('idp_client_id'),
          scope,
          fetchFn,
        });
        return jwtAuthGrant;
      },
    }),
  'auth/wif-jwt-bearer': () =>
    new WorkloadIdentityProvider({
      clientId: given('client_id'),
      expectedIssuer: audienceOf(given('valid_jwt')),
      assertion: () => given('valid_jwt'),
    }),
};

const provider = scenario.startsWith('auth/dpop')
  ? new KeyBoundProvider()
  : new Provider(preRegistered());

const server: McpHttpServer = {
  type: 'http',
  url,
  ...(scenario.startsWith('auth/')
    ? {
        auth: {
          kind: 'oauth',
          provider: MACHINES[scenario]?.() ?? provider,
        },
      }
    : {}),
};

/** Finishes the sign-in the provider was sent to, if it was. */
async function signedIn(): Promise<boolean> {
  const { callback } = provider;
  provider.callback = undefined;
  if (callback === undefined) {
    return false;
  }
  await finishSignIn(server, callback);
  return true;
}

//#endregion

//#region Scenarios

const answer: McpAnswer = {
  form: async ({ params }) => ({
    action: 'accept',
    content: Object.fromEntries(
      Object.entries(params.requestedSchema.properties).flatMap(([name, property]) =>
        'default' in property && property.default !== undefined
          ? [
              [
                name,
                property.default,
              ],
            ]
          : property.type === 'boolean'
            ? [
                [
                  name,
                  true,
                ],
              ]
            : [],
      ),
    ),
  }),
};

async function connect(): Promise<McpConnection> {
  const provided = mcp({
    ...server,
    answer,
  });
  for (let sends = 0; ; sends++) {
    try {
      const [connection] = await provided.connect({
        name: 'conformance',
        signal,
        artifacts: createMemoryArtifactStore(),
      });
      assert(connection !== undefined);
      return connection;
    } catch (error) {
      if (sends >= 2 || !(await signedIn())) {
        throw error;
      }
    }
  }
}

/** Calls a tool, and again after a sign-in the server asked for: the bridge never does that itself. */
async function call(
  connection: McpConnection,
  tool: string,
  args: Readonly<Record<string, unknown>> = {},
): Promise<void> {
  for (let sends = 0; ; sends++) {
    const result = await connection.callTool(tool, args, {
      signal,
      idempotencyKey: crypto.randomUUID(),
    });
    if (result.status !== 'error') {
      return;
    }
    const refused = result.error.code === 'permission_denied';
    if (!refused || sends >= 2) {
      console.error(result.error);
      return;
    }
    await signedIn();
  }
}

const ARGUMENTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  tools_call: {
    a: 2,
    b: 3,
  },
};

/** The tool calls the suite says to make, where it does. */
function plannedCalls(connection: McpConnection): Array<
  readonly [
    string,
    Readonly<Record<string, unknown>>,
  ]
> {
  if (Array.isArray(context.toolCalls)) {
    return context.toolCalls.map(({ name, arguments: args }) => [
      name,
      args ?? {},
    ]);
  }
  const { operations } = connection.manifest;
  if (scenario === 'json-schema-2020-12-preservation') {
    return [
      [
        'json_schema_echo',
        {
          schema: operations.json_schema_2020_12_tool?.inputSchema,
        },
      ],
    ];
  }
  if (scenario === 'json-schema-ref-no-deref') {
    return [];
  }
  return Object.keys(operations).map((name) => [
    name,
    ARGUMENTS[scenario] ?? {},
  ]);
}

const connection = await connect();
for (const [tool, args] of plannedCalls(connection)) {
  await call(connection, tool, args);
}
if (scenario === 'http-standard-headers') {
  const [resource] = await connection.listResources({
    signal,
  });
  if (resource !== undefined) {
    await connection.readResource(resource.uri, {
      signal,
    });
  }
  const [prompt] = await connection.listPrompts({
    signal,
  });
  if (prompt !== undefined) {
    await connection.getPrompt(
      prompt.name,
      {},
      {
        signal,
      },
    );
  }
}
await connection.release();
process.exit(0);

//#endregion
