# @noetic-tools/mcp

The MCP bridge for [Noetic](https://noetic.tools): `mcp()` turns any
[Model Context Protocol](https://modelcontextprotocol.io) server into a
connection (`specs/35-connections.md`).

```ts
import { mcp } from '@noetic-tools/mcp';

const linear = mcp({
  name: 'linear',
  type: 'http',
  url: LINEAR_MCP,
  headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
});

callModel({ id: 'triage', model, tools: [linear] });                // one step
new AgentHarness({ name: 'agent', params: {}, agentGraph, connections: [linear] }); // the harness
callModel({ id: 'read', model, tools: [connectionTools('linear', { ops: ['get_*'] }), search] });
```

`mcp()` takes ACP's `McpServer` shape, so an ACP server config is an
argument as it stands:

- `{ name, type: 'http' | 'sse', url, headers?: [{ name, value }] }` — a
  remote server (`'sse'` is the deprecated 2024-11-05 transport);
- `{ name, command, args?, env?: [{ name, value }] }` — a stdio server
  (`type: 'stdio'` is accepted too);
- `{ transport }` — a caller-built MCP transport, such as an in-memory server's
  (below).

It speaks MCP 2026-07-28, 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05, and
finds out which one the server has.

The bridge options sit beside those fields: `auth`, `fetch` (remote),
`cwd` and `spawn` (stdio), `webhooks`, `profiles` / `extensions`
(definitions to check a declaring server against), `answer`,
`protocolVersions`, `logLevel`, `timeoutMs`, `requestTimeoutMs`,
`pollIntervalMs` and `clientInfo`. A header or
environment variable given twice is `CONNECTION_INVALID`.

```ts
mcp({ name: 'browser', command: 'npx', args: ['@playwright/mcp@latest'] });
mcp({ name: 'drive', type: 'http', url: DRIVE_MCP, auth: { kind: 'oauth', provider: driveOAuth } });
mcp({ name: 'deploys', type: 'http', url: DEPLOY_MCP, webhooks: { receiver: createWebhookReceiver({ port: 8787, publicUrl }) } });
```

`auth` signs in to a remote server: `{ kind: 'bearer', token }` sends
`Authorization: Bearer <token>`; `{ kind: 'oauth', provider }` hands an MCP
SDK `OAuthClientProvider` (re-exported here) to the transport, which handles
the 401, discovery and refresh. `auth` and an `Authorization` header together
are `CONNECTION_INVALID`. After the person comes back from signing in, call
`finishSignIn(server, new URL(callbackUrl).searchParams)`. Credentials and
headers never leave the server's origin; codes, refresh tokens and client
secrets go only to the authorization server they were made at. The bridge registers every token, client secret
and signed assertion — an `Authorization` header's token included — with the harness (`ConnectOptions.redact`) so it is scrubbed like
a secret.

To sign in with no person, use one of the providers exported here:

| Provider | For |
|---|---|
| `ClientCredentialsProvider`, `PrivateKeyJwtProvider`, `StaticPrivateKeyJwtProvider` | A service with its own secret, key or signed token |
| `WorkloadIdentityProvider` | A job whose platform gives it an identity token |
| `CrossAppAccessProvider` | A company's identity provider deciding who may use which server |

```ts
const provider = new WorkloadIdentityProvider({
  clientId: 'nightly-report',
  expectedIssuer: 'https://login.example.com',
  assertion: () => readFile('/var/run/secrets/tokens/mcp', 'utf8'),
});
mcp({ name: 'drive', type: 'http', url: DRIVE_MCP, auth: { kind: 'oauth', provider } });
```

Always give `expectedIssuer`, so that the credential goes to that authorization
server and no other. A provider with a `dpop()` method that returns a
`DpopSession` gets tokens bound to its key.

A JSON document names the same server as `{ "mcp": { "name": "linear",
"type": "http", "url": "…", "headers": [{ "name": "Authorization", "value":
{ "$secret": "linear.token" } }] } }`, granted by the host's `mcp` allowlist,
whose `provider` is `mcp` itself.

What the bridge does:

- **Operations** are tools; a declared alias maps an operation onto an
  existing tool with fixed arguments merged in. A tool's MCP `annotations`
  (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`,
  `title`) appear on the operation as `annotations`. Binary content is stored in
  the artifact store and passed as `{ $blob: … }`.
- **Profiles.** A server declares what it implements under
  `tools.noetic/profiles` in its `extensions` capability (spec 36). The
  bridge checks the declaration against what the server serves — and against
  the profile definitions it was given — and marks a server that contradicts
  it unavailable. A server with no declaration is a connection with no
  profile whose identity is the MCP session: its tools are its operations and
  the events it lists (`events/list`) are its events.
- **Reads** are resources named after the read (`ui.summary`);
  `noetic://identity` is the OVP subject; `noetic://coverage` and
  `noetic.detect` feed verification; `noetic.reset`, `noetic.provision` and
  `noetic.release` back `reset()` and pools.
- **Long operations** use the Tasks extension (SEP-2663): `tasks/get`,
  `tasks/update` (answers to `input_required`), `tasks/cancel`.
- **Events** use the Events extension (SEP-3415), by webhook (Standard
  Webhooks signatures, five-minute window), push or poll, in that order of
  preference; events are deduplicated by id.
- **Errors** are `structuredContent: { code, message, details? }` with the
  codes of spec 36 § Errors; `tools.noetic/confirmed` is sent only when the
  harness approved a `guarded` call.

## Answering a server's questions

A server may ask for a form, a link to be opened, a model's reply, or folders.
It is told only of the kinds you give a hook for (`form`, `url`, `sampling`,
`samplingWithTools`, `roots`):

```ts
const drive = mcp({
  name: 'drive',
  type: 'http',
  url: DRIVE_MCP,
  answer: {
    form: async ({ params, route, from, signal }) => showForm(params, { route, from, signal }),
  },
});
```

`route` says how the answer goes back. `'new-request'`: the tool is called again
with the answer (2026-07-28). `'open-request'`: the answer goes to the call that
is still open (older versions). `'task-update'`: it goes to a waiting task.
`from` is the call that asked, and is absent when an older server did not say.

To record every send of a tool call before it goes out, pass `beforeSend` to
`McpConnection.call()`. To take the questions as a result and answer in a later
call, pass `returnInputRequired: true`, then `resume`.

A `tools/call` is sent once. A failed one says in `error.details.delivery`
whether it may have run: `'not_sent'`, `'refused'`, `'answered'` or `'unknown'`.

## Resources and prompts

`McpConnection` also has `listResources`, `listResourceTemplates`,
`readResource`, `subscribeResource`, `listPrompts`, `getPrompt`, `complete`,
`onNotification`, `announceRootsChanged`, `pauseTimeouts` and `server` (the version in use, the server's
name, instructions and capabilities).

## A server in your own process

```ts
import { inMemoryServer, McpServer } from '@noetic-tools/mcp/server';

const notes = inMemoryServer(() => {
  const server = new McpServer({ name: 'notes', version: '1.0.0' });
  server.registerTool('add', { inputSchema: z.object({ text: z.string() }) }, addNote);
  return server;
});
const connection = mcp({ name: 'notes', transport: notes.transport });
```

The factory builds a server for each session. `McpServer`, `TasksExtension`,
`InMemoryTaskStore` and `inputRequired` come from the MCP SDK and are exported
here too.

## Conformance

```ts
import { checkConformance } from '@noetic-tools/mcp/conformance';

const report = await checkConformance({
  server: { command: 'node', args: ['./my-browser-server.js'] },
  profile: browser,
  driver,
});
```

The driver causes what the server cannot (an ambiguous locator, a replaced
subject, an independent confirmation of an effect). A scenario the driver
cannot set up scores `absent`, which is not a pass.
