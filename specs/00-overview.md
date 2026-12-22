# Overview

> **Depends On:** (none)
> **Exports:** (none — context only)

---

## Why Another API

Every existing TypeScript agent framework either provides too-high-level abstractions that can't express all patterns (Mastra, Vercel AI SDK), or provides a flexible-but-complex graph model that still misses key patterns (LangGraph). None of them treat context boundary management as a first-class concern, which means they can't naturally express Ralph Wiggum's fresh-context meta-loops or Slate's episodic thread weaving. And none of them provide a composable context system where independently-authored context layers (scratchpad, observations, and recipe layers like semantic recall) participate in a well-defined lifecycle around each LLM call.

The insight: six patterns (ReAct, Ralph Wiggum, Task Trees, A2A, Recursive LLMs, Slate Thread Weaving) look different on the surface but decompose into combinations of the same small set of operations. These operations are derived from the intersection of:

- **Process calculi** — CSP channels, actor message passing
- **Durable execution** — Temporal's step/signal/child-workflow, Inngest's step.run/waitForEvent
- **LangGraph's Pregel engine** — supersteps, channels, message passing
- **Slate's architecture** — episodic context, orchestrator/worker separation, thread-as-actor model

## Packages

```
@noetic-tools/context  →  @noetic-tools/types  ←  @noetic-tools/acp
        ↑                        ↑     ↖── @noetic-tools/agent-plugins
        ↑                        ↑
@noetic-tools/core  ←  @noetic-tools/eval
      ↑
      ├── @noetic-tools/platform-node  →  @noetic-tools/acp
      ├── @noetic-tools/platform-browser
      └── @noetic-tools/platform-cloudflare-worker

@noetic-tools/mcp  →  @noetic-tools/types  ←  @noetic-tools/profile-*
        ↑
@noetic-tools/agent-plugins

@noetic-tools/verify  →  @noetic-tools/types  (+ open-verification)
```

`@noetic-tools/core` depends only on the `AcpAgent` *type* in `@noetic-tools/types`; it never imports `@noetic-tools/acp` (the dependency edge above runs client → contract, never core → client). `@noetic-tools/platform-node` is the one platform package that depends on `@noetic-tools/acp`: its local subprocess adapter opens links with the keeper there.

- **`@noetic-tools/types`** — The dependency-free foundation. Owns the conversation `Item` data model, LLM config (`LlmProviderConfig`, `ModelParams`, `LLMResponse`, `TokenUsage`), execution context + steering contracts, the platform adapter interfaces (`FsAdapter`, `ShellAdapter`, `SubprocessAdapter`, `ArtifactStore`), the frames a host and a remote runner exchange (`HostFrame`, `RunnerFrame`, `FrameLink`), the error model (`NoeticErrorImpl`), the `Item` schema, and the `ContextLayer` contract (`types/context-layer.ts`, also exposed at the `@noetic-tools/types/contract` subpath). Depends on nothing in the workspace.

- **`@noetic-tools/context`** — The context layer system: lifecycle, budget allocation, projector/view assembly (`assembleView`, `allocateBudgets`), scope/storage helpers, and the built-in layer factories. Depends only on `@noetic-tools/types`; re-exports the `ContextLayer` contract so it is the one-stop import for context-layer authoring.

- **`@noetic-tools/core`** — Step primitives and execution infrastructure. Runtime-agnostic: no `node:*` imports, no browser-only APIs. Depends on `@noetic-tools/types` and `@noetic-tools/context` and re-exports their public surface, so every symbol importable from `@noetic-tools/core` (including the `ContextLayer` contract and built-in layers) stays importable from it. The context subsystem remains tree-shakable because it has no transitive dependency on the interpreter or runtime modules.

- **`@noetic-tools/platform-node`** — Node.js ≥ 20 concrete adapter implementations: local filesystem, local shell, the local subprocess adapter (steps, commands, and processes whose stdio the caller holds, such as an ACP agent), subprocess adapters that reach a remote runner by WebSocket or by a command's stdio, durable IPC, agent-ipc server/client, step bootstrap. Depends on `@noetic-tools/core` and `@noetic-tools/acp`. Consumed by `@noetic-tools/cli`, `@noetic-tools/code-agent`, and any Node-target user code. See `25-platform-packages`.

- **`@noetic-tools/platform-browser`** — Browser / edge-runtime glue: runtime-neutral adapter re-exports. Contains no `node:*` imports. See `25-platform-packages`.

- **`@noetic-tools/platform-cloudflare-worker`** — Cloudflare Workers: storage with `swap` over D1 and a Durable Object's SQLite, an event endpoint, two presets that wake parked turns (a Durable Object alarm, a Cloudflare Workflow per turn), and subprocess adapters that reach a remote runner over a WebSocket (one a Durable Object accepted, or one a Worker dials), and Cron Trigger ticks as a turn of a Durable Object's harness or as a scan. Contains no `node:*` imports and imports no Cloudflare package. See `25-platform-packages`.

- **`@noetic-tools/acp`** — Both directions of the Agent Client Protocol. The client side lets any ACP-speaking coding agent (Claude Code, Codex, Gemini CLI, …) run as a Noetic step: the protocol library, capability negotiation, the session/turn drivers, the client-side `fs/*` + `terminal/*` + permission handlers backed by Noetic's own adapters, the transports (stdio, loopback), the keeper and the remote runner's server, and the agent presets (`27-acp-agent-steps`). It exports no subprocess adapter: those live in core and the platform packages, which open their links with what this package exports. The server side (`toAcpAgent()`, `serveAcp()` at `./server`) exposes an `AgentHarness` *as* an ACP agent so editors like Zed can drive it (`30-acp-server`). Depends only on `@noetic-tools/types` — never on `@noetic-tools/core`.

- **`@noetic-tools/agent-plugins`** — An [Agent Plugins](https://agent-plugins.org) v1 client: discovers plugin packages (a closed `plugin.json` manifest plus the two portable component types, Agent Skills and MCP servers) and exposes skills through the `agentPlugins()` context layer using the spec's progressive disclosure model. `pluginConnections()` turns plugin MCP servers into `mcp()` connection entries (`expose: 'call'`) for the harness or a turn. Depends on `@noetic-tools/mcp` and `@noetic-tools/types` — never on `@noetic-tools/core` or `@noetic-tools/context`. See `30-agent-plugins`.

- **`@noetic-tools/mcp`** — The MCP bridge: `mcp()` turns any MCP server into a connection (`ConnectionProvider`) (`35-connections`), with the MCP client, transports, profile negotiation, Tasks, Events and webhook verification. The only package permitted to depend on the MCP SDK. Depends only on `@noetic-tools/types`; `@noetic-tools/core` never imports it.

- **`@noetic-tools/profile-ui`**, **`profile-screen`**, **`profile-browser`**, **`profile-app`**, **`profile-device`**, **`profile-chat`** — One connection profile each: schemas, types and conformance scenarios (`36-connection-profiles`). Depend only on `@noetic-tools/types` and the profile they extend.

- **`@noetic-tools/verify`** — Verification over connections, implementing the Open Verification Protocol through its `open-verification` package: claims, windows, coverage, adjudication and verification runs behind `step.verify` (`37-verification`). Depends on `@noetic-tools/types` and `open-verification`; `@noetic-tools/core` never imports it.

- **Conformance** — `@noetic-tools/mcp/conformance` runs a profile's conformance scenarios against an MCP server (`36-connection-profiles`).

- **`@noetic-tools/openui`** — Generative UI via the OpenUI standard: the `openUi()` output codec (streaming OpenUI Lang parser), the `openUiSurface()` context layer (server-authoritative UI state), the typed `fragment()` builder for tool-authored UI, and the `./server` transport for OpenUI's client stack. Depends on `@noetic-tools/context` + `@noetic-tools/types` — never on `@noetic-tools/core` (core sees only the dialect-agnostic `OutputCodec` / `UiFragment` contracts in `types`). See `28-generative-ui`.

- **`@noetic-tools/eval`** — Eval framework, CLI, scorers, and optimization loop. Depends on `@noetic-tools/core`.

## Architecture

`@noetic-tools/core` is structured around three layers:

1. **Step primitives** (`01-step-type`, `02-step-variants`, `03-control-flow`, `04-spawn`, `05-loop-and-until`, `06-channels`) — One discriminated union type with seven variants. Everything is a `Step<I, O>`.

2. **Execution infrastructure** (`07-context-and-event-log`, `08-agent-harness`, `09-error-model`, `10-observability`) — The engine that runs steps: context management, pluggable agent harness backends, error taxonomy, and tracing. Items-native (OpenResponses) — the framework uses `Item` types aligned with the OpenResponses format throughout, eliminating impedance mismatch with the LLM provider.

3. **Context system** (`11-context-layer-system`, `12-builtin-context-layers`) — The `ContextLayer` contract (owned by `@noetic-tools/types`), lifecycle hook types, scope system, storage adapter contract, and built-in layer factories, all living in `@noetic-tools/context`. The View (what the LLM actually sees) is assembled by the Projector from the layer outputs + conversation history. **Boundary rule:** `@noetic-tools/context` depends only on `@noetic-tools/types` and MUST NOT import from `@noetic-tools/core`. This keeps the context system tree-shakable and free of any transitive dependency on the interpreter or runtime.

**Patterns** (`13-patterns`) are 15-30 line compositions of primitives that live in application code — core ships no pattern builders. They prove the primitives are sufficient; they are not framework magic.

## Spec Index

| Spec | Feature | Role |
|------|---------|------|
| `01-step-type` | `Step<I,O>` discriminated union | Root type, interpreter signature |
| `02-step-variants` | `runCode`, `callModel`, `invokeTool` variants + `Tool` type | Atomic units of work |
| `03-control-flow` | `conditional()`, `inParallel()` | Routing and parallelism |
| `04-spawn` | `spawn()` + context strategies | Context boundaries |
| `05-loop-and-until` | `loop()`, `Until`, `Verdict` | Iteration and termination |
| `06-channels` | `Channel<T>`, `send`/`recv`, `tryRecv`, `ExternalChannel`, `ChannelHandle` | Typed data flow |
| `07-context-and-event-log` | `Context`, `ItemLog`, `Item`, `StepMeta`, `TokenUsage`, `LLMResponse` | Execution state |
| `08-agent-harness` | `AgentHarness` interface | Pluggable engine |
| `09-error-model` | `NoeticError` | Error taxonomy + propagation |
| `10-observability` | `Span`, tracing | OpenTelemetry integration |
| `11-context-layer-system` | `ContextLayer`, lifecycle, budget, scope, View assembly | Context contract |
| `12-builtin-context-layers` | Built-in layer factories + custom examples | Reference implementations |
| `13-patterns` | ReAct, verify-and-retry, delegation, runner-loop primitives | Composition proofs |
| `14-design-decisions` | Architectural rationale | Tradeoff documentation |
| `15-build-sequence` | Implementation stages 1-10 | Build ordering |
| `22-cli-architecture` | `@noetic-tools/cli` layer hierarchy, subprocess adapter wiring | CLI internals |
| `23-durable-execution` | `CheckpointSnapshot`, `reattach`/`listLive`, durable IPC, host-restart flow | Crash-recovery model |
| `27-acp-agent-steps` | `step.acpAgent`, `acpAgentTool()`, `@noetic-tools/acp` client | External coding agents as steps |
| `28-generative-ui` | `OutputCodec`, `ToolUiDeclaration`, `openUiSurface()` layer, OpenUI transport | Generative UI (OpenUI) |
| `29-chat-platform-integration` | `noeticAgent()`, `@noetic-tools/chat-sdk` | Harness as a chat-platform bot |
| `30-agent-plugins` | `plugin.json` / `mcp.json` validation, skill discovery, `agentPlugins()` layer | Agent Plugins v1 client |
| `31-acp-server` | `toAcpAgent()`, `serveAcp()`, `ToolAcpDeclaration` | Harness as an ACP agent (server direction) |
| `32-decide` | `decide()`, `routeSwitch()`, `decisionsHistoryLayer()`, `harness.decide()` | Typed decisions and routing |
| `33-expressions` | `Expression`, `ExpressionSchema`, `ExpressionLimits`, `DEFAULT_EXPRESSION_LIMITS` | JSONata expressions in JSON workflows (`compute`, route and until `expr`) |
| `34-custom-items` | `customItem()`, `CustomItem`, `CustomItemOf`, `CustomStreamingItem`, `FromJsonSchema`, `StepEmitItemsConfig` | Declared custom items: typed events and final items a workflow streams, typed through the harness |
| `35-connections` | `connection()`, `step.call`, `step.wait`, `secret()`, `defineSource()`, `cron()`, `mcp()` | Named MCP-backed connections (browsers, devices, apps, chat, sources) as tools, steps, triggers and JSON nodes |
| `36-connection-profiles` | `defineProfile`, `defineExtension`, `ui`/`screen`/`browser`/`app`/`device`/`chat` profiles | Shared, versioned vocabularies with vendor extensions |
| `37-verification` | `step.verify`, `verifier()`, matchers (`net`, `ui`, …) | Evidence-backed verdicts over connections, implementing the Open Verification Protocol |
| `39-cassette-replay` | `AgentHarnessOpts.cassette`, `CassetteConfig`, `Tool.version`, `replay_diverged` | Dev-tooling and deterministic CI cassette replay over isolated `cassette:*` storage |

## Dependency Graph

```
── @noetic-tools/core ────────────────────────────────────────────────
                    01-step-type
                   /    |    \
          02-variants 03-flow  05-loop
                        |        |
                    04-spawn     |      10-observability
                     /    \      |           |
              07-context  06-channels        |
                    \      /                 |
                   08-agent-harness           |
                       |                     |
              13-patterns (app compositions, all primitives)
                       |
                       ↓ re-exports
── @noetic-tools/context ──────────────────────────────────────────────
                   context (11, 12)
                       |
                       ↓ depends on
── @noetic-tools/types ───────────────────────────────────────────────
            Item, LlmProviderConfig, ExecutionContext,
            FsAdapter/ShellAdapter/SubprocessAdapter,
            NoeticErrorImpl, ContextLayer contract

── @noetic-tools/eval ────────────────────────────────────────────────
                17-eval-and-optimization
```

`@noetic-tools/context` depends only on `@noetic-tools/types` and has no edge into `@noetic-tools/core` — see the boundary rule in the Architecture section above. `@noetic-tools/core` re-exports the public surface of both so its entry points are unchanged for consumers.
