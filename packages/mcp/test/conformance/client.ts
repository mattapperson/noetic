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
import { createMemoryArtifactStore, finishSignIn, mcp } from '../../src/index';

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

const provider = new Provider(preRegistered());

const server: McpHttpServer = {
  type: 'http',
  url,
  ...(scenario.startsWith('auth/')
    ? {
        auth: {
          kind: 'oauth',
          provider,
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
