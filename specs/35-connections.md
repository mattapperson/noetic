# 35 — Connections

> **Depends On:** `01-step-type` (Step), `08-runtime` (AgentHarness, ArtifactStore), `09-error-model`, `10-observability`, `11-context-layer-system`, `23a-step-level-resume` (ledger), `26-json-workflow-runtime`, `33-expressions`, `34-custom-items`, `36-connection-profiles`, `37-verification`
> **Exports:** `connection()`, `connectionTools()`, `secret()`, `defineSource()`, `cron()`, `step.call`, `step.wait`, `createInMemoryConnection()`, `isConnectionEntry()`, `isConnectionPick()`; types `Connection`, `ConnectionProvider`, `ConnectionEntries`, `ConnectionPick`, `ConnectionEvent`, `Ref`, `BlobRef`; `mcp()` (`@noetic-tools/mcp`)

---

A **connection** is a named, live thing an agent works with: a browser, an iOS
simulator, an Android emulator, a desktop app, a Slack workspace, a deploy
queue. A harness holds any number of them. On a connection an agent can:

```
          DO        LOOK         WAIT        HEAR              CHECK
        call an   read its     wait for    a trigger         verify a claim
        operation state        an event    starts a turn     (spec 37)
```

Any [MCP](https://modelcontextprotocol.io) server is a connection: its tools
reach the model as they are. A server that also speaks a **profile**
(spec 36) — a shared, versioned vocabulary such as `browser@1` or `chat@1` —
gets typed steps, a view of its state in the model's context, events, and
verification, and works with any agent written against that profile.

## Quick start

```ts
import { AgentHarness, callModel, loop, until } from '@noetic-tools/core';
import { mcp } from '@noetic-tools/mcp';

const harness = new AgentHarness({
  name: 'browser-agent',
  params: {},
  connections: [mcp({ name: 'browser', command: 'npx', args: ['@playwright/mcp@latest'] })],
  agentGraph: loop({ id: 'agent', steps: [callModel({ id: 'turn', instructions: 'Use the browser.' })], until: until.noToolCalls() }),
});

await harness.execute('Open example.com and follow the "More information" link');
```

The server's tools reach the model as `browser_<tool>`. Nothing else is needed.

## Configuring connections

`connections` names what backs each connection. It is a record keyed by the
names you choose, or a list of entries each named by its provider:

```ts
connections: [mcp({ name: 'linear', type: 'http', url: LINEAR_MCP, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] })]
```

The two forms are the same connection. A record key and `mcp({ name })` that
disagree, or a list entry with no name, is `CONNECTION_INVALID`. Names follow
`CONNECTION_NAME_PATTERN`: a letter, then letters, digits, `_` and `-`.

```ts
connections: {
  browser:  mcp({ command: 'npx', args: ['@playwright/mcp@latest'] }),     // one server, one connection
  slack:    { provider: mcp({ type: 'http', url: 'https://slack-mcp.example.com/mcp' }),
              policy: { approve: ['chat.post'], deny: ['com.slack.admin.*'] } },
  browsers: { provider: mcp({ command: 'npx', args: ['playwright-noetic-mcp'] }), pool: { max: 8 } },  // fresh browsers on demand
  deploys:  deploySource,                                              // an in-process source (§ Triggers)
}
```

| Entry field | Meaning |
|---|---|
| `provider` | What backs it: `mcp(…)`, a source, or any `ConnectionProvider`. A bare provider is shorthand for `{ provider }`. |
| `pool` | Makes it a pool: `{ max, warm?, waitMs? }`. Each user gets a fresh connection (§ Fresh connections). |
| `policy` | `allow`, `deny` and `approve` globs over operation names (§ Gates). |
| `expose` | How its operations reach the model: `'eager'` (default), `'all'`, `'call'` or `'none'` (§ Model tools). |
| `look` | What the model sees of it each turn (§ Looking). |

`mcp()` takes ACP's `McpServer` shape, so an ACP server config is an argument
as it stands: `{ name, type: 'http' | 'sse', url, headers? }` for a remote
server, `{ name, command, args?, env? }` for a stdio one (`type: 'stdio'` is
accepted too), with each header and environment variable as `{ name, value }`;
or `{ transport }` for a caller-built transport. The bridge options sit beside
those fields: `auth`, `fetch`, `cwd`, `spawn`, `webhooks` (when the server
delivers events by webhook), `profiles`, `extensions`, `timeoutMs`,
`requestTimeoutMs`, `pollIntervalMs`, `enableUiExtension` (§ MCP Apps),
`answer` (§ What a server asks), `protocolVersions`, `logLevel` and
`clientInfo`. A header or environment
variable given twice is `CONNECTION_INVALID`. The options of an entry —
`policy`, `expose`, `look`, `pool` — live on the entry, never on `mcp()`. A stdio server that must run
somewhere else (where an ACP agent runs, a container) takes
`spawn`, a `Spawn` from `@noetic-tools/types` — `(command, options?) => Promise<ByteStream>`,
where `options.subprocess` is a `SubprocessChoice`: the harness's subprocess adapters by name, and the name of the one the listing step names, if any (`27-acp-agent-steps` § The subprocess adapter):
the caller starts the process there and hands back its stdio as a
`{ readable, writable, close }` stream, and the bridge speaks MCP over it as it
does over a local subprocess. An ACP agent's `AcpAgent.spawn` is one, so a
JSON `acp-agent` node's stdio `{ "mcp" }` entry starts where the agent runs
(spec 26 § Tools).

A remote server's `auth` is how the bridge signs in:

```ts
linear: mcp({ type: 'http', url: 'https://mcp.linear.app/mcp', auth: { kind: 'bearer', token } }),
drive:  mcp({ type: 'http', url: DRIVE_MCP, auth: { kind: 'oauth', provider } }),  // an MCP SDK OAuthClientProvider
```

`bearer` sends `Authorization: Bearer <token>`. `oauth` hands the provider to
the MCP SDK transport, which reads its tokens and, on a 401, runs discovery
(`WWW-Authenticate`, protected-resource and authorization-server metadata),
refresh or authorization through it. `auth` and an `Authorization` header are
refused together (`CONNECTION_INVALID`). Configured headers and the credential
go to the server's origin only: they are dropped from a redirect to another
origin, and configured headers from any request the SDK sends straight to
another origin (the authorization server). A request that carries a code, a
refresh token or a client secret follows no redirect to another origin. Those
three go only to the authorization server they were made at. The SDK puts its
`issuer` on the tokens and client information it saves, so a provider stores
that field with the rest; `auth.issuer` names it for a provider that cannot. A
server that later names another authorization server is given none of them.

A provider that sends a person away to sign in finishes with
`finishSignIn(server, callback)`, where `callback` is the parameters of the URL
the person came back to. The code is redeemed at the server they were sent to.
When that is not on record the sign-in is refused, so a provider whose sign-in
may finish in another process stores it (`saveDiscoveryState`,
`discoveryState`). The host checks `state`.

A client with no person signs in with one of the providers the package exports:
`ClientCredentialsProvider`, `PrivateKeyJwtProvider` or
`StaticPrivateKeyJwtProvider` (client credentials), `CrossAppAccessProvider`
(enterprise-managed authorization), or `WorkloadIdentityProvider`, which
exchanges the token a platform gives a workload (RFC 7523). A token the
authorization server refuses is not sent again in the same connection or call.
A call then fails with `permission_denied`, and a connection that cannot open is
`connection_unavailable`; the next one asks for a token. Each provider takes the
`expectedIssuer` its credential may go to.

A provider whose `dpop()` returns a `DpopSession` gets access tokens bound to its
key (RFC 9449), and each request carries a proof made for it, also where a
redirect leads. A server that asks for a new nonce refuses a tool call with it,
and the call is not sent again (§ One send for each tool call); the next one has
the nonce. A server is told of the sign-in extensions
the provider uses.

The bridge registers every
credential it may carry with the harness through `ConnectOptions.redact`, so
each is scrubbed like a resolved secret (§ Secrets): the `auth` token, every
OAuth access and refresh token the provider hands out or saves, the client
secret or signed assertion a client proves itself with, an
`Authorization` header's value and its bearer token, every other header value,
the URL's userinfo and query values, and every stdio `env` value. Values
shorter than 8 characters and absolute paths or path lists are skipped: they
are flags and locations, not credentials, and scrubbing them would mangle
ordinary output.

Providers connect when the harness starts — on the first `execute()` or `run()`,
or on an explicit `await harness.start()` for a harness that only reacts to
triggers. A start that fails is tried again by the next turn or `start()`
(`08-runtime`). Construction stays synchronous. A connection that drops is marked
unavailable: its tools and steps report it, and every other connection keeps
working while it reconnects. `harness.getConnectionStatus(name?)` reports each
one's state. `await harness.close()` stops triggers and releases every
connection and pool lease (and closes the harness's ACP sessions) when the
host is done; it closes everything even when one part throws, then rethrows
the first failure. A turn on record that has connections is not started or gone on
with after that: it is left for the next host (`23a-step-level-resume` § Sessions).
One that waits for a person is handed to it at once, with its lease
(`23-durable-execution` § Parked turns).
One without connections finishes. The closing host may still hold the turn's lease for
a moment, so a next host that wakes it with `lease.waitMs: 0` may need a later wake.

The harness keeps its registry, secret resolver and verifier private: nothing
holding `ctx.harness` — a tool, a step, a context layer — can reach a
connection except through the gates, or resolve a secret.

## Attaching connections

One entry — `mcp(…)` or any `ConnectionProvider` — is the one way to give an
agent a server. It can be attached at three levels:

```ts
const linear = mcp({ name: 'linear', type: 'http', url: LINEAR_MCP, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] });

new AgentHarness({ agentGraph, connections: [linear] });  // for the harness's life
harness.execute(input, { connections: [linear] });       // for this turn
callModel({ tools: [linear, search] });                   // for this step
callModel({ tools: [connectionTools('linear', { ops: ['get_*'] }), search] });  // part of one, by name
```

However it is attached, the model sees the same tool names, every call passes
the same gates, approval and secret handling work the same, and the results,
events and spans are the same. A turn or step entry also reports `closed` on
`connection_changed` when the turn ends.

| Level | Connects | Released |
|---|---|---|
| Harness (`connections`) | at `harness.start()` | at `harness.close()` |
| Turn (`execute(…, { connections })`) | at the turn start, before its tool set is built | when the turn ends |
| Step (an entry in a `callModel` or `acpAgent` step's `tools`) | with the turn's entries | with them |

No connection the turn can see connects mid-turn. The turn's tool set is built
once, when it starts, and every model call sends all of it and narrows it by
name, which keeps the prompt cache stable. So:

- **Step entries** are found by walking the turn's graph, as its tools are
  (every `callModel` and `acpAgent` step's eager `tools`; spawn children
  included). They join the turn's set and are
  offered only by the steps that list them. An `acpAgent` step serves them to
  its agent through the tool bridge, by the same names (spec 27 § Tools).
- **A graph built mid-turn** — a JSON document a step hydrates and runs
  through the harness (spec 26 § Tools) — did not exist when the turn started.
  When the harness runs it, its step entries and the `{ "mcp" }` entries of
  its `connections` join the turn's attachment (released with the turn) and their tools join the pool for that run only, so
  the rest of the turn keeps the tool set it started with.
- **Function-form `tools`** (`(ctx) => […]`) cannot be walked. An entry they
  return must already be attached by the harness or the turn, with the same
  provider and options; any other is `CONNECTION_INVALID`, with a hint to move
  it to the harness or the turn.
- **Pools** stay at the harness. A turn or step entry with `pool` is
  `CONNECTION_INVALID`.
- **A pick by name** (`connectionTools('linear')`, JSON `{ "connection" }`)
  must name a connection the turn can see once its entries are attached; any
  other fails with `CONNECTION_UNKNOWN` there, before a step runs.
- **`toolChoice: { tool }`** naming a connection tool cannot be checked when
  the step is built, because the names come from the server. It is checked
  when the turn's tool set is built, and fails there with `UNKNOWN_TOOL_CHOICE`.
- **Spawned children** see the connections of their root turn, and are
  released with it.
- **A session that outlives its turn** (an ACP connection with `keepAlive`
  `'run'` or `'harness'`) holds the turn's entries through the registry's
  `hold(rootId)`, which defers their release until the connection closes. A
  hold taken before the turn attaches anything holds what it attaches later.
- **Detaching** closes each entry at once. A connect or reconnect still in
  flight finishes against a closed entry, so it releases what it got instead
  of reviving it.
- **Resume.** A resumed turn attaches its entries again from the same call
  (a re-delivered message carries its options), and its ledger is checked
  against them by name, as for a harness connection (§ Durability).

**Identity is the name.** An entry whose name is already attached in its scope
or an outer one — the harness, then the turn, then a step — is that same
connection when it has the same provider and options, and is not connected
again. Otherwise it fails with `CONNECTION_NAME_TAKEN`, so an inline entry can
never resolve to another server's credentials.

**What can use what.** `step.call`, `step.wait`, `step.verify` and
`connection()` handles reach harness and turn connections by name. A step
entry is reached only through the model tools built from it. Triggers reach
harness connections only; any other name is `CONNECTION_UNKNOWN`.

## Model tools

How a connection's operations reach the model is its `expose` setting:

| `expose` | Tools |
|---|---|
| `'eager'` (default) | The operations its profile marks `eager`, plus two tools for the rest: `<name>_ops` lists them and `<name>_call` runs one. |
| `'all'` | Every operation as its own tool. |
| `'call'` | Only `<name>_ops` and `<name>_call` (which also reads, `{ read }`). No view layer renders its reads; the model lists them with `<name>_ops`. |
| `'none'` | None; the connection is for steps and triggers only. |

A server with no profile has no eager set, so its tools are exposed as they
are. Every call through any of these tools passes the same gates as a step
(§ Gates).

When two connections offer the same profile operation — `ui.tap` on an `ios`
and an `android` device — the model gets one `ui_tap` tool with a `target`
argument naming the connection, instead of two near-identical tools. Two or
more `'call'` connections likewise share one `ops` and one `call`, each taking
`target`, so a host with many servers offers two tools, not two per server.

### Step tools

A model step with no `tools` is offered every tool of the turn except those of
the connections only some step lists; `tools: []` offers none. A step that
lists tools is offered only those:

- `tools: [linear]` offers that connection's tools;
- `tools: [connectionTools('linear', { ops: ['get_*'] })]` offers the ones
  whose operations match `ops`.

`connectionTools(nameOrHandleOrEntry, { ops? })` returns a `ConnectionPick`. It
cuts the turn's tool set to what the step picks, and the names are always the
turn's names: `<name>_<op>`, `<name>_ops` / `<name>_call`, and merged profile
tools that take `target`. `ops` globs match operation and read names alike.
Each tool is cut, not just offered or held back:

- `<name>_<op>` is offered when its operation matches.
- A merged tool (`ui_tap`, or the shared `ops` / `call`) reaches only the
  connections the step lists: its `target` enum, its routing and, for `call`,
  each target's operations and reads are cut to what that connection's picks
  allow. A call naming any other target is `steering_denied`. One picked
  connection keeps the merged name and a one-value `target`.
- `<name>_ops` lists, and `<name>_call` runs, only the picked operations and
  reads; anything else is `steering_denied`. `<name>_call({ read })` serves
  only `'ask'` reads (every read when no view renders the connection).

A step with no `tools` is cut the same way to the connections only some step
lists, so a merged tool spanning one is offered without it. The step's request
sends each cut tool in the turn tool's place, so the model sees the `target`
enum it may use; a step whose tools are all whole sends the turn's set
unchanged. Picking from an
entry attaches it to the step, as listing the entry does. A handle with
`fresh` is `CONNECTION_INVALID` (a pool has no model tools); a handle with a
profile adds its range to what the graph requires (§ Negotiation). A name picks
a harness or turn connection; a malformed one is `CONNECTION_INVALID`, and one
no connection has fails with `CONNECTION_UNKNOWN` when the turn's tool set is
built.

## Looking

A profile names the state worth showing the model — a page's URL and title, a
device's foreground app, a thread's recent messages — and each connection gets
a context layer that renders it. `look` sets when each piece is read:

```ts
look: { 'browser.page.summary': 'turn', 'ui.tree': 'effect', 'screen.current': 'ask' }
```

| Mode | Read |
|---|---|
| `'turn'` | Every turn. For cheap summaries. |
| `'effect'` | After an operation that changed the connection. |
| `'ask'` | Only when the model asks, through `<name>_call({ read })`. |

Profiles choose sensible defaults: a short summary every turn, a full tree
after changes, screenshots only on request. Repeated reads render as diffs, and
each read's token cost is recorded in traces.

## Steps

```ts
import { connection, secret, step, inParallel } from '@noetic-tools/core';
import { browser } from '@noetic-tools/profile-browser';

const app = connection('app', browser, { fresh: 'path', setup: { url: 'http://localhost:5173/login' } });

const login = [
  step.call({ id: 'email',    connection: app, op: 'ui.fill', args: { element: 'textbox "Email"', text: 'qa@example.com' } }),
  step.call({ id: 'password', connection: app, op: 'ui.fill', args: { element: 'textbox "Password"', text: secret('app.password') } }),
  step.call({ id: 'sign-in',  connection: app, op: 'ui.tap',  args: { element: 'button "Sign in"' } }),
];
```

- **`connection(name, profile?, options?)`** declares a connection a workflow
  needs and returns a handle. With a profile, `op`, `args` and outputs are
  typed by it, and the profile's range defaults to the installed package's
  version (`^1.2.0`); `browser.range('^1.1')` overrides it. The handle binds to
  the harness connection of the same name, or to `options.from`.
- **`step.call({ id, connection, op, args })`** runs one operation and
  returns its result. `op` is a profile's operation (`'ui.tap'`) or the name a
  server with no profile gives its tool (`'create_issue'`): letters, digits,
  `_` and `-`, in parts joined by dots. Operations that run long upstream (an
  app install, a test run) are waited for automatically.
- **`step.wait({ id, connection, event, filter?, around?, timeoutMs? })`**
  waits for an event, for as long as it takes when it has no `timeoutMs`. With `around`, it starts listening, runs `around`, then
  waits — so the event an action causes cannot slip past:

  ```ts
  step.wait({
    id: 'approval', connection: team, event: 'chat.message.created',
    filter: (e, input) => e.payload.thread.id === input.thread.id && /approve/i.test(e.payload.text),
    around: step.call({ id: 'ask', connection: team, op: 'chat.reply', args: (input) => ({ thread: input.thread, text: 'Approve?' }) }),
    timeoutMs: 18e5,
  });
  ```

  Its output is `{ event, around }`.
- **`step.verify`** checks claims about what a connection shows (spec 37).
- `args` may be a value or a function of the step's input; `around` and
  `act` (spec 37) take a step or an array of steps. As in the other places that
  accept an array of steps (spec 01, Arrays of steps — `harness.run(login, …)`
  among them), an array runs its steps in sequence, each output the next one's
  input, so there is no `step.sequence`.

### Fresh connections

A handle with `fresh` gets its own connection from a pool, and gives it back
when the scope ends:

| `fresh` | One connection per |
|---|---|
| `'run'` | Run: every step in the run shares it. |
| `'path'` | Parallel path: each `inParallel` path gets its own, given back as that path ends, so a path that depends on it can use the pool's only connection. In `race` mode they are given back together, once the race is over. |

`from` names the pool (default: the handle's name); `setup` is passed to the
pool's provider — a start URL, a stored session, a viewport, a device model —
and is validated against the profile's setup schema (spec 36). A pool that is
full queues the request until a connection is free or `waitMs` passes.

```ts
const app = connection('app', browser, { from: 'browsers', fresh: 'path', setup: { url: previewUrl } });
inParallel({ id: 'suite', mode: 'all', paths: () => [checkoutFlow(app), signupFlow(app)], merge: (results) => results });  // two fresh browsers
```

### Values

| Value | What it is |
|---|---|
| **Locator** | A string where an operation expects an element: `'button "Pay"'` (role, then quoted name). The server resolves it to exactly one element or refuses with `ambiguous`; it never guesses. |
| **Ref** | An id a connection handed out — a thread, a message, an installed app. Pass it back as you got it; the harness routes the call to the connection that issued it. In TypeScript a `Ref` has `connection`, `kind` and `id`; in JSON it is `{ "$ref": … }`, read with `$refId(x)`. |
| **Blob** | Binary content — a screenshot, a recording, a download — stored once in the artifact store (`08-runtime`) and passed around as a small reference. |
| **Secret** | `secret('app.password')`: resolved only when the call is sent, never stored, logged or shown to the model, and allowed only in fields a profile marks `sensitive`. |

## Triggers

A **trigger** starts or joins a turn when a connection reports an event. The
harness option is `triggerTurnOn`: a connection's events start nothing until an
entry there names one.

```ts
new AgentHarness({
  connections: { slack: mcp({ type: 'http', url: SLACK_MCP }), morning: cron('0 8 * * *', { timezone: 'America/New_York' }) },
  triggerTurnOn: [
    { id: 'mentions', connection: 'slack', event: 'chat.message.created',
      arguments: { mentionsAgent: true },                 // filter on the server
      filter: (e) => !e.payload.author.isBot,             // filter here
      input: (e) => e.payload.text },
    { id: 'daily', connection: 'morning', event: 'tick', input: () => 'Write the daily summary' },
  ],
});
```

Each matching event starts a turn on its thread — `thread(event)`, defaulting
to the profile's natural thread for that event (a chat thread) or the trigger's
id — with `input(event)` as the message. The event itself is attached to the
turn as a `noetic:connection_event` item, so steps can read it. A stored
receipt suppresses duplicate deliveries (§ Durability).

**Checked against the event.** A connection's manifest says what each event
carries (`payloadSchema`) and what a subscription may ask for
(`argumentsSchema`); for an MCP server these are `events/list`'s `payloadSchema`
and `inputSchema`. When the harness starts, and when a trigger is added, each
trigger is checked against them, and a disagreement is `CONNECTION_INVALID`. A
trigger whose connection is not connected yet is checked when it first
listens; one that does not fit is reported, reads no event, and is checked
again each time it tries to listen:

- its `arguments` must be ones the event accepts;
- a `filter`, `input` or `thread` expression may read only `event.payload`
  fields the event declares. An object schema that lists `properties` is
  taken to list them all; one that says more may come (`additionalProperties`
  true or a schema, `patternProperties`, a combinator, a `$ref`) is not
  checked;
- its `payload`, the shape the turn expects as a zod schema or a JSON Schema,
  must be one the event gives: a field it requires is declared and required
  there, with the same type.

What the event declares is read, not enforced: a server schema the check
cannot make sense of is left unchecked, and an arriving payload is not held to
it. Each arriving event is held to the trigger's own `payload` before it
becomes a turn. One that does not fit starts no turn, is not read again, and
shows as a `failed` outcome with the reason.

**Triggers as data.** `filter`, `input` and `thread` each take a function or
an expression (`33-expressions`): JSONata over `{ event }`. A filter passes on
`true`; an input that is not text is sent as JSON. An expression that does not
parse is `CONNECTION_INVALID` when the trigger is given.

```ts
{ id: 'vendor-mail', connection: 'inbox', event: 'received',
  filter: '$contains(event.payload.from, "@vendor.example")',
  input:  '"Email from " & event.payload.from & ": " & event.payload.subject',
  thread: '"mail:" & event.id' }
```

A trigger written with expressions only is plain data, so it can be added while
the harness runs:

- `harness.addTrigger(trigger)` validates it, starts it, and keeps it in
  storage, with its `observation`, so it is there again after a restart. One with a function or a zod
  `payload` in it is accepted too and lasts for the process.
- `harness.removeTrigger(id)` stops it and forgets it.
- `harness.listTriggers()` gives every trigger: the harness's own and the added.

**Retries and inspection.** A turn that fails gets up to five attempts with backoff.
After the last attempt the trigger keeps the admitted event and emits
`{name}:trigger_gave_up`. Pending entries resume at startup and on `wake()`. A
receipt suppresses later deliveries of a completed event; an event the filter
turned away leaves no record. `getTriggerOutcomes(triggerId)` lists pending,
delivered and failed outcomes without event payloads. Delivered means the turn
completed or parked, or that the thread keeps the message, for after a turn that
is parked or runs on another host say: whichever host goes on with the thread
answers it, and events behind it do not wait for that. `replayTriggerEvent(triggerId, eventId)` delivers again an
event the trigger still holds and is not delivering, under its original event,
message and thread ids. It resolves `false` when there is none: the event was
delivered, or never became a turn.

For a listening trigger, preparing an entry can fail before it exists. The first
two preparation failures reject acceptance and leave the cursor in place. The
third records a failure marker and lets the cursor move on. A payload that does
not fit the trigger's `payload` records the marker the first time. An event
with only a failure marker shows as `failed` and cannot be replayed.

### Wildcards

A trigger's `connection` and `event` may each hold `*`, which stands for any
run of characters; the rest is literal. `'*'` is everything, `'message.*'` is
every event whose name starts with `message.`, `'crm-*'` is every connection
whose name starts with `crm-`.

```ts
{ id: 'proactive', connection: '*', event: '*', input: 'event' }
```

A pattern is matched against the harness's own connections (its
`connections` option) and the events each declares, when the harness starts
and again each time one of them becomes ready, changes its manifest or goes
away. A wildcard trigger therefore covers a connection that connects after the
trigger was registered, and one a later start of the harness adds to
`connections`, and stops listening to one that is gone. A connection attached
for one turn or step is not matched: it does not outlive the turn. `'*'` means
every connection, so it takes in-process sources too: with a `cron()` among
the connections, `{ connection: '*', event: '*' }` starts a turn on each tick. It is one trigger with one id; each connection
and event it matches is read with its own cursor, receipts and retries, and
`getTriggerOutcomes` says which `connection` each outcome came from.

A trigger with a pattern is checked against each event it matches as that
event is matched. Where it does not fit (an `arguments` the event does not
take, a `payload` it does not give), that event is left out and reported, and
the trigger goes on reading the others. A trigger that names its connection
and event exactly keeps the stricter rule above: a disagreement is
`CONNECTION_INVALID`.

### Observed connections

A connection that declares no event for a trigger can still start its turns.
For each connection a trigger matches, the harness takes the first of these
that applies:

1. **The connection's own events.** Every event in its manifest that the
   trigger's `event` matches is listened to as above.
2. **Observation.** With no such event, and a trigger whose `event` is a
   pattern or a change of a collection (`<collection>.created`, `.updated` or
   `.deleted`, where the collection is `record` or a name a plan could give
   one), the harness reads the connection's records on an interval and
   reports what changed. A
   trigger that names both its connection and its event exactly is observed
   only when it asks to be: its event is `record.<change>`, or it has an
   `observation`. Without that, an event the connection lacks is the
   `CONNECTION_UNSATISFIED` it always was, so a misspelt name is refused
   and not watched for.
3. **A diagnostic.** A trigger that would be observed and cannot be starts
   nothing on that connection, and the harness says why (below). Nothing
   throws, and the trigger's other connections are unaffected. A trigger with
   a pattern for its connection and the name of an event that is not a change
   (`{ connection: '*', event: 'tick' }`) simply skips the connections that
   lack that event.

Nothing is observed without a trigger that needs it, and a connection is
not read when no trigger on it could hear a change of what its plan reads (a
trigger on `task.created` beside a plan with only `project`): that is a
diagnostic too. Triggers that observe the
same connection share one observation: one plan, one snapshot, one set of
reads per interval, at the shortest interval among them. Removing the last of
them stops the reads and drops the snapshot, whether or not the connection is
up at the time; the plan is kept for the next trigger.

**The plan.** What to read is an `ObservationPlan`: data, checked against
`ObservationPlanSchema`.

```ts
{ version: 1,
  intervalMs: 300_000,
  collections: [{
    name: 'project',                                  // events: project.created, …
    list: { op: 'list_projects', arguments: { limit: 100 } },
    items: 'projects',                                // where the records are in the output
    id: 'id',                                         // what identifies one for good
    pagination: { kind: 'cursor', argument: 'cursor', next: 'nextCursor', maxPages: 20 },
    ignore: ['viewCount'],                            // or watch: [...]: the fields that count
    complete: true,                                   // a record missing from the listing is gone
    detail: { op: 'get_project', idArgument: 'id' },  // more about one record, for the event
  }] }
```

A plan names read operations only. Before a plan is used, and again before
each call, every operation it names is held to these rules, and a plan that
breaks one is not run at all:

- an operation with `effects: true` or `once: true`, one the connection's
  `policy` denies, and one that needs approval are always refused;
- a generated plan may name only operations that say they have no effects
  (`effects: false`, or an MCP tool's `readOnlyHint`);
- a plan the host supplies may also name an operation that does not say. One
  that says it writes (`readOnlyHint: false`, `destructiveHint: true`) is
  refused there too.

A plan's reads are the harness's own, made between turns: they pass these
rules and the connection's `policy`, not a turn's hooks. A plan's `arguments`
are plain JSON; a `secret()` or a ref in them is not resolved.

A plan comes from one of two places:

- **The host supplies it** on the trigger: `observation.plans[connection]`.
  A trigger's `observation` is checked as data when the trigger is given: one
  that is not well formed (a collection name with a capital, an interval of
  zero) is `CONNECTION_INVALID`, at construction or from `addTrigger()`.
- **A planner writes it**, once. The planner is the harness's
  `triggerObservation.planner`: a function, or `{ model, params? }`, which
  the harness asks through its own provider. It is given the connection's read
  operations, the events the triggers ask for and their
  `observation.instructions`, and answers with a plan. An answer that does not
  parse or breaks a rule is sent back once with what was wrong; a second
  failure is recorded and not retried until the manifest or the triggers
  change. If the first reading shows the plan does not fit what the operations
  return (no array at `items`, no identity at `id`), it is sent back once the
  same way, and a second misfit is recorded like any other failure. When a
  plan is in use and a new one cannot be had (a trigger added later asks for
  more, or an operation changed), the plan in use stays in use for as long as
  it passes the rules, and the planner is not asked again until the manifest
  or the triggers change.

No model is called to read a connection. A plan is kept in the harness's
storage with a fingerprint of the operations it names: their schemas and what
they say of their effects. When one of those changes, a generated plan is
marked `stale` and written again before the next reading; with no planner,
the kept plan goes on being used for as long as it still passes the rules
against the new manifest. An operation the plan does not name can change
without the plan being written again. A supplied plan is checked against the
manifest each time. A collection whose way of being read changed (another
listing, another identity, other watched fields) starts from a new baseline.

**Reading.** Each reading lists every collection, page by page, and compares
each record with the snapshot kept from the last reading:

| Change | When | Event |
|---|---|---|
| created | an identity the snapshot does not have | `record.created` |
| updated | a known identity whose watched fields differ | `record.updated` |
| deleted | a known identity missing from a listing that is `complete` and was read to its end | `record.deleted` |

A listing that is not `complete`, was cut at `maxPages`, or stopped on an
error reports no deletions that round. A cursor listing ends at a page that
names no next page: a page with no records and a next cursor is read past.
A server that names a next page for ever is read to `maxPages` at each
reading, and reports no deletions. Of a collection that is not `complete`
the snapshot keeps every record just listed and, with them, up to 10 000 in
all; past that, ones not listed lately are let go, and are new again if they
come back. Of a `complete` collection nothing known is let go until a listing
shows it gone. The first reading is the **baseline**:
it fills the snapshot and reports nothing, unless the trigger says
`observation.baseline: 'emit'`, which reports each record there as created,
once per collection.

Each change is an ordinary event of the connection and goes through the
trigger like any other: `filter`, `input`, `thread`, `payload`, receipts,
retries, outcomes and replay all apply. Its payload is an `ObservedRecord`:
`{ collection, id, record?, detail? }`, where `record` is the record as listed
(absent when deleted) and `detail` is what the plan's `detail` operation
returned. Its type is `record.<change>` for a trigger whose `event` matches
that, and `<collection>.<change>` otherwise, so `event: 'project.created'`
hears only new projects. Its id is made of the snapshot's era, the
collection, the change, the record's identity, the record's revision and a
digest of its content. The snapshot keeps each record's revision, a count of
its changes, so a change found again after an interruption has the id it had
and is delivered once, and a record that goes back to an earlier state is a
new change with a new id. A record that was deleted keeps its revision in the
snapshot (the last 10 000 deletions of a collection do), so it is new if it
comes back. A snapshot that starts over, because the collection is read
another way or its last trigger was removed, is a new era.

The snapshot moves on only after every listening trigger has stored the
change, and progress through a long listing is kept page by page. A process
that dies part-way reads on from where it stopped and reports nothing twice.
Each reading starts from what is in storage, so a second process on the same
storage does not report what the first already did.

Each collection of a plan stands alone. One whose read fails does not hold
up the others: they are read, the round ends, and the failed one is read again
from its first page at the next interval, so a page cursor the server has
forgotten is not tried twice. What the failed listing did read before it
failed joins its snapshot, except on a collection's first reading, which
leaves nothing until it is whole and is made again under the same ids. When a
trigger cannot store a change (its `filter` throws, say), the change is
**owed** to that trigger: kept in storage and handed to it again, oldest
first and before anything new, at the start of the next rounds, and given up
on after five.
The snapshot moves on all the same, so the other triggers hear each change
once and are not held up. The run's outcome is
`failed`, and the reason stays in the status as `lastError` until a round with
no failure. A round begun under a plan that has since been replaced is started
over.

**Hosts that wake.** Observation does not need a long-lived process.
`triggerObservation.schedule` chooses who starts a reading:

- `'timer'` (default): the harness reads on its own timers. A reading that
  fell due while nothing ran is made when the harness starts, and
  `waitForIdle()` waits for it. `getNextWakeTime()` includes the next reading,
  so a host that sets an alarm from it wakes in time.
- `'manual'`: the harness reads only when the host calls
  `harness.runDueObservations({ budgetMs?, maxCalls?, signal? })`. The call
  reads every observation that is due, stops starting reads when the budget is
  spent (default 20 s and 100 calls, listings and `detail` reads alike), and
  resolves with `{ ran, more, nextDueAt }`. What it did not finish is kept,
  down to the record it stopped at, and the next call goes on from there. Each
  call moves a listing on by at least one record, so a small budget still
  finishes.

```ts
// On each tick of a host that wakes every five minutes:
await harness.start();
await harness.runDueObservations({ budgetMs: 20_000 });
await harness.wake();
await harness.waitForIdle();
```

**Diagnostics.** `harness.getTriggerStatus(id?)` gives one entry per trigger
and connection: `source` is `'events'`, `'observation'` or `'none'`, with the
`reason` when it is `'none'` and the observation's state (`plan`: `missing`,
`ready`, `stale` or `failed`; `baselined`; `lastRunAt`; `nextDueAt`;
`problems`; `lastError`). A trigger that can hear nothing from a connection
it matches emits the framework event `trigger_unobservable`
(`{ connection, trigger, event, reason }`) once per reason, and logs it. The
reasons: the connection has no read operation; none of its operations says it
has no effects and no plan was supplied; there is no planner and no plan; no
plan passed its checks, or the one that did does not fit what the operations
return. A read that fails is not one of them: the connection is still
observed, and the failure is in `lastError` and the log.

### Events from an installed connector

A connector that reports events is an MCP server that offers the Events
extension (§ Events, below): attach it with `mcp(...)` and name its events in
triggers.

- **Identity and grants are the server's.** The server knows its principal from
  the session's credentials. It checks the grant when a subscription is made and
  again as it delivers, and ends the subscription when access is revoked: the
  trigger's stream ends, and nothing more arrives. An event already stored still
  starts its turn, and what that turn may do is checked when it calls the server.
- **Event ids** come from the server (`eventId`), stable across its retries and
  across delivery modes. The trigger deduplicates on them.
- **Push, webhook or poll** is the bridge's choice from what the event type
  offers. A webhook is acknowledged after the trigger has stored the event. A
  poll page's cursor, and a heartbeat's, is committed after every event before it
  is stored, so a crash between the two reads the page again and the stored
  receipts drop the repeats.
- **Durability** needs `environment.storage`. Keep one harness in charge of each
  storage scope.

**Sources** are event streams you write in code — a queue consumer, a file
watcher, a webhook from your own app — registered as connections:

```ts
const deploys = defineSource({
  events: { 'deploy.failed': DeployFailedSchema },
  async start({ emit, cursor, signal }) {
    for await (const msg of queue.consume({ after: cursor, signal })) {
      await emit({ type: 'deploy.failed', id: msg.id, payload: msg.body, cursor: msg.offset });
    }
  },
});

await deploys.emit({ type: 'deploy.failed', id: run.id, payload });   // or push from host code
```

`emit` resolves once every trigger listening for the event has written it to
its durable inbox, and rejects if one could not. A host that got the event from
somewhere that retries — a webhook, a queue — acknowledges it only after `emit`
resolves, so an event is never acknowledged and then lost. Noetic has no webhook
concept of its own: the host's HTTP handler verifies the request and calls
`emit`. With no trigger listening, the event is held in memory for the next
listener and `emit` resolves at once.

A source with a `start` declares its events `replay: 'durable'`, and keeps that
promise for every listener, not only the first. `start` runs once, from the
first listener's cursor. The source keeps what it emitted since (up to the wait
buffer's size), and a listener that comes with a cursor is sent everything after
it. A listener with no cursor starts at the source's current position, which is
the cursor a `wait` records; a source that has emitted nothing yet reports the
empty cursor, "before the first event". This is what lets a watcher and the
parked turn it wakes both read the same event (`23-durable-execution` § Parked
turns).

A source may emit events with no cursor. Its position is then the event's place
in what the source has emitted in this process, a value that means nothing to
`start` (which is given `null` for it) and nothing in another process, where it
reads as "before everything this process emitted". So listening again from where
a listener began replays what came since, and not what came before it.

Because `start` runs once, the stream has one position: that of the first
listener. Two durable listeners that are at different places in it (two triggers
with different stored cursors) cannot both be given what they missed, unless the
source has a `schedule`.

**A source with a `schedule`** produces its events from time, not from a stream
to share, so each listener gets a run of `start` of its own, from its own cursor
(or from `schedule.begin(now)` when it has none). Two triggers on one `cron()`
each receive every tick they missed, whichever was further behind. An event such
a run emits goes to its listener alone; `source.emit()` from host code still
reaches all of them.

`cron()` replays at most 1000 missed ticks. A cursor further behind than that
starts again from now, and its `schedule.next` says the same, so the time the
schedule reports as due is always one the source will deliver.

`cron(schedule, { timezone })` is a built-in source with one event, `tick`,
delivered once per scheduled time even after downtime.

**What `emit` promises, and when it refuses.**

- `emit` resolves once every trigger listening for the event has it in its
  inbox, and rejects when one could not store it.
- A trigger that failed to store an event stops listening and listens again
  after a delay. In that gap the event has nowhere durable to go, so `emit`
  rejects (`… was not stored … Send it again`) and does not hold the event in
  memory and call it taken. A sender that retries on anything but success gets
  it through once the trigger is back.
- With no trigger for the event type at all, `emit` holds the event in memory
  for the next listener and resolves at once.
- A source with a `start` loop outlives a failed store: `start` is run again,
  from the listener's cursor, when the trigger next listens.

**Triggers kept in storage.** One that names an event its connection no longer
offers is reported and skipped at start; it does not stop the others.
`removeTrigger(id)` also deletes the trigger's cursor, inbox and seen marks, so
a trigger added later under the same id starts clean, and stops the retries of
a delivery in flight.

**Scheduled sources.** A connection whose events come at times it can tell in
advance sets `Connection.schedule`, an `EventSchedule`:
`next(cursor, now)` gives the epoch ms of the first event after a listener's
cursor, and `begin(now)` the cursor a listener with none starts from. A source
declares one as `defineSource({ events, schedule })`; `cron()` has one.

- A trigger on a scheduled connection that has no cursor stores `begin(now)`
  when it first starts. A host that is not running when the first event falls
  due then still counts from that place when it comes back, and gets the event.
- `harness.getNextWakeTime()` includes the earliest `next` among the triggers on
  scheduled connections (`23-durable-execution` § Parked turns).
- `harness.waitForIdle()` resolves once every scheduled event that is due has been
  read by its trigger and every turn has finished or parked, those of messages
  still waiting to run included (`08-runtime` § Sessions and the Message Queue). It stops waiting
  on a due event after 10 s, so a source that cannot deliver holds no caller.

So a host with no process between events runs a `cron()` trigger unchanged: it
calls `harness.start()` at the time `getNextWakeTime()` gave, the source delivers what
fell due, and `waitForIdle()` says when the host may go.

A chat bot that answers every message — streaming replies, tool cards,
history — belongs on `@noetic-tools/chat-sdk` (spec 29). Chat connections are
for agents that start conversations or wait on people: post a question, wait
for the answer.

## JSON workflows

A document lists the connections it needs, each with a version range:

```json
{
  "version": 1,
  "connections": {
    "app":     { "profile": "browser@^1.2", "from": "browsers", "fresh": "path", "setup": { "url": "http://localhost:5173/login" } },
    "phone":   { "profile": "device@^1", "extensions": { "com.acme.ios-permissions": "^1.0" } },
    "deploys": { "events": ["deploy.failed"] }
  },
  "root": { "kind": "sequence", "id": "main", "steps": [
    { "kind": "call", "id": "email", "connection": "app", "op": "ui.fill",
      "args": { "element": "textbox \"Email\"", "text": "qa@example.com" } },
    { "kind": "call", "id": "password", "connection": "app", "op": "ui.fill",
      "args": { "element": "textbox \"Password\"", "text": { "$secret": "app.password" } } },
    { "kind": "call", "id": "sign-in", "connection": "app", "op": "ui.tap",
      "args": { "element": "button \"Sign in\"" } }
  ] }
}
```

- **The manifest.** Each entry names a `profile` with a range, `extensions`
  with ranges, or for a source the `events` it needs; plus `from`, `fresh` and
  `setup` for pooled connections. An entry for a server with no profile names
  none of them: `"tracker": {}`. Every operation and event a node uses must
  come from what its entry declares; anything else fails validation. The
  optional operations a document uses are worked out from its nodes, so they
  are never listed twice.
- **A document's own servers.** An entry may instead be `{ "mcp": … }`, the
  same entry a node's `tools` take (spec 26 § Tools): `"linear": { "mcp": {
  "name": "linear", "type": "http", "url": "…", "headers": [{ "name":
  "Authorization", "value": { "$secret": "linear.token" } }] } }`. Its key and
  `mcp.name` must agree, and it takes no `from`, `fresh` or `setup`; otherwise
  `CONNECTION_INVALID`. It is attached when the document runs, as a turn
  connection that every node reaches by name, and released with the turn. The
  host's `mcp` allowlist grants it, not the `connections` allowlist.
- **Nodes.** `call`, `wait` and `verify` (spec 37), shaped like their
  TypeScript builders. Inside `around`, `act` or any array of steps, an
  operation can be written by name: `{ "ui.tap": { "element": "button \"Pay\"" } }`
  is a `call` on the enclosing connection (the `verify` subject, or the
  document's only connection). A name with no dot takes the full `call` node:
  as a bare key it could not be told from a node's own fields.
- **Values.** `{ "$expr": "…" }` is an expression (`33-expressions`),
  evaluated against the node's input with `$steps` holding the outputs of
  earlier nodes by id; `{ "$literal": … }` passes an object through untouched;
  `{ "$secret": "name" }` is a secret; refs and blobs appear as they were
  returned. `$refId(x)` reads a ref's id inside an expression.
- **Fan-out.** `inParallel` with `over` a list of connection names and
  `"connection": { "$expr": "$item" }` on its nodes runs the same steps on each,
  every name checked against the manifest.

### What a document may use

A document's manifest says what it needs; the host decides what it may have,
through the `connections` allowlist of `dynamicWorkflow` and
`parseAndRunWorkflow`:

```ts
dynamicWorkflow({
  connections: {
    browsers: { ops: ['ui.*', 'browser.*'], setup: { url: ['http://localhost:*'] },
                secrets: { 'app.password': 'ui.fill.text' } },
    slack:    { ops: ['chat.reply'], events: ['chat.message.created'] },
  },
});
```

Each entry grants operation and event globs, the `setup` values a document may
choose (patterns per field), and the secrets it may use, each bound to one
operation field. A manifest asking for more fails validation with
`CONNECTION_NOT_ALLOWED`. `dynamicWorkflow` shows the model only the allowed
connections and operations, with their argument schemas, and fills in the
manifest's version ranges itself.

The same allowlist bounds a document's `{ "connection", "ops"? }` tool entries
(spec 26 § Tools): the name must be granted, each `ops` glob must lie inside a
granted operation glob, and a pick without `ops` takes exactly the granted
operations. The allowlist may name a turn connection as well as a harness one.
A `callModel` or `acp-agent` node with no `tools` is offered only the granted
connections, with their granted operations, and the MCP servers the document
attaches; its other tools are those of any step with no `tools`.

Both functions grant nothing without an allowlist, as with `acp` and
`mcp`: no `connections` is `connections: {}`. Under it a manifest entry, a
`{ "connection" }` pick or a `call`, `wait` or `verify` node that names a
harness connection is refused, and a `callModel` or `acp-agent` node with no
`tools` is offered no connection. A host that trusts a document passes the
grants it wants it to have.
A document's inline `{ "mcp" }` servers are granted by a separate `mcp`
allowlist, which also sets each server's secrets and `policy` (spec 26 § MCP
servers); a document never sets a policy.

## Gates

Every connection call — from the model, a step, or a document — passes the
same gates, in order:

1. The operation exists on the connection, and for steps and documents is
   declared by the manifest or handle.
2. Its arguments match the operation's schema. Nothing is defaulted on the
   caller's behalf.
3. Its refs were issued by this harness to this thread; the call is routed to
   the connection that issued them.
4. The connection's `policy`. Operations a profile marks `guarded`, and
   targets a server refuses as `guarded`, need approval unless the policy
   allows them.
5. `beforeToolCall` layers and the harness approver, as for any tool.
6. Secrets are filled in, and the call is sent.

A call that was held for approval keeps its answer when the policy is relaxed
(`08-runtime` § Held tool calls, "The answer stands"): a denied call is refused,
an unanswered one waits, and an allowed one is sent as confirmed.

A refusal fails a step with `steering_denied` and returns a tool error to the
model. Author-written steps are gated like everything else. On a harness with
no approver, a step's call that needs approval is held for a person
(`08-runtime` § Held tool calls), whether a `step.call` or a JSON `call` node
makes it. The answer stays until the step's result is on record, so a turn that
is cut off after it does not ask again.

A connection's tool that a step or code runs itself, such as
`invokeTool({ tool })` or `tool.execute()`, also in the body of another tool, is
asked about as `harness.approve()` in that code is: it waits there, and each
call is a question of its own, with an idempotency key of its own. The answer
holds for that call until the step is over, a retry included (`08-runtime`
§ Held tool calls), and also when the policy is relaxed. Each such call goes
past the layers, which are asked about the connection's tool under its own name:
once, by the step for `invokeTool({ tool })`, and here for any other. What a
layer asks a person about it is on record beneath that call.

A call of code is told from the others by where that code runs (its step, or the
tool call it is part of), by its connection, operation and arguments, and by its
order among those that are equal in all of that. So its answers and its key are
the same when the code runs again and its other calls come in another order.
Equal calls count by the `ctx` that they are made with, so a step must use its own:
several steps that pay through the `ctx` of the code around them, with equal
arguments, are not told apart after a resume, and one can be given another's result.
A step that is equal to one that was refused or failed before it counts as its
retry, and is given the no that was kept.

**Arguments that differ from run to run.** Code that runs again (after a park, a dead
host or a failed try) can call an operation with other arguments than the last time,
such as the time or a random id. That call matches none that was sent, and can still be
one of them. Nothing on record can tell. What happens depends on what the operation is
declared to do:

- **Declared to have a lasting effect**: `once: true`, `effects: true`, or a
  `destructiveHint: true` that the server itself sent. While a call that this code sent to
  the operation has not come again, none with other arguments is sent. In a turn on record it
  stops with `turn_stuck`: `path` is the place of the call that was sent, and `reason` has the
  arguments of both. In a run that takes no decision (one that the app keeps itself, or without
  storage) it stops with `connection_outcome_unknown`: `key` is that of the call that was sent,
  and `changed` has the arguments of both.
- **Anything else**, also when nothing is declared: it is sent, under a key of its own.
  A payment that is declared as nothing in particular can so be done twice.

So declare `once` on every operation that must not happen twice, and make times and ids in
a step that is on record and give the call what that step returned. The same goes for a list
that code goes through: read anew, it can lack what was paid, or have something new before
it, and the next payment then looks like the one that was made. The hint only makes the
harness more careful here. It allows nothing that a `policy` does not.

- **Other work of the code goes first.** The call waits until the code beside it has come to
  the one that was sent, for as long as that code has something running that does not wait the
  same way, or has been silent for less than a second. After 30 seconds it stops in any case:
  that work may wait for this call. An abort or `close()` ends the wait; after `close()` the
  next host looks again. When chains that run side by side come to a new call before the one that
  was sent, and that one follows only after it, the call is stopped too.
- **What is known to be another call** is sent: one that has an approval or a question of its
  own on record from before.
- **What a failed step sent** counts as not come to for what that step does when it is tried
  again, and not for the steps beside it. A call that the server refused was not sent. Without
  storage the same holds for the tries of one run.
- **It ends the turn**, also out of the tool of a model, which is not told: it would call the
  tool again. Code cannot catch its way out of it: what a step or a tool makes of it is no
  result, and it starts nothing more (`23a-step-level-resume` § Steps that a tool runs). That goes
  for `close()` too, in a turn on record.
- **After that** the turn waits for a decision (`23-durable-execution` § Versions), and the
  messages after it wait too. `continue` says that these are other calls: the run that follows
  goes past all that code sent in earlier runs, and past all that a tool or a `step.call` left
  (`23a-step-level-resume` § Actions that no step came to), whichever the turn had stopped at. It is
  noted for each call that was sent (`…/passed:`), so the runs after that one go past it too. The
  very same call still goes out under its first key. What the run after a `continue` sends itself
  can stop a later one, or a retry. So what the code did beside the call that stopped it goes out
  again too, if its arguments change: `reason` names the first of those calls and says how many there
  are, and `calls` in `harness.listStuckRuns()` has all, those of unknown outcome first. `restart` runs the turn from the top, with every payment, and
  `abandon` drops it. Nothing of the turn counts for the next one.
  Whether that one went through is for a person to find out from the service, by its `key`.

This is for operations that code calls as tools (`tool.execute()`, `invokeTool`). A
`step.call` that code starts is a step, and is found again as one
(`23a-step-level-resume`). To make changing values in a recorded step is right for both.

An operation that a model or an ACP agent is given as a tool is not covered, whatever it is
declared to do. Its key has the id of the tool call in it. A call that was cut off is sent
again under the same key when the turn goes on with that call. When code tries the step around
the model or the agent again, or an agent starts anew after its host died, the call is made
anew, with a new id and so a new key. It is then sent without a question, also for `once`.

An operation that must not happen twice is given to them as a tool whose code runs it as a
`step.call`. That step is found again: with `once` it goes on under its first key, or with the
result on record, and any other operation with a lasting effect that was sent and has no result
for this call is refused, which the model or agent sees as the tool's error
(`connection_outcome_unknown`). Such a tool need not be `durable: true`. If it is, the tool and
the step in it count as one action, but a person is asked about the tool's call first, also
where `once` lets the step go on by itself. An `allow` is for the tool alone: the step still
refuses an operation without `once` that may have been sent.

## Errors

Setup and validation (`NoeticConfigError`):

| Code | When |
|---|---|
| `CONNECTION_UNKNOWN` | A handle, node or trigger names a connection the harness does not have, an allowlist one neither the harness nor the turn has, or a pick by name (`connectionTools('x')`, `{ "connection": "x" }`) one the turn cannot see when its tool set is built. |
| `CONNECTION_UNSATISFIED` | A connection does not offer what is required. `missing` says which: a profile or extension version, an operation, an event, or a sense (spec 37). |
| `CONNECTION_NOT_ALLOWED` | A document asks for more than its allowlist grants — a manifest, a `{ "connection" }` tool entry or its `ops`, or an MCP server the `mcp` allowlist does not grant — or sets a setup field reserved to the host. |
| `CONNECTION_INVALID` | A manifest entry, handle, harness entry or `mcp()` configuration is malformed: an unnamed list entry, a header or environment variable given twice, `auth` with an `Authorization` header, a `connectionTools()` name that is not a connection name, a document `{ "mcp" }` entry whose key and name disagree, a record key that disagrees with `mcp({ name })`, a turn or step entry with `pool`, or a function-form `tools` returning a connection nothing attached, or a document naming an MCP server when the `mcp` allowlist has no `provider`. |
| `CONNECTION_NAME_TAKEN` | An entry names a connection its scope or an outer one already attaches with a different provider or options, or one another `acpAgent` step of the turn attached under another `subprocess` name. |
| `CONNECTION_TOOL_COLLISION` | Two operations would reach the model under one tool name. |

Run time (`NoeticError` kinds):

| Kind | Payload | When |
|---|---|---|
| `connection_unavailable` | `connection`, `reason` | Disconnected, its pool stayed full past `waitMs`, or an event stream it was waiting on ended. |
| `connection_failed` | `connection`, `op`, `error` | The server refused or failed the operation; `error.code` is from spec 36 § Errors. |
| `connection_ref_invalid` | `connection`, `reason` | A ref was not issued here, belongs to another connection than the call's target, or is stale. |
| `connection_secret_refused` | `connection`, `op` | A secret was used outside a `sensitive` field or by the model. |
| `connection_input_required` | `connection`, `request` | A long-running operation asked a question nobody could answer. |
| `connection_resume_refused` | `connection`, `reason` | A resumed run's connection was replaced and cannot safely be driven again (§ Durability). |

Framework events on `getFullStream()`: `connection_changed` (state, identity,
lease), `connection_event` (an event received), `connection_task` (progress of
a long operation), `stream_changed` (a gap or an ended event stream), and
`trigger_unobservable` (a trigger that can hear nothing from a connection it
matches, § Observed connections).

---

## Under the hood

The rest of this spec is for people writing providers and for understanding
durability. Workflow authors do not need it.

### Packages

```
@noetic-tools/core ────────→ @noetic-tools/types   (contract)
@noetic-tools/mcp ─────────→ @noetic-tools/types   (+ MCP SDK)
@noetic-tools/agent-plugins → @noetic-tools/mcp, @noetic-tools/types
@noetic-tools/profile-* ───→ @noetic-tools/types   (+ the profile each extends)
@noetic-tools/verify ──────→ @noetic-tools/types   (+ open-verification)
@noetic-tools/platform-node → @noetic-tools/core   (file artifact store, webhook receiver)
```

`@noetic-tools/core` never imports `@noetic-tools/mcp`, the MCP SDK, a profile
package or `@noetic-tools/verify`; it receives providers, profiles and a
verifier from the caller. Only `@noetic-tools/mcp` imports the MCP SDK.
`@noetic-tools/agent-plugins` turns each plugin MCP server into an `mcp()`
connection entry with `expose: 'call'` (`pluginConnections()`), which a host
attaches to the harness or a turn, so a plugin's tools and a configured
server's tools share one registry, one naming rule and one set of gates. `.sentrux/rules.toml` enforces each boundary and gives each package a
layer.

### The provider contract

```ts
interface ConnectionProvider {
  connect(opts: ConnectOptions): Promise<ReadonlyArray<Connection>>;
  /** Present on providers that can back a pool. */
  provision?(setup: Record<string, unknown>, opts: ConnectOptions): Promise<Connection>;
}

interface Connection {
  readonly id: string;
  readonly manifest: ConnectionManifest;         // profiles, extensions, operations, resources, events
  readonly identity: ConnectionIdentity;         // OVP subject
  call(op: string, args: unknown, opts: CallOptions): Promise<CallResult>;
  read(resource: string, opts: { signal: AbortSignal }): Promise<unknown>;
  listen(req: ListenRequest): EventStream;
  readonly tasks: ConnectionTasks;
  reset?(opts: { signal: AbortSignal }): Promise<void>;
  onChange(listener: (change: 'manifest' | 'identity') => void): () => void;
  readonly closed: Promise<{ reason: string }>;
  release(): Promise<void>;
}

interface ConnectionIdentity { surface: string; instance: string; epoch?: number }
```

`ConnectOptions` carries `redact(value)`: a provider calls it with every
credential it holds (a bearer token, an OAuth token), and the harness scrubs
that value as it scrubs resolved secrets. It carries `subprocess` too, a
`SubprocessChoice` holding the harness's subprocess adapters
(`08-runtime` § Named Adapters), which `mcp()` hands to its `spawn`. For an
entry an `acpAgent` step lists in its `tools`, the choice also names the
adapter that step names (`subprocess: 'builder'`), so a stdio server started
with `spawn: agent.spawn` runs beside the step's agent. One entry is one
connection, started in one place: a second `acpAgent` step that lists it
under another `subprocess` name fails the turn with `CONNECTION_NAME_TAKEN`.

Each `ConnectionOperationInfo` in a manifest may carry `annotations` — the
server's hints about the operation: `title`, `readOnlyHint`,
`destructiveHint`, `idempotentHint`, `openWorldHint`. `mcp()` copies them from
the MCP tool's `annotations` (a malformed hint is dropped, not the tool). They
are claims, not guarantees: a host may use them to choose a default `policy`
(a read-only operation allowed, a destructive one approved), but the gates
never trust them in place of a `policy` or a profile's `guarded`. A `destructiveHint: true`
only adds care: it counts as a lasting effect for both `step.call` (pending entries, unknown-outcome holds, flow-version checks) and code calls (stopping before repeating the operation with other arguments, § Gates). Omitting annotations (or `readOnlyHint`) does not mark an operation as having lasting effects.

An operation may also carry `ui`: the server's own interface for it.
`resourceUri` names the page that shows its result, and `visibility` who may
call it — `'model'`, the page (`'app'`), or both; absent means both. An
operation a model may not call is in no model tool, no `<name>_ops` listing and
no workflow planner's prompt, and a model-written observation plan may not name
it. A document that calls it itself does not negotiate (§ Negotiation), and gate
1 refuses a call to it from a model or a document, whatever the allowlist's globs
match. The host's own calls may still use it: a step its code wrote, or a node of
a document it wrote whose arguments a host function gives.

`CallOptions.toolCallId` is the id of the tool call a model's tool ran for, so a
provider can tie what it keeps to that call. A step that runs such a tool itself
has no call, and gets an id of its own. It is absent for `step.call`.

`createInMemoryConnection()` implements the whole contract as scripted
functions, events and tasks for tests; given `provision`, it also backs pools.

`mcp()` implements it over MCP: tools for operations, resources for reads, the
[Tasks extension](https://modelcontextprotocol.io/seps/2663-tasks-extension)
(SEP-2663) for long operations, and the
[Events extension](https://github.com/modelcontextprotocol/modelcontextprotocol/pull/3415)
(SEP-3415) for events. It reads a server's profile declaration (spec 36 §
Declaring a server) during capability discovery and checks the server's tools
against it; a server whose tools contradict its declared profile is marked
unavailable. A server with no declaration is a connection with no profile: its
tools pass through as operations, and the events it lists (`events/list`) are
its events, described as the server describes them (name, description,
`replay`, payload and argument schemas, thread), all but `identity.changed`,
which is the bridge's own. When such a server's event list cannot be read it
connects with no events, and one that listed its events before keeps those. It has no reads or verification, and its identity is
the MCP session.

#### Protocol versions and transports

`mcp()` speaks MCP 2026-07-28, 2025-11-25, 2025-06-18, 2025-03-26 and
2024-11-05, over stdio, Streamable HTTP, a caller's own transport, and, for
2024-11-05, HTTP+SSE. `protocolVersions` narrows the list. A 2025-03-26 server
may answer in JSON-RPC batches. The bridge reads them, and sends none.

2026-07-28 has no handshake, so the bridge asks for the server's versions first
(`server/discover`). A server that does not know the question is opened with
`initialize` on the same connection. One that closes the connection over it is
opened once more, with `initialize` alone. A local server that ignores the
question holds up its first connect by at most four seconds, and later ones not
at all. The bridge never changes transport by itself.

Before 2026-07-28, a remote server that no longer has the session answers 404. The
connection then ends, and the harness opens another. The request that found out
is not sent again. A connection that ends otherwise tells the server its session
is over.

`McpConnection.server` says which server answered: `protocolVersion`, `name`,
`version`, `instructions`, `capabilities`, and `answers` (§ What a server asks).

An older server sends its change notifications unasked. A 2026-07-28 server
sends them on a `subscriptions/listen` stream, which the bridge keeps open for
the lists the server announces changes to and for every subscribed resource. A
stream that drops is opened again, later each time if it drops at once, and
everything it covered then counts as changed. `subscribeResource` resolves once
the server confirms the resource, and fails if it does not.

On 2026-07-28 Streamable HTTP, an argument a tool or event type marks
`x-mcp-header` is sent as an `Mcp-Param-*` header too. One that marks it wrongly
is left out of the connection.

#### What a server asks

A server may ask for a form, a link to be opened, a model's reply, or folders to
work in. The caller answers through hooks:

```ts
mcp({
  name: 'drive',
  type: 'http',
  url: DRIVE_MCP,
  answer: {
    form: async ({ params, from, signal }) => ({ action: 'accept', content: await ask(params, from, signal) }),
    url: async ({ params }) => ({ action: (await openLink(params.url)) ? 'accept' : 'decline' }),
  },
});
```

`answer` takes `form`, `url`, `sampling`, `samplingWithTools` and `roots`. A
server is told only of the kinds that have a hook. `samplingWithTools` gets the
tools the server wants the model to have, and returns the model's pick without
running it. It takes requests with no tools too when there is no `sampling`. A
request with tools never goes to `sampling`. When the folders change,
`announceRootsChanged()` tells an older server; a 2026-07-28 server asks each
time it needs them. The bridge never asks a person or calls a model
itself. A question for a kind with no hook fails the call as `unsupported`. A
hook that throws refuses the question: a 2026-07-28 call fails as `cancelled`,
an older server is sent an error without the hook's own words, and a task is
cancelled.

A 2026-07-28 tool call that took an answer and asked again may have acted on the
answer. If it then ends with no result (a hook throws, the rounds run out, the
request fails), it fails as `outcome_unknown`, with the code it would have had in
`details.originalCode`. So does one whose reply to an answer cannot be read. A
tool error the server returns keeps its own code: the server knows what it did.

A task is polled, and on 2026-07-28 the bridge also listens for
`notifications/tasks` while it waits for the result, so it hears of a change
before the next poll.

An answer to a task goes again for as long as the task still lists the question,
unless the server refuses it three times, which cancels the task. The hook is
asked once.

`signal` aborts when nobody waits for the answer any more: the server withdrew
the question, or the caller gave up every request the question may interrupt.
The bridge then stops waiting for the hook, whether or not it heeds the signal.

How the answer goes back depends on the server, and `route` tells the hook:

| `route` | When | The answer |
|---------|------|------------|
| `'new-request'` | A 2026-07-28 server ended the call to ask | A new `tools/call` with `inputResponses` and the server's `requestState`. The tool is called again. |
| `'open-request'` | An older server asks while the call is open | Goes back to the open call. The tool is not called again. |
| `'task-update'` | A task is waiting | A `tasks/update`. |

`from` is the request that asked: its kind, name, round, idempotency key and
tool call id. An older server does not say which request it asks for, unless it
names a task. Then `from` is absent, and `open` lists the requests open at the
time. The bridge does not guess, even when one is open.

A caller that must record each send passes `beforeSend` to `call()`,
`getPrompt()` or `readResource()`. It is awaited before every send, the first
included, with the method, the round and the parameters. A throw stops that
send, and the call rejects with it. The idempotency key of round *n* is the
call's own key with `#n` after it, so a server that honors keys tells the rounds
apart and still knows a repeated one. `returnInputRequired: true` runs no hook:
the call answers `{ status: 'input_required', round, inputRequests,
requestState }`, and a later call, on any connection to the server, goes on from
it with `resume`. A server gets ten answers.

While a hook answers an open request, no request of that session times out,
until the requests that were open when the question came have all ended.
`pauseTimeouts()` does the same for a caller, until the function it returns is
called.

#### One send for each tool call

The bridge sends a `tools/call` once. A sign-in renewed after a 401, a wider
scope asked for by a 403, a redirect, a timeout and a dropped connection all end
the call with an error; the caller decides whether to call again. So that a 401
is rare, an access token known to have ended is renewed by a harmless request
before the call, one for all the calls that need it. A server that redirects its other messages is sent tool calls
at the new address directly.

`error.details.delivery` says whether a failed request may have run:

| `delivery` | Meaning |
|------------|---------|
| `'not_sent'` | It never left. |
| `'refused'` | The server turned it away before running it: a 307 or 308, or a 4xx other than 408. |
| `'answered'` | The server answered it with an error, or with something unreadable. |
| `'unknown'` | It was sent, and nothing says whether it ran: no answer, a 408, a 5xx, or a 301, 302 or 303. |

A server that wants a link visited before a call (`-32042`) is
`permission_denied`, with the links under `details.elicitations`.

#### Resources, prompts and completion

A profile's reads stay the only `read()`s, and only they reach the model. The
rest of what a server offers is on the `McpConnection`, for the host:

- `listResources`, `listResourceTemplates`, `readResource(uri)` and
  `subscribeResource(uri, listener)`, for any server and any URI;
- `listPrompts`, `getPrompt(name, args)` and `complete(request)`;
- `onNotification(method, handler)`, for any notification, among them the
  prompt list's changes and the log lines `logLevel` asks for;
- `onProgress` on a call.

Contents and prompts come as the server sent them, neither admitted nor
scrubbed.

#### A server in the host's process

`@noetic-tools/mcp/server` serves an MCP server in memory:

```ts
import { inMemoryServer, McpServer } from '@noetic-tools/mcp/server';

const notes = inMemoryServer(() => {
  const server = new McpServer({ name: 'notes', version: '1.0.0' });
  server.registerTool('add', { inputSchema: z.object({ text: z.string() }) }, addNote);
  return server;
});
mcp({ name: 'notes', transport: notes.transport });
```

Each connection is a session with a server of its own from the factory, so what
sessions share is closed over. It speaks every version `mcp()` does, and has
tools, structured results, images, tasks (`TasksExtension`), progress,
cancellation and change notifications as any MCP server has. Every message goes
through JSON. `servers` holds the open sessions' servers, to announce changes
on, and `close()` ends them.

#### MCP Apps

`mcp()` reads the [MCP Apps extension](https://github.com/modelcontextprotocol/ext-apps)
(`io.modelcontextprotocol/ui`). A tool's `_meta.ui` becomes its operation's
`ui` (the older `_meta["ui/resourceUri"]` key is read too); a malformed part is
dropped, not the tool. An app page is never a read: a `ui://` resource of the MCP
Apps MIME type, or one a tool names, unless a profile the server declares reads
it. The rest is opt-in and
stays on the `McpConnection`, for a host that renders apps:

- `enableUiExtension: true` advertises the extension with the MIME type
  `text/html;profile=mcp-app`. For a server that has a UI but no declaration it
  also lists that server's resources, at most five pages under a deadline of
  their own; a list that cannot be read leaves the pages last listed and never
  fails the connection.
- `uiResources` is the listed `ui://` resources by URI, with their checked
  `_meta.ui` (`csp`, `permissions`, `domain`, `prefersBorder`; other keys as sent).
- `readUiResource(uri, { signal })` reads one that a tool names or the server
  listed, and refuses any other URI as `undeclared`.
- `includeRaw: true` on `call()` and `tasks.result()` returns the MCP result as
  `raw` beside the output.

Pages and raw results are as the server sent them: the harness neither admits
nor scrubs them. Rendering an app, its frame's sandbox, and calls its page makes
back are the host's; the host checks `ui.visibility` includes `'app'` before it
makes one.

### Connection registry

Steps, tools and documents never hold a provider's `Connection`. They resolve
connections by name through the harness's registry when they run, which wraps
each one with the gates, refs, blobs, secrets, identity tracking,
reconnection and pool leases. A turn attaches its own entries to the same
registry under its root context (`attach(root, entries)`), and `detach(rootId)`
releases them; a name resolves to the harness's entry first, then to the one
the caller's turn attached. A step that runs after a reconnect therefore uses
the new connection, and nothing can reach a server around the harness.

### Negotiation

A handle's or manifest entry's requirements are semver ranges for a profile
(which imply its parents' ranges, spec 36) and its extensions, plus the
optional operations, events and senses derived from use. An operation a document
calls with its own arguments must also be one a model may call (`ui.visibility`),
so a document that asks for one kept for the server's page is refused before its
first call on that connection. A named sub-workflow's calls (`ref`) are not part
of it: gate 1 refuses such a call when it is made. They are checked when
the harness starts for its own graph, and before a root executes for documents
and for any other step `run()` is given (after the providers connect). A root
counts as negotiated only once every connection it needs was checked: one
whose connection was down, or whose pool has provisioned nothing yet, is
checked again on its next run, and meanwhile fails at the step that uses it. A
pool is checked against the manifest of a connection it provisioned with no
setup — a `warm` one, or any provisioned on demand without one. A provider may
answer a setup with a different manifest, so a need whose handle passes a
`setup` is checked only when its lease is acquired. Every lease is checked again
when it is acquired. When a connection's manifest changes (a server upgrade), it is
renegotiated; tools change at the next turn, never mid-turn, and a connection
that no longer satisfies what uses it becomes unavailable.

### Pools and leases

A pool's provider implements `provision`. A lease is held by one run or one
parallel path and is never shared with another. The holding harness renews it
every 15 s; one not renewed for 2 min is reclaimed, so a crashed process frees
its browsers, and a process that resumes within that time keeps the same lease.
A lease's record in the harness `StorageAdapter` names the run that holds it, so
`harness.forget()` of the run releases a lease still held and deletes the records
a crashed process left (`23-durable-execution` § Forgetting).
Setup fields a profile marks `hostOnly` — the command or path of an app — come
only from the pool's own `setup`, never from a workflow.

### Refs and blobs

A ref is `{ $ref: { connection, kind, id, seal } }`. `seal` is an HMAC over the
rest, the issuing thread and, for refs a profile marks volatile (elements,
windows), the connection's identity instance. The harness checks it on the
way out, so a ref cannot be forged, used from another thread (spawned children
and parallel paths share their parent's thread), or reused after the thing it
pointed into was replaced. Signing keys live in the harness `StorageAdapter`
and rotate with an overlap, so refs survive a restart. Refs a profile marks
`public` — a channel id a person can type — skip the thread check.

The bridge stores every binary MCP content block in the artifact store and
replaces it with `{ $blob: { uri, mimeType, bytes, sha256 } }`. Blobs are
scoped like refs, and blobs a profile marks sensitive (a stored session) are
never rendered to the model.

### Secrets

The harness resolves a secret through `environment.secrets` immediately before
sending the call. Before any output, event, read or text artifact is stored,
traced or shown to the model, the harness replaces every resolved secret value
in it — and every credential a provider registered through
`ConnectOptions.redact`, and their URL-encoded and base64 forms — with
`"<redacted>"`. A connection's unavailable `reason` is scrubbed the same way. Pixels
cannot be scrubbed; profiles require servers to mask sensitive fields on
screen.

### Events

`mcp()` receives events over the Events extension (SEP-3415), which is in beta.
Its names and shapes are in one file, `packages/mcp/src/events-wire.ts`, checked
against the commit `EVENTS_SPECIFICATION_COMMIT` names. Each event type
in `events/list` names the delivery modes it offers; the bridge uses the first
of webhook (`events/subscribe`, when given a webhook receiver), push
(`events/stream`) and poll (`events/poll`) among them, and callers never see
the difference.

- **Poll.** The bridge polls from the last cursor, at once while the server says
  `hasMore`, else after `nextPollMs` and never sooner than `pollIntervalMs`. A
  page has one cursor, for all its events.
- **Push.** `events/stream` stays open. `notifications/events/active` confirms
  it, and every notification names its stream by the request's id. A heartbeat
  carries how far the server has read. A stream silent for three heartbeat
  intervals is taken as dead and ends, and the listener opens it again from its
  cursor.
- **Webhook.** The bridge makes a secret, subscribes with `delivery: { mode:
  'webhook', url, secret }`, answers the server's verification challenge, and
  subscribes again halfway to each `refreshBefore` (never sooner than a
  second), naming the cursor it has read to, so a server that lost the
  subscription picks up from there, and recording the cursor each answer
  reports. Deliveries are verified (Standard Webhooks
  signature, five-minute timestamp window; duplicate delivery ids are dropped
  for a listener that does not store its events). A delivery
  that arrives before the server has answered `events/subscribe` is answered
  503 and taken when it comes again. `events/unsubscribe` names the
  subscription by event, arguments and url.

A listener that stores its events (`ListenRequest.stores`, as a trigger does)
gives the stream `checkpoint`, which records a cursor that came on its own:
the place a subscription starts from when the listener had none, a heartbeat's,
a poll page's. A cursor is recorded only behind the events before it. When an
event is not stored the stream ends without recording any later cursor (a
webhook delivery is answered 503 first), and the listener listens again from
its cursor, as a trigger does when any source's event is not stored.

A server that started later than the cursor asked (`truncated`, or a webhook
`gap`) shows as a `gap` on the stream, `from` the last cursor read `to` the
server's, each null when it is not known. A subscription the server ended — a
JSON-RPC error on poll, `notifications/events/terminated` on push, a
`terminated` webhook body — shows as `terminated` with the server's reason,
which is how a revoked grant arrives.

An event reaches the harness as:

```ts
interface ConnectionEvent<T = unknown> {
  id: string; type: string; time: string; payload: T;   // SEP-3415 eventId, name, timestamp, data
  cursor: string | null;
  connection: string;                                     // stamped by the harness
  actionId?: string;                                      // the action it is attributed to
}
```

Two kinds of listening use it:

- **Waits** (`step.wait`, verification windows) listen in memory for the
  life of the step, from the moment the server confirms the subscription.
  They buffer up to 1e4 events; overflow drops the oldest and records a gap,
  which verification reports as a blind spot.
- **Triggers** listen for the life of the harness. The runner writes matching
  events to its inbox before advancing the cursor, and delivers them as turns
  with message id `<connection>:<trigger>:<event id>`, which a replay keeps. It
  keeps a receipt when the turn completes or parks, and deduplicates per trigger
  and event id, as SEP-3415 scopes deduplication.

### Durability

**Idempotency keys.** Every call carries a key derived from the run and the
step's ledger key, or for a model tool call `<execution>:tool:<step path>/round#<n>:<callId>`, as
`_meta["tools.noetic/idempotency-key"]`. `callId` is
`ToolExecutionContext.callId`: the model's call id on `callModel`, and the
agent's own call id for a call an ACP agent makes through the tool bridge, so
the two paths give the same key. The bridge refuses an agent call id already
used in the session. An agent call the agent neither named over MCP nor
announced takes `derived-<digest>` of the step's ledger path and the call's
order among the step's calls. A call that the code of a step or a tool makes has
the key `<execution>:tool:code-<hash of its place>` (§ Gates), not that of the
tool call it is part of, which can make several. Operations a profile marks `once` —
lasting effects such as posting a message or installing an app — must return
their original outcome for a repeated key instead of acting again.

A run's snapshot says that its keys are made this way (`keysByPlace`, spec 23).
If it does not, an earlier release may have begun the run, and have sent a call whose
result is not on record. Code that belongs to a tool call with an id then sends its
first call under the key that release used, `<execution>:tool:<step path>/round#<n>:<callId>`.
That release gave all calls of such code this one key, so a service may have dropped
the others as repeats. For code without such an id the key went by the order of the
calls, and cannot be told for certain. So each other call of either is asked about
first, also when the policy allows it, under a key of its own, and a warning says that
it may have been sent or dropped. A run on leased storage with neither a snapshot nor
a step on record sent nothing, and is not asked about. A run that has ended counts as
one of this version from then on, also on a context that the host keeps.

A call that code makes as a tool (`tool.execute()`, `invokeTool`) has its place and its operation on record from before it is
sent, if it is declared to have a lasting effect, until the run is over. That is how a
run that goes on knows of it. It has the arguments as they are, for the message that names them,
as a held call has, with a secret still as its name. It has no result: a call with equal
arguments is sent again under the same key. Without that note such a call is not sent: one of a
run that is over, or whose turn goes on elsewhere, sends nothing more.

**Pending entries.** A `call` saves an intent after approval and input checks
and before dispatch. It records the operation, arguments hash, identity and
idempotency key, and saves a task id as soon as the provider returns one.
The step keeps that intent until the completion ledger records its output.
A replacement replays a recorded output, awaits a known task on the same
surface, or retries a read under the connection's resume policy. A write
marked `once` can use the original key if the operation, arguments and
connection instance still match. The provider must return the original
outcome for that key. A call that was refused, or whose long operation failed,
is over: the step is sent with a new key when its code starts it again, also
on another host. To cancel a running operation is only to ask for it, and it can go
through all the same: until its provider says that it failed, the next try waits
for the same task and does not send the operation again. If a call
marked `once` went through and a step around it failed after that, the same call is
sent with the same key again, whatever input its steps have then
(`23a-step-level-resume` § Actions that no step came to). Without
storage the key has the arguments in it, as the step after a failed one can get
its number. Other unresolved writes, including writes whose provider
gave no usable response, raise `connection_outcome_unknown`. A leased turn
can cut and wake after a lost response when the pending record gives it a
safe way to recover the outcome. A `wait` records its cursor and deadline
when the subscription is ready. On resume it checks any saved match against
the current filter. A match that still passes can finish even after the
deadline.

**A call that waits on a long operation.** Once the operation has an id on
record, the call does not depend on the connection instance either: any instance
of the same surface waits on that id. Such a call is only waiting, so its turn
may park (`23-durable-execution` § Parked turns), and parking leaves the
operation running rather than cancelling it. A question the operation asks
(`input_required`) is held for a person (`08-runtime` § Held tool calls); only
where nobody can be asked does the call fail with `connection_input_required`.
When storage fails as the question is put on record, or as its answer is taken,
the turn ends and the operation runs on: the next run of the step waits for it
under the same id, and asks again.

**A wait that replays from a cursor.** A `wait` on an event whose manifest says
`replay: 'durable'` does not depend on the connection instance it began on. Its
pending entry is marked so, and any instance of the same surface picks it up:
it listens again from the recorded cursor until the recorded deadline. This is
what lets a parked turn (`23-durable-execution` § Parked turns) resume in
another process, where every connection is a new instance. Its recorded result
stands on the same grounds, so a run that has finished one such wait and resumes
in another process replays it, as long as the connection's surface is the same. A wait on a `live`
event follows the rule for a replaced connection below. An interrupted
live-only wait without a saved event that passes its filter reports
`connection_outcome_unknown`.

**A replaced connection.** If a connection's identity instance changed — the
browser restarted, the lease expired, the simulator was reset — results
recorded against it describe a world that is gone. Its determinism (spec 36)
decides, following OVP's resume strategy:

| Determinism | Resume |
|---|---|
| `replayPrefix: 'free'` | Discard the ledger from the first step that used the connection and run live from there. |
| `replayPrefix: 'costly'`, with `reset` | Reset the connection, then the same. |
| `replayPrefix: 'unsafe'` | Stop with `connection_resume_refused` until `harness.restore(id, { rerun: ['app'] })`. |

`rerun` belongs to the context that restore returns: it holds for that
context's run and ends when the run does, including a run that fails before it
executes. A restore that finds nothing grants nothing, and another restore of
the same execution without `rerun` is refused again.

Everything after the discarded point runs live too, model rounds included,
because its inputs came from the old connection. Calls marked `once` still
carry their original keys. An epoch change alone (a hot reload) keeps refs and
results.

## Future Considerations

### Proposal for durable tool identity and outcomes

An unanswered call needs a durable identity and evidence of when it could
have left the host. Three paths handle recovery differently today.

- A `step.call` writes a pending entry and records its result in the step ledger.
- Code calling a connection tool tracks calls by place and arguments. It
  checks changed arguments but allows the same place to run again.
- Direct model and ACP tools use a tool-call id that can change on restart.

Record the invocation id, provider instance, operation, arguments and key.
Distinguish waiting for approval, authorized but unsent, possibly sent, and
settled. Save the dispatch intent as late as possible. A crash between that
write and the network send is still ambiguous. Reuse a recorded result,
await a known task, and recover a matching `once` operation under its original
key. Keep the decision to retry separate from how completed effects, flow
versions, cassettes and ordinary code steps are replayed.

#### Proposed retry rule and 108 test cases

With no provider guarantee, stop on an unknown outcome unless the operation
explicitly declares `effects: false`, `readOnlyHint: true` or
`idempotentHint: true`. Either `effects: true` or `destructiveHint: true`
vetoes this retry. A payment may be additive and still charge twice.

Test all 27 hint combinations against four first attempts. Each cell lists
the expected behavior in order for a **proven interruption before send**,
**interruption after send**, **timeout with no reply**, and **definite refusal**.
R permits another attempt. U requires an outcome question where supported
or `connection_outcome_unknown`. The table assumes no explicit profile setting.

| readOnlyHint | idempotentHint | destructiveHint missing | destructiveHint false | destructiveHint true |
| --- | --- | --- | --- | --- |
| missing | missing | R U U R | R U U R | R U U R |
| missing | false | R U U R | R U U R | R U U R |
| missing | true | R R R R | R R R R | R U U R |
| false | missing | R U U R | R U U R | R U U R |
| false | false | R U U R | R U U R | R U U R |
| false | true | R R R R | R R R R | R U U R |
| true | missing | R R R R | R R R R | R U U R |
| true | false | R R R R | R R R R | R U U R |
| true | true | R R R R | R R R R | R U U R |

Exercise these restart cases before adopting the rule.

- **Approver still deciding.** Restore the open question and continue asking
  for outstanding decisions. An approved payment that provably never left can
  proceed once. A second delivery of the approval cannot authorize a second
  payment. Cut at every storage operation and during the provider call, as in
  `approver-asks.test.ts` and `approved-cut.test.ts`.
- **Call moved.** Restore a payment under another step or input in the same
  code after dispatch. Find the unresolved invocation by its durable identity,
  including when a model supplies a new call id. Apply the same retry rule as
  at the original place. Test intentional equal payments separately and count
  both requests and effects.

### Portable keeper cleanup

The POSIX keeper uses `/bin/ps` to discover detached descendants. Some slim
Linux images omit it. Read the process tree from `/proc` on Linux before
supporting those hosts.

### Other considerations

- Explicit `acquire`/`release` steps for connections whose lifetime does not
  match a run or a path.
- Starting work and waiting for it in separate steps.
- JSON `triggers`, so a document can carry its own standing triggers.
- Proposing the profile format and catalog upstream as an MCP extension.
- MCP sampling with tools, and telling a server that the caller's folders
  changed (`notifications/roots/list_changed`).
