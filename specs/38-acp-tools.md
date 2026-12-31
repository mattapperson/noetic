# 38 — Noetic Tools in ACP Agents

> **Depends On:** `02-step-variants` (Lazy, callModel tools), `08-runtime` (events, drains, steering, approval), `11-context-layer-system` (recall, store, after-call hooks), `10-observability` (spans), `26-json-workflow-runtime` (the `acp-agent` node), `27-acp-agent-steps` (ACP steps, sessions, permissions), `34-custom-items` (`decorateResultItem`, item schemas)
> **Exports:** `AcpTool`, `bridgedToolTitles`, `namesBridgedToolCall`, `geminiToolNameMatches`, `AcpToolCall`, `AcpToolResult`, `AcpToolHost`, `AcpClientHost.tools`, `AcpAgent.refusesTools`, `AcpToolRefusal`, `ToolBridgeAddress`, `StepAcpAgent.tools` (types); `step.acpAgent({ tools })`, `acpAgentTool({ tools })` (core); `AcpToolWiring`, `ToolBridgeAddress`, `ToolBridgeLaunch`, `antigravityToolWiring`, `claudeToolWiring`, `codexToolWiring`, `opencodeToolWiring`, `sessionToolWiring`, `BridgedPermissionCheck`, `antigravityBridgedPermission`, `claudeBridgedPermission`, `codexBridgedPermission`, `geminiBridgedPermission`, `geminiToolWiring`, `GeminiOptions.trustWorkspace`, `piToolWiring`, `DefineAcpAgentOptions.tools` (acp); the `pi-noetic-tools` extension and `noetic-pi` launcher (acp `src/pi/`)

---

## Purpose

One set of tools for models and coding agents. A `tool()` given to
`step.callModel` works unchanged when given to `step.acpAgent`:

```ts
step.callModel({ id: 'a', model, tools: [search] });
step.acpAgent({ id: 'b', agent: claudeCode(), prompt, tools: [search] });
```

The agent reaches the tools over MCP. Every call runs the `callModel`
tool-call pipeline, so for the same tool, arguments, layers, and approver, the
agent's model receives the exact string a `callModel` model would, and the host
records the same items, events, spans, approvals, and layer-state writes. The
step's context layers run around each agent turn as they run around each model
call (see Layers).

## Pieces

| Piece | Package | Job |
|---|---|---|
| Tool call pipeline | `core` (`runtime/tool-call.ts`) | `executeToolCall` — steering on raw args, validation, `needsApproval`, execution, stringify — and `createToolResultItem`. Shared by the `callModel` tool loop and the ACP tool runner. |
| Tool runner | `core` (`interpreter/acp-tools.ts`) | Builds the tool listing and implements `AcpToolHost.call` with the step's `ctx`, layers, and event bridge. |
| Contract | `types` | `AcpToolHost` on `AcpClientHost.tools`; `AcpAgent.refusesTools`; `SubprocessLink.reach`. Core never imports `acp`. |
| Tool bridge | `acp` (`tool-bridge.ts`, `tool-wiring.ts`, `tool-permissions.ts`) | Starts the server for a connection, applies the agent's settings, answers the agent's permission requests for bridged tools. |
| MCP server | `acp` (`mcp/server.ts`, `mcp/node.ts`) | `tools/list` and `tools/call` over the host, on `@modelcontextprotocol/server`; loopback streamable HTTP on `@modelcontextprotocol/node` (hono, no express). MCP 2026-07-28 only (§ Protocol version). `node.ts` needs `node:http`, so the bridge loads it on first use and the `.` entry stays runtime-neutral. |

## Protocol version

The bridge speaks MCP 2026-07-28 and nothing older. It answers `server/discover`,
opens no session and takes no handshake: every request names its version and
is answered alone, always on an event stream. A request that names another version, or opens with
`initialize`, gets HTTP 400 with the `UnsupportedProtocolVersion` error (`-32022`)
listing the version it has; `GET` and `DELETE` get 405. There is no fallback, so
an agent whose MCP client is older reaches no tools. A remote runner and its host
run the same release: the runner's keeper and pi extension are part of this protocol. The bearer token, `Host`,
`Origin` and path are checked before the protocol is.

An agent cancels a call by closing its response, so everything between the agent and
the bridge must pass on a hang-up, and must not make one. The keeper's port and a
remote runner's close their request to the bridge when the agent closes its own.
When a call instead moves to another host (§ Handing a call over), or
a runner's link drops, the request to the first host's bridge is left open and its
answer unread: closed, it would read as the agent cancelling, and drop a held
call that is the next host's. That bridge's own closing ends it. When the
connection is lost before the agent answers its prompt, and no host can reach the
agent again, the step cancels the turn's calls itself: a held one would otherwise wait for a person on behalf of an
agent that is gone.

## Tool listing

Each tool becomes one MCP tool:

- **Name** — `sanitizeToolNameForWire(tool.name)` (`[A-Za-z0-9_-]`), the name a
  model sees. Two tools with the same wire name are `ACP_TOOL_NAME_COLLISION`.
- **Input schema** — `resolveWireJsonSchema`, as for a model. A schema whose
  root is not an object is carried as `{ value: <schema> }` (MCP requires an
  object root) and unwrapped before validation.
- **Title** — `tool.acp.title` when it is a string.
- **No output schema** — an MCP client must validate `structuredContent`
  against one; Noetic never validates tool output.
- **`_meta`** — `anthropic/alwaysLoad: true` and
  `anthropic/maxResultSizeChars`, so Claude Code lists the tool up front and
  hands the model its whole result.

The listed set is what a `callModel` step's model may call, with the same
`tools` semantics:

- `tools: []` — none;
- `tools` given — those tools, and each listed connection entry's or pick's
  tools as the turn built them (`<name>_<op>`, `_ops`/`_call`, merged profile
  tools), each cut to what the step picks as a `callModel` step's are (a
  merged tool's `target` enum and routing reach only the picked connections;
  `35-connections` § Step tools), plus the context layers' tools when the run
  has no unified tool set;
- no `tools` — every tool the run offers (the unified tool set, connection
  tools included but for connections only other steps list, or the layers'
  tools when there is none).

The first tool of each name wins, as in the `callModel` set. An `acpAgentTool`
never reaches the step it runs: the agent calling it would wait on its own
session. With no `tools`, an agent that refuses tools (`refusesTools`, set only
for an agent attached through a transport) gets none rather than failing.

An object root is listed as is. Any other root — a scalar, an array, a
nullable, or a union (Anthropic rejects `oneOf`/`anyOf`/`allOf` at the top of
a tool schema) — is wrapped, with its `definitions`/`$defs` lifted to the
wrapper and `$ref`s into the old root moved with it, so every ref resolves.

Server tools (`ServerToolSpec`) are `ACP_SERVER_TOOL`: only a model provider can
run them. Eager `tools` are checked when the step is built,
getters when it runs.

## A call

`AcpToolRunner.call` queues calls and runs one at a time, in arrival order, as
the `callModel` loop does. For each call:

1. Hold for a drain (`drainsOf(ctx).hold`), and resolve the `callId` (below).
2. If the step is aborted, an earlier call's pipeline has thrown, or the agent
   cancelled the call before it started, answer `Error: the step was cancelled
   before this tool call ran.` and run nothing — the `callModel` loop likewise
   starts no call once aborted or failed.
3. Emit `tool_round_started { round, toolCount: 1 }`.
   ACP exposes no model rounds, so each call is its own round, numbered from 0
   per turn.
4. Open a `tool.call` span under the step span (`tool.name`,
   `tool.needs_approval`, `tool.approval`).
5. Report the call on the stream of the agent that owns it (spec 27 § One
   record per call): its `function_call` item with the arguments it runs with,
   then `tool_call_started { name, callId }`.
6. `executeToolCall` with the step's `ctx`, harness, and layers.
7. Build the `function_call` and the `function_call_output`
   (`createToolResultItem`, validated against the harness's item schemas
   extended by the tool's own, as in `callModel`; `decorateResultItem`).
8. Emit `item_appended` (unfiltered), `tool_call_completed { name, callId, error,
   output }`, and `tool_round_completed`.
9. Answer the agent: one `text` part holding the output, `isError` from `error`.
   A tool with no result (`undefined`) reaches the agent, like a model, as an
   empty string.

`callId` is the agent's own id for the call, so events, the approver, the span,
the items and a connection tool's idempotency key (`<execution>:tool:<callId>`,
through `ToolExecutionContext.callId`) carry the id the agent's own records use:

1. from the MCP request `_meta` when the agent sends one
   (`_meta["claudecode/toolUseId"]` from Claude Code, `_meta.callId` from
   Codex); it equals the `toolCallId` of the agent's ACP `tool_call`;
2. otherwise from the first unclaimed `tool_call` the agent announced for the
   tool — by exact bridged title (opencode) or by Gemini CLI's id
   `mcp_<server>_<tool>__call_<n>` (`namesBridgedToolCall`). The call arrives over MCP and
   its announcement over ACP, so a call that beats its announcement waits
   50 ms for it;
3. otherwise `derived-<digest>` of the step's ledger path and the call's order
   among the step's calls, which a resumed step repeats (`35-connections`
   § Durability).

An agent id already used in the session is refused: the call does not run and
the agent gets an error result, so one id never keys two calls.

### Replay

On a durable run each call is recorded in the step ledger as it finishes,
beneath the step's entry. Calls without an agent ID use these paths:

```
<step path>/bridged:<wire name>:<hash of the arguments>#<n>
<step path>/prompt:<guidance number>/bridged:<wire name>:<hash of the arguments>#<n>
```

`<n>` is the call's place among calls in that prompt with the same tool and
arguments. When the agent supplies an ID, the bridge stores it with the prompt
and uses it to find the receipt, approval or tool intent. After reattachment,
the same ID and input in the same prompt get the saved result. If a receipt
or intent from that prompt matches the input but either side lacks a call ID,
the step reports `acp_outcome_unknown`. A new guidance prompt can make a call
with the same tool and arguments. Reusing an ID from an earlier prompt still
refuses the call. Running prompts saved before prompt scoping keep their
original call records. The step's own entry prunes its receipts when it lands.
The bridge stops taking calls between prompts and binds the next prompt's
records when dispatching it. A queued call keeps the binding it arrived on.
While attaching to a guidance prompt, the bridge can return an exact stable
receipt for that prompt. During collection it refuses a call whose identity
could belong to an earlier prompt. An adapter that can prove which prompt
originated a request may set `AcpToolCall.promptId`. A different prompt ID is
refused and a matching one limits the identity check to the active prompt.

A tool's `durable` setting means what it means in `callModel`
(`23a-step-level-resume` § Tool calls in a round): unset records the call,
`false` records nothing so the call runs again, and `true` also writes an
intent record before the tool runs, so a call the host died inside is held as
`outcome` on resume instead of repeated.

The same key, as `acp:<record path>`, is the id of the call's durable records:
its held record (`HeldCall.callId`), a durable tool's intent, and its
idempotency key (`<execution>:tool:acp:<record path>`). The approver, the
events and the items keep the agent's id.

### Handing a call over

The agent makes a call once, and its MCP client waits on that one request. So
when the host answering it goes away, the keeper keeps the agent's request open
(`27-acp-agent-steps` § A local agent outlives its host) and sends it to the
next host's bridge with the header `x-noetic-redelivered`. The bridge answers it
as any other request, since no request depends on an earlier one, on the stream
the agent still reads. The call carries
`AcpToolCall.redelivered`. It can arrive while the new host is still attaching:
where the turn was on a guidance prompt, it waits until the host knows which
prompt it collects.

What happens to it depends on what the first host recorded:

| The first host's record | On the next host |
|---|---|
| the call's result | the agent gets that result |
| the call was held, or had not started | it is held again, or runs |
| a `durable: true` tool had started | held as `outcome` for a person |
| another tool had started, or no record can say | not run again: the agent gets an error saying that the outcome is unknown and to check before repeating it |
| the tool is `durable: false` | it runs again |

The record of a call says whether its tool's body is running: it is written
before the body starts and again when the body asks to be held. This is stricter
than a `callModel` round, which repeats a cut call with the same idempotency
key: there the framework repeats its own round, while here the agent can look
for itself what the call did.

A host that lets go of a turn (`27-acp-agent-steps` § Stopping and letting go)
answers none of its calls and closes none of their holds: they are the next
host's. A shared session (`session.reuse`) has no next host, so its calls are
answered. A call the agent cancels meanwhile, by closing its request, is dropped.

### Held calls

A bridged call that is held, for approval with no approver, by a tool that
returned `hold()`, or as a durable tool's unknown outcome, waits inside the
bridge until a decision passed to `harness.execute()` answers it, then goes on with the answer. The wait also ends when the agent gives up on the call (its request is cancelled): the hold is dropped and the agent is told the call was cancelled. The
turn does not park: the agent's process is waiting on the call, also when what
waits is a step that the call's tool runs. Event:
`tool_call_held`. The record is under the call's replay key, so an answer given
while the host was down is found when the resumed agent makes the call again.

A call the agent cancels while it runs, or one still running when the agent
ends its turn, runs to completion and is recorded: the turn ends only once the
runner is idle, as an in-flight `callModel` call belongs to its aborted round.
Tools take no abort signal. A turn that leaves its agent to another host (it lost the
lease, or was cut) waits for no call: the
tool's body may run on here, but the turn is the next host's, and the agent never gets
what the tool returns here. A cut turn still waits when its agent has already answered and
no host can reattach to it, because that answer can only be recorded here.

If the pipeline itself throws — a result item that fails its schema, a layer
hook configured to throw — rather than the tool, the agent gets an
`Error: <message>` result, the turn is cancelled, and the step fails with that
error once the turn unwinds, as a `callModel` step fails on it.

When the turn ends the runner is unbound: a late call answers
`Error: unknown tool '<name>'`, and a late pipeline error affects no later turn.

## Items

The agent reports each call as an ACP `tool_call`, which the turn accumulator
turns into a `function_call` named by the agent's display title. After the turn,
`mergeBridgedItems` puts the bridge's pair in its place, keeping the bridge's
`callId`:

1. the unclaimed `function_call` with the bridge's `callId`;
2. otherwise the first unclaimed `function_call` whose title is exactly one of
   `bridgedToolTitles(server, wireName)` — `mcp__noetic__<name>`,
   `mcp.noetic.<name>`, `noetic_<name>`, `Run mcp_noetic_<name>`;
3. a call the agent never reported is appended.

On the event stream, a bridged `tool_call` is named by its wire name, as the
`callModel` stream names calls, and a bridge pair that took the place of an
agent record with another id is not announced twice.

## Permissions

A bridged call is gated by steering and `needsApproval` when it reaches the
bridge, exactly as in `callModel`. The agent's own `session/request_permission`
for it is a gate `callModel` never has, so the ACP client answers it with the
`allow_once` option (else `allow_always`) without consulting the step's
`permissions`, steerer, or handler. `permissions` governs only the agent's own
tools.

Because the answer skips the policy, an agent's requests are recognized only
by fields its own adapter sets, never by a title alone — some agents title a
call with text the model wrote (a subagent's description), which could spell a
bridged tool's name. Each wiring carries its agent's check
(`AcpToolWiring.permits`):

| Agent | Recognized by |
|---|---|
| Claude Code | `_meta.claudeCode.mcpServer.name` is the server and `_meta.claudeCode.toolName` is `mcp__<server>__<tool>` for a listed tool |
| Codex | the request's `_meta.is_mcp_tool_approval`, and the `tool_call` announced under the same id carrying `_meta.is_mcp_tool_call` and the title `mcp.<server>.<tool>` for a listed tool |
| Gemini CLI | its `toolCallId`, `mcp_<server>_<tool>__call_<n>`, which Gemini builds from the registered tool name (its title is display text); a long name it shortens with `...` matches by its start and end |
| Antigravity | temporary workaround for `agy acp` v1.5.20: `toolCall.name` (set by the server from the registered tool name, not display text) equals `mcp_<server>_<tool>` for a listed tool; switch to structured `_meta` once Antigravity adds it |
| opencode, `customAcpAgent` | nothing: requests go to the step's policy (opencode asks none by default) |

Codex sends only the `toolCallId`, so the client keeps each announced
`tool_call` by id until it settles (at most 1,000).

## Layers

A model receives the step's context layers in its request; an agent takes only
a prompt. So around each turn the step does what `callModel` does around each
model call:

1. The prompt joins the item log through the layers' append pipeline.
2. Before each turn, recall runs (budgeted as for `callModel`) and its output
   leads the prompt as a `<context>…</context>` block.
3. After the turn, the `afterModelCall` hooks see the turn's result. `deny`
   fails the step with `steering_denied`; `guide` sends one more turn carrying
   the guidance (up to the `callModel` retry limit), with the guidance logged as
   a developer message — the agent keeps its earlier answer in its own history,
   so it stays in the log too.
4. The `store` hooks see the final turn's result.

A tool's own `context` layer is one of these, so its recall reaches the agent
as it reaches a model.

## Nested runs

A tool may run a step on its own context (`toolCtx.harness.run(step, x,
toolCtx.ctx)`; `acpAgentTool` does). When the outer step was started by a bare
`execute()`, that run joins it: the context's layers are not re-initialized,
and nothing the outer run still uses — channels, ACP sessions — is closed when
the nested run returns.

## Transport and lifetime

- The server listens on `127.0.0.1` at a random port and path. The agent's
  subprocess adapter carries it to the agent (`SubprocessLink.reach`, spec 27):
  the local adapter hands back its keeper's port, or the same address
  without a keeper; the remote runner hands back a port on its own
  loopback interface that forwards over the runner's channel, so the address
  the agent and its launch settings name is always one it can reach. Every request
  must carry the connection's bearer token (compared in constant time), a `Host`
  naming that port, and no `Origin` (the MCP guard against DNS rebinding).
- One server per agent **connection**, started in `connect` before the agent
  process spawns and closed with the connection. It reads `host.tools` on every
  request, so rebinding the host between turns takes effect at once.
- The MCP server name is `noetic`. It is the only server the agent is given:
  a server the user names becomes a connection served through it.
- An agent advertising no `mcpCapabilities.http` fails the existing capability
  check.

## Agent wiring

`AcpToolWiring` says where the bridge is declared and what launch settings
remove the agent's own differences from `callModel`:

| Agent | `declare` | Settings |
|---|---|---|
| Claude Code | `session` | listing `_meta` (above); `MCP_TOOL_TIMEOUT` raised to the timer maximum and `MAX_MCP_OUTPUT_TOKENS` lifted, unless already set |
| Codex | `launch` | `CODEX_CONFIG.mcp_servers` declares the bridge with `omit_tools_from: ["code_mode", "deferred"]`, `default_tools_approval_mode: "approve"`, no call timeout, and an unbounded `output_token_limit` per tool, plus the user's own MCP servers; `session/new` carries none. `features.mcp_2026_07_28` is on, without which Codex opens with an older version; with it Codex still falls back for the user's own HTTP servers that need it. `shell_environment_policy.exclude` gains `CODEX_CONFIG`, so the token and server env never reach commands Codex runs |
| opencode | `session` | `OPENCODE_CONFIG_CONTENT.tool_output` limits lifted |
| Gemini CLI | `session` | none: tools are listed up front and output arrives whole as is. Gemini starts no MCP server — the bridge included — in a folder it does not trust, so a step with tools needs `gemini({ trustWorkspace: true })`; see below |
| Antigravity | `session` | temporary workarounds for `agy acp` v1.5.20 (to be removed once fixed upstream): `antigravity()` sets `assumeHttpMcp: true` because `agy acp` accepts HTTP MCP servers in `session/new` without advertising `mcpCapabilities.http` (`google-antigravity/antigravity-cli#1604`); `antigravityToolId` and `antigravityBridgedPermission` read the non-standard top-level `toolCall.name`; `callId` correlation falls back to the `Run mcp_<server>_<tool>` title; MCP timeout and output-cap overrides await upstream support (`google-antigravity/antigravity-cli#1929`) |
| pi | `launch` | pi has no MCP client and `pi-acp` drops MCP servers, so `PI_ACP_PI_COMMAND` names the `noetic-pi` launcher, which starts pi (`NOETIC_PI_COMMAND`, else the host's `PI_ACP_PI_COMMAND`, else `pi`) with the `pi-noetic-tools` extension. `NOETIC_TOOLS_URL` and `NOETIC_TOOLS_HEADERS` carry the bridge address; On a runner started with `--agent pi` the runner sets `PI_ACP_PI_COMMAND` and `NOETIC_PI_COMMAND` itself (spec 27). MCP servers of the user's own are a `TypeError` |

Codex is `launch` because codex-acp replaces `CODEX_CONFIG.mcp_servers` with the
servers in `session/new` and builds those from address fields only. Launch
settings merge into the agent's existing `CODEX_CONFIG` /
`OPENCODE_CONFIG_CONTENT`.

### Gemini CLI and folder trust

Gemini CLI (0.66) has one trust decision per folder, and no way to trust a
single server: in an untrusted folder it starts no MCP server, and trusting
the folder also loads the folder's own `.gemini/settings.json` (MCP servers,
hooks, tool discovery commands), `GEMINI.md`, and `.env`. So the wiring never
trusts a folder. Tools reach a Gemini step only in a folder Gemini already
trusts — through `gemini trust`, its trusted-folders file, folder trust
turned off in the user's settings, or `GEMINI_CLI_TRUST_WORKSPACE=true` the
host set — or when the step's preset is `gemini({ trustWorkspace: true })`,
which sets that variable for the agent process. That option is for a
repository the user wrote; for any other, trust is the user's decision.

Gemini in a folder it does not trust would start without the bridge and
answer as if the step had no tools, where `callModel` would offer them all. So
`gemini()` without `trustWorkspace: true` (or `GEMINI_CLI_TRUST_WORKSPACE:
'true'` in its `env`) refuses tools (`AcpAgent.refusesTools`): a step that
gives it any fails with `ACP_AGENT_CANNOT_TAKE_TOOLS` before the agent
starts, and the hint names `gemini({ trustWorkspace: true })` and what
trusting the folder loads. A folder trusted through `gemini trust` takes the
same option, which trusts nothing more there. Without `tools` the agent runs
as before.

### pi

The `pi()` preset runs `npx -y pi-acp@0.0.32`. pi-acp 0.0.34 waits for an
`agent_settled` event that `@mariozechner/pi-coding-agent` 0.73 never sends, so
every prompt hangs; 0.0.32 works with it. pi 1.x
(`@earendil-works/pi-coding-agent`) is untested.

The `pi-noetic-tools` extension runs in pi's process and imports nothing: it
speaks MCP 2026-07-28 streamable HTTP over `fetch`. At load it reads the bridge address
and removes it from the environment, so commands pi runs never see the token;
then it registers each listed tool with `pi.registerTool` — same name,
description, and JSON Schema (pi validates raw JSON Schema as it does
TypeBox), `label` from the title, `executionMode: 'sequential'`, and no
`promptSnippet`, so pi adds nothing about it to its system prompt. A call
forwards with `_meta.callId` set to pi's own call id (the `toolCallId` pi-acp
announces) and returns the result's text unchanged, an error result included:
it is the text a `callModel` model reads. pi cuts only its built-in tools'
output, never an extension tool's.

### Attached agents

`customAcpAgent` takes tools with `sessionToolWiring`, and so does
`defineAcpAgent` with no `tools`. An agent attached through a custom
`transport` was started by someone else and may run anywhere, so it refuses
tools (`AcpAgent.refusesTools`): `ACP_TRANSPORT_CANNOT_LAUNCH` when its wiring
has launch settings, else `ACP_TRANSPORT_CANNOT_REACH` — at build time for an
eager agent, since no server ever passes through to an agent's own MCP
client. Give it a command and a `subprocess` adapter
instead.

## Sessions

The agent reads its tool list once, so the session's list is fixed when it is
created. A step reusing the session may serve any part
of that list — a call to a listed tool outside its part answers as an unknown
tool, as on `callModel` — but a tool the list lacks, or lists differently, is
`ACP_SESSION_SETTING_CONFLICT`, naming the tools. A step that serves no tools
on a session opened with tools leaves the list in place and answers every call
as an unknown tool.

## Workflow JSON

The `acp-agent` node takes `tools` as the same `{ type: "<registered-tool-name>" }`
entries a `callModel` node takes, resolved from `HydrationContext.tools`.

## Future Considerations

- **MCP over ACP.** See spec 27: the draft `mcp-over-acp` RFD would carry the
  bridge on the ACP connection itself and need no `reach`. Prefer it once an
  agent advertises `mcpCapabilities.acp`; none does yet.
- **Parking a held call.** A held bridged call keeps the agent's process and its
  MCP request open. Ending the turn and answering the call in a reloaded session
  would let the turn park.
- **Steers.** A `callModel` step offers queued steers before each tool call and
  can skip the rest of a round. ACP steps take no steers yet, so bridged calls
  have no steer point.
