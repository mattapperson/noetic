# Context and Item Log

> **Depends On:** `06-channels` (Channel — for send/recv/tryRecv signatures), `08-runtime` (AgentHarness — for harness reference), `10-observability` (Span)
> **Exports:** `Context`, `ItemLog`, `Item`, `OutputItem`, `MessageItem`, `FunctionCallItem`, `FunctionCallOutputItem`, `ReasoningItem`, `WebSearchItem`, `FileSearchItem`, `ImageGenerationItem`, `ServerToolItem`, `InputMessageItem`, `ContentPart`, `OutputTextPart`, `RefusalPart`, `InputTextPart`, `InputImagePart`, `InputFilePart`, `InputContentPart`, `ReasoningTextPart`, `SummaryTextPart`, `StepMeta`, `TokenUsage`, `LLMResponse`, `LayerUsageEntry`, `LastLayerUsage`

---

## The `Context` Interface

Every step runs inside a `Context`. It's the runtime's handle into the execution. The `Context` is NOT the content sent to the LLM — that is the **View**, assembled by the Projector from context layers and conversation history (see `11-context-layer-system`). The `Context` is execution metadata and infrastructure.

```typescript
interface Context<TState = unknown> {
  readonly id: string;           // UUIDv7 (time-sortable)
  readonly stepCount: number;    // monotonically increasing
  readonly tokens: TokenUsage;   // accumulated across all LLM calls in this context and its descendants
  readonly elapsed: number;      // wall-clock ms
  readonly cost: number;         // USD, same scope as `tokens`
  state: TState;                 // mutable, typed per-execution
  readonly parent: Context | null;  // null at root
  readonly usageParent?: Context | null;  // where usage is also charged; `parent` unless created with rollUpUsage: false
  readonly depth: number;        // spawn depth (root = 0)
  readonly span: Span;           // OpenTelemetry trace span (see 10-observability)
  readonly harness: AgentHarness;   // reference to the owning agent harness (see 08-runtime)

  // The harness's adapters (see 08-runtime § Named Adapters). `fs`, `shell`
  // and `subprocess` are each kind's default; `adapters` has all of them by name.
  readonly fs: FsAdapter;
  readonly shell: ShellAdapter;
  readonly subprocess: SubprocessAdapter;
  readonly adapters: AdapterSets;   // adapters.fs.get('builder'), adapters.shell.list()

  // Identifiers for context layer scope resolution (see 11-context-layer-system)
  readonly threadId: string;     // stable across calls in the same conversation
  readonly resourceId?: string;  // user, entity, or resource identifier

  // The Item Log — append-only record of all items in this execution
  readonly itemLog: ItemLog;

  // Last step execution metadata (tool calls, token usage, cost)
  readonly lastStepMeta: StepMeta | null;

  // Mutable cwd state shared with the tools bound to this context. Tools
  // resolve relative paths from `cwdState.cwd` at execution time so that an
  // agent `cd` propagates to subsequent tool calls. The reference is fixed
  // for the Context's lifetime; mutate via `setToolCwd`.
  readonly cwdState: CwdState;

  // Per-context-layer breakdown of the context window as of the most recent
  // callModel in this execution. See "Per-Layer Usage Breakdown" below.
  readonly lastLayerUsage?: LastLayerUsage;

  // Channel operations (thin wrappers over runtime.send/recv, see 06-channels)
  recv<T>(channel: Channel<T>, opts?: { timeout?: number }): Promise<T>;
  send<T>(channel: Channel<T>, value: NoInfer<T>): Promise<void>;

  // Non-blocking channel read (see 06-channels)
  tryRecv<T>(channel: Channel<T>): T | null;

  // Lifecycle
  /**
   * Snapshot the execution state (frontier, layer states, cwd, ask-user queue,
   * item log) to the harness's StorageAdapter for crash recovery. Fires
   * automatically at checkpoint boundaries (post-execute, post-spawn,
   * post-ask-user-enqueue, post-append) and may be called explicitly.
   * Keyed by `ctx.id` (the executionId); idempotent — successive snapshots
   * overwrite. No-op when the harness was not constructed with a
   * CheckpointStore. See 23-durable-execution.
   */
  checkpoint(): Promise<void>;
  complete<T>(value: T): void;
  abort(reason?: string): void;
}

interface CwdState {
  cwd: string;            // absolute path; tools resolve relative input against this
  previousCwd?: string;   // populated on `cd`; enables `cd -`
}
```

### `cwdState` semantics

- The Bash tool intercepts plain `cd <path>` and mutates `cwdState` via `setToolCwd`. Compound forms (`cd foo && bar`) still go through the shell and do not persist cwd, matching POSIX.
- Other path-using tools (Read, Write, Edit, Ls, Grep, Find, lsp, InteractiveTerminal) resolve paths from `cwdState.cwd` at execution time via the `getToolCwd(ctx, fallback)` helper. Their factory `cwd` becomes a fallback used only when `cwdState` is absent (e.g. partial test contexts).
- `spawn` and `inParallel` children receive a snapshot of the parent's `cwdState`; child mutations do not propagate to the parent (POSIX-fork semantics).
- The mutation policy's `sessionCwd` stays anchored to the harness launch cwd. `cd` does not widen the sandbox.

---

## `ItemLog`

The append-only record of all conversation items in an execution. It is NOT directly sent to the LLM. The Projector (see `11-context-layer-system`) renders it into the View alongside context layer outputs, applying overflow policies when the log exceeds the token budget.

```typescript
interface ItemLog {
  readonly items: ReadonlyArray<Item>;
  append(item: Item): void;
}
```

`ItemLog` is unbounded — storage grows monotonically across turns and never shrinks. Capping the items projected to the LLM is a separate, read-side concern owned by context layers via the `projectHistory` hook (see `11-context-layer-system`); the canonical built-in is `history` (spec 12). Because the cap is a projection, it leaves session save/restore, `getAgentResponse`, and any UI that reads `itemLog` unaffected.

---

## `Item` Type Hierarchy

Items are the native data format aligned with Open Responses. Output item types are direct type aliases of the `@openrouter/sdk` types (`ResponsesOutputMessage`, `ResponsesOutputItemFunctionCall`, etc.), eliminating impedance mismatch between the framework's internal state and the model API. Framework-owned item types (`InputMessageItem`, `FunctionCallOutputItem`) are Noetic interfaces that follow the same shape conventions.

### Content Parts

```typescript
/** Model-generated text with optional annotations and logprobs. */
type OutputTextPart = ResponseOutputText;

/** Model refusal content. */
type RefusalPart = OpenAIResponsesRefusalContent;

/** User/developer input text (framework-created). */
interface InputTextPart {
  readonly type: 'input_text';
  readonly text: string;
}

/** User image input. */
interface InputImagePart {
  readonly type: 'input_image';
  readonly imageUrl: string;
  readonly detail?: 'auto' | 'low' | 'high';
}

/** User file input. */
interface InputFilePart {
  readonly type: 'input_file';
  readonly fileData?: string;
  readonly fileId?: string | null;
  readonly fileUrl?: string;
  readonly filename?: string;
}

/** User video input as a URL or base64 data URL. */
interface InputVideoPart {
  readonly type: 'input_video';
  readonly videoUrl: string;
}

/** User audio input: base64 data (not a data URL) and its format, e.g. `wav` or `mp3`. */
interface InputAudioPart {
  readonly type: 'input_audio';
  readonly inputAudio: {
    readonly data: string;
    readonly format: string;
  };
}

/** Reasoning trace content. */
type ReasoningTextPart = ReasoningTextContent;

/** Reasoning summary content. */
type SummaryTextPart = ReasoningSummaryText;

/** User/developer input content variants. */
type InputContentPart =
  | InputTextPart
  | InputImagePart
  | InputFilePart
  | InputVideoPart
  | InputAudioPart;

/** Content part variants for message items. */
type ContentPart = OutputTextPart | RefusalPart | InputContentPart;
```

### Output Items (from the model)

These are type aliases of the `@openrouter/sdk` types. The SDK provides `id`, `type`, and `status` fields on each.

```typescript
/** Assistant message output item (role is always 'assistant'). */
type MessageItem = ResponsesOutputMessage;

/** Function call requested by the model. */
type FunctionCallItem = ResponsesOutputItemFunctionCall;

/** Reasoning trace from the model. Uses ReasoningTextPart and SummaryTextPart content. */
type ReasoningItem = ResponsesOutputItemReasoning;

/** Web search call result. */
type WebSearchItem = ResponsesWebSearchCallOutput;

/** File search call result. */
type FileSearchItem = ResponsesOutputItemFileSearchCall;

/** Image generation call result. */
type ImageGenerationItem = ResponsesImageGenerationCall;

/**
 * Server tool output (vendor-prefixed type like `openrouter:datetime`).
 * Constrains the SDK's type field from `string` to `${string}:${string}`
 * so discriminant narrowing works in Item unions.
 */
type ServerToolItem = Omit<ResponsesServerToolOutput, 'type'> & {
  readonly type: `${string}:${string}`;
};

type OutputItem =
  | MessageItem
  | FunctionCallItem
  | ReasoningItem
  | WebSearchItem
  | FileSearchItem
  | ImageGenerationItem
  | ServerToolItem;
```

### Framework Items (created by Noetic)

```typescript
/**
 * Input message created by the framework (user, system, or developer role).
 * Status includes `failed` as a Noetic extension beyond the Open Responses spec
 * (which only defines `in_progress | completed | incomplete` for items).
 */
interface InputMessageItem {
  readonly id: string;
  readonly type: 'message';
  readonly role: 'user' | 'system' | 'developer';
  readonly status: 'in_progress' | 'completed' | 'incomplete' | 'failed';
  readonly content: InputContentPart[];
}

/**
 * Tool execution output created by the harness during the tool loop.
 * This is an input-only item type in Open Responses (sent by the developer, not the model).
 */
interface FunctionCallOutputItem {
  readonly id: string;
  readonly type: 'function_call_output';
  readonly status: 'in_progress' | 'completed' | 'incomplete' | 'failed';
  readonly callId: string;
  readonly output: string;
}
```

### Item Union

```typescript
type Item = OutputItem | InputMessageItem | FunctionCallOutputItem;
```

Server tool items use the `prefix:name` convention established by the OpenResponses `ResponsesServerToolOutput` type. The prefix identifies the vendor or domain (e.g., `openrouter`, `noetic`, `myapp`) and the name identifies the specific item kind. None of the standard item types contain a colon, so the presence of `:` in the type string cleanly distinguishes server tool outputs from standard items.

---

## `StepMeta`

Execution metadata from the most recent step. Available on `ctx.lastStepMeta` after any step completes.

```typescript
interface StepMeta {
  toolCalls?: FunctionCallItem[];
  usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number; reasoningTokens?: number };
  cost?: number;  // USD
  responseItems?: ReadonlyArray<Item>;
  decision?: DecisionMeta;  // set by decide steps: model, native/estimated source, refused question ids (spec 32)
}

interface TokenUsage {
  input: number;
  output: number;
  total: number;
  cached?: number;     // prompt tokens read from the provider's cache
  reasoning?: number;  // output tokens spent on reasoning, already in `output`
}
```

---

## `LLMResponse`

Framework abstraction over the model result. Contains the response items and token usage from a single LLM call.

```typescript
interface LLMResponse {
  items: Item[];
  usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; reasoningTokens?: number };
  cost?: number;
}
```

---

## Key Relationships

- **`harness`** gives every step direct access to the `AgentHarness` that owns this context. Steps and tools read harness params via `ctx.harness.config.params` and can call harness methods (e.g., `ctx.harness.run(...)` for sub-agent delegation).
- **`parent`** enables spawn-tree traversal. The `depth` field enables recursive patterns with depth limits.
- **`span`** means every step runs under a trace span without user instrumentation; child contexts (`spawn`, `inParallel` paths) carry their own (see `10-observability`).
- **`threadId` / `resourceId`** are used by the runtime to resolve context layer scope keys. A `scope: 'thread'` context layer isolates state per `threadId`; a `scope: 'resource'` layer shares state across threads for the same `resourceId` (see `11-context-layer-system`).
- **`itemLog`** is the raw record. The View (what the LLM sees) is a projection of it plus context layer outputs.
- **The `Context` interface is not the context the LLM sees.** The `Context` object is execution infrastructure — metadata, state, and runtime handles. What the LLM actually receives is the View: the result of all context layers converging in slot order. Context is never a layer itself; it is the output of layer convergence, assembled fresh before each LLM call. See `11-context-layer-system`.

## Usage Accounting

Token and cost usage is charged **at the moment of spend**, up the context tree. `recordUsage(ctx, charge)` (which `trackUsage(ctx, response)` calls for every model response, including responses steering later rejects) adds the charge to `ctx` and then to each ancestor along `usageParent`. So a context's `tokens` and `cost` always cover itself plus every descendant — spawn children, `inParallel` paths in every mode, detached spawns, and contexts created with `createContext({ parent })` / `restore({ parent })` — whether the descendant succeeds, fails, is cancelled, or is an abandoned `race` path whose call lands after the race resolved.

```typescript
interface UsageCharge {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;  // omitted = provider reported nothing about caching
  reasoningTokens?: number;  // already in outputTokens; omitted = not reported
  cost?: number;          // USD
}

function recordUsage(ctx: Context, charge: UsageCharge): void;
```

- **`usageParent`** equals `parent` by default. A context created with `rollUpUsage: false` has `usageParent: null` and keeps its spend to itself while still joining the parent's abort cascade and cwd. A hand-rolled `Context` that does not define `usageParent` charges along `parent`.
- **Each charge is applied once per ancestor**, at spend time. There is no child→parent merge when a child settles, so running the same child context more than once cannot double-count, and an ancestor's `until.maxCost` / `checkBudget` sees descendants' spend while they are still running.
- **Billed work outside a model call** (a tool calling a paid API) should be charged with `recordUsage`. A direct write to `ctx.cost` stays on that one context.
- **Unreported spend is not counted.** A model stream cut short by an abort before the provider reports usage contributes nothing, even if the provider bills it.

## Per-Layer Usage Breakdown

After every successful `callModel`, the runtime records a snapshot of how the context window decomposes into its contributors. The snapshot lives on `ctx.lastLayerUsage` and is also surfaced on `HarnessResponse.lastLayerUsage` (see `08-runtime`). It is the data source for introspection tools such as the CLI `/context` command.

```typescript
interface LayerUsageEntry {
  readonly layerId: string;       // matches ContextLayer.id
  readonly tokenCount: number;    // self-reported by the layer's recall() output
  readonly items: ReadonlyArray<Item>; // items this layer contributed to the last render
}

interface LastLayerUsage {
  readonly executionId: string;   // ctx.id
  readonly modelId: string;       // step.model
  readonly layers: ReadonlyArray<LayerUsageEntry>;  // sorted by layerId
  readonly systemPromptTokens: number;  // estimated from step.instructions
  readonly toolsTokens: number;         // estimated from the tool definitions
  readonly historyTokens: number;       // estimated from ctx.itemLog items not owned by a layer
  readonly totalUsedTokens: number;     // sum of the four buckets
}
```

### How the buckets are computed

Layer tokens come from each layer's `recall()` self-reported `tokenCount` (see `11-context-layer-system`). System-prompt and tools tokens are estimated against a 4-chars-per-token heuristic. History tokens are estimated from `ctx.itemLog.items` — recall output items live in the assembled view but never in the item log, so there is no overlap to deduplicate.

### When the snapshot is taken

`lastLayerUsage` is committed at the end of each `executeLLM` step, after the `afterModelCall` steering decision resolves Allow and the response items are appended to the log. Steering retries replay against the same recall output but only the final accepted call writes the snapshot. The field is `undefined` until the first `callModel` completes.

### Stability

The snapshot reflects the most recent LLM call only; it is overwritten on the next call. Long-lived telemetry should be exported via `Span` attributes on the `ctx.span` (see `10-observability`).

## Crash Recovery

Long-running executions can survive a parent-process crash when the harness is configured with a durable `StorageAdapter` and a `CheckpointStore`. The context and item log expose the surface the recovery flow relies on; the end-to-end model is specified in `23-durable-execution`.

### Item Log as the Conversation Record

Each `Item` appended to the log carries a stable identifier set by the producer. Assistant responses carry the provider-supplied response id (on `MessageItem.id` / `FunctionCallItem.id` via the `@openrouter/sdk` types); framework-created items (`InputMessageItem`, `FunctionCallOutputItem`) carry a Noetic-assigned id. The runtime uses these ids to deduplicate writes when a checkpoint-and-replay round trip re-issues items that already landed.

### Snapshot Boundaries

`ctx.checkpoint()` fires automatically at four points:

1. After each `execute()` call that mutates the item log.
2. After `spawn()` and `detachedSpawn()` settle.
3. When an ask-user prompt is enqueued (so a restarted TUI can replay it).
4. After `runAppendPipeline()` — layer state can mutate as items land, and the snapshot must follow that mutation.

Any caller may also call `ctx.checkpoint()` explicitly. The call is a no-op when no `CheckpointStore` is configured on the harness, so zero-config setups pay nothing for the machinery.

### Replay Semantics

On restart, `harness.restore(executionId)` returns a `Context` whose `itemLog.items` replay the snapshot's committed items in order. A host that wants to continue an interrupted turn re-issues the user input; the interpreter walks the re-constructed frontier and resumes. The item log's id-keyed dedupe guards prevent double-appending items that survived the crash.

### LLM Mid-Stream Is Out of Scope

If the host process dies while the model is actively streaming, there is no partial-response resume. On restart the turn is re-issued and the model is called again with the same input. The response id dedupe means:

- If the model produces an identical response (same response id) — nothing new is appended; the prior response wins.
- If the model produces a different response (new response id) — the new response is appended and drives the next turn.

This is acceptable for interactive and batch workloads; it is not a resumable stream. Callers that need strict once-only token generation must gate with their own idempotency key outside the framework.

### Non-Idempotent `runCode` Bodies

Durable execution can replay a step body whose prior execution completed but whose completion checkpoint never landed. Arbitrary user code cannot be made idempotent by the framework. Use stable step ids, and write `runCode` bodies whose side effects are safe to re-execute (or guarded by an external idempotency key that the body consults).

## Circular Reference with Channels

`Context` has `send`/`recv`/`tryRecv` methods typed with `Channel<T>` (from `06-channels`), while channel scope rules reference `Context` for execution-tree scoping. This is resolved at the type level by co-defining both interfaces in the same package. In the specs, both files cross-reference each other.
