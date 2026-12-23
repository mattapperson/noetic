# Spec ↔ Code ↔ Docs ↔ Skill Sync

**CRITICAL:** These rules MUST be followed for ALL code changes.
They are mandatory, not optional.

## Requirements

1. **Code ↔ Spec**: When changing runtime code, update the corresponding spec if behavior diverges. When a spec changes, update the implementation to match.
2. **Code → Docs**: When code changes alter public API surface, behavior, or configuration, update the corresponding doc pages.
3. **Spec → Docs**: When a spec is added or revised, ensure the docs reflect the new specification.
4. **Code → Skill (agent-builder)**: When public API surface changes (new builders, patterns, context layers, tool APIs, or runtime methods), update the `noetic-agent-builder` skill at `.claude/skills/noetic-agent-builder/`. Update `references/api-reference.md` for API changes and `references/composition-patterns.md` for new patterns or usage examples.
5. **Code → Skill (eval)**: When `@noetic-tools/core` or `@noetic-tools/eval` changes affect the eval framework (scorers, runner, optimization, CLI, adapters, regression), update the `noetic-eval` skill at `.claude/skills/noetic-eval/`. Update `SKILL.md` for workflow/concept changes and `references/api-reference.md` for API signature changes.
6. **Code → JSON Schema**: When changing the JSON-workflow Zod schema in `packages/types/src/schemas/workflow.ts` (core’s `schemas/workflow.ts` only re-exports it) (the `WorkflowDocumentSchema`, any `WorkflowNode` variant, the `UntilPredicate` union, merge strategies, or model params), you MUST run `bun run gen:schema` (from `packages/core`) and commit the regenerated artifacts **in the same commit**. That one command rewrites both published copies from the Zod source — the package artifact `packages/core/schema/noetic-workflow.schema.json` and the hosted copy `packages/web/public/schema/noetic-workflow.schema.json` (served at the schema's `$id`, `https://noetic.tools/schema/noetic-workflow.schema.json`). Never hand-edit the generated `*.schema.json` files — change the Zod schema and regenerate. The drift-gate test (`packages/core/test/schemas/workflow-json-schema.test.ts`) fails CI if either copy is stale.

## Reference Mapping

| Spec | Source | Docs |
|------|--------|------|
| `01-step-type.md`, `02-step-variants.md` | `types/`, `builders/` (including `extract-builder.ts`), `interpreter/execute-extract.ts`, `harness/extract-call.ts`, `harness/extract-reply.ts`, `packages/types/src/types/extract.ts` | `steps/`, `api/step-types.mdx` |
| `03-control-flow.md` | `interpreter/execute-control`, `interpreter/execute-all`, `interpreter/execute-race`, `interpreter/parallel-*`, `interpreter/path-schedule`, `interpreter/path-failures`, `interpreter/path-renewal`, `interpreter/path-progress`, `runtime/path-records`, `runtime/graph-records`, `harness/graph-changes`, `builders/workflow-open-graphs`, `packages/types/src/util/path-dependencies.ts` | `operators/conditional.mdx`, `operators/in-parallel.mdx` |
| `04-spawn.md` | `interpreter/execute-spawn` | `operators/spawn.mdx` |
| `05-loop-and-until.md` | `until/`, `interpreter/execute-control`, `interpreter/loop-until` | `operators/loop-and-until.mdx`, `api/until-types.mdx` |
| `06-channels.md` | `runtime/channel-store` | `operators/channels.mdx`, `api/channel-types.mdx` |
| `07-context-and-event-log.md` | `runtime/context-impl`, `runtime/item-log-impl` | `context.mdx`, `api/context-types.mdx` |
| `08-runtime.md` (AgentHarness) | `runtime/`, `adapters/` (the in-memory, link and runner subprocess adapters), `packages/types/src/types/subprocess-adapter.ts` | `runtime.mdx`, `api/runtime-types.mdx` |
| `09-error-model.md` | `errors/` | `errors.mdx` |
| `10-observability.md` | `observability/` | `observability.mdx` |
| `11-context-layer-system.md`, `12-builtin-context-layers.md` | `packages/context/src/` (`ContextLayer` contract in `packages/types/src/types/context-layer.ts`) | `context-layers/`, `api/context-layer-types.mdx` |
| (foundation types) | `packages/types/src/` | `api/` |
| `13-patterns.md` | `runtime/durable/`, `packages/core/examples/` | (public pattern docs removed — only `framework/json-runtime.mdx` documents `dynamicWorkflow`/`parseAndRunWorkflow`) |
| `16-semantic-conditions.md` | `conditions/`, `adapters/` | `operators/conditions.mdx`, `api/adapter-types.mdx` |
| `17-eval-and-optimization.md` | `packages/eval/src/` | (eval docs TBD) |
| `12a-cli-context-layers.md`, `21-tasks.md`, `22-cli-architecture.md` | (none — the CLI is implemented in the separate `noetic-internal` repo; these specs stay here as its contract, so there is no in-repo source to keep in sync) | `code-agent-cli/` |
| `25-platform-packages.md` | `packages/platform-node/src/`, `packages/platform-browser/src/`, `packages/platform-cloudflare-worker/src/` | `framework/platform-packages.mdx` |
| `26-json-workflow-runtime.md` | `schemas/workflow.ts`, `builders/workflow-hydration.ts`, `builders/workflow-hydrator.ts`, `builders/workflow-*-nodes.ts`, `builders/workflow-document-check.ts`, `builders/dynamic-workflow.ts` | `framework/json-runtime.mdx` (+ run `bun run gen:schema`, see Requirement 6) |
| `27-acp-agent-steps.md` | `packages/types/src/types/acp.ts`, `interpreter/execute-acp-agent`, `interpreter/acp-*`, `builders/step-builders` (`step.acpAgent`), `packages/acp/src/`, `packages/types/src/schemas/runner-protocol.ts` (the runner's frames), `adapters/runner-subprocess-adapter.ts`, `packages/platform-node/src/local-subprocess-adapter.ts`, `packages/platform-node/src/runner-subprocess-adapters.ts`, `packages/platform-cloudflare-worker/src/runner-subprocess.ts` | `framework/acp-agents.mdx`, `framework/platform-packages.mdx` |
| `28-generative-ui.md` | `packages/types/src/types/output-codec.ts`, `packages/types/src/types/tool.ts` (`UiFragment`, `ToolUiDeclaration`), `packages/openui/src/` | `framework/generative-ui.mdx` |
| `29-chat-platform-integration.md` | `packages/chat-sdk/src/`, `packages/core/src/runtime/channel-store.ts` (`getChannelStream`) | `framework/chat-sdk.mdx` |
| `30-agent-plugins.md` | `packages/agent-plugins/src/` | `framework/context-layers/agent-plugins.mdx` |
| `31-acp-server.md` | `packages/acp/src/` (serve/`toAcpAgent`, `./server` entry, client-backed adapters), `packages/types/src/types/tool.ts` (`ToolAcpDeclaration`), `packages/types/src/types/steering.ts` (`BeforeToolCallParams.callId`) | `framework/acp-server.mdx` |
| `32-decide.md` | `packages/types/src/types/decide.ts`, `packages/types/src/types/decision-meta.ts`, `builders/decide-builders`, `interpreter/execute-decide`, `harness/decide-call`, `packages/context/src/context/layers/decisions-history.ts` | `framework/steps/decide.mdx`, `framework/operators/route-switch.mdx`, `framework/context-layers/decisions-history.mdx` |
| `33-expressions.md` | `packages/types/src/schemas/expression.ts`, `expression/` (the JSONata adapter, `expressionErrors`, the `$steps` and `$refId` bindings), `builders/workflow-step-nodes.ts` (`compute`), `builders/workflow-control-nodes.ts` (route and until `expr`), `builders/workflow-document-check.ts` (syntax validation), `builders/dynamic-workflow.ts` (`expressionLimits`) | `framework/expressions.mdx`, `framework/json-runtime.mdx`, `framework/errors.mdx` (+ run `bun run gen:schema`, see Requirement 6) |
| `34-custom-items.md` | `packages/types/src/types/custom-item.ts`, `packages/types/src/types/document-custom-items.ts`, `packages/types/src/types/json-schema.ts`, `packages/types/src/types/step.ts` (`StepEmitItems`), `builders/custom-item.ts`, `builders/workflow-custom-items.ts`, `interpreter/emit-items.ts`, `runtime/session-streams.ts` (`custom_item_event`) | `framework/custom-items.mdx`, `framework/json-runtime.mdx`, `framework/errors.mdx` (+ run `bun run gen:schema`, see Requirement 6) |
| `35-connections.md` | `packages/types/src/types/connection.ts`, `packages/types/src/types/observation.ts`, `packages/types/src/types/observation-planner.ts`, `packages/types/src/schemas/workflow.ts` (`connections`, `call`/`wait` nodes, value wrappers), `connections/`, `interpreter/execute-call`, `interpreter/execute-wait`, `builders/step-builders` (`step.call`/`step.wait`), `packages/mcp/src/`, `packages/platform-node/src/webhook-receiver.ts`, `packages/types/src/types/artifact-store.ts`, `runtime/in-memory-artifact-store.ts`, `packages/platform-node/src/file-artifact-store.ts` | `framework/connections.mdx`, `framework/json-runtime.mdx`, `framework/errors.mdx` (+ run `bun run gen:schema`, see Requirement 6) |
| `36-connection-profiles.md` | `packages/types/src/types/profile.ts` (`defineProfile`, `defineExtension`), `packages/profile-*/src/` | `framework/connection-profiles.mdx` |
| `37-verification.md` | `packages/types/src/verify/` (`Verifier`, OVP document types), `interpreter/execute-verify`, `builders/step-builders` (`step.verify`), `packages/verify/src/` | `framework/verification.mdx`, `framework/json-runtime.mdx` (+ run `bun run gen:schema`, see Requirement 6) |
| `38-acp-tools.md` | `packages/types/src/types/acp.ts` (`AcpToolHost`), `runtime/tool-call`, `interpreter/acp-tools`, `builders/acp-agent-checks`, `packages/acp/src/` (`tool-bridge`, `tool-wiring`, `tool-permissions`, `mcp/`) | `framework/acp-agents.mdx` |
| `39-cassette-replay.md` | `runtime/durable/cassette-policy.ts`, `runtime/durable/cassette-helpers.ts`, `runtime/durable/cassette-tool.ts`, `interpreter/step-cassette.ts`, `interpreter/acp-cassette.ts`, `harness/cassette-boundary.ts`, `harness/cassette-close.ts`, `harness/root-cassette-turn.ts`, `harness/round-cassette.ts`, `interpreter/cassette-parallel.ts`, `harness/agent-harness.ts` (`cassette`), `packages/platform-node/src/file-storage.ts` (`pretty`) | `framework/durability.mdx`, `framework/errors.mdx` |

**Paths are relative to**: Specs → `specs/`, Source → `packages/core/src/` (except rows that name a full `packages/...` path), Docs → `packages/web/content/docs/`

## Skill Mapping

| Source Area | Skill File |
|-------------|------------|
| `builders/`, `types/`, `packages/context/src/context/layers/` | `.claude/skills/noetic-agent-builder/references/api-reference.md` |
| `runtime/durable/`, `examples/` | `.claude/skills/noetic-agent-builder/references/composition-patterns.md` |
| Any public API change | `.claude/skills/noetic-agent-builder/SKILL.md` (if core concepts change) |
| `packages/eval/src/runner/`, `packages/eval/src/scorers/` | `.claude/skills/noetic-eval/references/api-reference.md` |
| `packages/eval/src/optimization/`, `packages/eval/src/cli/` | `.claude/skills/noetic-eval/references/api-reference.md` |
| `packages/eval/src/adapters/`, `packages/eval/src/regression/` | `.claude/skills/noetic-eval/references/api-reference.md` |
| Any eval public API or workflow change | `.claude/skills/noetic-eval/SKILL.md` |
