# Noetic API Reference

## Builder Functions

The option types are exported for wrappers that forward them: `RunCodeOpts`, `CallModelOpts`, `InvokeToolOpts`, `WithContextOpts`.

### runCode

Pure async computation. The runtime can retry freely and doesn't track token usage.

```typescript
runCode<TContext = ContextData, I = unknown, O = unknown>({
  id: string;
  execute: (input: I, ctx: Context<TContext>) => Promise<O>;
  execution?: StepExecution<TContext, I>;
  subprocess?: SubprocessAdapter; // per-step adapter override
}): StepRunCode<TContext, I, O>
```

Every step supports `execution.durable`, `execution.replayKey`, and
`execution.retry`. Retry applies to ordinary failures and leaves unknown
outcomes to durable recovery. Existing top-level fields remain supported.

**Execution settings.** Step builders and JSON nodes accept `execution`.

```typescript
execution?: {
  durable?: boolean;
  replayKey?: (input: I, ctx: Context<TContext>) => string;
  retry?: RetryPolicy;
};
```

On a durable harness (a storage adapter, or an explicit `checkpointStore`), a resumed run replays each completed step's recorded output, keyed by execution path and checked against a hash of the step's input. `durable: false` keeps a step out of that ledger (never replayed, never recorded, re-run on every resume; children keep their own setting). `replayKey` keys the entry as `key:<replayKey>` instead of the path, so the step replays wherever it runs; dispatches with the same key share one entry. `schedule` is never recorded. A throwing `replayKey` skips the ledger for that dispatch with a warning — the step still runs. Each step runs on its own lane of the context, so concurrent `harness.run` calls on one context keep separate paths; same-id concurrent calls are numbered in dispatch order. JSON workflow nodes use a declarative `execution.replayKey` value of `true` (key on the whole input) or `{ from: ['batchId', ...] }` (key on those top-level properties of the input parsed as JSON, the lookup `over` uses); the hydrator builds `<node id>:<hash>`, so nodes sharing an id share entries and different nodes never do. A `from` key on a non-object input warns (`INVALID_REPLAY_KEY_INPUT`) and runs unreplayed. See spec 23a § Identity and spec 26 § Replay keys.

**Emitting items early (every builder).** Every step builder accepts `emitItems` and `customItems` (`StepEmitItems`), and so does every JSON workflow node. `emitItems` is separate from the framework-event filter `emit` on `callModel`/`decide`/`step.acpAgent`:

```typescript
emitItems?: boolean
  | ((output: O, ctx) => string | Item | Item[] | undefined | Promise<…>)
  | { item: N; onStart?: EmitHook<I, Event<N>, Fields<N>>; onDone?: EmitHook<O, Event<N>, Fields<N>> }  // N: a declared item
  | { onStart?: (input, ctx) => text | items; onDone?: (output, ctx) => text | items };
customItems?: { [name: string]: CustomItem };   // items only this step may emit
```

- **When:** items are appended to `ctx.itemLog` and streamed (`item_appended`) as the step runs, so a step in a loop, or a `decide` used as the loop's `until`, emits on every iteration.
- **`true`:** emits the output as a final item. An object (for JSON nodes, JSON text) whose `type` names a custom item in scope becomes that item; a string becomes an assistant message.
- **Hooks:** like a tool's `execute`, an `EmitHook` may be plain, async, a generator or an async generator. Yields are events of `item` (validated against its `event` schema, streamed as `custom_item_event` with `{ id, type, event }`). The return value is its final fields (validated against `output`; the runtime adds `id` and `type`).
- **One id per dispatch:** onStart events, a generator `runCode`'s yields, onDone events, and the final item all share it.
- **Limits:** at most one final item per dispatch (`CUSTOM_ITEM_ALREADY_FINAL`); a dispatch with events but no final stays stream-only.
- **Errors:** `UNKNOWN_CUSTOM_ITEM`, `CUSTOM_ITEM_HAS_NO_EVENTS`, `INVALID_CUSTOM_ITEM`. An unregistered standard item type throws `item_schema_mismatch`. A step that throws emits nothing.
- **Resume:** emitted items land in the step's ledger entry, marked by `streamed` indices that travel up to enclosing entries. A replay puts them back quietly; `emitItemsOnReplay: true` on the `AgentHarness` streams the marked ones again, even when a whole parent replays.
- **JSON:** `"emitItems": true | { "item"?, "onStart"?: "<JSONata on the input>", "onDone"?: "<JSONata on the output>" }`. `onStart` needs `item` and gives one event; `onDone` gives the final fields, or message text without `item`; no value emits nothing.

**`customItem({ type, description?, event?, output })`** declares a custom item, shaped like `tool()`.
- `type` is `prefix:name`, else `INVALID_CUSTOM_ITEM_TYPE`.
- `event` and `output` take any Standard Schema or a JSON Schema object (validated via `z.fromJSONSchema`, typed via `FromJsonSchema` when written `as const`).
- `output` must be an object, or a union of objects (discriminated union, `z.union`, JSON Schema `oneOf`), none declaring `id`/`type`, else `INVALID_CUSTOM_ITEM_SHAPE`. A union's final item is `{ id, type, ...option }`, so one union can be both `event` and `output`.
- JSON documents declare items in a root or node `customItems` map: `{ "<name>": { "type", "event"?, "output" } }`, in JSON Schema.
- `workflow({ document, customItems })` adds TypeScript declarations. A name in both must share its `type` (`CUSTOM_ITEM_MISMATCH`), and the TypeScript schema wins.
- `workflow()` returns a `TypedWorkflowStep` branded with every item it can emit (`'~customItems'`, including an `as const` document's), and `AgentHarness` infers `TItem` from `agentGraph`:
  - `getItemStream()`: `StreamingItem | CustomStreamingItem<TItem>`, where events have `isComplete: false` and the final has `isComplete: true`, same `id`;
  - `getFullStream()`: adds `CustomItemStreamEvent<TItem>`;
  - `getAgentResponse()`: `HarnessResponse<Item | CustomItemOf<TItem>>`.
- Narrow with `isCustomItem(value, item)` / `isCustomItemEvent(event, item)`.
- See spec 34.

**Generator `runCode`.** `execute` may be an async generator, like a tool's. Yields are events of the item `emitItems` names; the return value is the output. A generator body whose step names no item with an `event` schema throws `CUSTOM_ITEM_HAS_NO_EVENTS` when built.

The optional `subprocess` field makes this specific step run through a different adapter — e.g. `createLocalSubprocessAdapter({storage})` from `@noetic-tools/platform-node` for an out-of-process child, or an in-memory test double for unit tests. Resolution order at dispatch time is `detachedSpawn-overrides.subprocess ?? step.subprocess ?? harness.subprocess`. When omitted, the step uses the harness default.

### callModel

Model call with optional tools and structured output.

```typescript
type Lazy<T, TContext = ContextData> =
  | T
  | ((ctx: Context<TContext>) => T | Promise<T>);

callModel<TContext = ContextData, I = unknown, O = unknown>({
  id: string;
  model?: Lazy<string | undefined, TContext>;       // eager string or (ctx) => string; falls back to harness `model`
  instructions?: Lazy<string | undefined, TContext>;
  tools?: Lazy<Tool[] | undefined, TContext>;       // allowed tool subset (undefined = all, [] = none)
  toolChoice?: ToolChoice;                          // 'auto' (default) | 'required' | 'none' | { tool: name }
  output?: StandardSchemaV1<unknown, O> | OutputCodec<O>;  // any Standard Schema v1 (Zod default) OR a streaming codec (see Generative UI)
  outputJsonSchema?: Record<string, unknown>;            // explicit fallback/override after Zod and StandardJSONSchemaV1
  params?: ModelParams;                             // temperature, topP, maxTokens, serviceTier (stopSequences: deprecated, ignored)
  emit?: boolean | ((eventType: string, data: Record<string, unknown>, ctx?: Context) => boolean);
  projection?: ProjectionPolicy;                    // overrides the harness default for this step
}): StepCallModel<TContext, I, O>
```

**Service tier.** `params.serviceTier` (a `ServiceTier` value: `auto`, `default`, `fast`, `flex`, `priority`, `scale`, `ultrafast`) is forwarded to OpenRouter unchanged. The served tier lands on `ctx.lastStepMeta.serviceTier` / `LLMResponse.serviceTier`, `undefined` when the provider reports none (never an echo of the request). JSON workflows accept the same field under a `callModel` node's `params`.

`tools` specifies which tools the model may invoke for this step. Before execution, the harness collects all tools from every `callModel` step in the tree into a unified set. Every LLM call sends the full set (keeping the tool prefix prompt-cache stable across steps), while `tools` narrows the allowed subset via `tool_choice: { type: "allowed_tools", mode: "auto" }`; the harness also answers a call to any other tool with an `Error: unknown tool` result instead of running it. Omit `tools` to allow all; set `tools: []` to disable tools for the step.

**Tool choice.** `toolChoice` (a `ToolChoice`: a `ToolChoiceMode` value `'auto' | 'required' | 'none'`, or `{ tool: name }`) works inside the `tools` restriction and always keeps the full tool set on the wire. `'required'` restricted → `allowed_tools` with `mode: "required"`, unrestricted → `"required"`; `'none'` → `"none"`; `{ tool }` → `{ type: "function", name: <wire name> }`. `'required'` and `{ tool }` apply to the first model request only; once the model has called a tool, later rounds revert to `'auto'`. `{ tool }` naming a client tool missing from an eager `tools` array throws `UNKNOWN_TOOL_CHOICE` at build time; with omitted or lazy `tools` it throws at request time if the tool is outside the unified set or restriction. JSON `callModel` nodes take the same `toolChoice` field.

**Lazy params.** `model`, `instructions`, and `tools` each accept either an eager value or a `(ctx) => value` getter resolved at step execution. Getters see the live `Context`, so a step can read `ctx.harness.config.params` or `ctx.unifiedTools` to produce per-run values without baking them in at build time. Function-form `tools` are NOT walked by `collectAllTools`; tools needed in the harness-wide pool should be registered via `AgentHarness.tools`. Eager `model` strings are validated at build time (empty → `MISSING_MODEL`); function-form models are validated after resolution with the same error code. A step with no `model` runs on the harness `model` (`new AgentHarness({ model })`, read as `ctx.harness.config.model`); with neither it fails with `MISSING_MODEL` when it runs.

```typescript
callModel({
  id: 'plan-chat',
  model: (ctx) => ctx.harness.config.params.model as string,
  instructions: (ctx) => composeInstructions(ctx),
  tools: (ctx) => (ctx.unifiedTools ?? []).filter((t) => PLAN_MODE_TOOL_NAMES.has(t.name)),
});
```

**Generic-param order.** The signature is `callModel<TContext, I, O>`, NOT `<I, O>`. Writing `callModel<string, unknown>(...)` silently sets `TContext = string`, which yields misleading errors when the step is composed into a harness whose context shape is anything else. Either pass all three (`callModel<MyContext, string, string>(...)`) or pass none and let inference drive from the object literal.

**Lazy params disable eval-optimizer rewrites.** `@noetic-tools/eval`'s optimizer walks the step tree and swaps candidate strings into `instructions` / tool `name` / tool `description`. It skips fields whose value is a function because there is no way to substitute a string for a getter without dropping the getter's runtime logic. Use eager values for any field you want the optimizer to tune; reserve function-form only for fields that genuinely need per-execution context.

`emit` controls framework event emission (default `true`). Set `false` to suppress all, or pass a filter function.

`output` accepts any Standard Schema v1 schema (assistant text is JSON-parsed and validated; Zod runs `safeParse`, other validators run `~standard.validate` with sync/Promise support, and the parsed/transformed value is returned) OR an `OutputCodec<O>`. Model JSON Schema resolves through Zod's native converter, StandardJSONSchemaV1, then `outputJsonSchema`; the explicit field overrides the trait for non-Zod schemas and falls back when conversion throws. The OpenUI codec (`openUi(library)`) makes the model render a UI instead of returning text; see [Generative UI](#generative-ui-openui).

The agent harness assembles the View before calling the model: context layer items (`role: developer`) banded around the conversation history. The `instructions` field is not a View item — it is sent as the request's separate `instructions` field, followed by the text of any `role: system` messages pulled out of the View.

`AgentHarness.execute` accepts a plain string, one item, or an item array. Use an `InputMessageItem` when the input needs structured content; its `content` array supports `input_text`, `input_image`, `input_file`, `input_video`, and `input_audio` parts. Set `videoUrl` to a URL or base64 data URL and choose an OpenRouter model with video input support. An audio part is `{ type: 'input_audio', inputAudio: { data, format } }`: raw base64 and a format such as `wav` or `mp3`.

### invokeTool

Direct tool execution (not via LLM selection).

```typescript
invokeTool<TContext = ContextData, I = unknown, O = unknown>({
  id: string;
  tool: Tool<StandardSchemaV1<unknown, I>, StandardSchemaV1<unknown, O>>;
  args?: Partial<I> | ((input: I, ctx: Context) => unknown);  // preset args laid over the input, or a function giving them all
}): StepInvokeTool<TContext, I, O>
```

### conditional

Conditional routing. The `route` function returns a step to execute or `null` to pass through.

```typescript
conditional<TContext, I, O>({
  id: string;
  route: (
    input: I,
    ctx: Context<TContext>,
    run: ExecuteStepFn,             // runs a step through the interpreter
  ) => Step<TContext, I, O> | null | Promise<Step<TContext, I, O> | null>;
}): StepConditional<TContext, I, O>

type ExecuteStepFn = <TContext, I, O>(step: Step<TContext, I, O>, input: I, ctx: Context<TContext>) => Promise<O>;
```

Use `run` when the route must run a step to choose, such as a decision. `run` goes through the interpreter, so the step gets its own span and ledger entry. `run` keeps the step's output type, so `await run(triage, input, ctx)` returns typed answers.

### step.extract

`step.extract({ id, fields, state?, assets?, referenceDate?, includeQuantiles?, returnStateText? })` calls Cloudflare Clairic through OpenRouter and returns an `ExtractResponse` typed from the field map. Read `result.answers.<field>.value`, which may be null, and any provider metadata such as `confidence` or `pNull`. `state` can be text or a function of `(input, ctx)`. The step reads its input by default. Use `state: { from: 'turn' }` to read current user-message text from a session. Set the harness's `callModelDefaults.provider` to `openrouter` and configure the key. In JSON use `kind: "extract"` with the same field map and a literal `state`, `{ "from": "turn" }`, or `fromParams.state` naming a harness param that supplies the text.

### decide

Asks a model typed questions about the current context and returns typed answers with probabilities. Unlike `callModel`, it never appends to the item log, runs no steering hooks, and runs no layer `store()`. Use it to get a small value the program branches on. Spec: `specs/32-decide.md`.

```typescript
decide<const Q extends DecideQuestions, TContext = ContextData, I = unknown>({
  id: string;
  model?: Lazy<string, TContext>;               // falls back to harness `decisionModel`
  instructions?: Lazy<string | undefined, TContext>; // framing shared by every question; GEPA candidate at `<path>.instructions`
  questions: Q;                                 // keys are question ids; an empty map is a type error
  view?: 'full' | 'layers' | 'none';            // default 'full'
  context?: (ctx: Context<TContext>) => Record<string, unknown> | Promise<Record<string, unknown>>; // sent as one `context` entry
  projection?: ProjectionPolicy;                // default DECISION_PROJECTION
  samples?: number;                             // estimated path only; default 1
  headers?: Readonly<Record<string, string>>;   // native path only: extra HTTP headers, passed through unread
  emit?: boolean | ((eventType: string, data: Record<string, unknown>, ctx?: Context) => boolean);
}): DecideStep<TContext, I, Q>                  // StepDecide<TContext, I, DecideAnswers<Q>> & { questions: Q }
```

Do not pass type arguments: `Q` is inferred from `questions`, and the answers keep their literal types. To type `ctx.context`, annotate the selector's parameter:

```typescript
type Billing = { billing: { plan: 'free' | 'pro' } };

const refundCheck = decide({
  id: 'refund-check',
  view: 'none',
  context: (ctx: Context<Billing>) => ({ plan: ctx.context.billing.plan }),
  questions: {
    eligible: { type: 'boolean', instructions: 'Does the customer qualify for a refund on their plan?' },
  },
});
```

**Questions:**

```typescript
interface BooleanQuestion {
  type: 'boolean';
  instructions?: string;
  criteria?: { true?: string; false?: string }; // required when instructions is absent
  threshold?: number;                           // P(yes) at or above which value is true; default 0.5
}

interface ChoiceQuestion<K extends string> {
  type: 'choice';
  instructions?: string;
  choices: readonly K[] | Readonly<Record<K, string>>; // 1–255 options; record form adds descriptions
}

interface ScoreQuestion<L extends string> {
  type: 'score';
  instructions?: string;
  levels: readonly L[] | ReadonlyArray<{ label: L; description?: string }>; // 2–10, lowest first
}
```

Score levels are an array because a record cannot carry order: JavaScript sorts integer-like keys first.

**Answers:** `DecideAnswers<Q>` maps each question id to its answer or a `Refusal`. Choice values and level labels keep their literal types.

```typescript
interface BooleanAnswer { type: 'boolean'; value: boolean; probability: number }  // value = probability >= threshold
interface ChoiceAnswer<K> { type: 'choice'; value: K; confidence: number; probabilities: Record<K, number> }
interface ScoreAnswer<L> {
  type: 'score';
  value: number;     // probability-weighted level index, 0 = lowest
  level: L;          // most probable level (not `value` rounded)
  confidence: number;
  probabilities: Record<L, number>;
}
interface Refusal { type: 'refusal' }   // the model declined this one question
```

Check `answer.type === 'refusal'` before reading `value`. `confidence` is the provider's own certainty, not the top probability; on the estimated path it is the top probability.

**What the model sees:**

| Source | Controlled by |
|--------|---------------|
| Step input | always (strings verbatim, other values as JSON) |
| Layer recall output | `view: 'full'` or `'layers'` |
| Projected history | `view: 'full'` |
| `context` selector | one JSON entry named `context` (its keys cannot clash with `input` or the view) |

Recall runs with `{ peek: true }` (see [RecallOptions.peek](#recalloptionspeek)), so a decision never drains layer state meant for the next `callModel` call. After the call, layers hear about it through [`onDecision`](#ondecision).

**Asking again.** Within one execution, the same decide step id with the same input and the same conversation length returns its earlier answers with no model call. Two nested `routeSwitch`es over one decision pay once and cannot disagree; a loop that asks again after new items land gets a fresh decision.

**Model paths.** A decision model (one whose OpenRouter output modalities include `decisions`, such as `'typesafe/jev-1.14'`) answers in one pass with calibrated probabilities (`source: 'native'`). Any chat model also works: the harness asks for probabilities as structured output and averages `samples` runs (`source: 'estimated'`). Estimated probabilities are not calibrated; use them for routing thresholds only. `headers` are sent with the native request, unread: `headers: { 'TypeSafe-Danger-Zone-Long-Context': 'true' }` turns on TypeSafe's long-context limits. They cannot replace the harness's dispatch header, and credentials do not belong in them. A native call follows the provider's base URL: when it is not OpenRouter's, decisions go to `<baseUrl>/api/alpha/decisions`, never to openrouter.ai.

- Native: only an explicit provider refusal becomes a `Refusal`; a missing or mistyped answer is `model_parse_error`. `probabilities` always has every outcome (`0` when missing). A one-sided boolean `criteria` joins the instructions (`Yes means: …`). A failed model lookup (other than 404) is not cached; that call goes estimated and the next one asks again.
- Estimated: samples that fail or do not parse are dropped; the step fails only when none parse, and still counts what the samples spent.

**Metadata.** `ctx.lastStepMeta` is merged, not replaced: it gains `usage`, `cost`, and `decision` (`{ modelId, source: 'native' | 'estimated', refused: string[] }`) and keeps the previous step's `toolCalls`, so `until.noToolCalls()` still works after a decision. Tokens and cost roll into `ctx.tokens` / `ctx.cost`. Each call opens a `decide.call` span.

**Errors:**

| Condition | Error |
|-----------|-------|
| Empty `id` | `NoeticConfigError` `EMPTY_STEP_ID` (build time) |
| Empty eager `model`, or no model on step or harness | `NoeticConfigError` `MISSING_MODEL` |
| Empty question map, boolean with neither `instructions` nor `criteria`, choice count outside 1–255, level count outside 2–10, duplicate choices or levels, `threshold` outside `[0, 1]` | `NoeticConfigError` `INVALID_DECIDE_QUESTIONS` (build time) |
| `samples` not a positive integer | `NoeticConfigError` `INVALID_DECIDE_SAMPLES` (build time) |
| Malformed or incomplete response | `model_parse_error` |
| Provider rate limit | `model_rate_limit` |
| Provider rejects the request (e.g. images on a text-only model) | `step_failed` |
| Context aborted mid-call | `cancelled` |

A refusal is an answer, not an error.

### routeSwitch

Runs a decide step and routes the **original input** (not the answers) to one of several steps. Builds a `StepConditional`; it is not a new step kind. The decide step runs through the conditional's `run` argument, so it gets its own span, ledger entry, and `onDecision` call.

```typescript
// Key form: route by one question. `cases` has exactly one step per outcome; `uncertain` is required.
routeSwitch({
  id: string;
  decide: DecideStep<TContext, unknown, Q>; // the value decide() returns
  on: K;                                // question id (keyof Q)
  cases: Cases;                         // keys: exactly CaseKeyOf<Q[K]>
  minConfidence?: number;               // [0, 1]
  uncertain: U;                         // on refusal, or confidence below minConfidence
}): StepConditional<TContext, StepInput<Cases[keyof Cases] | U>, StepOutput<Cases[keyof Cases] | U>>

// Function form: combine answers. `default` is required.
routeSwitch({
  id: string;
  decide: DecideStep<TContext, unknown, Q>;
  on: (answers: AnsweredAll<Q>, ctx: Context) => C;   // answers with refusals removed
  cases: Cases;                         // keys: a subset of C
  default: D;                           // taken when `on` returns a key with no case
  uncertain?: U;                        // on any refusal; falls back to `default`
}): StepConditional<TContext, StepInput<Cases[keyof Cases] | D | U>, StepOutput<Cases[keyof Cases] | D | U>>
```

`CaseKeyOf` is the choice values for a choice question, `'true' | 'false'` for a boolean, and the level labels for a score (routed by `level`). A missing case, a misspelled extra case, or an `on` that names no question is a type error. The output type is the union of every case's output (plus `uncertain` / `default`), so cases may return different types. `StepInput<S>` / `StepOutput<S>` are exported from `@noetic-tools/core`.

Key-form confidence is the provider's `confidence` for choice and score answers. For booleans it is the probability of the side `value` picked (`probability` for yes, `1 − probability` for no), which respects the question's `threshold`. Every key-form outcome runs a typed step; the switch never passes its input through.

`routeSwitch` sets an internal `_rebuild` on the conditional, so GEPA can swap the decide step or a case and the swap is what runs.

```typescript
const escalate = routeSwitch({
  id: 'escalate',
  decide: triage,
  on: (a) => (a.isUrgent.value && a.urgency.value >= 1.5 ? 'page' : 'queue'),
  cases: { page: pageOnCall, queue: routeTicket },
  default: routeTicket,
});
```

Each route adds a `route_switch` event to `ctx.span` with `stepId` and `case` (the case taken, `uncertain`, or `default`).

**Build-time errors** (`NoeticConfigError`):

| Code | Condition |
|------|-----------|
| `EMPTY_STEP_ID` | empty `id` |
| `UNKNOWN_ROUTE_QUESTION` | key form: `on` names no question of `decide` |
| `INCOMPLETE_ROUTE_CASES` | key form: an outcome of `on` has no case |
| `INVALID_MIN_CONFIDENCE` | `minConfidence` outside `[0, 1]` |
| `MISSING_UNCERTAIN_STEP` | key form: no `uncertain` |

### aiCondition

A `Condition` that asks a model one yes/no question about the input. It is a one-question boolean decide: it calls `ctx.harness.decide` with the serialized input as its only state. Works with decision models natively and with chat models through estimated probabilities.

```typescript
aiCondition<I>({
  model: string;        // decision or chat model id
  prompt: string;       // the yes/no question
  threshold?: number;   // P(yes) at or above which the condition holds; default 0.5
}): Condition<I>        // (input: I, ctx: Context) => Promise<boolean>
```

A refusal counts as `false`. A malformed response throws `NoeticError` `model_parse_error` (with `stepId: 'aiCondition'`), a provider failure throws `step_failed` (same `stepId`), and an abort throws `cancelled`. Tokens and cost roll into the context.

```typescript
const wantsRefund = aiCondition<string>({
  model: 'typesafe/jev-1.14',
  prompt: 'Does the customer ask for a refund?',
  threshold: 0.7,
});

conditional({
  id: 'refund-gate',
  route: async (input: string, ctx) => ((await wantsRefund(input, ctx)) ? refundFlow : null),
});
```

### inParallel

Parallel execution with three modes.

```typescript
// `paths` is an array of steps, or a function (input, ctx) => Step[]

// Race: first to complete wins
inParallel<I, O>({ id, mode: 'race', paths })

// All: wait for all, merge results
inParallel<I, O>({ id, mode: 'all', paths, merge: (results) => O })

// Settle: wait for all (including failures), merge
inParallel<I, O>({ id, mode: 'settle', paths, merge: (results: SettleResult[]) => O })

// Dependencies ('all' and 'settle', array form): d starts when c completes, not when a and e do
inParallel<I, O>({ id, mode: 'settle', paths: [a, c, e, { step: d, dependsOn: ['c'] }], merge })

// Open graph ('settle' only): a failed path is held for a decision, its dependents stay blocked
inParallel<I, O>({ id, mode: 'settle', onFailure: 'hold', paths, merge })
```

Option types are exported for building options apart from the call:

```typescript
import type { ConditionalOpts, InParallelOpts, MergeFn, SettleResult } from '@noetic-tools/core';

type MergeFn<TContext = ContextData, O = unknown, R = O> = (results: R[], ctx: Context<TContext>) => O;
// InParallelOpts<TContext, I, O>: one shape per mode; merge is MergeFn<TContext, O> for 'all',
// MergeFn<TContext, O, SettleResult<O>> for 'settle', and absent for 'race'.
// ConditionalOpts<TContext, I, O>: { id, route }
```

**Path ids.** `{ id, step }` in `paths` (type `NamedPath`; `id` also on `{ step, dependsOn }`) gives the path an id that stays when its step is renamed or gets others beside it: results, `dependsOn`, decisions and resume go by it. It runs as a `sequence` with that id, also for one step. Without it the id is the step's, or an array's step ids joined by ` > `. Give ids before the graph first runs. In JSON it is the node's `id`.

**Path dependencies.** A path with `dependsOn` takes `DependentPathInput<I, O>` = `{ input, outputs }`, with `outputs` keyed by dependency id (its item log does not include the dependencies' items; layer state they returned is there). In `settle`, a failed path skips its dependents only, transitively: `SettleResult` is `{ stepId, status: 'fulfilled' | 'rejected' | 'skipped', value?, error?, failedDependency? }`, `failedDependency` being the path that failed. In `all`, failure stays fail-fast. A cycle, self-reference, unknown id, repeated path id, or `dependsOn` in `race` throws `INVALID_PATH_DEPENDENCY` at build time. `concurrency` counts running paths only. On resume, completed paths replay by id and a failed `settle` path stays failed.

**Open graphs.** With `onFailure: 'hold'` a failed path is a held call (`reason: 'path'`, `name` its id, `path: ParallelPath`) in `pending()`, `onHeld` and `tool_call_held`; a turn with only held paths and waits left parks. Settle a path from any process with `execute({ type: 'noetic:decision', callId, argsHash?, output } | { …, action }, { threadId })`, `callId` being the path's `callId` or its id when no other open path has it:

- held: `output` completes it, `allow` runs it again from its last recorded step (after an `*_outcome_unknown` error it says that effect may be repeated), `deny` leaves it `rejected` and skips its dependents.
- waiting to start: `output` completes it unrun, `deny` withdraws it (`skipped` with no `failedDependency`; its dependents name it). `allow` is refused.
- running: `output` is kept in case it fails. `allow` and `deny` are refused. Ended: all refused. `guide` never fits. Refusals are `hold_refused`; the same decision again is a no-op.

**Adding paths.** A JSON `inParallel` node with `"onFailure": "hold", "open": true` takes paths while it is open, may start with `"paths": []`, and ends only once it is closed and every path has ended. Only in the document a thread's `agentGraph` runs (no subflow, `each`, `dynamicWorkflow` or `cassette`):

```typescript
await harness.execute({ type: 'noetic:paths', parallel: 'tasks', key: 'plan-1', add: [/* nodes with id, dependsOn? */] }, { threadId });
await harness.execute({ type: 'noetic:paths', parallel: 'tasks', drop: ['a', 'b'] }, { threadId }); // ended paths, with all that depend on them
await harness.execute({ type: 'noetic:paths', parallel: 'tasks', compact: { beforeRevision?: 10, beforeMs?: Date.now() - 86_400_000 } }, { threadId }); // prune historical tombstones/receipts
await harness.execute({ type: 'noetic:paths', parallel: 'tasks', close: true }, { threadId });
```

Each resolves `{ status: 'applied' | 'duplicate', compacted?: { additions, tombstones, clearedMarks, throughRevision } }` once stored, whatever the turn is doing (in a list: nothing). You can also set `"retention": { "minAgeMs"?, "maxTombstones"? }` on the `open` `inParallel` node for automatic bounded compaction on turn wake (`maxTombstones` acts as a hard cap even for tombstones newer than `minAgeMs`). Same `key` and nodes: `duplicate`, until compacted or the graph is over. All or nothing: a refusal is `paths_refused` with `code` `'not_open' | 'closed' | 'key_reused' | 'id_used' | 'in_use' | 'invalid'` and `reason`. Just after the start, before the turn reaches the graph, it is `not_open`: retry. Nodes get the document's tools, connections, workflows and params, no others. Dropped ids and keys stay used until compacted (statically declared path tombstones are never compacted). An addition or close is a decision about the turn: the options passed with it are those the turn it wakes runs with until it next comes to rest (an added path that waits behind a held one longer than that gets the turn's own), and a message in the same list follows that turn instead of replacing it.

`(await harness.getStoredThread(threadId))?.paths` is `ParallelPath[]` while the graph is open: `{ id, callId, parallel, dependsOn, status: 'pending' | 'running' | 'held' | 'blocked' | 'done' | 'failed' | 'withdrawn' | 'skipped', blockedBy?, error?: { kind, message } }`. Outputs given by hand are not checked against the path's type. A path that depends on work outside the graph checks for it and throws until it is done; the host then sends `allow`.

**Paths run concurrently -- the one exception to array order.** Every other array of steps in Noetic (`loop`'s `steps`, a JSON `sequence`) runs one step at a time, in order, each on the previous step's output. `inParallel` starts all its paths together (up to `concurrency`), and every path gets the same input. Steps *inside* one path still run in order.

Each parallel path gets a deep clone of parent state. Mutations in one path don't affect siblings.

Each path is also a context child boundary: it inherits the parent's layers and tool pool, `onSpawn` seeds its per-path layer state (items from `onSpawn` are NOT appended — the path already has the parent's item log), and `onReturn` merges a *successful* path back. Merges are serialised across paths, so concurrent workers don't clobber one parent state.

Each path runs under an `inParallel.path` span (child of `ctx.span`) with `NoeticAttr.NODE_ID` (path id), `.PARALLEL_ID`, `.PARALLEL_INDEX`; a failure stamps `error: true` + `NoeticAttr.ERROR_KIND`, a cancellation (or a path that never starts) only `ERROR_KIND: 'cancelled'`.

### spawn

Child execution with context boundary. Context layers control what state crosses the boundary.

```typescript
spawn<TContext = ContextData, I = unknown, O = unknown>({
  id: string;
  child: Step<TContext, I, O>;
  context?: ContextConfig | ContextLayer[];
  timeout?: number;
  steers?: 'forward' | 'hold';    // 'forward' lets the child apply session steers; default 'hold'
  subprocess?: SubprocessAdapter; // per-step adapter override
}): StepSpawn<TContext, I, O>
```

The options object is exported as `SpawnOpts<TContext, I, O>` (`import type { SpawnOpts } from '@noetic-tools/core'`).

Per-step `subprocess` mirrors `runCode` — use it to pin a specific spawn to an out-of-process adapter (real OS subprocess with durable handle manifests) or a test double (in-memory adapter that records the request for assertions). Resolution precedence is the same: `detachedSpawn-overrides.subprocess ?? step.subprocess ?? harness.subprocess`.

The child runs under a `spawn` span (child of `ctx.span`, `NoeticAttr.NODE_ID` = spawn id), ended and exported when the child settles; failures stamp it like `inParallel.path`.

**Parent updates.** A layer hook `onParentUpdate({ parentState, childState, childCtx })` runs in a live child — every `spawn` child and every running `inParallel` path — each time the parent writes that layer's state through the layer state store (`store()` and other hooks that return state, layer functions, a sibling's `onReturn` merge; in-place mutation is not a write). Return `{ childState?, items? }` (`'childState' in result` writes it; `items` append to the child's log) or nothing to ignore. It runs in the background: the parent's write never waits or fails. Per child, one at a time in write order; not ordered against the child's own hooks. Timeout `timeouts.onParentUpdate` (default 5 s); throw/timeout → diagnostic `hook: 'onParentUpdate'`, update dropped. The child stops taking updates before `onReturn` (a running delivery finishes first) and is forgotten on cleanup. `harness.detachedSpawn` contexts (no `onSpawn`/`onReturn`) and out-of-process steps get no updates.

### loop

Iteration with termination predicates.

```typescript
loop<I, O>({
  id: string;
  steps: ReadonlyArray<Step<I, O>>;
  until: Until | StepDecide; // a predicate, or a decide step asking ONE boolean question
  maxIterations?: number;    // default 1000; Infinity = uncapped (ends only via until, error, or abort)
  maxHistorySize?: number;   // bounds snapshot.history (default 100, oldest dropped first)
  inbox?: Channel<string>;
  parkTimeout?: number;
  prepareNext?: (output: O, verdict: Verdict, ctx: Context) => I;
}): StepLoop<I, O>
```

**`steps` run in order, every iteration.** Each step starts after the one before finishes and takes its output as input; the last step's output is the iteration's output, which `until` judges. A step that throws ends the iteration (see `onError`). For concurrent work, put an `inParallel` in `steps`.

**Decide as `until`.** Pass a `decide()` step straight in — `until: isDone` or `any(until.maxSteps(20), isDone)`. It must ask exactly one boolean question (else `INVALID_UNTIL_DECIDER` at build time). Each iteration it runs on the iteration's output: yes stops; no or a refusal continues. Reason: `decide 'is-done' answered 'stop' yes (p=0.91)`. It asks afresh every iteration (decide's within-execution reuse does not apply), writes nothing to the conversation unless it has `emitItems`, and merges into `ctx.lastStepMeta`. With `maxIterations: Infinity`, a model that keeps refusing loops until abort — add a `maxSteps` backstop when that matters. A throwing predicate stops the loop, but `cancelled` and any `NoeticConfigError` (e.g. `MISSING_MODEL`) propagate and fail it.

```typescript
const isDone = decide({ id: 'is-done', questions: { stop: { type: 'boolean', instructions: 'Is the task finished?' } } });
loop({ id: 'work', steps: [act], until: isDone, maxIterations: Number.POSITIVE_INFINITY });
```

Predicates get an optional second argument `run: UntilRun` (`{ ctx, executeStep }`) from the loop; `any`/`all` forward it.

Each verdict adds a `loop.verdict` event (`NoeticEvent.LOOP_VERDICT`) to the enclosing `ctx.span` (a `spawn` child's or `inParallel` path's own span when nested in one) — loops open no span of their own — with `{ loop, iteration, stop, reason? }`. `feedback` is never recorded. A failing `onReturn` hook at a spawn or inParallel boundary does not fail the step: the result passes through unchanged and the child's own span (`spawn` or `inParallel.path`) gets a `spawn.summary_failed` event (`NoeticEvent.SPAWN_SUMMARY_FAILED`) with `{ stepId, layerId, message }`.

### schedule

Schedule a step on a fixed interval, optionally woken sooner by a channel message. The operator runs forever until the executing context is aborted; cancellation flows through `harness.abort` and interrupts the parking promise immediately.

```typescript
schedule<I, O>({
  id: string;
  step: Step<I, O>;
  interval: number;                    // period, start-to-start
  inbox?: Channel<unknown>;            // any message cuts the wait short
  onError?: 'continue' | 'fail';       // default 'continue'
  jitter?: number;                     // default 0; ms ± randomized
}): StepSchedule<I, O>
```

`onError: 'continue'` (default) emits an `schedule.iteration.error` span event with the caught error attached, then re-loops — daemon-friendly. `onError: 'fail'` propagates and terminates the operator (and any enclosing `inParallel`). Returns `Step<I, void>` so it composes into `inParallel({ paths })` and `spawn({ child })` for orchestrating long-running scheduled work.

### tool

Typed tool factory with Standard Schema validation (Zod default, any Standard Schema v1 validator accepted).

```typescript
tool<I, O>({
  name: string;
  description: string;
  input: StandardSchemaV1<I>;
  output: StandardSchemaV1<O>;
  inputJsonSchema?: Record<string, unknown>;  // explicit fallback/override after Zod and StandardJSONSchemaV1
  execute: (args: I, toolCtx: ToolExecutionContext) => Promise<O>;
  needsApproval?: boolean;                // harness approveToolCall decides each call (see Tool approval)
  toModelOutput?: (result: O, args: I) => ToolModelOutput; // what the model gets instead of the JSON text, e.g. an input_image
  context?: ToolContextDeclaration;
  ui?: ToolUiDeclaration<I, O>;           // call/progress/result/error render fns (generative UI)
  itemSchemas?: ItemSchemaExtensions;     // { items?, developerMessages?, toolCalls?, toolResults? }
  decorateResultItem?: (params) => Item;  // enrich the harness-created tool-result item
}): Tool
```

`toolWithGenerator({ …, event, async *execute })` is the streaming form: it adds
the `event` schema and takes an async generator, and its `ui.progress(events)`
is typed from `event` (the non-generator `tool()` has no events to render).

**`presentation`** — how a call presents to a host, the same fields an agent's own calls carry: `{ kind?, title?: string | (args) => string, locations?(args): Array<string | { path, line? }>, progress?(events): { status?, title?, progress?, content?, … } | null, content?(result, args): ToolContent[] }`. Every call event also carries `toolId` (+ `toolServer`): the tool's own `name`, or `presentation.identity` (`{ id, server? }` or `(args) => …`); connection tools declare `{ id: op, server: connection }`, so grouping by `(toolServer, toolId)` merges a model's and an agent's calls to one MCP tool. A layer can declare `plan(state): AgentPlan | null` (the `plan()` layer gives its PRD as `{ markdown }`); the harness emits `plan_updated`/`plan_removed` live, whenever the layer's state is written (any path: model or ACP-agent tool calls, code steps, `store()`, init). The runtime puts title/kind/locations on `tool_call_started`, `progress` on each `tool_progress` (one per yielded event of a generator tool), and `content` (diffs `{ type: 'diff', path, oldText, newText }`, terminals, resources, and text/media as `InputContentPart`s — an image is `{ type: 'input_image', imageUrl }`) on `tool_call_completed` of a call that did not fail — on the `callModel` loop and on calls an ACP agent makes through the tool bridge. Presentation only; a throwing method presents nothing. The old `acp: { kind, title, locations }` is deprecated and read when `presentation` is absent.

**`toModelOutput(result, args)`** — set it when the model should see something other than the result's JSON text, typically an image: return a string or content parts (`{ type: 'input_text', text }`, `{ type: 'input_image', imageUrl, detail? }`, `{ type: 'input_file', … }`). It applies to the round the call was made in; the result item, `tool_call_completed`, the durable call record, `ui` and `decorateResultItem` keep the JSON text, and a later turn shows the model that text. Not called for a failed call. Called for a held call answered with an `output`, and again on resume for each replayed call (with the recorded result), so keep it synchronous and pure. `result` arrives as its JSON round trip (a `Date` as ISO text) and `args` as the input schema reads them. If it throws, the model gets the JSON text and `tool_model_output_failed` is emitted. Not called for tools an ACP agent runs or for `invokeTool`.

**`itemSchemas` contract** — extension schemas are additive and owner-scoped:

- A tool's `toolResults` schemas validate ONLY that tool's own result items (strictly: a result matching none of them fails the round with `NoeticError` kind `item_schema_mismatch`). They never reject a sibling tool's results; tools without `itemSchemas` fall back to the base structural parse.
- Schemas are **gates, not normalizers**: on match the original item is returned unchanged (undeclared fields like the framework-generated `id`/`status` survive). Zod `.transform()` / `.default()` in extension schemas are unsupported.
- `decorateResultItem` output must satisfy the tool's own `toolResults` schemas — including for error outputs (e.g. malformed-arguments results), so declare error-shaped results or make decorated fields tolerant.
- Harness-level `itemSchemas.schemas` (on `AgentHarness` opts, an `ItemSchemaConfig` of `{ schemas?, strict? }`) stay global and apply to every item at trust boundaries.

### step.acpAgent

Delegates one turn to an external coding agent over the [Agent Client Protocol](https://agentclientprotocol.com/), the way `callModel` delegates a turn to a model. **One** `Step.kind` (`'acp-agent'`) covers every agent: the agent is passed in as an adapter, so supporting a new one never changes this API or the published workflow schema.

```typescript
step.acpAgent<TContext = ContextData, I = unknown, O = unknown>({
  id: string;
  agent: Lazy<AcpAgent, TContext>;                     // preset or custom adapter
  prompt?: Lazy<string, TContext>;                     // plain-text turn input ('' → use step input)
  content?: Lazy<ReadonlyArray<AcpContentBlock> | undefined, TContext>;  // image/audio/resource blocks
  tools?: Lazy<ReadonlyArray<StepToolEntry> | undefined, TContext>;  // tool()s, mcp({ name, … }) entries and connectionTools() picks, served through the bridge
  cwd?: Lazy<string | undefined, TContext>;            // defaults to ctx.cwdState.cwd
  mode?: Lazy<string | undefined, TContext>;           // session/set_mode before the turn
  model?: Lazy<string | undefined, TContext>;          // session/set_model before the turn
  permissions?: AcpPermissionPolicy;
  onPermissionRequest?: AcpPermissionHandler;
  instructions?: Lazy<string | undefined, TContext>;  // added to the agent's own system prompt, as callModel's
  clientCapabilities?: AcpClientCapabilityConfig;      // elicitation: false stops the agent asking questions
  output?: StandardSchemaV1<unknown, O>;               // structured output, like callModel
  session?: AcpSessionPolicy;
  subprocess?: string;                                 // harness subprocess adapter the agent runs through, by name
  fs?: string;                                         // harness fs adapter serving the agent's fs/* calls, by name
  shell?: string;                                      // harness shell adapter serving its terminal/* calls, by name
  emit?: boolean | ((eventType: string, data: Record<string, unknown>, ctx?: Context) => boolean);
}): StepAcpAgent<TContext, I, O>
```

**A host never needs to know a step is an agent.** `instructions` goes as the protocol `systemPrompt` (append) when advertised, else the adapter's extension (`claudeCode()`: `_meta.systemPrompt.append`; any agent: `defineAcpAgent({ instructionsMeta })`), else `NoeticConfigError` `AGENT_CAPABILITY_MISSING`. Vendor session options live on the adapter: `claudeCode({ sessionMeta })` / `defineAcpAgent({ sessionMeta })`, sent as `_meta` on every session. An agent's `elicitation/create` is a held call with `reason: 'question'` and `question: { message, schema?, url? }` — answered via `onHeld` / `pending()` / `execute()` decisions (and `readHeldCallEvent` on the stream): `{ output }` (checked against `schema`; an agent's form is closed) accepts, `deny` declines, anything else cancels; the turn stays live; the hold id uses the agent's JSON-RPC id and the answer is kept until the step ends, so a resumed host is not asked twice. JSON nodes and grants take `clientCapabilities.elicitation` (granted by default). A served run (`serveAcp`) forwards held questions to the editor as `elicitation/create`, or declines them when the editor cannot show forms. Only the step's own session produces output: each subagent (child session; the `subagents` capability is always advertised) is a nested agent — its events carry `scope: { id, parentId?, title? }`, framed by `agent_started` (`{ title?, description?, callId?, cancellable }`: the call that started it, and whether `harness.stopAgent(scope.id)` can stop it alone while the turn goes on) / `agent_status` / `agent_completed`, its prompt a scoped user message on `item_appended`; `getTextStream` / `getReasoningStream` / `getItemStream` leave scoped events out, `getFullStream` keeps them. `spawn` is not scoped (a context boundary, not a sub-agent). Unknown sessions are dropped; through the keeper, a child's traffic is kept, held and replayed with its root turn. Failures are Noetic errors (`AGENT_CAPABILITY_MISSING`, `step_failed`), on the stream too. Sessions carry a settings fingerprint (`AcpSession.fingerprint`, `AcpAgentConnection.fingerprintFor`): a reuse or a reattach with different instructions/agent settings is `ACP_SESSION_SETTING_CONFLICT`; a resume starts over only when the agent is confirmed gone (`AcpConnectError.gone`, JSON-RPC `-32002`); on a conflict the host lets go of a kept agent (`AcpAgentConnection.detach`) rather than stopping it. A host that must start the agent its own way uses `createLocalSubprocessAdapter({ wrap(command, { bridges, agentEnv }), onStderr, onLaunch })` from `@noetic-tools/platform-node` (`onLaunch({ pid, exited })` for each agent it starts as its own child, with `keeper: false`). A turn's usage is charged when the adapter reads it (`defineAcpAgent({ usageOf })`, a `RoundUsage`; `claudeCode()` and `codex()` do, and take `usageOf` to replace or, with `false`, drop it). `agent_config_updated` carries `{ mode?, model?, effort? }` as each turn starts, then each change; `tool_progress` carries `input` when an agent wrote more of a call's input.

**Tools.** `tools` takes what `callModel`'s takes — `tool()` definitions, connection entries (`mcp({ name, … })`) and picks (`connectionTools('linear', { ops })`, by name or from a handle or entry) — with the same semantics: omitted = every tool the run offers (connection tools included), `[]` = none. Eager entries connect at turn start (the same walk as `callModel`'s) and reach the agent by their harness names (`linear_get_issue`, `_ops`/`_call`). Noetic is always the MCP client: the agent calls everything over the loopback tool bridge (MCP 2026-07-28 only: an agent whose MCP client is older gets no tools), and each call runs the `callModel` tool pipeline (steering, validation, `needsApproval`, execution, result item, events, span), so the agent gets the exact string a model would. A connection tool's idempotency key is `<execution>:tool:<callId>` with the agent's own call id (`ToolExecutionContext.callId`), as with the model's on `callModel`. A `keepAlive: 'run' | 'harness'` session holds the turn's connections until it closes. Context layers run around each turn: recall leads the prompt as a `<context>` block; `afterModelCall`/`store` see the result. Claude Code's, Codex's, and Gemini's permission requests for these tools are allowed, recognized by adapter-set fields; `permissions` governs only the agent's built-in tools. Calls run one at a time; a pipeline failure stops further calls and fails the step. Every preset takes tools, `pi()` included (through the `pi-noetic-tools` extension, as native pi tools; the preset pins `pi-acp@0.0.32`, since 0.0.34 hangs with pi 0.73 and pi 1.x is untested), run locally or on a remote runner: give the harness `environment: { subprocess: createWebSocketSubprocessAdapter({ url, token }) }` or `createCommandSubprocessAdapter({ command: 'ssh', args: [host, 'npx', '-y', '@noetic-tools/acp', 'serve', '--stdio'] })` from `@noetic-tools/platform-node`, and run `noetic-acp serve` there. An agent attached through a custom `transport` cannot take tools: `ACP_TRANSPORT_CANNOT_LAUNCH` (its wiring has launch settings) or `ACP_TRANSPORT_CANNOT_REACH`; omitted `tools` → none. `gemini()` takes tools only as `gemini({ trustWorkspace: true })` (Gemini starts no MCP server in an untrusted folder); without it a step with `tools` fails with `ACP_AGENT_CANNOT_TAKE_TOOLS` before the agent starts. A stdio server that must run where the agent runs is `mcp({ name, command, args, env, spawn: agent.spawn })` (`AcpAgent.spawn` = `spawnOn(adapter)`), listed in `tools` like any entry. `Spawn` / `SpawnCommand` / `ByteStream` (types) are the one seam `mcp({ command, spawn })` and `spawnOn(adapter)` share. Server tools are `ACP_SERVER_TOOL`; names that collide on the wire are `ACP_TOOL_NAME_COLLISION`. No `toolChoice`. See `specs/27-acp-agent-steps.md` § Tools and `specs/38-acp-tools.md`.

Agents come from `@noetic-tools/acp`. A preset is only a launch recipe — there is no vendor SDK:

```typescript
import { claudeCode, codex, gemini, customAcpAgent } from '@noetic-tools/acp';
import { createLocalSubprocessAdapter } from '@noetic-tools/platform-node';

const review = step.acpAgent({
  id: 'review',
  agent: claudeCode(),                                  // npx @agentclientprotocol/claude-agent-acp
  prompt: 'Review the staged diff and summarize the riskiest change.',
  mode: 'plan',
  permissions: { default: 'deny', allow: [{ kind: 'read' }] },
});

// A command agent is a process: the harness must name a subprocess adapter
// that has `open`. The in-memory default has none (SUBPROCESS_CANNOT_OPEN).
const harness = new AgentHarness({
  name: 'reviewer',
  params: {},
  environment: { subprocess: createLocalSubprocessAdapter() },
});
```

`codex()`, `gemini()`, `opencode()` (native `opencode acp`), `pi()` (community `pi-acp` adapter), and `customAcpAgent({ agentId, command, args, env, transport })` take the same shape. Every preset accepts `command` / `args` / `env` overrides plus a `transport` for non-stdio reach. `claudeCode()` / `codex()` run the maintained `@agentclientprotocol/claude-agent-acp` / `@agentclientprotocol/codex-acp` bridges (`PRESET_COMMANDS`). A local agent runs as its own process group: closing the connection or aborting the step ends stdin, sends `SIGTERM`, waits 2 s, then `SIGKILL`s the group (Windows: `taskkill /T /F`), so children in that group are stopped too; a missing binary rejects at connect with `AcpConnectError`.

The interpreter mirrors `executeCallModel`: it appends the prompt as a user item, opens (or reuses) a connection + session, applies `mode`/`model`, drives one `session/prompt`, streams the turn as the events a `callModel` step emits (text, reasoning, function-call items; `tool_call_started` `{ name, callId, toolId, toolServer?, title, kind?, locations?, status? }` (`toolId` = the tool as the agent names it, read by the preset's `toolIdOf`: Claude Code `_meta.claudeCode.toolName`, MCP tools split into `toolId` + `toolServer`; else the title), `tool_progress` and `tool_call_completed` `{ …, content?, result? }` for the agent's own tools, with diffs/terminals/images as structured `content`; `plan_updated`/`plan_removed` for its plan; `agent_config_updated` `{ mode?, model? }`; an image in its answer as an `image_generation_call` item; commands and `usage_update` emit nothing), appends the turn's items to the item log, charges `ctx.tokens`/`ctx.cost` (the adapter's usage; the prompt answer's session totals are never charged), records `ctx.lastStepMeta` for the accepted turn (`stopReason`, `usage`, `model`, like a `callModel` step), tears the connection down per policy, and returns the assistant text (or the parsed `output`).

**Where agents run.** The subprocess adapter is the one place processes run. An agent runs through the harness adapter its step names (`step.acpAgent({ subprocess: 'builder' })`), else the harness adapter its preset names (`claudeCode({ subprocess: 'builder' })`) — a name only: a preset, `customAcpAgent` and `defineAcpAgent` take no adapter object, adapters are given once on `environment.subprocess` — else the harness's default subprocess adapter. Nothing stands in for the adapter it lands on: one with no `open` — the in-memory default of a harness given no `environment.subprocess` — fails with `NoeticConfigError` `SUBPROCESS_CANNOT_OPEN`, so a harness that runs a command agent sets `environment: { subprocess: createLocalSubprocessAdapter() }` (`@noetic-tools/platform-node`) or names another adapter with `open`. An `open(options)` of your own closes its link when `options.signal` aborts; when `letsGoOfAgent(signal.reason)` is true it must leave agents that can be reattached to running and the link open, for the holder to detach from or close; an `attach` still waiting lets go of its agent at once, fails and closes the link. The step's `fs` / `shell` names pick the adapters that serve the agent's `fs/*` and `terminal/*` calls (default: `ctx.fs` / `ctx.shell`). A name the harness lacks is `NoeticConfigError` `ADAPTER_UNKNOWN` before the agent starts. Steps sharing a `session.reuse` key share a connection only when they resolve to the same three adapters. A resumed step reattaches only through the adapter that started its agent: the name is stored with the session record, and a step that now resolves to another name (its own, its preset's, a moved default, a renamed entry) fails with `ACP_SESSION_ADAPTER_CONFLICT`. The check compares names only: a host that keeps a name and swaps the adapter behind it between runs is not caught. Named adapters do not reach a step run out of process (`createLocalSubprocessAdapter({ registryEntry })`): the child has in-memory adapters only, and a step naming one there fails with `ADAPTER_NOT_IN_CHILD`. `AcpConnectOptions.completedSessionId` is the session `loadCompletedSession` may be asked to restore, so an adapter can put its transcript in place before the agent starts. `AcpConnectOptions.subprocess`, `SpawnOptions.subprocess` and `ConnectOptions.subprocess` carry a `SubprocessChoice` `{ adapters: AdapterSet<SubprocessAdapter>, name? }`. `SubprocessAdapter.open?: SubprocessOpen` = `(options: { signal?, whenHostExits? }) => Promise<SubprocessLink>` — a general capability, "start a process and hold its stdio"; a `SubprocessLink` is `{ reach(bridge), launch(command), spawn, attach?(handle), close() }`. Set the adapter once on the harness to place every agent: `environment: { subprocess: createWebSocketSubprocessAdapter({ url, token }) }`, or name several and pick with `subprocess: 'builder'`. A resumed step reattaches through the same adapter, and `agent.spawn(command, { subprocess })` starts an MCP server there; a step's `subprocess` name reaches the stdio `mcp({ command, spawn: agent.spawn })` entries its `tools` list, in TypeScript and JSON alike (a JSON node's `mcp.provider` gets a `spawn` already bound to it); two steps listing one entry under different `subprocess` names is `CONNECTION_NAME_TAKEN`. `@noetic-tools/acp` exports **no** subprocess adapter. They live in: `@noetic-tools/core` — `createInMemorySubprocessAdapter({ open? })` (steps in-process; `open` only when given, e.g. `loopbackLink(toAgent)` from `@noetic-tools/acp` for tests), `createRunnerSubprocessAdapter(dial)` (a remote runner over any `FrameLink`), `createLinkSubprocessAdapter(open)`; `@noetic-tools/platform-node` — `createLocalSubprocessAdapter({ keeper?, keeperDirectory?, beforeKeeperStart?, logDetachedStderr?, detachedTimeoutMs?, wrap?, onStderr?, onLaunch?, agentId?, storage?, … })` (steps, commands and `open`, all on this machine), `createWebSocketSubprocessAdapter({ url, token, ca? })`, `createCommandSubprocessAdapter({ command, args, env? })`; `@noetic-tools/platform-cloudflare-worker` — `createSocketSubprocessAdapter(accepted)`, `createFetchSubprocessAdapter({ url, token, fetch? })`. An adapter that reaches a remote runner holds processes there and runs `process` requests without `stdin`; its `spawn` rejects a `step` request with `SUBPROCESS_RUNS_NO_STEPS` (a runner has no Noetic runtime) and a `process` request with `stdin` (a `runCode` node) with `SUBPROCESS_CANNOT_END_INPUT`.

**Recording a keeper before launch.** Both `openLocalLink` and `createLocalSubprocessAdapter` take `keeperDirectory`, `beforeKeeperStart(handle)` and `logDetachedStderr`. Save the secret handle before spawn. Rejection allows retry with a fresh handle. Closing or aborting cancels a pending launch. Import `stopKeeper`, `forgetKeeper`, `KeeperHandle` and `KeeperStopResult` from `@noetic-tools/acp/stdio`. Await `stopKeeper(handle)` for `stopped` (agent, group and known descendants gone), `not_running` (canceled, already confirmed, or proven gone from the keeper's saved process identities after an unconfirmed exit, crash, `SIGKILL`, or reboot) or `unknown` (retain the handle, including frozen keepers, killed keepers whose agent still runs, or missing/damaged evidence). Detached children reparented before discovery—or a detached child of a killed keeper—can escape. After discarding a confirmed handle, `forgetKeeper(handle)` removes the matching receipt and any saved process-identity file.

**Host death and reattach without adapter activity.** `createLocalSubprocessAdapter()` runs each agent through a detached keeper process (private local socket + token) that owns its stdio and the tool-bridge port, so the agent outlives a crashed or Ctrl-C'd host. Its updates, waiting requests, tool calls and turn result are held. A durable run stores `AcpAgentConnection.reattach` in the step's session record. On resume the step calls `agent.connect({ reattach })` → `attachSession(sessionId)` → `session.resumeTurn()`: the whole in-flight turn streams as output, waiting requests are re-asked, then the result arrives. The keeper retains the answer through replacement attachments. It prompts only when the keeper confirms the session is idle. A recoverable link drop, local or to a remote runner, cuts a leased turn with `acp_link_lost`. A step tool's call the dead host had not answered is handed to the next host (`AcpToolCall.redelivered`): one still held or not started goes on, a `durable: true` tool that had started is held as `outcome`, `durable: false` runs again, and any other that had started is not repeated — the agent gets an error saying the outcome is unknown. Losing the lease or being cut detaches from the agent for the next host; an abort or interrupt stops it, on a remote runner too. A custom adapter's `open` tells them apart with `letsGoOfAgent(signal.reason)` (from core). `AgentHarnessOpts.killAgentsOnExit: true` → `whenHostExits: 'stop'` (the keeper stops the agent when the host's connection drops; directly spawned agents are killed on `exit`). `createLocalSubprocessAdapter({ keeper: false, detachedTimeoutMs })`: by default an agent with no host is stopped once silent for a day, or after ten minutes if never prompted; `detachedTimeoutMs` sets one limit instead, `0` none. A failed turn's agent stays that long, since a redelivery can still collect its answer. A host that drops a thread's unfinished turn for good (different message, `interrupt`, `abort()`, `abandon`/`restart` decision, `forget({ threadId })`), or finishes it with one not reattached yet (a path that lost a race), stops the agent it left, in the background and best-effort; agents under `session.reuse` have no stored handle and are not found. Remote runners keep agents the same way: the runner adapter sends `keep`, the runner launches through a keeper beside it, and after the channel drops a new channel (`createWebSocketSubprocessAdapter` / a new `createCommandSubprocessAdapter` stdio runner) reattaches via the link's `attach(handle)` (`attach` frame). `noetic-acp serve --detached-timeout <ms>`.

**Loaded sessions.** `session.load` (and resume) keep the `modes` and `configOptions` the `session/load` answer advertised, so a follow-up `mode` works on a loaded session. History the agent replays while loading never reaches the event stream. `model` selects the agent's `model` config option (`session/set_config_option`); `AcpSession.configOptions` lists what the agent advertises. An agent's JSON-RPC rejection fails the step as `step_failed` with its message, `data` detail and code (`Internal error: Authentication required (-32603)`).

**Messages while a step runs.** `harness.execute(text, { threadId, deliveryMode: 'between-rounds' })` puts the message into the agent's running turn when it can be steered (`inbox_injected`), and otherwise leaves it queued as the next turn (`steer_not_taken { messageId, error? }` when it was offered). Durable threads survive a host crash without sending a taken message twice. Under `acpAgentTool()` the outer model takes it.

**Steering (a connection you hold yourself, not a step).** `session.steer?.({ content })` (`AcpSteerOptions`) puts a message into the running turn at once, outside the `prompt()` queue; `session.steerable` says whether the agent advertised it. `{ taken: true }`: the running `prompt()` collects what follows. `{ taken: false }`: send it with `prompt()` (not steerable, no turn in flight, or the turn ended first). Transport and agent errors reject, since the agent may have received it. The next `prompt()` waits for the steer's answer; aborting the steered turn or that prompt gives the agent 5 seconds to answer it before the connection closes. Pass a `steerId` when the host may die before the answer: steer again with it on the reattached session (after `resumeTurn()`) to learn what became of the first sending; one a turn took is not sent twice.

**Resume.** A durable ACP step saves its intent before prompting and keeps it until its result is in the ledger. A lost agent or machine can leave `acp_outcome_unknown`. The harness only resumes a known original execution. Bridge calls use the step ledger and tools marked `durable: true` have their own outcome holds.

**Client capabilities.** ACP inverts control: the agent asks the client to read/write files and run terminals. Noetic serves those from `ctx.fs` and `ctx.shell`, so a sub-agent's file and shell access is sandboxed and audited like a first-party step. `clientCapabilities` withdraws one — the agent is then told the method does not exist:

```typescript
interface AcpClientCapabilityConfig {
  readTextFile?: boolean;   // fs/read_text_file  (default true)
  writeTextFile?: boolean;  // fs/write_text_file (default true)
  terminal?: boolean;       // terminal/*         (default true)
  additionalDirectories?: ReadonlyArray<string>;  // reachable beyond cwd
  allowAnyPath?: boolean;   // lift confinement entirely (default false)
}
```

**Filesystem confinement.** `fs/*` paths are confined to the session cwd by default; outside paths, `..` traversal, name-prefix siblings (`/workspace-secrets` vs `/workspace`), and relative paths are all refused before reaching the `FsAdapter`. **A `permissions` policy does NOT do this** — it answers `session/request_permission`, which covers the agent's *tool calls*, while `fs/*` and `terminal/*` are client methods the agent calls directly. An agent that never asks is never gated by a policy. Limits: the check is lexical (a symlink inside the workspace pointing out is not caught), and `terminal/create` confines only the starting cwd — a command can `cd` anywhere, so `terminal: false` is the only hard boundary for shell access.

**Permissions.** `session/request_permission` resolves in three tiers, first decisive wins: the `permissions` policy, then steering's `beforeToolCall` (a **veto** tier — only a non-allow decision is acted on), then `onPermissionRequest`. When all abstain the policy `default` applies, and that default is `'deny'`.

```typescript
interface AcpPermissionPolicy {
  default?: 'allow' | 'deny' | 'cancel';   // defaults to 'deny'
  allow?: ReadonlyArray<{ kind?: AcpToolKind; title?: string | RegExp }>;
  deny?: ReadonlyArray<{ kind?: AcpToolKind; title?: string | RegExp }>;  // checked before allow
  persist?: boolean;                        // prefer allow_always / reject_always
}
```

**Session policy** (`AcpSessionPolicy`):

```typescript
interface AcpSessionPolicy {
  reuse?: string;                             // share a kept connection across steps by key
  keepAlive?: 'step' | 'run' | 'harness';     // default 'step' — closed when the step ends
  load?: string;                              // resume an existing ACP session id via session/load
}
```

A connection owns a live agent process, so **keeping one is always an explicit opt-in**: `keepAlive` defaults to `'step'`. `'run'` keeps it for the rest of the root run and the harness collects it. `'harness'` keeps it until `await harness.close()` unless the selected subprocess adapter has `activity`, which caps it at `'run'`. Tracked agents request stop on host exit, never reattach, and close even on lease loss. An abort or interrupt cancels only the running turn of a `'harness'` session: the next turn runs in the same live session. If its agent died, or does not answer the cancel or an outstanding steer in 5 seconds, the next turn gets a new agent seeded with the history, and so does a turn that was still queued on the session. `harness.close()` stops agents still starting (waiting 5 seconds at most) and starts none from then on. It leaves an agent running only when a resumed turn was still reattaching to it, for the next host. A step that needs one fails with `step_failed`, is not retried, and its message can be delivered again to another host. A message queued behind a turn `close()` cut off does not abandon that turn; deliver the cut-off one first.

`reuse` requires `keepAlive: 'run'` or `'harness'` (a connection closed with its step has nothing to share); a reuse key without a scope throws `ACP_REUSE_WITHOUT_KEEPALIVE`. Per-turn state (`permissions`, `onPermissionRequest`, steering, the event stream) is rebound before every turn, so each step gets its own. Turns on a shared session run one at a time: a joining step waits until the step that has the session ends, and only then are its handlers and tools bound and its `mode`/`model` selected (they stay on the session for a later step that names none). A tool that runs a step on its own step's session throws `ACP_REUSE_NESTED`. `clientCapabilities` and the agent itself are connection-level: a step joining an existing session with different ones throws `ACP_SESSION_CAPABILITY_CONFLICT` / `ACP_SESSION_AGENT_CONFLICT`.

**Stop reasons:** `end_turn`, `max_tokens`, and `max_turn_requests` return normally (the reason lands on `ctx.lastStepMeta`); `refusal` throws `model_refused`; `cancelled` throws `cancelled`. Aborting the context sends `session/cancel`; an agent that does not answer it, or a steer sent into the turn, in 5 seconds has its connection closed.

**Errors:** `EMPTY_STEP_ID` (empty `id`), `MISSING_ACP_AGENT` (no `agent`), `MISSING_PROMPT` (neither `prompt` nor `content`). Asking for a capability the agent did not advertise — `loadSession`, a mode, a model, image/audio/embedded content, an HTTP/SSE MCP server — throws `AcpCapabilityError` before anything reaches the wire; a failed handshake throws `AcpConnectError`.

**JSON workflow:** one node kind, `acp-agent`, with fields `agent` (registry key) and optional `prompt` (left out, the node's input is the prompt) / `cwd` / `mode` / `model` / `tools` / `permissions` / `clientCapabilities` / `session` / `subprocess` / `fs` / `shell` (the last three name harness adapters; under an `acp` allowlist a node may name only those its agent's grant lists in `subprocess` / `fs` / `shell`, none by default) / `output` (`{ "schema": <JSON Schema> }`, the final text parsed and checked) / `emit` (`false` keeps the turn's framework events out of the stream; ignored for documents run by `parseAndRunWorkflow` / `dynamicWorkflow`). Adapters resolve at hydration from `HydrationContext.acpAgents` (a `Map<string, AcpAgent>`); build it with `createAcpAgentRegistry(claudeCode(), codex())`. The registry is an **open** set — a new agent needs an entry, not a schema change. An unregistered key fails with `UNKNOWN_ACP_AGENT_REFERENCE`. `tools` take `{ "type" }`, `{ "connection", "ops"? }` and `{ "mcp": … }` entries in ACP's `McpServer` shape — `{ "name", "type": "http" | "sse", "url", "headers"? }` or `{ "name", "command", "args"?, "env"? }` (a stdio one on an `acp-agent` node starts through the agent's `spawn`) — served through the bridge as in TypeScript. `parseAndRunWorkflow` / `dynamicWorkflow` take the registry as `acpAgents`, cap each agent's `permissions` / `cwd` / `clientCapabilities` / `session` with `acp: AcpAllowlist` (`{ [agentId]: { permissions?: { default?, allow?: [{ kind?, title? }], persist? }, cwd?: dir, clientCapabilities?: { readTextFile?, writeTextFile?, terminal? }, session?: { keepAlive?, load? } } }`; without an entry: deny-only, the harness cwd, `readTextFile` only, `keepAlive` up to `'run'`, no `load`; a document's `session.reuse` keys get a per-run namespace so it never joins host sessions), and accept an MCP server (a `tools` entry, or a document `connections` entry `"linear": { "mcp": { … } }`) only when their `mcp: McpAllowlist` grants it — `urls: McpUrlGrant[]` (`{ url: 'https://*.example.com/path/*', secrets?: { secretName: headerName }, policy? }`, matched scheme/host/port/path separately; the server URL must equal its `new URL(url).href`; header names match case-insensitively, and each header or env name appears once), `commands: McpCommandGrant[]` (`{ command, args?, secrets?: { secretName: envName }, policy? }`, exact match), and `provider: (server: GrantedMcpServer) => ConnectionProvider` (`mcp` itself: a granted server is ACP's shape with secrets resolved). Header and env values must be `{ "$secret" }` bound by the grant, resolved through `environment.secrets` when the server connects; the policy is the grant's. No `mcp` grants nothing; a refusal is `CONNECTION_NOT_ALLOWED` before anything runs.

**Authoring an agent + testing.** The `AcpAgent` contract lives in `@noetic-tools/types` (next to `ContextLayer`); `@noetic-tools/core` depends only on the *type* and runs adapter *instances* you pass in — it never imports `@noetic-tools/acp` (enforced by `.sentrux/rules.toml`). Build an adapter with `defineAcpAgent({ agentId, transport })`. For tests, `loopbackTransport` stands an in-process agent on the far end of a **real** protocol connection, so the wire format is exercised without spawning anything:

```typescript
import { defineAcpAgent, loopbackTransport } from '@noetic-tools/acp';

const fake = defineAcpAgent({
  agentId: 'fake',
  transport: loopbackTransport((conn) => ({
    async initialize(params) {
      return { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [] };
    },
    async newSession() { return { sessionId: 's1' }; },
    async authenticate() { return {}; },
    async prompt(params) {
      await conn.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
      });
      return { stopReason: 'end_turn' };
    },
    async cancel() {},
  })),
});
```

The Node stdio transport lives at `@noetic-tools/acp/stdio`, the runner's server at `@noetic-tools/acp/remote`, and the keeper a single-file host runs as (`keeper: { args }`) at `@noetic-tools/acp/keeper`, so the package's main entry stays runtime-neutral. The package exports no subprocess adapter (see "Where agents run").

### acpAgentTool

Wraps an ACP agent as a `Tool`, so a `callModel` step can delegate by calling it. The model decides *when*; a step decides *for* it.

```typescript
acpAgentTool({
  agent: AcpAgent;                       // e.g. claudeCode()
  name?: string;                         // default `delegate_to_<agentId>`
  description?: string;                  // steer WHEN the model delegates
  cwd?, mode?, model?, tools?, permissions?, onPermissionRequest?, clientCapabilities?,
  session?: AcpSessionPolicy;            // reuse + keepAlive → a conversation across calls
  subprocess?, fs?, shell?: string;      // harness adapter names, as on step.acpAgent
}): Tool  // input { prompt }, output { text }
```

Runs the same `step.acpAgent` via `harness.run` on the tool's own context, so the delegated turn lands in the same item log, usage totals, and event stream. Throws `MISSING_ACP_AGENT` with no adapter.

### Human-in-the-loop ACP permissions

`askUserForPermission()` (from `@noetic-tools/acp`) builds an `onPermissionRequest` handler that publishes to an external channel and parks for an answer — the same request/decision shape `@noetic-tools/chat-sdk` uses for tool approvals.

```typescript
import {
  ACP_PERMISSION_SCOPE, acpPermissionRequests, acpPermissionDecisions,
  askUserForPermission, resolveAcpPermission,
} from '@noetic-tools/acp';

step.acpAgent({ …, permissions: { default: 'deny' }, onPermissionRequest: askUserForPermission() });

// once per harness:
const decisions = harness.getChannelHandle(acpPermissionDecisions, ACP_PERMISSION_SCOPE);
for await (const p of harness.getChannelStream(acpPermissionRequests, ACP_PERMISSION_SCOPE)) {
  resolveAcpPermission(decisions, { requestId: p.requestId, decision: 'allow', optionId: p.options[0].optionId });
}
```

Requests are a queue (subscribe ONCE — a second subscriber steals them); decisions are a topic (broadcast, filtered by `requestId`). The handler parks before publishing, since topic delivery reaches only subscribers parked at send time. A prompt waits until answered; it denies on timeout only when one is set (`askUserForPermission({ timeout, onTimeout })`). Because reaching a person means reaching a channel, `onPermissionRequest` receives `(request, ctx, info)` where `info` is `{ agentId, stepId }`.

### Interrupting and releasing live agents

```typescript
harness.abort(scope)    // interrupts a running turn; the agent is sent session/cancel,
                        // and its open permission requests are answered 'cancelled'
harness.close()         // closes every agent connection the harness holds or is opening; no agent starts after it
```

A host never handles an agent's connection. Follow-ups go through a step sharing the `session.reuse` key, so every turn lands in the item log, usage accounting, and event stream.

### Serving a harness AS an ACP agent (server direction, spec 31)

The inverse of `step.acpAgent`: expose the harness so ACP clients (Zed, other editors, another Noetic harness) drive it.

```typescript
import { serveAcp } from '@noetic-tools/acp/server';   // Node stdio entry
import { toAcpAgent, loopbackTransport } from '@noetic-tools/acp';  // runtime-neutral

// One-liner: bind to the current process's stdio; run until the client disconnects.
await serveAcp(harness).closed;   // handle: { closed: Promise<void>, close(): Promise<void> }

serveAcp(harnessOrFactory, {
  tools,            // ReadonlyArray<{ name, presentation? }> — fallback presentation for calls whose events carry none (tool.presentation: { kind, title, locations });
                    // REQUIRED when permissions.rules use `kind` (else ACP_SERVE_KIND_RULES_WITHOUT_TOOLS)
  permissions: {    // gate over first-party tool calls; default 'allow' (author curated the tools)
    default: 'allow' | 'ask' | 'deny',
    rules: [{ tool?, kind?, decision }],  // checked deny → ask → allow
    askTimeoutMs,   // optional: an ask waits until answered unless this is set
  },
  onPermissionRequest, // (prompt) => Promise<{ decision }> — answer asks in-process instead of the wire
  history: { load(sessionId), save(sessionId, item) },  // presence advertises loadSession
  commands: [{ name, description, run?(argsText, { sessionId, cwd }) }],  // '/name' routes to run
});

// Per-session isolation: factory form receives { sessionId, cwd, mcpServers, client }.
// client.fs / client.shell are adapters backed by the EDITOR's fs/* + terminal/*
// (unsaved buffers!); wire into environment. Wire-inexpressible ops reject AcpCapabilityError.
serveAcp((session) => new AgentHarness({ ..., initialCwd: session.cwd,
  environment: { fs: session.client.fs, shell: session.client.shell } }));

// toAcpAgent returns the (conn) => Agent factory loopbackTransport accepts —
// in-process serving, testing, and Noetic-in-Noetic composition:
step.acpAgent({ id: 'sub', agent: customAcpAgent({ agentId: 'researcher',
  transport: loopbackTransport(toAcpAgent(subHarness)) }), prompt: '…' });
```

The gate is injected per-turn via `ExecuteOptions.extraContextLayers` (ADDITIVE — the harness's own layers keep running; plain `contextLayers` overrides/replaces them) and fails closed via `onBeforeToolCallError: 'deny'`. Session id = harness `threadId` verbatim. `session/cancel` → `harness.abort({ threadId })` → `stopReason: 'cancelled'`. The served agent's `dispose()` (and `serveAcp().close()`) stops the running turn and every queued prompt, and settles once nothing runs. Tool calls stream as ACP `tool_call`/`tool_call_update` (status `pending` while an ask is parked). The gate rides `beforeToolCall` layer hooks, which receive the pending call's `callId` (same id as the `tool_call_started` framework event; the event always precedes the gate).

### channel

Typed inter-step communication.

```typescript
channel<T>(name: string, {
  schema: ZodType<T>;
  mode: 'value' | 'queue' | 'topic';
  capacity?: number;
  external?: boolean;
}): Channel<T> | ExternalChannel<T>
```

A literal `external: true` narrows the return to `ExternalChannel<T>`; omitted or literal `false` narrows to `Channel<T>`; a run-time `boolean` returns the union.

Every `send` (`ctx.send`, `harness.send`) takes the value as `NoInfer<T>`, so the channel alone fixes the payload type — a plain `string` sent to a `z.enum([...])` channel is a compile error.

`ctx.send(channel, value)` returns `Promise<void>` (breaking change in core v(next)): it resolves immediately for value/topic channels and queue channels below capacity, and parks when a queue channel is full (back-pressure) — `channel_timeout` after 30s, `cancelled` if the context aborts while parked. Always `await` it. `ctx.recv` rejects with `cancelled` when the context is aborted while waiting. `ctx.recv(ch, { timeout: 0 })` waits with no timeout in every mode (topic included — there is no clamp) and records an `unbounded_wait` channel warning; a negative timeout rejects with `NoeticConfigError` code `INVALID_CHANNEL_TIMEOUT`. External `ChannelHandle.send` stays synchronous and drops the oldest item at capacity, recorded as a `channel.warning` span event (`overflow_drop`) on each live traced root span, else `console.warn`.

External channels (`external: true`) are reachable from outside the execution in both directions: `harness.getChannelHandle(ch, executionId)` writes in, `harness.getChannelStream(ch, executionId)` subscribes out as an `AsyncIterable<T>` (queue = competing consumer — subscribe once per harness; topic = per-subscriber buffered tap; value = current-then-conflated-updates). Delivery is CHANNEL-scoped (state keyed by name per harness); `executionId` bounds only the stream's lifetime, and an id no execution runs under gives a harness-lifetime stream ended with `iterator.return()`. The stream ends normally when the root execution completes (queue values at close drain first; later sends stay in the channel). Root completion also flips `ChannelHandle.closed` and makes post-run `handle.send` throw `channel_closed`; a sequential re-run or checkpoint-restore on the same root context reopens its id. The iterable owns a single iterator — subscribe again for a second consumer.

Channel state lives for the harness lifetime: values and queued items survive across `run()` calls and session turns. With a `CheckpointStore`, every checkpoint saves the value/queue state of the channels the execution used (`CheckpointSnapshot.channels`) and `harness.restore()` refills it. Topics, parked waiters, and subscribers are not saved. A `durable: false` step that sends to a queue duplicates its pre-crash items on resume.

### @noetic-tools/chat-sdk (chat platform integration)

Binds a harness to chat-sdk.dev (npm `chat`, optional peer) as a multi-platform bot brain. Depends only on `@noetic-tools/types`.

```typescript
import { noeticAgent, chatTools, createChatHistoryStore,
         approvalRequests, resolveApproval } from '@noetic-tools/chat-sdk';

chat.onSubscribedMessage(noeticAgent({
  harness,            // any AgentHarness (structural ChatHarness subset)
  historyLimit: 20,   // platform messages seeded on first contact; 0 disables
  history?,           // createChatHistoryStore({get, set}) — durable seeding + item persistence
  deliveryMode?, threadId?, seed?, taskTitle?, onError?,
}));
```

`toItems(messages)` maps platform messages to items (bot's own → assistant `MessageItem` with attachments kept as markdown links, others → user `InputMessageItem` with `userName:` attribution + attachment parts). `streamToChatChunks(events, {messageId})` translates `getFullStream` into Chat SDK chunks (text deltas, `task_update` tool cards flushed at turn end, generic abort notice) — it claims coalesced turns by first-messageId and terminates at the turn boundary; `noeticAgent` attaches the stream BEFORE `execute()` because the broadcaster discards events with no live consumer. `chatTools({chat, requireApproval?})` wraps Chat SDK's AI tools via `fromAiSdkTool`, inheriting the vendor's write-tool gating by default — a gated tool is held by the harness (approval is the default): set `approveToolCall: chatApprover({timeout?})` to ask in chat, observe requests (`threadId` included) with ONE subscriber per harness via `harness.getChannelStream(approvalRequests, APPROVAL_SCOPE)`, and answer with `answerApproval({harness, threadId, decision: {requestId, approved, reason?}})` (`true` when a held call took it, `false` on a stale click, throws if the harness could not be reached). `approval: 'channel'` is the older in-tool wait (`approvalTimeout`, `resolveApproval`). A parked turn's reply stays open and continues in the same post when woken. Spec: `specs/29-chat-platform-integration.md`.

## Termination Predicates

```typescript
until.maxSteps(n)              // Stop after n iterations
until.maxCost(n)               // Stop when cumulative cost reaches n (includes spawn / inParallel children, charged live)
until.maxDuration(duration)    // Stop after duration milliseconds
until.noToolCalls()            // Stop when LLM doesn't call any tools
until.verified(fn)             // Stop when verification passes
until.never()                  // Never stop (for `schedule` / forever-loops with external abort)
until.converged(opts)          // Stop when output stabilizes
until.outputContains(marker)   // Stop when last output text contains `marker` (substring)
until.outputEquals(sentinel)   // Stop when last output text === `sentinel` (exact match)

// Combinators
any(...predicates)       // Stop when ANY predicate fires (a predicate may be a one-boolean-question decide step)
all(...predicates)       // Stop when ALL predicates fire
```

Combinators run predicates in order and short-circuit: `any()` returns the first stop verdict as is, `all()` the first continue verdict as is. Otherwise the combined verdict joins the deciding predicates' `reason`s with `'; '` and `feedback` with `'\n'` (fields left out when none set them), so `any(until.maxSteps(n), until.verified(fn))` still passes the verifier's feedback to `prepareNext`.

Reasons: `Reached max steps (n)`, `Cost $1.02 exceeded budget $1.00` (two decimals), `Verification passed` / `Verification failed`.

## Patterns

Recurring agent shapes are compositions of the primitives, not separate APIs. Two canonical recipes:

```typescript
// ReAct: LLM with tools, repeat until no tool calls.
const react = loop({
  id: 'react',
  steps: [callModel({ id: 'work', model, instructions, tools })],
  until: any(until.noToolCalls(), until.maxSteps(25)),
});

// Ralph Wiggum: outer verify-and-retry loop; each attempt spawns a fresh context.
const ralph = loop({
  id: 'verify-retry',
  steps: [spawn({ id: 'attempt', child: react })],
  until: any(
    until.verified(async (output) => ({ pass: await checksPass(output) })),
    until.maxSteps(50),
  ),
});
```

### interview

Host-callback-driven structured interview. The model emits a `z.discriminatedUnion('type', [questionEnv, completeEnv])` envelope each turn; the host renders questions via `askQuestion` and answers thread back as the next user message. Terminates on `complete` or `maxQuestions`.

```typescript
interview<Q, C>({
  systemPrompt: string;
  model: string;
  questionSchema: ZodType<Q>;
  completeSchema: ZodType<C>;
  askQuestion: (envelope: Q) => Promise<InterviewQuestionAnswer>;
  onComplete: (envelope: C) => Promise<void>;
  maxQuestions?: number;          // default 8
  formatAnswer?: (a: InterviewQuestionAnswer) => string;
}): Step<ContextData, string, InterviewResult<Q, C>>

type InterviewResult<Q, C> =
  | { status: 'complete'; envelope: C }
  | { status: 'maxQuestions'; lastQuestion?: Q };

interface InterviewQuestionAnswer {
  questionId: string;
  question: string;
  answer: string | string[];
  notes?: string;
}
```

`onComplete` fires once when the model emits the completion envelope. The returned step's output mirrors the final state for callers that prefer return-value style over the callback.

### Dynamic multi-agent task trees

There is no plan-compiler builder. A task tree is either hand-composed from the
control-flow primitives, or expressed as a JSON `WorkflowDocument` and hydrated
by the JSON workflow runtime.

**Hand-composed:** nest `loop`, `inParallel`, `conditional`, and `spawn` — one
`spawn` per sub-agent so each child gets a fresh context, `inParallel` for
sibling fan-out, and a `loop` + `until` predicate around anything that needs
retries. See `references/composition-patterns.md` for worked trees.

**Document-driven:** build (or have the model emit) a `WorkflowDocument` and run
it with `parseAndRunWorkflow`; `dynamicWorkflow` wraps the same thing as a step,
and `hydrateWorkflow(doc, hydrationCtx)` turns a document into a `Step` you can
nest like any other (its `HydrationContext` needs at least `tools` and
`executeStep`). The `plan()` context layer stores exactly this shape —
`PlanState.planTree` is a `WorkflowDocument` and `PlanState.workflows` maps onto
the runtime's named-workflow registry — so an approved plan executes directly:

```typescript
const output = await parseAndRunWorkflow({
  json: planState.planTree,
  harness,
  ctx,
  tools,
  workflows: new Map(Object.entries(planState.workflows)),
});
```

The harness supplies `executeStep` internally (`harness.run`), so nested
`inParallel` inside a sequential chain needs no extra wiring.

**`compute` node** (JSON only, spec 26 / spec 33): `{ kind: 'compute', id, expr }`
evaluates a JSONata expression against the input (parsed as JSON when it
parses, else the raw string) with no LLM and no subprocess. A string result
stays a string; anything else is written as JSON, which the next node reads
back as data, so a `loop` whose body is a `compute` carries state between
iterations:

```json
{
  "kind": "loop", "id": "count",
  "body": { "kind": "compute", "id": "step",
            "expr": "n = 0 ? { 'done': true, 'sum': sum } : { 'n': n - 1, 'sum': sum + n }" },
  "until": { "kind": "outputContains", "marker": "done" }
}
```

A syntax error fails the document with `WORKFLOW_VALIDATION_FAILED`; a result
with no JSON form (no value, or a function anywhere in it) fails the node with
`EXPRESSION_FAILED`. It takes `durable` / `replayKey` like any node.

## Context Layers

### ContextLayer config fields

Beyond `id`, `slot`, `scope`, `budget`, `hooks`, `provides`, `timeouts`, and `rerenderTiming`, a layer accepts:

```typescript
interface ContextLayer<TState> {
  // ...
  /** What to do when init() throws. Default 'throw' (fail-loud: surface + abort). */
  onInitError?: 'throw' | 'disable';
  /** What a failed beforeToolCall hook means. Default 'abstain'; 'deny' makes a gating layer fail CLOSED. */
  onBeforeToolCallError?: 'abstain' | 'deny';
  /** Whether recall() blocks the model call. Default 'atomic'. */
  recallMode?: 'atomic' | 'eventual';
  /** Which band of the view recall() output lands in. Default 'auto'. */
  placement?: 'anchor' | 'live' | 'auto';
}
```

- **`onBeforeToolCallError`** — `'abstain'` (default) logs a diagnostic and lets remaining layers / the default decide when a `beforeToolCall` hook throws or times out — right for observational layers. `'deny'` denies the pending tool call instead — required for permission GATES, where abstention would collapse into silent approval. `beforeToolCall` hooks also receive the pending call's `callId` (same id as the `tool_call_started` framework event, which always precedes the gate).
- **`onInitError`** — `'throw'` (default) surfaces the init error and aborts the execution; layer state is load-bearing and silently disabling it hides failures (and for steering would fail *open*). `'disable'` logs a diagnostic and runs without the layer (its other hooks are skipped). Opt in only for non-critical layers.
- **`recallMode`** — `'atomic'` (default) runs `recall()` synchronously before the model call. `'eventual'` serves `recall()` from a per-harness cache that never blocks; the cache refreshes after the layer's `store()` produces new state, so the next turn sees it. Use `'eventual'` for slow recall paths that can tolerate one-turn staleness.
- **`placement`** — which band of the assembled view this layer's `recall()` output lands in, and so whether it is pinned for the prompt cache. `'anchor'` sits before history and is pinned; `'live'` sits after history and re-renders every turn; `'auto'` (default) lets the runtime pick from observed churn. See [Prompt-cache anchoring](#prompt-cache-anchoring-placement).

### Projection & recall budget

The recall token budget and the assembled context window are governed by a `ProjectionPolicy`, resolved per `callModel` step as `step.projection` → `harness.projection` (`AgentConfig.projection`) → `DEFAULT_PROJECTION`.

```typescript
interface ProjectionPolicy {
  tokenBudget: number;
  responseReserve: number;
  overflow: 'truncate' | 'summarize' | 'sliding_window';
  overflowModel?: string;
  windowSize?: number;
}

// Fallback when neither step nor harness configures one:
const DEFAULT_PROJECTION = { tokenBudget: 128_000, responseReserve: 4_000, overflow: 'sliding_window' };
```

```typescript
interface AgentConfig {
  // ...
  projection?: ProjectionPolicy;   // default for all callModel steps
  forceAtomicRecall?: boolean;     // recall every layer atomically, bypass the eventual cache
  contextCache?: ContextCacheConfig; // prompt-cache anchoring; on by default
}

interface StepCallModel {
  // ...
  projection?: ProjectionPolicy;   // overrides the harness default for this step
}
```

- A single allocator (`allocateBudgets`) splits the recall budget: each layer's `budget.min` is satisfied first, then ~60% of the remainder funds a proportional pool across layers (by headroom `max − min`; `'auto'` and **omitted** budgets have infinite headroom and split the pool after finite layers take their share — the pool is fully conserved) and ~40% is reserved for conversation history. A layer never exceeds its `max`. Invalid budget inputs (`NaN`, `Infinity − Infinity` for available budget, negative layer budgets, non-finite or negative `min`, or `min > max`) throw `NoeticConfigError` (`INVALID_BUDGET_INPUT`); `Infinity` = uncapped for `totalBudget` and layer `max`.
- `assembleView` then holds the final view to a hard cap (`tokenBudget − responseReserve`) and lays it out in bands:

  ```
  system | anchor layers | history | live layers | supersedes | tail
  ```

  Both layer bands arrive slot-ascending. The budget is claimed in this order: system items (never dropped), anchor output, live output, the tail, then the supersedes — with history taking whatever is left and keeping the most recent turns. Within a layer band each non-fitting item is dropped **individually** (later-slot items that still fit are kept); history is trimmed as a contiguous recent window and orphan tool calls are stripped at the boundary. Supersedes are never dropped — each corrects a pinned block already in the view, so dropping one would leave the model reading content known to be stale. History absorbs the cost instead.
- `forceAtomicRecall: true` makes every layer atomic regardless of `recallMode`.

`decide` uses its own default, `DECISION_PROJECTION`, because decision models do worse on long state (Jev slows down and loses accuracy above about 32 KB of text). Set `projection` on the decide step to override it.

```typescript
const DECISION_PROJECTION = { tokenBudget: 8_000, responseReserve: 0, overflow: 'truncate' };
```

### Prompt-cache anchoring (`placement`)

A prompt cache matches on a prefix, so the first changed token invalidates everything after it. Putting volatile layer output ahead of a large stable history re-bills the whole window every turn. The bands fix that: stable output sits in the **anchor** band ahead of history where the cache can hold it, volatile output sits in the **live** band after history where re-rendering costs almost nothing.

**A stable prefix is not enough on its own — Anthropic caching is opt-in.** Without a `cache_control` breakpoint on the request, Claude models cache nothing however byte-identical the prefix is; OpenAI and Gemini cache on their own and ignore the directive. Measured against a fixed 18,925-token prefix through this code path: Haiku 4.5 and Sonnet 4.5 both reported 0 cached tokens every turn with bands alone, and 18,922 from turn 2 once the breakpoint was added; `gpt-4o-mini` was unchanged at 17,024 of 17,126. So the banding delivered nothing on Claude until the runtime started asking for the cache. It now sends `cache_control: { type: 'ephemeral' }` on every model request while anchoring is on, and OpenRouter places the breakpoints. `contextCache: { enabled: false }` turns off the banding **and** the breakpoint — a cache write costs more than a read, so asking for one only pays off when something is deliberately holding the prefix still. Adapter note: the SDK validates the outbound request against a generated schema that drops unknown keys, so the directive must be injected where the body is final (Noetic uses a `beforeRequest` hook).

An anchored layer is **pinned** for an *epoch*: the bytes sent on the first assembly are replayed unchanged on every later one. When its fresh `recall()` output stops matching the pin, the prefix is left alone and the change is published at the end of the view as one `<context_updates>` developer message — a supersede per stale layer, marked `replace`, `add`, or `retract`, telling the model these override the earlier block with the same layer id.

The epoch only restarts when the cache is already dead. `ReanchorReason` is the exhaustive list: `'cold-start'`, `'instructions-changed'`, `'cache-miss'` (the model's own token report showed the prefix was not read), `'delta-pressure'` (supersedes outgrew the band they patch), `'delta-overflow'` (supersedes no longer fit the window), `'max-age'`. Re-anchoring is the only point at which an `'auto'` layer changes band, so the prefix cannot shift under the model mid-run.

**Choosing a placement:**

| Layer looks like | Use |
|------------------|-----|
| Large, changes rarely, or never after init — loaded instructions, file contents, a skills catalogue | `'anchor'` |
| Changes every turn by construction — a clock, a turn counter, drained feedback, anything appended each round | `'live'` |
| Genuinely unsure | `'auto'` (default) |

`'auto'` starts anchored and moves on watched churn — the share of assemblies in which the layer's output changed. Above `autoDemoteChurn` (0.5) it goes live; at or below `autoPromoteChurn` (0.2) it comes back. The gap between the two is hysteresis, so a layer hovering near the boundary does not flip every epoch. Churn carries across epochs, halved each time, so a band is not relearnt from nothing. An explicit `'anchor'` or `'live'` is never overridden.

**A layer whose `recall()` returns state is never pinned.** Returning `state` marks the call non-idempotent — it committed something — so replaying an older render would throw that commit away. The runtime forces such a layer live whatever its `placement` says. If your `recall()` drains a queue, advances a cursor, or otherwise mutates, declare `'live'` and stop thinking about it.

**Config** (`AgentConfig.contextCache`, all optional):

```typescript
interface ContextCacheConfig {
  enabled?: boolean;             // default true; false restores the old single-block layout AND
                                 //   stops the cache_control breakpoint being sent
  minCachedTokens?: number;      // 100  — cached tokens below this on the first round reads as a miss
                                 //        (held to half the prefix when the prefix is smaller)
  minEpochAssemblies?: number;   // 2    — assemblies before cache figures are judged (the first writes the cache)
  maxEpochAssemblies?: number;   // 50   — re-anchor by age regardless
  deltaBudgetFraction?: number;  // 0.15 — supersedes past this share of the anchor band are pressure,
                                 //        subject to a 256-token floor so the wrapper alone never triggers it
  autoDemoteChurn?: number;      // 0.5  — 'auto' churn at or above this goes live
  autoPromoteChurn?: number;     // 0.2  — 'auto' churn at or below this returns to anchor
  minChurnSamples?: number;      // 3    — assemblies watched before a band moves
  churnDecay?: number;           // 0.5  — share of churn counters carried across a re-anchor
}
```

Defaults are tuned to give an unconfigured layer set a stable prefix, so most agents never set this. A provider that reports no cache figures, or misses persistently, is marked cache-blind and stops being consulted; age and delta pressure still bound the epoch.

**`renderDelta` hook** — optional, for anchored layers whose output is large and whose changes are small:

```typescript
interface RenderDeltaParams<TState> {
  prev: ReadonlyArray<Item>;   // items still pinned — what the model currently sees
  next: ReadonlyArray<Item>;   // the fresh render that would have replaced them
  prevState: TState | undefined; // state as of pinning (by reference — in-place mutation shows through)
  state: TState | undefined;     // current state
  ctx: ExecutionContext;
  budget: number;              // soft token budget for the returned text
}

renderDelta?(params: RenderDeltaParams<TState>): Promise<string | null>;
```

Return a compact description of the change, or `null` to fall back to republishing the full new content. Never called for `'live'` layers. A hook that throws or exceeds the layer's `recall` timeout (default 5s) falls back to the default — a supersede is a correctness obligation and is never skipped because a hook misbehaved. Worth implementing only when a republish would be expensive: `filesystem` implements it to send just the files that changed plus a "no longer referenced" line.

### scratchpad

Thread/resource-scoped structured state, updated via the `scratchpad/update` tool. Updates **deep-merge** into state: nested object keys merge recursively while arrays and primitives replace; `__proto__`/`constructor` are stripped at every depth. An object update applied over prior freeform-string state preserves the old string under a `_previous` key. With a `schema`, the **merged** state is validated on update — a violating update throws (the model sees the error), and corrupt persisted state falls back to `{}` at init.

```typescript
scratchpad({ scope?, schema?, template?, readOnly? })
```

### observations

Accumulates text, distills to observations when buffer exceeds threshold. Buffers the full conversation: assistant output via `store`, plus user input and tool output via `onItemAppend`. `recall` trims output to the allocated budget.

```typescript
observations({ bufferThreshold?, maxObservations?, scope?, observer? })
```

### temporal

LLM-backed long-term memory for time-anchored recall. Distills the conversation into a key-value ledger of timestamped facts (`Record<isoTs, string[]>`) and answers temporal queries on demand. `recall` injects a `<current_datetime>` block (default on) so the model can resolve relative dates and compute differences. The `temporal/searchMemory` tool (auto-injected from `provides`) takes `{ query }` and returns `{ facts, date?, fuzzy? }`.

```typescript
temporal({
  now?, scope?,            // clock injection; 'thread' | 'resource' (default 'resource')
  extract?, search?,       // FactExtractor / FactSearcher — host-injected LLM callbacks
  bufferThreshold?,        // tokens before extract runs, default 2000
  maxFacts?,               // ledger cap, default 200 (per-fact: keeps newest maxFacts)
  groundDateTime?,         // <current_datetime> on recall, default true
  injectLedger?,           // <remembered_facts> on recall, default false
})
// placement: 'live' while groundDateTime is on (the <current_datetime> block changes
// every turn by construction); 'auto' with grounding off, leaving the slow-moving
// fact ledger free to be anchored.
// id 'temporal', slot Slot.REMINDER (80). LLM-agnostic: omit extract/search and the
// layer only buffers / the tool returns the raw ledger (never fabricates facts).
// Buffers assistant output (store) + user/tool input (onItemAppend) for extraction.
// The code agent wires callModel-backed callbacks and installs it by default.
```

### taskState

Persists file lists and checkpoints across executions/iterations within a thread (scope `'thread'`, not `'execution'` — an execution-scoped key would rotate each run and defeat durable rehydration). Checkpoints are capped at the newest 50; `recall` trims its `<task_state>` render to the allocated budget (oldest checkpoints dropped first).

```typescript
taskState({ mergeData? })  // 'shallow' (default) | 'namespace'
// id 'task-state', slot 110, scope 'thread', budget { min: 100, max: 800 }
```

Writable by the model via `provides` → tools `task-state/recordArtifact` (`{ path }` → appends to `files`, idempotent) and `task-state/setTaskData` (`{ key, value }` → sets `data[key]`; refuses the reserved `__outcome`). Recorded artifacts cross child boundaries: `onReturn` unions `files` and merges `data`.

`mergeData` picks the `data` merge at a spawn/inParallel return: `'shallow'` is `{ ...parent, ...child }` (concurrent workers writing the same key clobber each other), `'namespace'` stores the child's map under `childCtx.executionId` — use it for coordinator/worker fan-out.

### filesystem

Tracks `#path/to/file` references in user messages: transforms them to anchor links, reads + LLM-scores each referenced file, and injects contents on recall (priority-ordered, budget-trimmed). New references are read and scored **in parallel**; the layer sets `timeouts: { onItemAppend: 30_000 }` since its append hook does fs + LLM work. Path security: lexical containment in `baseDir` plus a per-component symlink walk (any symlinked path component below `baseDir` is rejected unless `followSymlinks: true`).

```typescript
filesystem({ baseDir?, slot?, scoringModel?, maxFileSize?, followSymlinks?, allowedExtensions? })
// id 'filesystem', slot Slot.RAG (350), scope 'thread', budget 'auto'
// placement: 'anchor' — a large payload that changes a file at a time. Implements
// renderDelta: a supersede carries only the changed file blocks plus a
// "No longer referenced: ..." line, instead of republishing the whole set.
```

### instructions

Loads content at init, injects as tagged XML block in every recall. When over budget, the recalled block is trimmed with the closing tag preserved (well-formed XML); a zero budget is fail-open (full content).

```typescript
instructions({ load: () => Promise<string>, tag?, id?, slot?, scope? })
// placement: 'anchor' — loaded once in init and never rewritten, so it is pinned
// outright rather than waiting for churn telemetry to reach the same verdict.
```

### agentPlugins

From `@noetic-tools/agent-plugins` (its own package -- it carries the MCP SDK and
spawns subprocesses, so it must stay out of core's dependency graph). A
conformant [Agent Plugins](https://agent-plugins.org) v1 client: discovers
plugin directories, shows their Agent Skills to the model, and turns their MCP
servers into harness connections with `pluginConnections()`.

```typescript
agentPlugins({
  roots: readonly string[],       // dirs to scan; each child with a plugin.json is a plugin
  dataDir: string,                // base for per-plugin PLUGIN_DATA (spec §9.1)
  slot?, scope?, budget?,
})
// slot: Slot.PROCEDURAL (250) — skills are procedural knowledge
// scope: 'thread' — activation is conversation state
// placement: 'anchor' + renderDelta. The delta republishes the block IN FULL:
// the runtime publishes it under action="replace", so a partial delta would
// tell the model the index and earlier activations had been superseded by a
// block containing neither. The win is cache stability, not payload size.
```

Progressive disclosure, as the Agent Skills spec prescribes:

1. **tier 1** -- every skill's `name` + `description` in `recall`, every turn
2. **tier 2** -- `loadSkill({ skill })` returns the `SKILL.md` body and pins it for the thread
3. **tier 3** -- `readSkillResource({ skill, path })` reads one bundled file at a time

Data: `plugins`, `skills`, `mcpServers` (`{ server, connection }`), `diagnostics`,
`activeSkills`. The block lists each server with its connection name.

Plugin MCP servers are connections, not layer tools:

```typescript
const found = await discoverPlugins(roots, dataDir);
const { connections, diagnostics } = await pluginConnections(found, {
  transports?: McpTransport[],    // default ['stdio', 'streamable-http']; add 'sse' to opt in
  baseEnv?: Record<string, string | undefined>,
  timeoutMs?: number,
});
new AgentHarness({ connections, contextLayers: [agentPlugins({ roots, dataDir })], ... });
// or harness.execute(input, { connections }) for one turn
```

Each entry is `{ provider: mcp({ name: '<plugin>_<server>', ... }), expose: 'call' }`,
so the model sees `<name>_ops` / `<name>_call` (merged `ops` / `call` with
`target` when two or more `'call'` connections exist) and every connection gate
applies. Two servers mapping to one name throw `CONNECTION_NAME_TAKEN`; a server
that fails to connect is an unavailable connection, never a thrown error.

Under budget pressure it sheds the OLDEST activated body first and trims the
index last -- the index is what makes the model aware a skill exists. Zero
budget is fail-open.

Failures are isolated per the spec: a non-conforming `SKILL.md` never stops its
siblings, an unconnectable MCP server is an unavailable connection. Every
skip is reported via `layer.readDiagnostics()` and as an
`agent-plugins.diagnostic` trace event.

### historyWindow
### history

Caps the trailing items projected to the LLM each turn. Storage (`itemLog`, session JSON) is untouched — the cap is a read-side projection via the `projectHistory` hook. Defaults to `maxItems: 40`. Includes a minimum-exchange guarantee (always preserves at least one user + one assistant message), but that expansion is bounded to `maxItems × 4` so a tool-only burst can't grow the window unbounded. Re-attaches a head `system`/anchor message that fell outside the window, and strips orphan `function_call` / `function_call_output` at the slice boundary.

```typescript
history({ maxItems?: number })  // default 40
```

### decisionsHistoryLayer

Records every `decide` step's answers through the [`onDecision`](#ondecision) hook. Later steps read them from `ctx.context`, and later `callModel` steps see a summary in their view.

```typescript
decisionsHistoryLayer<const Id extends string = 'decisionsHistory'>({
  id?: Id;               // layer id and ctx.context key; default 'decisionsHistory'
  scope?: ContextScope;  // default 'execution'; 'thread'/'resource' persist across runs
  maxRecords?: number;   // default 50; oldest dropped first
  recall?: boolean;      // render a summary into the view; default true
  slot?: number;         // default Slot.WORKING_MEMORY + 10
}?): DecisionsHistoryLayer<Id>   // keeps the literal id; state: { records: DecisionRecord[] }

interface DecisionRecord {
  stepId: string;
  at: number;            // epoch ms
  modelId: string;
  source: 'native' | 'estimated';
  answers: Readonly<Record<string, DecideAnswer>>;
}
```

**`provides`** (both data, so the layer adds no LLM tools):

| Key | Value |
|-----|-------|
| `latest` | `Readonly<Record<string, DecisionRecord>>` — newest record per step id |
| `all` | `ReadonlyArray<DecisionRecord>` — oldest first |

```typescript
const layers = context([decisionsHistoryLayer()]);   // the literal id survives inline
type Ctx = InferContext<typeof layers>;
// in a step: ctx.context.decisionsHistory.latest.triage
```

Recall renders one line per step id, newest record only:

```
Decisions so far:
- triage: team=billing (0.81), isUrgent=yes (0.92), urgency=medium (1.3)
```

`init` loads saved state from storage, so `'thread'` / `'resource'` history carries across runs, and a resumed execution keeps its restored records. `onSpawn` gives each `inParallel` path or `spawn` child the parent's records; `onReturn` merges back only the records the child added, so concurrent paths keep each other's decisions.

### CLI enhanced-prompt layers (external)

The five layers below (`promptEngineeringLayer`, `communicationStyleLayer`,
`environmentContextLayer`, `toolGuidanceLayer`, `planningModeLayer`) ship with the
Noetic CLI, which is developed in a separate repository
(`github.com/mattapperson/noetic-internal`). They are **not** part of this workspace —
there is no `packages/cli` here, so import them from the published
`@noetic-tools/cli` barrel and never from a `src/` subpath. They are documented here
because they are useful reference designs for layers of your own.

### promptEngineeringLayer

Core behavioral guidelines with tool usage tracking and error-based adaptation. Part of the CLI enhanced-prompt set (external — see the note above).

```typescript
function promptEngineeringLayer(): ContextLayer<PromptEngineeringState>
```

| Property | Value |
|----------|-------|
| **id** | `prompt-engineering` |
| **slot** | `Slot.PROCEDURAL` (250) |
| **scope** | `execution` |
| **budget** | `{ min: 200, max: 1000 }` |
| **hooks** | `init`, `recall`, `store`, `onSpawn` |

Recall injects communication efficiency rules, tool-usage reminders based on frequency, and error-recovery guidance when recent errors exist. Store tracks tool call frequencies and detects error signatures in tool results. Spawn clones patterns and clears error history.

### communicationStyleLayer

Adaptive communication patterns (concise/normal/verbose) based on user message analysis. Part of the CLI enhanced-prompt set (external — see the note above).

```typescript
function communicationStyleLayer(): ContextLayer<CommunicationStyleState>
```

| Property | Value |
|----------|-------|
| **id** | `communication-style` |
| **slot** | `Slot.PROCEDURAL` (250) |
| **scope** | `execution` |
| **budget** | `{ min: 150, max: 500 }` |
| **hooks** | `init`, `recall`, `store`, `onSpawn` |

Recall renders style-specific communication guidelines. Store analyzes user messages for question markers, technical keywords, and preference indicators, then adapts the style accordingly. Spawn clones style and preferences, resets metrics.

### environmentContextLayer

Dynamic environment detection providing platform, git, Node.js, shell, and package-manager context. Part of the CLI enhanced-prompt set (external — see the note above).

```typescript
interface EnvironmentContextConfig {
  config: AgentConfig;
  shell: ShellAdapter;
}

function environmentContextLayer(config: EnvironmentContextConfig): ContextLayer<EnvironmentContextState>
```

| Property | Value |
|----------|-------|
| **id** | `environment-context` |
| **slot** | `Slot.OBSERVATIONS` (200) |
| **scope** | `execution` |
| **budget** | `{ min: 200, max: 800 }` |
| **hooks** | `init`, `recall`, `store`, `onSpawn` |

Init probes the environment via the shell adapter (git, node, shell type, package manager, available commands) in parallel with individual timeouts. Recall formats into a structured context block. Store is pass-through (environment treated as static). Spawn clones context with updated timestamp.

### toolGuidanceLayer

Context-aware tool usage instructions with preference hierarchy and mode awareness. Part of the CLI enhanced-prompt set (external — see the note above).

```typescript
interface ToolGuidanceConfig {
  tools: ReadonlyArray<Tool>;
  mode?: 'normal' | 'planning';
}

function toolGuidanceLayer(config: ToolGuidanceConfig): ContextLayer<ToolGuidanceState>
```

| Property | Value |
|----------|-------|
| **id** | `tool-guidance` |
| **slot** | `Slot.PROCEDURAL` (250) |
| **scope** | `execution` |
| **budget** | `{ min: 300, max: 1200 }` |
| **hooks** | `init`, `recall`, `store`, `onSpawn` |

Recall emits a tool preference hierarchy (e.g. "Use Read tool, NOT cat/head/tail"), file operation guidelines, and mode-specific guidance. In planning mode, includes plan tool restrictions. If agent delegation tools are available, adds delegation guidelines. Spawn clones tool set and mode, resets failure history.

### planningModeLayer

Specialized guidance for plan-mode operations with workflow-document authoring and phase tracking. Part of the CLI enhanced-prompt set (external — see the note above).

```typescript
interface PlanningModeConfig {
  availableTools: ReadonlyArray<Tool>;
  currentMode: 'normal' | 'planning';
}

function planningModeLayer(config: PlanningModeConfig): ContextLayer<PlanningModeState>
```

| Property | Value |
|----------|-------|
| **id** | `planning-mode` |
| **slot** | `Slot.PROCEDURAL` (250) |
| **scope** | `execution` |
| **budget** | `{ min: 400, max: 1500 }` |
| **hooks** | `init`, `recall`, `store`, `onSpawn` |

Recall returns null when not active. When active, injects workflow-document node guidelines, PRD authoring best practices with a plan.md template, plan-mode tool restrictions, phase-specific objectives (exploration/authoring/review), and exploration progress. Store counts Read calls to auto-transition phases. Spawn clones state, resets progress.

### skillsLayer

Progressive skill disclosure — the model sees a name + description per skill and pulls
full instructions on demand. Not a published built-in: the reference implementation is
`packages/core/examples/deep-agent/context/skills-layer.ts`, which you copy and adapt.

```typescript
interface SkillDefinition {
  name: string;
  description: string;
  instructions: string;
}

interface SkillsLayerState {
  definitions: SkillDefinition[];
  activatedSkills: string[];
}

function skillsLayer(skills: SkillDefinition[]): ContextLayer<SkillsLayerState>
```

| Property | Value |
|----------|-------|
| **id** | `skills-context` |
| **slot** | `Slot.PROCEDURAL` (250) |
| **scope** | `execution` |
| **budget** | `{ min: 300, max: 2000 }` |
| **hooks** | `init`, `recall`, `store`, `onSpawn` |

Recall emits an `<available_skills>` block (one `name` + `description` per skill), appends the full `### Instructions` body of every activated skill, and closes with a line telling the model to call `activateSkill({ name })`. Store uses `findFunctionCall(newItems, 'activateSkill')` and appends the named skill to `state.activatedSkills` (ignoring unknown names and repeats). Spawn deep-clones parent state to the child.

The Noetic CLI ships an extended variant of this layer (a `cwd` config, inline shell-command expansion inside skill bodies, and an LRU result cache), but it is developed in a separate repository and is not importable from this workspace.

### toolCalls

Generates layers from `ToolContextDeclaration` on tools. Tools sharing the same `context.id` share state. Defaults to `'execution'` scope.

```typescript
toolCalls(tools: Tool[], opts?: { slot? })
```

### CLI task-system layers (external)

The three layers below (`createSteeringFileLayer`, `createFixFeedbackLayer`,
`createPlannerAttemptLayer`) are internal to the Noetic CLI's task system, which lives in
a separate repository (`github.com/mattapperson/noetic-internal`). They are not exported
from this workspace and not importable from the `@noetic-tools/cli` barrel — treat them
as worked examples of scoping and slot choice. The contract they implement is specified
in `specs/21-tasks.md`.

### createSteeringFileLayer (CLI-internal)

Surfaces a per-task `steering.md` file to the agent run servicing that task. The harness factory mounts it unconditionally; activation is gated by the `NOETIC_TASK_DIR` env var that the task launcher sets when spawning agent-ci for a specific task. Non-task agent runs see no steering content.

```typescript
const layer = createSteeringFileLayer();
// slot:  Slot.STEERING (90) — ahead of the scratchpad and observations
// scope: 'execution'
// budget: { min: 0, max: 8000 }
```

Behaviour:

- When `process.env.NOETIC_TASK_DIR` is unset or empty, `recall()` returns `null` and the layer is dormant.
- When set, `recall()` reads `<NOETIC_TASK_DIR>/steering.md` via `ctx.fs.readFileText`. ENOENT and empty content both yield `null` (no steering content).
- A non-empty `steering.md` is wrapped in a `# Task Steering` heading and emitted as a developer-role block.

The layer carries no state (`state: null`); everything is resolved at recall time, so a steering file edited mid-session takes effect on the next recall. See `specs/21-tasks.md` for the full task-system contract.

### createFixFeedbackLayer (CLI-internal)

Thread-scoped layer that carries the implementer's retry-feedback bundle (parent-task plan, description, accumulated assertion failures, attempt count) across iterations of the implementer↔validator retry loop.

```typescript
const layer = createFixFeedbackLayer({
  initial: { plan, description, accumulatedIssues, attempt: 1 },
});
// slot:  Slot.SCRATCHPAD (100)
// scope: 'thread'
// recall(): emits a developer-role "# Implementation context" block when state is non-empty.
// provides.update: layerFunction that merges new feedback (plan/description/issues/attempt).
// onSpawn: clones parent state to the child so a sub-flow inherits the bundle.
```

The implementer-runner seeds this layer's `initial` from disk (parent task description + accumulated `assertionOutcomes` from prior validator runs in the feature's fix lineage), so each retry's react loop sees prior failures via `recall()` without depending on chat-history continuation.

### createPlannerAttemptLayer (CLI-internal)

Resource-scoped layer that tracks per-task planner-attempt counts and persists them to `<projectRoot>/.noetic/tasks/_planner-attempts.json`. The autopilot's plan-pass reads the file directly to gate retry budget; the planner subprocess increments via `recordAttempt`.

```typescript
const layer = createPlannerAttemptLayer({ projectRoot, maxAttempts? });
// slot:  Slot.REMINDER (80) — code-only, no recall surface
// scope: 'resource'
// provides.snapshot: layerData → { attempts, maxAttempts }
// provides.recordAttempt: layerFunction → increment + persist
// provides.clearAttempts: layerFunction → drop a task's counter
```

`MAX_PLANNER_ATTEMPTS` (default 3) caps re-spawns per task so a permanently-failing planner can't burn unbounded LLM tokens on the autopilot's 60-second tick.

### ToolContextDeclaration

Declared on a `Tool`'s `context` property. The runtime auto-generates a `ContextLayer` per unique `id`.

```typescript
interface ToolContextDeclaration<TState = unknown> {
  id?: string;                              // shared id (defaults to tool.name)
  init: () => TState;                       // factory for initial state
  recall: (state: TState) => string | null; // project into LLM context
}
```

Tools read/write state imperatively via `toolCtx.context`:

```typescript
interface ToolContext {
  get<T>(layerId: string): T | undefined;
  set<T>(layerId: string, state: T): void;
}
```

### findFunctionCall

Utility for function-call layer-state patterns. Searches items for the first `function_call` matching a name, returns parsed JSON arguments.

```typescript
import { findFunctionCall } from '@noetic-tools/core';

const args = findFunctionCall(newItems, 'saveNote');
// Returns Record<string, unknown> | null
```

Used in `store()` hooks to let the LLM update layer state via pseudo-tool calls (no registered tool schema required).

### steering

Intercepts tool calls and model responses via programmatic or LLM-evaluated rules. Maintains an activity ledger. Slot 90 (runs before all other layers). `placement: 'live'` — `recall` drains the pending feedback queue as it renders, so its output can never be replayed from a pin, and rendering after history is where the model weighs guidance most.

```typescript
steering({
  rules: SteeringRule[];
  maxLedgerEntries?: number;  // default 100
  maxRetries?: number;        // default 1 (retries on unparseable verdict)
  scope?: ContextScope;        // default 'execution'
}): ContextLayer<SteeringState>
// LLM-evaluated rules use callModel from the execution context (configured
// via AgentHarness's `llm` option or OPENROUTER_API_KEY). If no LLM provider
// is configured, LLM-evaluated rules throw NoeticConfigError (MISSING_CALL_MODEL).
// The model is asked to reply ALLOW / DENY / "GUIDE: <text>"; the verdict keyword
// is matched at the start on a word boundary, case-insensitively, with guidance
// text preserved verbatim. Unparseable replies retry up to maxRetries, then pass.
```

**SteeringRule:**
```typescript
interface SteeringRule {
  id: string;
  name?: string;
  appliesTo: ('beforeToolCall' | 'afterModelCall')[];
  predicate?: (params: BeforeToolCallParams | AfterModelCallParams) => SteeringDecision;
  llmEval?: { mode: 'sync' | 'async'; prompt: string; model?: string };
}
```

**SteeringAction:** `Allow`, `Deny`, `Guide` — `Deny` short-circuits, `Guide` injects feedback.

**Lifecycle hooks:** `beforeToolCall` (intercept tools), `afterModelCall` (validate responses), `recall` (inject async feedback), `onSpawn` (clone ledger).

### plan

Manages PRD authoring and plan execution lifecycle. Enters a restricted "plan mode" where only read-only tools are allowed, the LLM writes a PRD and structures the plan as a JSON `WorkflowDocument` (spec 26) plus named sub-workflows, then exits to execution.

```typescript
plan({
  scope?: ContextScope;                    // default 'thread'
  additionalAllowedTools?: string[];      // extra tools allowed in plan mode
  maxPrdLength?: number;                  // default 50_000
  maxDepth?: number;                      // workflowDepth cap for tree + workflows; default 5
  maxWorkflows?: number;                  // named workflow count cap; default 20
  maxWorkflowChars?: number;              // per-workflow serialized size cap; default 20_000
  allowedNodeKinds?: WorkflowNode['kind'][]; // optional profile; must include 'subflow' if set
  style?: PlanStyle;                      // 'phased' (default) | 'interview'
  subAgentTool?: string;                  // host's sub-agent tool name; gates sub-agent guidance
  additionalPlanInstructions?: string;
  onEnterSession?: () => Promise<{ slug: string }>;
  onExit?: (state: PlanState) => Promise<{ approved: boolean }>;
}): ContextLayer<PlanState>
```

**State:** `{ phase, prd, planTree: WorkflowDocument | null, workflows: Record<string, WorkflowDocument>, executionLog, version, planSlug? }`. Phase transitions: `idle → planning → executing → completed/failed`.

**Provides (auto-exposed as LLM tools):**
- `plan/enterPlanMode({ goal? })` — transitions idle → planning, optionally seeds PRD; resets workflows
- `plan/updatePrd({ content })` — replaces PRD content (planning phase only)
- `plan/setPlanTree({ document })` — sets the plan as a `WorkflowDocument` (schema/depth/kind/ref-slug validated in-execute; JSON strings accepted); refs to not-yet-defined workflows are listed in the result
- `plan/setWorkflow({ name, document })` — upserts a named workflow (slug names, count/size/depth caps)
- `plan/removeWorkflow({ name })` — deletes; warns when still referenced
- `plan/getWorkflow({ name })` — returns the stored JSON (recall shows summaries, not bodies)
- `plan/exitPlanMode({ action: 'execute' | 'cancel' })` — `execute` rejects dangling subflow refs and workflow cycles before invoking `onExit`
- `status` (layerData) — `{ phase, hasPrd, hasPlanTree, workflowNames, version }`

**Planning styles (`style`):** `PlanStyle.Phased` (default) runs understand → design → review → write → exit. `PlanStyle.Interview` loops explore → write → ask, growing the PRD from a skeleton — better when requirements are still vague. Both end a turn only with `AskUserQuestion` or `plan/exitPlanMode`; asking for approval in prose is ruled out explicitly.

**Sub-agents (`subAgentTool`):** the layer ships no sub-agent tool, so the briefing carries no sub-agent guidance until a host names one. Set it to enable the parallel-exploration advice (how many explorers, when a second perspective pays, what background to hand each agent).

**Briefing is rendered from config:** the tool list is the layer's allow-set (so `additionalAllowedTools` shows up), the node-kind guidance is filtered by `allowedNodeKinds`, and `setPlanTree`'s description is built from the same kind table — briefing and tool cannot disagree.

**Recall budget:** briefing and state share `{ min: 100, max: 3000 }` tokens. State gives way first and is *trimmed to the headroom*, not dropped whole. Rules are never cut mid-sentence — a compact briefing replaces them, and below that `recall` returns `null`.

**Executing an approved plan:** feed `state.planTree` + `new Map(Object.entries(state.workflows))` to `parseAndRunWorkflow({ json, workflows, ... })` — the plan format IS the JSON workflow runtime format.

**Lifecycle hooks:** `init` (load from storage; legacy trees reset to null), `recall` (phase-dependent context injection), `beforeToolCall` (restrict to read-only in planning), `onSpawn` (clone state), `onComplete` (record outcome).

## Layer Provides API

Layers expose typed data and functions via the `provides` field. Data becomes direct properties and functions become async methods on `ctx.context['layerId']`. Functions are also automatically injected as LLM tools (namespaced `layerId/fnName`).

### context()

Wraps a layer tuple for type-safe inference. Uses `const` type parameter to preserve literal types without `as const`.

```typescript
context<const T extends readonly ContextLayer[]>(layers: T): ContextConfig<T>
```

### InferContext\<T\>

Extracts the typed context shape from a `ContextConfig` (like `z.infer<>` for Zod).

```typescript
const layers = context([scratchpad(), counterLayer()]);
type Ctx = InferContext<typeof layers>;
// Use as: runCode<Ctx>({ execute: (input, ctx) => { ctx.context.counter.value } })
```

### ContextConfig

Typed wrapper preserving individual layer types for compile-time inference.

```typescript
interface ContextConfig<TLayers extends readonly ContextLayer[] = readonly ContextLayer[]> {
  readonly layers: TLayers;
  readonly _shape: InferContextShape<TLayers>;  // phantom — never accessed at runtime
}
```

### layerData

Creates a read-only data projection from layer state.

```typescript
layerData<T, TState>({
  read: (state: TState) => T;
}): LayerDataDecl<T, TState>
```

### layerFunction

Creates a callable function backed by layer state. Input is Zod-validated at runtime.

```typescript
layerFunction<TInput, TOutput, TState>({
  description: string;
  input: ZodType<TInput>;
  output: ZodType<TOutput>;
  execute: (args: TInput, state: TState, ctx: ExecutionContext)
    => Promise<{ result: TOutput; state?: TState }>;
}): LayerFunctionDecl<TInput, TOutput, TState>
```

### ctx.context

Layer provides keyed by layer ID. Data entries are live property reads; function entries are async callable methods.

```typescript
const layers = context([scratchpad()]);
type Ctx = InferContext<typeof layers>;

runCode<Ctx>({
  id: 'work',
  execute: async (input, ctx) => {
    ctx.context['scratchpad'].snapshot;        // ScratchpadState (live read)
    await ctx.context['scratchpad'].update({ k: 1 }); // calls layerFunction, updates state
  },
});
```

### Automatic LLM tool injection

Layer functions in `provides` are automatically exposed as tools to any `callModel` running in the same context. Tool names are `layerId/functionName` (e.g. `scratchpad/update`).

## CwdState (shared cwd)

Every `Context` carries a mutable `cwdState: CwdState` that tools resolve relative paths against at execution time. The Bash tool intercepts plain `cd <path>` and mutates the shared state via `setToolCwd`; subsequent Read, Write, Edit, Ls, Grep, Find, lsp, and InteractiveTerminal calls see the new cwd. Spawned and parallel children get a snapshot (POSIX-fork semantics).

```typescript
interface CwdState {
  cwd: string;            // absolute path
  previousCwd?: string;   // populated on cd; powers `cd -`
}

// Read live cwd from a tool's execute function. Pass the factory cwd as a
// fallback for partial test contexts.
function getToolCwd(ctx: Context | undefined, fallback?: string): string;

// Update the shared cwd. Caller must pass an absolute, validated path.
function setToolCwd(ctx: Context, nextCwd: string): { previousCwd: string; newCwd: string };

// Internal: temporarily retarget cwd so an immediately-following spawn
// snapshots the new value. Returns a restore callback. Used by worktree
// isolation in the sync agent-spawn path.
function retargetCwdForSpawn(ctx: Context, nextCwd: string): () => void;
```

`AgentHarness` exposes `rootCwdState` (the shared object seeded into root contexts) and `setRootCwd(nextCwd)` for hosts (e.g. the TUI) to report a user-issued `!cd`.

`AgentHarness` constructor accepts `initialCwd?: string` (default `process.cwd()`), and both `createContext({ cwdInit })` and `detachedSpawn(..., { cwdInit })` accept a per-context override used by worktree isolation.

### Usage roll-up

`ctx.tokens` / `ctx.cost` cover the context **and every descendant**. `ctx.tokens.cached` (part of `input`) and `ctx.tokens.reasoning` (part of `output`) stay `undefined` until a provider reports a figure; `HarnessResponse.usage` and `getUsage()` carry them as `cachedTokens` and `reasoningTokens`. Each model call is charged to the calling context and then up its `usageParent` chain at spend time (`recordUsage` in `@noetic-tools/types`, called by `trackUsage`) — so spawn children (even ones that throw), `inParallel` paths in every mode (including failed paths and `race` losers whose call lands late), detached spawns, and `createContext({ parent })` / `restore({ parent })` children all bill their parent. There is no settle-time merge, so re-running a child context never double-counts. Opt out per context with `createContext({ parent, rollUpUsage: false })` (`usageParent` becomes `null`; abort cascade and cwd still follow `parent`). Charge non-model spend with `recordUsage(ctx, { inputTokens, outputTokens, cachedTokens?, reasoningTokens?, cost? })`; a direct `ctx.cost` write stays local. Never sum child costs into the parent by hand. Subprocess-adapter detached steps run in their own root context and do not roll up.

The mutation policy's `sessionCwd` is anchored to the launch cwd and does NOT follow agent `cd` — `cd` is a UX convenience, not a sandbox-widening mechanism.

## FsAdapter

Filesystem abstraction used by the harness, tools, context layers, and skill discovery. Defaults to `createInMemoryFsAdapter()` from `@noetic-tools/core` — core ships only contracts and in-memory adapters. For real disk access, pass `createLocalFsAdapter()` from `@noetic-tools/platform-node` (Node.js `fs/promises`).

```typescript
interface FsStats {
  size: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isFile(): boolean;
}

interface FsAdapter {
  readFile(path: string): Promise<Buffer>;
  readFileText(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  writeFileBytes(path: string, content: Buffer): Promise<void>;  // binary-safe write
  appendFile(path: string, content: string): Promise<void>;
  mkdir(dir: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  access(path: string, mode?: number): Promise<void>;
  stat(path: string): Promise<FsStats>;
  lstat(path: string): Promise<FsStats>;
  readdir(path: string): Promise<string[]>;
}
```

Pass a custom adapter to the harness:

```typescript
import { AgentHarness } from '@noetic-tools/core';
// Node-only adapters live in the platform package, never in core.
import { createLocalFsAdapter } from '@noetic-tools/platform-node';

const harness = new AgentHarness({
  name: 'my-agent',
  params: {},
  environment: {
    fs: createLocalFsAdapter(),  // optional, defaults to createInMemoryFsAdapter()
  },
});
```

Access from tools and layers:

```typescript
// In a tool execute function:
tool({
  name: 'read-config',
  execute: async (args, toolCtx) => {
    const content = await toolCtx.fs.readFileText('/etc/config.json');
    return JSON.parse(content);
  },
});

// In a context layer hook:
hooks: {
  async init({ ctx }) {
    const data = await ctx.fs.readFileText('./state.json');
    return { state: JSON.parse(data) };
  },
}

// From Context in a step:
runCode({
  id: 'load',
  execute: async (input, ctx) => {
    return ctx.fs.readFileText('./data.txt');
  },
});
```

## ShellAdapter

Shell execution abstraction used by the harness, tools, context layers, and skill processing. Defaults to `createInMemoryShellAdapter()` from `@noetic-tools/core` — core ships only contracts and in-memory adapters. To run real commands, pass `createLocalShellAdapter()` from `@noetic-tools/platform-node` (Bun.spawn).

```typescript
interface ShellExecOptions {
  cwd: string;
  env?: Record<string, string>;
  timeout?: number;
  stdin?: string;
  signal?: AbortSignal;
  onData?: (data: Buffer) => void;
}

interface ShellExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

interface ShellAdapter {
  exec(command: string, options: ShellExecOptions): Promise<ShellExecResult>;
}

interface CreateLocalShellAdapterOptions {
  /** Wrap commands through `rtk rewrite` for token-efficient output. Default false. */
  useRtk?: boolean;
}

interface LocalShellAdapter extends ShellAdapter {
  readonly rtkAvailable: boolean;
  readonly rtkPath: string | null;
  readonly useRtk: boolean;
}
```

`createLocalShellAdapter(opts?)` (from `@noetic-tools/platform-node`) accepts `{ useRtk }`. When `true`, every command is rewritten through [`rtk rewrite`](https://github.com/rtk-ai/rtk) (a Rust CLI proxy that filters and summarizes output) before exec. Best-effort: any failure falls through to raw `sh -c`. Defaults to `false` so embedders keep raw shell semantics; `@noetic-tools/cli` opts in via its own bootstrap and fails fast when rtk is missing on PATH.

Pass a custom adapter to the harness:

```typescript
import { AgentHarness } from '@noetic-tools/core';
import { createLocalShellAdapter } from '@noetic-tools/platform-node';

const harness = new AgentHarness({
  name: 'my-agent',
  params: {},
  environment: {
    shell: createLocalShellAdapter(),  // optional, defaults to createInMemoryShellAdapter()
  },
});

// Or opt into rtk wrapping explicitly:
const rtkShell = createLocalShellAdapter({ useRtk: true });
if (!rtkShell.rtkAvailable) throw new Error('rtk is required but not on PATH');
```

Access from tools and layers:

```typescript
// In a tool execute function:
tool({
  name: 'run-lint',
  execute: async (args, toolCtx) => {
    const result = await toolCtx.shell.exec('eslint .', { cwd: '/app' });
    return result.stdout;
  },
});

// In a context layer hook:
hooks: {
  async init({ ctx }) {
    const result = await ctx.shell.exec('git rev-parse HEAD', { cwd: '.' });
    return { state: { commitHash: result.stdout.trim() } };
  },
}
```

## AgentHarness

`AgentHarness` is generic over `TParams`. The `config` property exposes `AgentConfig<TParams>`, and steps/tools access params via `ctx.harness.config.params`. Execution surfaces are configured via the `environment` option (`{ storage?: { adapter?, checkpointStore?, layerStateStore?, stepLedgerRetention? }, fs?, shell?, subprocess? }`); every field defaults to an in-memory adapter, except `checkpointStore`, which defaults to a store over `storage.adapter` when one is given. The top-level `durability?: boolean` option (default on whenever storage is given) turns every durability surface off when `false`. The top-level `cassette?: boolean | CassetteConfig` option (`CassetteConfig = { strict?: boolean }`) enables cassette replay mode (spec 39): requires `environment.storage.adapter` (backing only `cassette:*` keys while isolating non-cassette runtime state in memory), replays matching provider boundaries at `billedCost: 0`, and in `strict: true` throws `replay_diverged` on any miss, schema change, or unconsumed entry/turn. Tools may also set `version?: string` to include an implementation version in cassette fingerprints, and `createFileStorage({ root, pretty: true })` formats JSON files for git-diffable cassettes. Usage carries both `cost` (what the work cost, replayed work included) and `billedCost` (what was paid now — `0` for replayed work) on `LLMResponse`, `StepMeta`, `Context`, `HarnessResponse`, and `SessionUsage`. `Context`, `HarnessResponse`, and `SessionUsage` also carry `heldCost`: spend held at its ceiling for cut-off paid calls with no settled bill yet (see Paid dispatches). The `fs` property exposes the configured `FsAdapter`, and `shell` the configured `ShellAdapter`. Default context layers come in through `contextLayers`, and the default model-provider configuration through `callModelDefaults` (an `LlmProviderConfig`: `{ provider?, apiKey?, baseUrl?, cache?, fetch? }`). `callModelDefaults.fetch` sends every HTTP request this harness makes to its provider (model calls, native decisions, extractions, and model, price and generation lookups); it defaults to the global `fetch`.

### Step hooks

```typescript
new AgentHarness({ /* … */ hooks: {
  beforeStep: async (step, ctx) => { /* before each step executes, nested ones included */ },
  afterStep: async (step, result, ctx) => { /* after success, before the ledger record */ },
} });
```

Not run for a step replayed from the ledger; `afterStep` not run for a failed or cancelled step. `beforeStep` runs before every `callModel` and `decide` step — the root step of an `execute()` turn and each queued turn started after an abort included — so one that throws for those kinds refuses the call before any request is sent. It does not see model calls made outside a step (`aiCondition`, a steering `llmEval`, a layer calling the model, an ACP agent's own model). A hook that throws fails its step (`step_failed` with the hook error as `cause`; Noetic errors pass through); a step whose `afterStep` threw is not recorded.

### Sessions and the Message Queue

Each `threadId` is a **session**: a long-lived broadcaster + message queue + item log carried across turns. `execute()` enqueues a message on the session identified by `options.threadId` (or a default thread) and returns `Promise<void>` once the message is accepted. Messages on one thread are taken in call order, whatever their form or `deliveryMode`; one stored behind a waiting turn stays ahead of later ones, even when that turn is abandoned. A message sent with a decision follows the decided turn, which is always resumed first (an `interrupt` is then taken as `next-item`, unless the turn is running now). A message with nothing in it (blank or whitespace-only text, `[]`, a user item with no other content) rejects with `NoeticConfigError` `EMPTY_MESSAGE`, unless its `messageId` is one the thread already has (that resumes or replays the turn). Use `isEmptyMessage(input)` (exported from `@noetic-tools/core` and `@noetic-tools/types`) to check input up front with the same rule. A `messageId` must be unique within its thread, whoever sends the message. Response is observed via session-scoped accessors.

```typescript
const harness = new AgentHarness({
  name: 'my-agent',
  agentGraph: myStep,
  params: { model: 'anthropic/claude-sonnet-4-20250514' },
  defaultDeliveryMode: 'next-turn',
});

// Queue a message and wait for the response.
await harness.execute('Hello');
const response = await harness.getAgentResponse();

// Stream text deltas across every turn in the session.
for await (const delta of harness.getTextStream()) {
  process.stdout.write(delta);
}

// With options (per-thread routing + delivery mode override).
await harness.execute('Hello', {
  threadId: 'thread-1',
  resourceId: 'user-1',
  deliveryMode: 'between-rounds',
});

// Submit while the agent is generating — the message queues.
await harness.execute('follow-up', { threadId: 'thread-1' });

// Cancel the in-flight turn. Queued messages stay and drive the next turn.
await harness.abort({ threadId: 'thread-1', reason: 'user' });

// Inspect observed context or render a fresh, read-only preview.
const current = await harness.getCurrentContext(undefined, { threadId: 'thread-1' });
const preview = await harness.getCurrentContext(true, { threadId: 'thread-1' });
```

For standalone threads with no active readers, the harness keeps up to 32 idle context windows. After eviction, `getCurrentContext()` returns `undefined` until the thread publishes another window.

### Delivery Modes

| Mode | Behaviour |
|------|-----------|
| `next-turn` (default) | Queue and run after the current turn completes. |
| `between-rounds` | Steer: add the message before the next model call within the active turn (including the first). |
| `next-item` | Steer: apply once the model finishes its current output item; the stream stops there, finished tool calls run, the next round sees it. |
| `interrupt` | Abort the in-flight turn, keep the items it finished, place message at head of queue, restart. It stops the turn that the thread has as it is sent, and waits as `next-turn` behind one that began since. A turn still opening loses no message: those it had go first, in the interrupt's turn (with the interrupt's options) when it was waiting for the thread's lease, else in the history. So does a message sent again to resume a cut or failed turn, with what that turn had finished; its approved calls do not run, and a call that may have started is answered as one that may have taken effect. With storage, one that a turn already answered stops nothing when it comes again with the same `messageId`. |

Steers are offered at four points (the fourth, `held`, is a round stuck on held tool calls; applying there skips those nobody has decided; a decided call runs or is refused as decided) — `item_done`, `before_tool_call`, `before_round` — to each layer's [`onSteer`](#onsteer) hook. Events: `steer_accepted`, `steer_pending` (waiting on tool calls), `steer_dropped` (by a layer, or because the thread gave the message up), `inbox_injected` (applied), `model_call_steered` (stream stopped at an item boundary). A step that fails and runs again (`execution.retry`, `onError` of a `loop`/`schedule`) gets the steers its failed attempt applied again, `onSteer` and `inbox_injected` included. A steer the model has not heard when an `interrupt` stops its turn runs after the `interrupt`; one heard in a finished round does not run again. When another message replaces a cut turn, a steer that turn had taken goes with it (`retry` in `getStoredThread()`), and a harness that still had it queued tells its followers with `turn_started` + `turn_aborted`. A `spawn` child takes steers only with `steers: 'forward'`. With durability on, steers sent into a running turn are kept in the session record until it ends; a resumed turn applies the ones not yet applied (dedupe by item id; a text steer's id is `steer-<messageId>`).

### Stream Idle Timeout

Every in-flight provider call is guarded by a stream-idle watchdog with a fixed 120-second window. The watchdog re-arms on every SSE event; if the stream goes silent for the full window, the harness emits `{name}:model_call_stalled` and the surrounding turn fails with `turn_aborted { reason: "model stream idle timeout after <N>ms" }`, so a provider that quietly drops the connection surfaces as an error rather than a hang.

### Harness-wide Tools

`AgentHarnessOpts.tools?: Tool[]` seeds a tool pool merged with tools collected from `agentGraph` into every context's `ctx.unifiedTools`. Dedupe is **name-based, first-wins** — the merge order is `[...stepCollectedTools, ...harnessTools]`, so on a name collision the step-collected instance wins. This is the supported way to provide tools when the workflow graph is fully static and `callModel.tools` is a `(ctx) => ctx.unifiedTools.filter(...)` getter — function-form `step.tools` cannot be walked by `collectAllTools`, so the harness option is the only way to make those tools visible to the pool.

```typescript
const harness = new AgentHarness({
  name: 'my-agent',
  agentGraph: myStaticWorkflow,
  tools: [readTool, writeTool, bashTool],
  params: { model: 'anthropic/claude-sonnet-4-20250514' },
});
```

### Tool approval (`approveToolCall`)

`AgentHarnessOpts.approveToolCall?: ToolApprover` decides calls to tools that declare `needsApproval`. Readable as `ctx.harness.config.approveToolCall`.

```typescript
type ToolApprover = (params: ApproveToolCallParams) => SteeringDecision | Promise<SteeringDecision>;

interface ApproveToolCallParams {
  toolName: string;
  toolArgs: unknown;  // validated args — what execute receives if approved
  callId?: string;    // model call id, or the invokeTool step id
  ctx: Context;       // park on a channel via ctx.harness.recv(channel, ctx)
}
```

- Order: `beforeToolCall` layers first, then the approver, then `execute`. A layer refusal means the approver is never asked.
- `allow` runs the call; `deny`/`guide` refuse it. A throwing approver refuses it.
- Refusal: model-driven call → error tool result (`Tool call denied: <guidance>`); `invokeTool` → `NoeticError` kind `steering_denied`.
- No approver configured, or the approver answers `hold`: the call is held until a decision passed to `harness.execute()` answers it. `harness.pending()` lists held calls.
- Span: `tool.call` gets `tool.approval` = `approved` | `denied` | `none_configured` (`ToolAttr.APPROVAL`).
- Self-gating wrappers (chat-sdk `fromAiSdkTool`) do not declare `needsApproval`, so a call is never gated twice.

### Decisions (`harness.decide`)

`AgentHarnessOpts.decisionModel?: string` sets the default model for `decide` steps that omit `model`. It is readable as `ctx.harness.config.decisionModel`. `AgentHarnessOpts.decisionModelCache?: DecisionModelCache` (also readable as `harness.decisionModelCache`) lets callers share native decision-model capability lookups across harnesses. `AgentHarnessOpts.model?: string` does the same for `callModel` steps.

```typescript
const harness = new AgentHarness({
  name: 'support',
  params: {},
  decisionModel: 'typesafe/jev-1.14',
});
```

`harness.decide(request)` is the call `decide` and `aiCondition` make. Call it directly only when you need a decision outside a step; inside a step tree, prefer `decide`, which adds the view, spans, metadata, and `onDecision`.

```typescript
harness.decide(request: DecideRequest): Promise<DecideResponse>

interface DecideRequest {
  model: string;
  instructions?: string;
  state: ReadonlyArray<
    | { type: 'text'; text: string; name?: string }
    | { type: 'json'; name: string; value: unknown }
    | { type: 'image'; imageUrl: string }
  >;
  questions: DecideQuestions;
  samples?: number;          // estimated path only; default 1
  headers?: Readonly<Record<string, string>>; // native path only
  signal?: AbortSignal;
}

interface DecideResponse {
  answers: Readonly<Record<string, DecideAnswer>>;
  source: 'native' | 'estimated';
  modelId: string;           // model that answered
  usage: RoundUsage;         // cache and reasoning counts only when the provider reports them
  cost?: number;
}
```

For decision models the OpenRouter adapter calls the native decisions API; for any other model it makes one structured-output `callModel` per sample. Samples that fail or do not parse are dropped; when none parse it throws `DecideOutputError` (from `@noetic-tools/types`), which carries the samples' `usage` and `cost`. `decide` counts that spend and turns it into `model_parse_error`; `aiCondition` turns it into `model_parse_error` too.

### Session Accessors

| Method | Description |
|--------|-------------|
| `getAgentResponse(scope?)` | Resolves once the session drains its queue. Rejects with `cancelled` when the turn was aborted, even before it began, and when the harness closed or forgot the thread with the message still waiting. A turn that parked or was cut resolves with `parked` or `cut`; once it has ended, on this harness or another over the same storage, the call reads the record and gives its answer or its error. While a message sent behind that turn is still to be answered, it waits for that one. |
| `getItemStream(scope?)` | Cumulative item snapshots across every turn. |
| `getSessionOutput(scope?)` | Display output from storage: the latest snapshot of every item the thread streamed, unfinished included. Recorded when the harness has `interactive: true`; readable from any harness over the same storage. Throws `OutputStoreError`. |
| `saveSessionOutput(items, scope)` | Save display snapshots (objects with a string `type`) by id; resolves the whole output. Model history untouched. |
| `getTextStream(scope?)` / `getReasoningStream(scope?)` | Text / reasoning deltas. |
| `getFullStream(scope?)` | Raw SDK + framework events. |
| `getContextStream(scope?)` | Snapshots as context layers update and requests are handed off. |
| `abort(scope?)` | Cancel in-flight turn; settles once it has ended, not waiting for queued messages, which are preserved. Rejects if storage fails to end it. Never await it in the turn it stops or in `turnOptions`, which it waits for: call it there without awaiting. `{ drainMs }` drains first and resolves with the `DrainReport` (see Cancellation). |
| `getStatus(scope?)` | `{ kind: 'idle' \| 'generating' \| 'draining' \| 'aborting' }`; `draining` carries `deadline`. `getStatus({ executionId })` gives a `run()` execution's `ExecutionStatus` (same kinds, no `turnId`). |
| `getQueueSize(scope?)` | Count of queued messages. |

Subscribe to streams before the first `execute()` if you want to observe the very first turn — the session broadcaster replays buffered events to late subscribers within its buffer window.

### Low-Level API

```typescript
// Manual context creation + run() (bypasses the session queue)
const ctx = harness.createContext({ threadId: 'thread-1' });
const runResult = await harness.run(step, input, ctx);
// An array of steps runs in sequence, each output the next one's input, in
// run/detachedSpawn (harness and ctx.harness), agentGraph, spawn/withContext
// children, schedule bodies, inParallel paths, conditional picks and
// when/otherwise clauses. There is no step.sequence. loop `steps`, wait
// `around` and verify `act` run their own list of single steps; decide /
// routeSwitch cases take one step. The output is typed from the last step, the
// input from the first; run/detachedSpawn check every link at compile time
// (builders and agentGraph check only the ends). A non-step element or nested
// array throws INVALID_STEP_IN_ARRAY (no flattening); [] is EMPTY_STEP_ARRAY.
const lastOutput = await harness.run([stepA, stepB], input, ctx);

// When the host is done: stops triggers, releases connections and pool leases,
// closes ACP sessions.
await harness.close();

// Background execution (inherits parent's threadId by default); takes an
// array of steps too, run in sequence as one background execution
const handle = harness.detachedSpawn(step, input, ctx);
await handle.await();

// Background execution with isolated session log (does NOT pollute parent's
// `session.accumulatedItems` — use for long-running sub-agents)
const isolatedHandle = harness.detachedSpawn(step, input, ctx, {
  threadId: 'background-task-1',
});

// Per-call subprocess adapter override (run a specific spawn out-of-process)
import { createFileStorage, createLocalSubprocessAdapter } from '@noetic-tools/platform-node';
const localAdapter = createLocalSubprocessAdapter({
  storage: createFileStorage({ root: `${process.env.HOME}/.noetic/subprocess` }),
});
const osChildHandle = harness.detachedSpawn(step, input, ctx, {
  subprocess: localAdapter,       // takes precedence over step.subprocess + harness.subprocess
  cwdInit: '/tmp/workspace',
});

// Channels
await harness.send(channel, value, ctx); // back-pressured on full queue channels
const msg = await harness.recv(channel, ctx);
const msg2 = harness.tryRecv(channel, ctx);
```

### Cancellation

| Call | Description |
|------|-------------|
| `ctx.abort(reason?)` | Synchronous, no layer teardown. Cascades **down** the execution tree — every live `inParallel` path and `spawn` child (and their descendants) is aborted too; never up, so aborting one path leaves the parent and siblings running. First call wins, so `ctx.abortReason` is stable. |
| `await harness.cancel(ctx, reason \| { reason?, drainMs? })` | Same abort, plus context-layer teardown per context — `onComplete` with `outcome: 'aborted'`, then `dispose` — run bottom-up (children before parents). No-op on an already-cancelled context. Resolves with the `DrainReport` when a drain ran, `undefined` otherwise. |
| `harness.detach(ctx)` | Orderly shutdown: synchronously aborts `ctx` and its descendants with `turn_cut` without rewriting the reason, persisting permanent cancellation, or tearing down layers as aborted, so kept ACP sessions detach and long-running connection tasks remain running for resume. No-op on an already-aborted context. |
| `await harness.abort(scope?)` | Session-level: cancels the in-flight *turn* for a thread (queued messages preserved, and not waited for), which aborts that turn's context tree. |

**Graceful stop.** `harness.cancel(ctx, { drainMs })` and `harness.abort({ threadId, drainMs })` first hold every new step, model round and tool call, let `callModel` rounds and `decide` calls already in flight finish and be charged for up to `drainMs`, then cancel as usual. A second cancel during the drain cancels at once. `{name}:drain_started` (`{ executionId, deadline, inFlight }`) and `{name}:drain_finished` (`{ executionId, reason: 'settled' | 'deadline' | 'stopped', durationMs, finished, cutOff }`) report it. Both stops resolve with that same report (`DrainReport`) once the cancel is done; a second stop resolves with it too. Each call there is `{ kind, model, executionId, round?, dispatchId?, generationId?, cost?, usage? }`: a `finished` call the provider billed carries `cost` and `usage` exactly as charged to its context (a round rejected and asked again included), even when its step ended `cancelled` without `lastStepMeta`; a round is finished once its response is in, even if its stream is still open at the deadline. Rounds cut off at the deadline keep their dispatch records pending (with the generation id, when headers arrived) and are priced like any other cut-off call — match `cutOff` to `pendingSpend()` by `dispatchId`. The session's `getStatus()` is `{ kind: 'draining', turnId, deadline }` meanwhile; a `run()` execution's `getStatus({ executionId: ctx.id })` is `{ kind: 'draining', deadline }`.

```typescript
process.on('SIGTERM', async () => {
  const report = await harness.abort({ reason: 'SIGTERM', drainMs: 10e3 });
  for (const call of report?.finished ?? []) {
    budget.charge(call.cost ?? 0);
  }
});
```

Cancellation reaches inside the work in flight: blocked `recv` / parked `send` reject with `cancelled`, the provider stream and tool-round loop stop mid-generation, and an ACP agent (`step.acpAgent`) turn is interrupted via `session/cancel`. Tokens and cost already spent stay charged to the context; the truncated response is not returned — the step throws `cancelled`. Beyond those points it is cooperative: a `runCode` body that ignores `ctx.aborted` between `await`s runs to its next step boundary.

`DetachedHandle` is a thin wrapper over what the adapter's `spawn()` returns. `.await()` waits on its `settled` promise, then reads the result from `handle.metadata.result` (or rehydrates `handle.metadata.error`). It settles on the microtask after the child finishes — there is no polling — so an in-process step resolves as soon as its body does, however long it ran; out-of-process adapters settle when the OS child exits. Custom adapters track running handles with `createLiveHandles()` from `@noetic-tools/core`, which pairs each handle with its `settled` promise and forgets it once settled.

`live.add(handle, { stop, terminalId })` accepts optional trusted controls. Duplicate live IDs throw; use `update(handle)` instead. `get(id)` and `values()` give live snapshots. `subscribe(listener)` returns an unsubscribe function for `started`, `updated`, `output` and `settled` events. Producers call `output(id, data)` and `settle(finalHandle)`. `stop(id)` requests cancellation, not settlement. `attach(id)` returns only a host PTY reference, not permission to write. Custom `LiveHandles` implementations now require `subscribe`, `output`, `stop` and `attach`.

## Named Contexts and Durable Channels

- In a host workflow, set `context` on `callModel`, `decide`, or `acp-agent` to select a named message log and layer state. Define the layers once in `AgentHarness.contextLayers`. Use `withContext` to scope layers within a turn. A named step inside ordinary `spawn` uses its child's local history and state. Call `harness.execute()` as usual.
- `StorageAdapter.swapGuarded` is optional. Durable named contexts use it to fence writes against the current turn lease. A custom checkpoint store must implement `saveGuarded` under the same storage owner. Core's in-memory adapter with `swap` enabled and Durable Object SQLite support guarded writes.
- In a leased, named step, a layer hook can use `ctx.layerStorage` for raw writes under the active writer's fence. The storage passed to `init` accepts writes during initialization. Return updated hook state for changes that should commit with the step.
- For durable channel routes, `contextInvocations(harness, ensureWake)` accepts stable `InvocationTicket` values and returns receipts. A receipt has `status`, `executionId`, and, once the run ends, `text`, `usage` and `failure` (an error kind or config code); `waiting: true` marks a run with nothing to do yet (parked, backing off after a cut, or stuck); skip it in a sweep. Start or resume exactly that run with `harness.wake({ threadId, executionId: receipt.executionId })`. Keep the mailbox, recipient lease and invocation under one storage owner.
- `new DurableChannel(channel, options)` adds durable intake to a queue. `publish` installs a pinned host-authorized route, `send(entry, ctx)` fences workflow admission against the caller's lease and cancellation, and `dispatch` hands accepted work to a persistent peer. `revoke` fences further admissions. Native `ask`, `reply`, `cancel`, and `deliverReplies` use the same mailbox and the held-call ledger. `ask(ctx, entry, { mode: 'poll' })` is for a caller that keeps its own call open (a tool call served to a coding agent): it holds nothing and resolves at once, `{ status: 'pending' }` until there is an outcome; `{ mode: 'cancel' }` ends the request, or keeps it from ever being admitted (only when it returns `Ok`; a mailbox at `maxReceipts` refuses it). `hasWork()` says whether a sweep has anything left to hand over; a polled request counts until its caller's execution closed.
- `session.transcript` enables a completed ACP transcript cursor on a named context when the connection supports `loadCompletedSession` in a step-owned keeper.

## Subprocess Adapters and Durable Execution

The harness always holds a `SubprocessAdapter`. Every `runCode`, `spawn`, and `harness.detachedSpawn` dispatches through `harness.subprocess.spawn(...)`. In-process vs out-of-process is a property of the adapter, never of the step. Zero-config harnesses use `createInMemorySubprocessAdapter()`, so dispatch overhead is essentially zero and every pre-existing in-process path keeps its behaviour.

### The adapter interface

A custom adapter can throw `SubprocessLaunchError` from `@noetic-tools/core`
when it knows the launch never started. A `runCode` step can retry that
refusal within its attempt budget. A generic rejection leaves acceptance
uncertain and ends the attempt.

```typescript
interface SpawnedSubprocess {
  handle: SubprocessHandle;
  /** Resolves with the final handle the moment the child finishes. */
  settled: Promise<SubprocessHandle>;
}

interface SubprocessAdapter {
  readonly activity?: LiveHandles;
  subscribe?(listener: (event: SubprocessEvent) => void): () => void;
  /** A `process` request runs a command to completion; a `step` request runs a Noetic step in a child. */
  spawn(request: SubprocessRequest): Promise<SpawnedSubprocess>;
  /** A running handle, or null once it has finished (the adapter forgets it then). */
  get(handleId: string): Promise<SubprocessHandle | null>;
  stop(handleId: string, reason?: string): Promise<SubprocessStopResult>;
  pause(handleId: string): Promise<SubprocessControlResult>;
  resume(handleId: string): Promise<SubprocessControlResult>;
  isAlive(handle: SubprocessHandle): Promise<boolean>;
  /** Rebind to a handle persisted across a host restart. Returns null
   *  when no manifest exists for the id. */
  reattach(handleId: string): Promise<SubprocessHandle | null>;
  /** Enumerate every handle the adapter currently treats as live. */
  listLive(): Promise<ReadonlyArray<SubprocessHandle>>;
  /** Start a process and hold its stdio (an ACP agent, an MCP server beside it). Absent on an adapter that hands back no stdio. */
  open?: SubprocessOpen;
}
```

`SubprocessRequest` is a discriminated union:

- `ProcessSubprocessRequest` (`kind: 'process'` or omitted) — launch an OS-level child.
- `StepSubprocessRequest` (`kind: 'step'`) — dispatch a registered Noetic step. Carries `stepId`, `serializedInput`, `executionId`, `overrides: { threadId?, resourceId?, cwdInit? }`.

`SubprocessHandle.metadata` carries well-known keys populated by the adapter: `result` (on successful completion), `error` (on failure, as `SerializedError`), and `executionId` (echoed from the request). Callers may attach additional tags via `request.metadata` — the tasks system uses `taskRole`, `taskId`, `featureId` so `findLiveTaskHandle({adapter, taskId, taskRole})` can locate a live handle without scanning sidecar files.

### Factories

```typescript
// From `@noetic-tools/core`: in-process dispatcher (default; also the test double).
function createInMemorySubprocessAdapter(opts?: {
  activity?: LiveHandles;
  storage?: StorageAdapter;                                   // persist manifests for listLive/reattach
  metadataInjector?: (request: SubprocessRequest) => Partial<SubprocessHandleMetadata>;
  open?: SubprocessOpen;                                      // its `open`; absent, it has none
}): SubprocessAdapter;

// From `@noetic-tools/core`: adapters for a place reached only through a link.
// They run `process` requests over a link and refuse `step` requests
// (SUBPROCESS_RUNS_NO_STEPS). The runner adapter also refuses a `process`
// request with `stdin` (SUBPROCESS_CANNOT_END_INPUT).
function createLinkSubprocessAdapter(open: SubprocessOpen, opts?: { runtime?: string; activity?: LiveHandles }): SubprocessAdapter & { open: SubprocessOpen };
function createRunnerSubprocessAdapter(dial: (signal?: AbortSignal) => Promise<FrameLink>): SubprocessAdapter & { open: SubprocessOpen };

// From `@noetic-tools/platform-node`: OS-child-process backend. Persists
// full handle manifests (pid,
// pidStarttime, socketPath, cwd, stepId, serializedInput, executionId,
// metadata) through `storage` when given one. Without storage, listLive()
// returns the empty set and reattach() returns null.
// Steps, commands and `open` (processes whose stdio the caller holds, such
// as an ACP agent, run through a keeper), all on this machine.
function createLocalSubprocessAdapter(opts?: {
  activity?: LiveHandles;
  storage?: StorageAdapter;
  signaller?: ProcessSignaller;
  keeper?: boolean | { args: string[] }; // default true: recoverable agents can outlive this host.
                                    // { args }: a compiled single-file host runs itself with these as the keeper
  keeperDirectory?: string;         // short, private, stable folder for socket, log and receipts
  beforeKeeperStart?: (handle: KeeperHandle) => void | Promise<void>;
  logDetachedStderr?: boolean;      // default true
  detachedTimeoutMs?: number;       // limit with no host attached; 0 none. Default: a day silent, ten minutes if never prompted
  wrap?: (command, info) => SpawnCommand | Promise<SpawnCommand>;
  onStderr?: (chunk: string) => void;
  onLaunch?: (agent: { pid: number; exited: Promise<void> }) => void | Promise<void>;
  agentId?: string;
}): SubprocessAdapter & { open: SubprocessOpen };

// A remote runner (`noetic-acp serve`), dialled by WebSocket or started by a command.
function createWebSocketSubprocessAdapter(opts: { url: string; token: string; ca?: string }): SubprocessAdapter & { open: SubprocessOpen };
function createCommandSubprocessAdapter(opts: { command: string; args: ReadonlyArray<string>; env?: Record<string, string | undefined> }): SubprocessAdapter & { open: SubprocessOpen };
```

`createInMemorySubprocessAdapter({metadataInjector})` is especially handy in tests: each spawn's returned handle has the injected metadata merged onto it synchronously, so unit tests can stamp `{taskRole: 'planner', taskId: 'T-...'}` without mutating the request surface.

### CheckpointStore + CheckpointSnapshot

```typescript
interface CheckpointSnapshot {
  schemaVersion: 3;  // `CheckpointSchemaVersion`; v1/v2 snapshots are rejected with CHECKPOINT_SCHEMA_MISMATCH
  executionId: string;
  threadId?: string;
  resourceId?: string;
  frontier: Array<{ stepId: string; input: unknown; state?: unknown }>;
  layers: Record<string, unknown>;
  cwd: { current: string | null; previous?: string | null } | null;
  askUser: Array<{ id: string; input: unknown; createdAt: number }>;
  itemLog: { items: unknown[] };        // the log when the run in flight began (the run baseline)
  occurrences: Record<string, number>;  // dispatch counts at that same moment
  state?: unknown;                      // ctx.state, when JSON-encodable
  usage?: { tokens: TokenUsage; cost: number };
  channels?: ChannelSnapshot[];
  capturedAt: string;
}

interface CheckpointStore {
  save(snapshot: CheckpointSnapshot): Promise<void>;
  load(executionId: string): Promise<CheckpointSnapshot | null>;
  list(): Promise<ReadonlyArray<{ executionId: string }>>;
  clear(executionId: string): Promise<void>;
}

function createCheckpointStore(opts: { storage: StorageAdapter }): CheckpointStore;
```

A durable `environment.storage.adapter` is enough to turn `harness.checkpoint(ctx)` and `harness.restore(executionId)` into real crash-recovery hooks: `checkpointStore` defaults to a store over the adapter (the harness option `durability: false` turns durability off; pass your own store to keep checkpoints elsewhere). Snapshots fire at run start, after every step anywhere in the tree (parallel paths and spawn children checkpoint their root), after `runAppendPipeline`, and when a run finishes; captures for one execution are serialised. Failures are swallowed with `console.warn` so durability issues never abort a successful step.

The snapshot's item log and `occurrences` are the **run baseline** — where the run in flight began — while layers, channels, state, and usage are live. `restore()` therefore returns a context standing at the interrupted run's start: run the same step on the same input and every recorded step replays (putting its items back on the log) and the run continues live. After a finished run the context stands past it, so a new turn runs fresh.

#### Restoring a decorated context

```typescript
interface RestoreContextOptions {
  parent?: Context;
  rollUpUsage?: boolean;
  state?: unknown;            // wins over the snapshot's state when given
  contextLayers?: ContextLayer[];
}

harness.restore(executionId: string, opts?: RestoreContextOptions): Promise<Context | null>;
```

`restore` needs a snapshot *or* step-ledger entries. With only ledger entries (the snapshot write failed) it returns a context with the original `id` and the ledger but an empty item log, no restored layer or channel state, and the default cwd: recorded steps replay — rebuilding the history they produced — and the rest run fresh. It returns `null` only when neither exists. An unknown snapshot version throws `CHECKPOINT_SCHEMA_MISMATCH` even when a ledger exists.

A snapshot recovers data, not the live objects a host attached to the original context (broadcasters, queues, abort registrations). Pass them back through `opts` or the resumed run gets a bare context and the loss is silent. Snapshot-owned fields (`items`, `threadId`, `resourceId`, cwd) are deliberately not accepted — they always come from the persisted record. Decoration applied after construction (`Object.assign`ed fields, abort registration) goes on the returned context, whose `id` is already the original `executionId`.

### Step-level resume and ledger retention

Durability also turns on the **step-completion ledger**: one sharded entry per completed step (`execution:<id>:ledger:<seq>`) carrying that step's output, the items it appended to history, and a hash of its input. A restored context replays entries instead of re-running. Memoization, not skip — the recorded value is what flows downstream. Failures are never recorded (a failed dispatch gives its ordinal back, so a retry runs at the same path), and a step whose id, kind, or input changed at a recorded path re-runs and drops its recorded subtree. A finished run drops its positional entries.

A `callModel` step's tool loop records each finished round (`<path>/round#n`): a loop cut off mid-way replays its finished rounds — none of their tools run again — and continues live. A round also records each output item its stream finishes, so a round cut mid-stream resumes from its finished function calls (or ends on a finished answer) instead of making them again; `{name}:model_round_recorded { round, itemIds, done }` fires as each record lands, telling a host which streamed items a resume will not remake. `execute()` sessions persist each thread's history and in-flight turn (`session:<threadId>`); re-delivering a cut-off turn's messages with the same `messageId`s resumes it on a new harness.

```typescript
interface StepLedgerRetention {
  maxEntryBytes?: number; // default 128 * 1024 — larger output+items are NOT recorded (an open graph's path results, and what named-context steps in its paths gave, always are)
  maxEntries?: number;    // default 1e3 live entries — past this nothing more is recorded
}

const harness = new AgentHarness({
  name: 'durable',
  params: {},
  environment: {
    storage: {
      adapter,
      stepLedgerRetention: { maxEntries: 5e3 },   // Infinity disables a cap
    },
  },
});

// Discards the snapshot AND every ledger shard for one execution.
await harness.clearCheckpoint(executionId);
```

Entries beneath a step that recorded are pruned (it replays without descending), so the cap bounds the open part of a run rather than its length. Both caps degrade resume rather than break it: a step with no entry simply re-runs (costing work and re-doing its effects, never replaying a value that disagrees with the recorded run). A non-positive or `NaN` cap throws `NoeticConfigError` with `code: 'STEP_LEDGER_RETENTION_INVALID'` at construction.

Call `clearCheckpoint` when the **workflow changed** — replay happens at the coarsest completed granularity, so a finished parent replays wholesale and an edit to one of its children is never noticed — and when an execution is abandoned, since `checkpointStore.clear()` alone strands the ledger's per-step keys.

The ledger covers control flow, `callModel` steps, and their rounds. A tool interrupted mid-round runs again on resume — it does not make tool execution exactly-once: fence effects at the tool/host boundary.

### Paid dispatches

Durability also records every paid provider call — each `callModel` round and each native `decide()` — under `spend:<id>` **before** it is sent, with the request hash, model, a prompt-token bound, and the output cap. The OpenRouter clients save the generation id from the response headers before the body is read, for native `decide()` calls as for `callModel` rounds. A call whose bill reaches the run drops its record; one cut off by a crash, `cancel()`, a steer, or a dropped connection stays **pending**, held at its ceiling, an upper bound on the bill (dearest published prices × prompt bound + output cap; the prompt bound is the request's UTF-8 bytes + 1,024 framing tokens + 4,096 per media part — set `params.maxTokens` to keep it finite) until reconciled.

```typescript
harness.pendingSpend(executionId?: string): Promise<PendingSpend[]>;
harness.reconcileSpend(opts?: { executionId?: string; patienceMs?: number }): Promise<SpendSettlement[]>;
harness.writeOffSpend(id: string, opts: { assumedCost: number }): Promise<SpendSettlement | undefined>;
```

Reconciliation prices calls with a generation id via the provider's generation lookup, polling up to `patienceMs` (default 60s — providers price a call 7–32s after it ends). It runs on its own after `restore()` and whenever a call is cut off. A settled bill is charged once: to the run in flight on the execution, else the thread's stored session, else the restored context — so it lands in `cost` and `billedCost`. Until then `heldCost` on `Context`, `HarnessResponse`, and `SessionUsage` reports the hold, and `until.maxCost` stops at `cost + heldCost`. Calls cut off before any response byte have no id: they stay held until written off. A `spend:<id>` value that no longer reads is listed by `pendingSpend()` with `unreadable: true` — only `id`, `executionId?`, and `threadId?` are real; `kind: 'model'`, `model: 'unknown'`, `requestHash: ''`, `inputTokens: 0`, and an epoch `sentAt` are placeholders — and flagged `{ id, unreadable: true, unbounded: true }` on `spend_pending` — never priced, adds nothing to `heldCost` (like an unbounded call), and cleared only by `writeOffSpend`. Check `p.unreadable` before trusting a record's model or size. `clearCheckpoint` and abandoned turns never delete spend records. Events: `{name}:spend_pending`, `{name}:spend_settled`.

### `createSqliteStorage`

```typescript
function createSqliteStorage(opts: { database: SqliteDatabase; table?: string }): StorageAdapter;
```

A `StorageAdapter` over one SQLite table (default `noetic_storage`). `database` is an open `bun:sqlite` `Database`, `node:sqlite` `DatabaseSync`, or `better-sqlite3` database that the caller owns. Implements `swap`; a failed write throws.

### Turn leases (`StorageAdapter.swap`)

```typescript
interface StorageAdapter {
  swap?<T>(key: string, prev: T | null, next: T): Promise<boolean>; // compare-and-set
}
// environment.storage.lease?: { holder?: string; ttlMs?: number; waitMs?: number; now?: () => number;
//   cut?: { attempts?: number /* 3 */; delayMs?: number /* 1e3 */; maxDelayMs?: number /* 6e4 */ } }
// waitMs: a message not on record fails with lease_lost after it; one on record (a copy of the one that runs too) waits on for its answer, so it is no time limit for getAgentResponse()
// HarnessResponse.cut?: { reason: 'lease_lost' | 'ledger_write_failed'; attempt?: number; wakeAt: number } — event `{name}:turn_cut`
// A parked or cut turn that ends on another harness emits here `{name}:turn_replayed { messageIds, text }` with its answer, or `{name}:turn_started` + `{name}:turn_aborted` when it failed or was given up. Read from the record: every `park.taskPollMs`, or at the next `wake()` without `park` or with `autoWake: false`
```

On storage with `swap` (`createFileStorage`, `createSqliteStorage`, `createInMemoryStorage({ swap: true })`), each `harness.execute()` turn takes its thread's lease: one harness writes a turn, a replaced harness stops with `lease_lost`, and a failed ledger write stops the turn with `ledger_write_failed` (within a path of an open graph, one that storage refuses twice holds the path instead). A failed write **cuts** the turn rather than failing it: the response resolves with `cut`, the turn stays on record, and a routine `wake()` runs it again after a back-off (1 s doubling, at most 60 s), failing it only after `cut.attempts`. A `lease_lost` while the other holder still runs the turn is a cut too (no `attempt`, `wakeAt` = its lease end); once that holder finished it, the response rejects as before. A host with a stable single-instance identity (a Durable Object) passes it as `holder`, so it takes its own leases over at once after a restart.

### Flow versions and the trail

```typescript
new AgentHarness({ version: 'v2', /* … */ });   // any string you change when the flow changes
// agentGraph: hydrateWorkflow(doc, …) or workflow({ document | ref }) with no version → 'workflow-<hash of the documents>'
//   Each turn stores the documents under execution:<id>:flow and resumes on them under any later harness.
harness.listStuckRuns(): Promise<StuckTurn[]>;  // { threadId, executionId, path, from, to, questionId?, reason?, calls?, rebuild? }
// calls: what `continue` goes past, { path, name?, args?, finished }: code makes each again if its arguments change
// StuckTurn.rebuild / event `{name}:flow_rebuild_failed`: { version, reason: FlowRebuildReason, message }
// FlowRebuildReason: 'no_builder' | 'unreadable' | 'build_failed' | 'hash_mismatch'
harness.execute({ type: 'noetic:decision', action: 'continue' | 'restart' | 'abandon', questionId? }, { threadId });
// execute() rejected because storage failed: send the same decision (or answer) again with its `questionId` (from listStuckRuns() or pending()), on any host. It counts once; without the id, a late one settles whatever stop the thread is stuck at.
harness.getAuditTrail(scope: { threadId } | { executionId }): Promise<TrailMark[]>;
// TrailMark: { executionId, path, stepId, kind, completedAt, version?, term?, holder?, receipt? }
// Tool calls a resume of the execution replays: { callId, name, path, settled }.
// A host journal of tool traffic appends none of these to a restored context.
harness.recordedToolCalls(executionId: string): Promise<RecordedToolCall[]>;
```

A turn that began on a JSON workflow `agentGraph` resumes on that workflow, rebuilt from the documents the turn stored and run with the resuming harness's tools; nothing is set up for it, and there is no `turn_stuck`. If the rebuild fails the turn moves forward as below and `flow_rebuild_failed` says why. A flow built in TypeScript has no source: a turn resumed under another `version` keeps the steps that still match. If the first step that differs already had a lasting effect (a connection operation declared `once`, `effects`, or `annotations.destructiveHint: true`, or a `durable: true` tool), the turn stops with `NoeticError` `turn_stuck` and waits: `wake()` skips it until that decision arrives. The first decision wins; a later one is refused (`decision_refused`) and changes nothing. Give an effect step a `replayKey` to keep it matching across edits. Trail marks outlive the ledger and `clearCheckpoint`; only `forget` deletes them.

### Forgetting threads and executions

```ts
harness.forget(scope: { threadId } | { executionId }, options?: { keepTrail?: boolean; patienceMs?: number; waitMs?: number; subprocesses?: SubprocessAdapter[] }): Promise<ForgetReport>;
// ForgetReport: { threadId?, executionIds: string[], spend: SpendSettlement[] }
harness.listStoredThreads(options?: { prefix?: string }): Promise<string[]>;
harness.getStoredThread(threadId: string): Promise<StoredThread | undefined>;
// StoredThread: { threadId, hasHistory, turn?: StoredTurn, paths?: ParallelPath[], messages?: StoredMessage[] } — decide whether to seedSessionHistory without reading keys; `turn.stopped`: it failed or was aborted
// StoredMessage: { id, status: 'waiting' | 'dropped' | 'retry' } | { id, status: 'answered', text } — one per message: kept until the turn ends | gets no answer (interrupted, aborted, abandoned, dropped steer) | runs once delivered again (another turn replaced its failed or cut one) | answered. Do not forward to a client as is
harness.listStoredExecutions(options?: { prefix?: string }): Promise<StoredExecution[]>;
// StoredExecution: { executionId, parts: ExecutionPart[], resumable }  — parts: snapshot|ledger|trail|held|intent|pending|child|flow|other
```

When a thread or run is over, `forget` deletes everything core keeps for it — never build `session:`/`execution:`/`turn-lease:`/`output:` keys yourself. A thread's forget covers its record, lease, display output, thread- and execution-scoped layer state, and every execution it ran (the record lists them in `executions`); an execution's forget leaves thread records alone. A host that died just before its turn was on record can leave that turn's workflow document (no messages or answers), which a thread's forget does not find: `listStoredExecutions()` lists it with `parts: ['flow']`, and `forget({ executionId })` removes it. Pending spend is settled first: priced through the provider (up to `patienceMs`), else written off at its ceiling, or at 0 with `unbounded: true`. Settlements carry `model` and `path` for attribution. A turn running/queued in this harness, a second concurrent forget, or a lease held elsewhere after `waitMs`, is refused with `lease_lost`; the forget holds and renews the thread lease until done, and a message sent to the thread on this harness meanwhile waits and starts it afresh. A spend record that cannot be settled stops it with `ledger_write_failed` before anything is deleted. `forget({})` throws `INVALID_FORGET_SCOPE`. Spawns a subprocess adapter runs out of process are linked (`execution:<run>:child:<child>`, with the adapter's source and a `settled` mark) and forgotten with their run, transitively: an unfinished child is stopped first through the adapter that ran it (environment, the step's own via the step registry, or one passed in `subprocesses`); if none can be known the forget throws `FORGET_CHILD_UNREACHABLE` before deleting anything. Then spend is settled and keys deleted. Each forgotten run's connection-pool leases go too: one still held here is released (its connection freed), and stored lease records — crash leftovers included — are deleted. Layer state is deleted for known thread-scoped layer ids (configured, seen durable by the harness, or named in the thread record's `layers`). Sweep with `listStoredThreads({ prefix })`; decide resumability with `listStoredExecutions()`'s `resumable` (a trail alone is not a checkpoint).

### Held tool calls

```typescript
// approveToolCall may return { action: 'hold', dueAt?, onDue?: 'deny' | 'keep' }
// a tool may return hold({ request?, dueAt?, onDue? }) to leave its result open
// an answer after the deadline settled the call, or after abort() of its turn, is refused: hold_refused
harness.pending(scope?: { threadId } | { executionId }): Promise<HeldCall[]>;
// answer with a decision item passed to execute() on the call's thread:
harness.execute({ type: 'noetic:decision', callId, questionId?, argsHash?, action: 'allow' | 'deny' | 'guide', guidance? }, { threadId });
harness.execute({ type: 'noetic:decision', callId, questionId?, argsHash?, output }, { threadId });
// Pass the questionId from pending(): a callId can be asked about again, and a decision with no questionId that repeats
// an answer already given under its callId in the same turn is refused (hold_refused), since it may be a late copy. In a later turn only the questionId stops one.
// a function_call_output item naming a held call is refused (hold_refused): use the { callId, output } decision
// one for a call that has a result, or that is not in the conversation, reaches the model as a user message that says so
// output must be a JSON value. Add executionId to answer a call held by a run you started yourself
// (parseAndRunWorkflow), which has no thread; one that is a thread's turn is answered as that turn. Several decisions in one list: all read first, then taken in order.
// A refused one rejects execute() and stops the rest and the message sent along; those before it stay taken. Way out: harness.pending({ threadId }), then answer what is left.
// HeldCall: { callId, questionId?, name, args, argsHash, reason: 'approval' | 'result' | 'outcome' | 'question' | 'path', dueAt?, onDue?, request?, question?: { message, schema?, url? } }  — a question takes { output } (checked against schema) or deny (declined); a path (path: ParallelPath) takes { output }, allow (again) or deny

// Showing a person: the approver decides, onHeld shows what it held. Once per question per process.
new AgentHarness({
  approveToolCall: (call) => (safe(call) ? { action: 'allow' } : { action: 'hold' }),
  onHeld: async (call, { signal, executionId, threadId }) => {
    // return a HeldResolution ({ action, guidance? } | { output }) to answer, undefined to leave it held
    return (await card(call, signal)) ? { action: 'allow' } : { action: 'deny', guidance: 'no' };
  },
  steerWhileHeld: 'defer', // default 'apply': a steer skips the held calls nobody has decided (a decision sent with it or before it still counts); 'defer' waits behind them
});
// signal aborts when settled another way; signal.reason: HeldCallSettled
// HeldCallSettled: { callId, name, argsHash, reason, by: 'answer' | 'due' | 'skipped' | 'cancelled' } // settled by another harness → 'answer'
readHeldCallEvent(event, agentName?): { type: 'held', call: HeldCall } | { type: 'settled', settled: HeldCallSettled } | undefined
```

A call that needs approval with no approver, or whose approver answers `hold`, is held: its siblings run, nothing is written for it, and the turn waits (and parks, with `park` on) until the decision. A decision is never written to the conversation and starts no turn. Its `callId` is the one `pending()`, `onHeld` or `readHeldCallEvent()` gives: in a parallel path, and in what a tool's or a `runCode` step's code starts, that is `<model's id>@<place>`, and the model's id alone is refused. A step id or input that differs on each resume makes the work start over and ask again, without end: once there are ten answers that a run had and parked without using, one warning is logged, and the turn goes on. Refusals of an answer are `NoeticError` `hold_refused`; a decision that does not fit at all (no stuck turn, wrong kind of action) is `decision_refused`. Events: `{name}:tool_call_held`, `{name}:tool_call_settled` (aborted/interrupted turns settle `cancelled` and clear their held calls).

### Triggers as data, durable `emit`

```typescript
// ConnectionTrigger.filter / input / thread: a function, or a JSONata expression over { event }
harness.addTrigger(trigger): Promise<void>;        // data triggers are kept in storage
harness.removeTrigger(id): Promise<boolean>;
harness.listTriggers(): ConnectionTrigger[];
// after 5 failed tries the trigger keeps the entry for replay
await source.emit(event);   // resolves once every listening trigger has stored it
```

A message passed to `execute()` with a `messageId` whose turn already finished is answered from the record: `HarnessResponse.replayed`, event `{name}:turn_replayed`.

### Trigger outcomes and replay

```typescript
harness.getTriggerOutcomes(triggerId): Promise<TriggerOutcome[]>;   // pending | delivered | failed
harness.replayTriggerEvent(triggerId, eventId): Promise<boolean>;    // same event and message ids; false when there is no failed turn to run again
```

A trigger may state the `payload` it expects (zod or JSON Schema). At
`harness.start()` each `triggerTurnOn` entry is checked against the event its
connection declares (an MCP server's `payloadSchema` and `inputSchema`):
unaccepted `arguments`, an expression reading an undeclared `event.payload`
field, or a `payload` the event does not give throws `CONNECTION_INVALID`. An
arriving event that does not fit the trigger's `payload` starts no turn and is
a `failed` outcome that cannot be replayed. An event the filter turns away
leaves no outcome.

### Wildcard triggers and observed connections

```typescript
// connection / event may hold `*` (any run of characters): '*', 'message.*', 'crm-*'
{ id: 'proactive', connection: '*', event: '*', input: 'event',
  observation?: {                       // TriggerObservation, all optional
    intervalMs?: number,                // default: plan's, else 300 000
    baseline?: 'skip' | 'emit',         // first reading: nothing (default) or record.created for each
    instructions?: string,              // for whoever writes the plan
    plans?: Record<string, ObservationPlan>,   // host-supplied plan per connection: no model needed
  } }

new AgentHarness({ ..., triggerObservation?: {          // TriggerObservationConfig
  planner?: ObservationPlanner | { model: string; params?: ModelParams },   // writes a plan once per connection
  schedule?: 'timer' | 'manual',        // 'manual': read only in runDueObservations()
  intervalMs?: number } });

harness.runDueObservations({ budgetMs?, maxCalls?, signal? }): Promise<RunDueObservationsResult>; // { ran, more, nextDueAt? }
harness.getTriggerStatus(id?): TriggerStatus[];   // { trigger, connection, source: 'events' | 'observation' | 'none', events, reason?, observation? }
// ObservationPlan: { version: 1, intervalMs?, collections: [{ name, list: { op, arguments? }, items?, id,
//   pagination?: { kind: 'cursor', argument, next, maxPages? } | { kind: 'page', argument, start?, maxPages? },
//   watch?, ignore?, complete?, detail?: { op, arguments?, idArgument } }] }   — ObservationPlanSchema
// Event payload: ObservedRecord { collection, id, record?, detail? }; type record.<change> or <collection>.<change>
```

Per matching connection the harness uses, in order: the connection's own
events the trigger matches; else observation (trigger `event` is a pattern or
ends `.created`/`.updated`/`.deleted`; a trigger naming connection and event
exactly must use `record.<change>` or carry `observation`, else a missing
event is still `CONNECTION_UNSATISFIED`): a plan of read-only operations is run
on an interval and the snapshot diff is delivered as `record.created`,
`record.updated`, `record.deleted` through the normal trigger pipeline; else a
diagnostic (`getTriggerStatus` `source: 'none'` + `trigger_unobservable`
framework event), never a throw. Plans are checked before use and before each
call: `effects: true` / `once: true`, policy-denied and approval-gated operations are
always refused; a generated plan may name only `effects: false` /
`readOnlyHint` operations. No model call per reading. One observation per
connection is shared by its triggers and stops with the last one.
`record.deleted` only when the collection is `complete` and the listing was
read to its end. Plans, snapshots and checkpoints live in harness storage; a
change to an operation the plan names marks a generated plan stale and it is
written again. A failed read is retried next interval; status `lastError`.
Serverless wake: `start()` → `runDueObservations({ budgetMs })` → `wake()` →
`waitForIdle()`.

A connector that reports events is an MCP server offering the Events extension
(SEP-3415): attach it with `mcp(...)` and name its events in `triggerTurnOn`. The
server owns identity and grants, and ends the subscription on revocation. The
bridge picks webhook, push or poll per event type, and commits a cursor only
after the events before it are stored.

### `harness.approve()`: the one approval seam

```typescript
harness.approve({ toolName, toolArgs, callId, ctx, park? }): Promise<SteeringDecision>;
// also ctx.harness.approve(...) and, in a layer function, ctx.approve({ toolName, toolArgs, callId, park? })
```

The approver decides; with none, or on `hold`, the action is held and `approve` resolves once a decision passed to `harness.execute()` answers it. Asked by `needsApproval` tools, connection operations that need approval (from a model or a step), long-task questions, ACP permission requests with no policy `default`, the served-agent gate after its `askTimeoutMs` (when set), `chatTools()` gated tools (set `approveToolCall: chatApprover()` to ask in chat; `approval: 'channel'` opts back into the in-memory flow), and `plan({ requireApproval: true })`. A parked response lists held calls as `held`.

One answer approves one call. It is kept until the step it was given in is on record, so a turn that is cut off does not ask again. `needsApproval` allows one run of the tool: a run that failed used it up, so a retry asks again. `harness.approve()` is a question that the step's own code asks: the answer holds for that question until the step is over, a retry included, as long as the call id and the arguments are the same, and other arguments ask again. Two calls of `approve()` under one `callId` are two questions, also when they are made at once: `pending()` lists both, each held under an id of its own and with its own `questionId`. Answer with the `callId` that `pending()` or `onHeld` gives. An approver may call `ctx.harness.approve()` itself, with the `ctx` it is given: that is a question of its own, asked once, and withdrawn if it is still open when the approver is done. Asking the same thing twice is two questions, so two people can have to agree. A layer's `beforeToolCall` hook can ask in the same way, with `ctx.approve()`; give it a `timeouts.beforeToolCall` as long as a person may take. Each call that an approver or a layer decides about has questions of its own: each round of a model, and each permission request of an ACP agent, also when several are open at once or are alike. An approver that says yes after its turn was stopped (`abort()`, `interrupt`) approves nothing. A decision that is delivered twice never answers the second one: pass the `questionId` of the held call with each decision.

### `durable` on a tool

`tool({ durable })`: unset records the result and re-runs a call cut off mid-flight with the same key (except one an ACP agent was waiting on, which fails instead); `true` holds such a call as `reason: 'outcome'` (answer with `{ output }` or `{ action: 'allow' }`); `false` never records its result, so the call always runs again; what a person decided about it is kept, so nobody is asked again.

### Tool calls and `idempotencyKey`

Each tool call in a model round is recorded as it finishes, so a resumed round runs only the call that was cut off. `ToolExecutionContext.idempotencyKey` (`<execution>:tool:<step path>/round#<n>:<callId>`) is the same on every attempt of a call: a tool with a lasting effect passes it to what it writes to. A tool run by an `invokeTool` step gets one too, keyed by the step's place in the run. A connection's operation that code runs (`tool.execute(args, { ctx })`) has a key made from its place and its arguments: use the step's own `ctx`, and make times and random ids in a recorded step. With other arguments on a rerun (a new time, a list read anew), a call that may have been sent before stops the turn with `turn_stuck` if the operation is declared `once`, `effects` or `destructiveHint` (one `continue` decision lets all such calls go on; a `harness.run()` that you keep yourself fails with `connection_outcome_unknown` and `changed: { sent, now }` instead; when a person has to say what became of an earlier call and no `onHeld` is set, a `step.call` there fails with that error and `howToSettle`, the text on how to answer and run again, which a tool gives in the `reason` of `turn_stuck`; a `durable` tool that was cut off and is called again as it was waits for the answer), and is sent if it is not: declare `once` on payments, and read lists in a recorded step. An operation given to a model or an ACP agent as a tool is not protected by `once`, `effects`, or `destructiveHint`: a retry of the step around it makes a new call with a new key. For a payment, give them a `tool()` whose `execute` runs `step.call({ id, connection, op, args })` through `ctx.harness.run(send, undefined, ctx)`, without `durable: true`. A message delivered again with the same `messageId` while its turn is still running or queued is dropped, not run as a second turn.

### Parked turns

```typescript
// environment.storage.park?: boolean | { graceMs?: number }   (needs swap storage)
// AgentHarness({ now?: () => number })
harness.wake(scope?: { threadId?: string; executionId?: string; options?: ExecuteOptions }): Promise<string[]>;
// AgentHarness({ turnOptions?: (turn: StoredTurn) => ExecuteOptions | Promise<ExecuteOptions> }) — options for a woken turn when wake() names none. Set it when you pass options to execute() and a turn may resume in a fresh process: a steer does not bring its tools
// StoredTurn: { threadId, executionId, messageIds, startedBy, resourceId?, version?, parked?, decided?, stopped?, cut? } — whose turn it is: startedBy / resourceId, not messageIds[0] (a kept message goes first)
// A resumed turn keeps its resourceId and takes options only from the last decision about it, until the turn next ends, parks, fails or gets stuck after a run took the decision up (a cut or a dead host is no rest; a `restart` gives up those before it; its `keptSteers` counts only until a run takes it up), wake({ options }), or the message that started it sent again, in that order; else those it ran with here, or turnOptions. Never those of a steer or another person's message (spec 23 § Which options a turn runs with)
// ExecuteOptions.tools?: Tool[] — tools for one turn, ahead of the harness's own
// ExecuteOptions.keptSteers?: 'apply' | 'drop' — 'drop': the turn removes steers its stored record kept (fenced) and emits steer_dropped { messageId, reason: 'kept_steers' } per steer. The event has reason 'given_up' for a steer the thread gave up as it was sent, and `point` instead for one a layer dropped: no turn answers it
harness.getNextWakeTime(): Promise<number | undefined>;   // earliest parked deadline or next cron() tick
harness.onWakeTimeChange(listener: (at: number | undefined) => void | Promise<void>): () => void; // told when that time changes; a parking turn waits for it
harness.waitForIdle(): Promise<void>;                     // due scheduled events are read; every turn finished or parked, those execute() was called for (messages, decisions, steers that wake a parked turn) included; never await it in a turn, a wake time listener or turnOptions
// defineSource({ events, schedule: { next(cursor, now), begin(now) } }) — a source that knows when its events are due
// HarnessResponse.parked?: { wakeAt: number }   — event `{name}:turn_parked`
```

`park` also takes `{ graceMs?, autoWake?, wakeDebounceMs? }`. By default the harness that parked a turn wakes it (a deadline timer and a listener on the awaited event); set `autoWake: false` for a serverless host and call `wake()` yourself.

With `park` on, a turn whose every step in flight is a `step.wait` on a `replay: 'durable'` event stops holding its process: its record is marked parked, its lease is handed back, and `getAgentResponse()` resolves with `parked`. `wake()` resumes due and cut-off turns; `wake({ threadId })` resumes one now. When `options` are one person's and others share the thread, name the turn too, `wake({ threadId, executionId, options })`, or it may resume another person's turn with them. Auto-wake and the Cloudflare Workflows preset (`runTurn`) do. `runTurn` needs durable storage, and wakes a turn ahead of its own that lost its instance with no options, so set `turnOptions` on its harness. A woken turn replays its ledger and listens from the wait's recorded cursor.

### `createFileStorage`

```typescript
// from '@noetic-tools/platform-node'
function createFileStorage(opts?: { root?: string }): StorageAdapter;
```

File-backed `StorageAdapter`. Each key becomes a JSON file under `root`; writes use write-temp-then-rename for atomicity on POSIX filesystems. Defaults to `$HOME/.noetic/checkpoints` when `root` is omitted — for subprocess manifests, pass `{root: '$HOME/.noetic/subprocess'}` explicitly to keep manifests and snapshots on distinct disk roots.

### `storageGetMany` and `StorageAdapter.getMany`

```typescript
interface StorageAdapter {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
  getMany?<T>(keys: string[]): Promise<Map<string, T>>;   // optional batch read
}

function storageGetMany<T>(
  storage: Pick<StorageAdapter, 'get' | 'getMany'>,
  keys: string[],
): Promise<Map<string, T>>;
```

`list()` returns keys, so reading the values behind a prefix is an N+1 — one round trip per key on a database- or network-backed adapter. `getMany` collapses that into one call; it is optional so pre-existing adapters stay valid.

**Never call `storage.getMany` directly.** Use `storageGetMany(storage, keys)`, which delegates when the backend implements it and sweeps `get` in parallel when it does not. This is what `StepLedgerStore.load()` (restore path) and the semantic-condition embedding cache use.

Implementation contract: missing keys are **absent** from the returned map, never mapped to `null` (a falsy stored value is present); ordering is not guaranteed, so a caller that needs order iterates its own key list and looks values up. `createInMemoryStorage()` (from `@noetic-tools/core`) and `createFileStorage()` (from `@noetic-tools/platform-node`) both implement it.

`ScopedStorage` — what a context layer's `init` hook receives — exposes `getMany` as a **required** method, with scope-relative keys in the result and the fallback supplied by the wrapper.

### Host-restart recovery

Recovery after a host restart is two harness calls — no dedicated API:

```typescript
// Rediscover children the previous process left running.
const handles = await harness.subprocess.listLive();
//   ReadonlyArray<SubprocessHandle>  ({ id, status, startedAt, metadata? })

for (const handle of handles) {
  const executionId = handle.metadata?.executionId;
  if (executionId === undefined) {
    continue;
  }
  // Rebuild that child's context from its checkpoint.
  const ctx = await harness.restore(executionId);
  if (ctx === null) {
    continue; // live handle, but no snapshot on disk
  }
  // ctx carries the pre-crash item log, layer state, and cwd.
}
```

With no durable storage configured `listLive()` returns an empty array and `restore()` returns `null` — a cheap no-op on every startup path. The Noetic CLI wraps exactly this loop in a `reattachLiveChildren(harness)` helper, but that lives in a separate repository; any host can call the two primitives directly.

### Runtime primitives for long-lived runners

`@noetic-tools/core` exports four primitives the tasks-system runners (and third-party long-running agents) use to compose their loop:

```typescript
// Single-shot resolve/reject signal.
interface DetachedSignal<T> {
  done: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}
function createDetachedSignal<T>(): DetachedSignal<T>;

// Generic turn-driver: seed session → first turn → await signal.
function runnableLoop<TOutcome>(opts: RunnableLoopOpts<TOutcome>): Promise<TOutcome>;

// Two-strike nudge composable with runnableLoop.
function createStallNudgeHook(opts: StallNudgeOpts): NudgeHook;

// Path-free session seeding: pass an Item[] the caller has loaded.
function seedFromItems(harness: AgentHarness, threadId: string, items: Item[]): Promise<void>;
```

These moved from the now-deleted `packages/code-agent/src/tasks/runner-harness.ts` into core under Phase B; the old names `createRunnerSignal` / `runRunnerLoop` became `createDetachedSignal` / `runnableLoop`.

### Step registry

```typescript
function registerStep(step: Step): void;
function lookupStep(id: string): Step | null;
function getRegistry(): ReadonlyMap<string, Step>;
```

Step builders auto-register at construction; `lookupStep` is the cross-process contract for out-of-process adapters. Policy is **latest registration wins** on duplicate id — strict duplicate rejection is a tracked follow-up.

### Durable IPC (advanced)

`@noetic-tools/platform-node` additionally exposes `AgentIpcServer`, `AgentIpcClient`, the v2 wire protocol, and a `DurableOutboundQueue` primitive (via `createDurableOutboundQueue`). The server composes the queue when a `StorageAdapter` is supplied: outbound frames are numbered, persisted, and replayed from the client's last ack on reconnect. Protocol frames `durable`, `durableResume`, `durableAck` carry the wire envelope. See the framework/durability.mdx page for the full end-to-end pattern.

## Slot Constants

```typescript
const Slot = {
  REMINDER: 80,
  STEERING: 90,
  SCRATCHPAD: 100,
  ENTITY: 150,
  OBSERVATIONS: 200,
  PROCEDURAL: 250,
  EPISODIC: 300,
  RAG: 350,
  SEMANTIC_RECALL: 400,
} as const;
```

**`Slot.REMINDER` (80)** is reserved for layers that inject `<system-reminder>`-wrapped developer messages (turn-counter-throttled nags, plan-mode reminders, error-recovery hints). Reminder-slot layers maintain their own state and emit before any steering guidance.

Slot orders layers **within** a band; `placement` picks the band. A slot-90 live layer therefore renders after a slot-350 anchored one, because the whole anchor band precedes history and the whole live band follows it. Slot still decides order among layers sharing a band, and which output is dropped first when the band is over budget. See [Prompt-cache anchoring](#prompt-cache-anchoring-placement).

## Cross-layer state reads

`ExecutionContext.readLayerState<T>(layerId)` returns a sibling layer's current state (or `undefined`). Used when a layer needs to inspect another layer's progress — e.g. the CLI reminder layer reads `plan` to know whether plan mode is active:

```typescript
const planState = ctx.readLayerState<{ session?: { mode?: string } }>('plan');
if (planState?.session?.mode === 'planning') {
  // emit a plan-mode reminder
}
```

Treat returned values as read-only.

## CLI-specific context layers

These are shipped by `@noetic-tools/cli` on top of the core framework. The CLI is
developed in a separate repository (`github.com/mattapperson/noetic-internal`), so import
them from the published barrel — there is no `packages/cli` in this workspace.

### `reminderLayer(opts)`

```typescript
import { reminderLayer, createReminderRegistry, BUILTIN_TRIGGERS } from '@noetic-tools/cli';

const registry = createReminderRegistry();
for (const t of BUILTIN_TRIGGERS) registry.register(t);
registry.register({
  id: 'my-custom',
  minTurnsBetweenReminders: 10,
  timing: 'recall',
  shouldFire: ({ state }) => state.toolUsageCounts.get('Bash')! > 15 ? 'heavy Bash usage — consider dedicated tools' : null,
});

const layer = reminderLayer({ registry });
```

Emits `<system-reminder>`-wrapped developer messages based on registered triggers. `timing: 'recall'` fires on next turn; `timing: 'immediate'` fires via `onItemAppend` for faster reactivity.

### `agentMdLayer(opts)`

```typescript
import { agentMdLayer, loadAgentInstructions } from '@noetic-tools/cli';

const instructions = await loadAgentInstructions({ cwd, fs });
const layer = agentMdLayer({ loader: () => Promise.resolve(instructions) });
```

Surfaces `AGENT.md`, `.agent/rules/*.md`, and ancestor/user-global instruction files. Supports `@path.md` imports and skills-style `!command` inline execution (user-origin always; project-origin gated by `config.trustProjectEmbeddedCommands`). See `specs/12a-cli-context-layers.md` for full discovery order.

## CLI-specific tools

These are shipped by `@noetic-tools/cli` on top of the core framework, from the separate
CLI repository. The task tools are CLI-internal (not on the published barrel); the
signatures below describe the contract in `specs/21-tasks.md`, not an import you can make
from this workspace.

### `taskTools(opts)` — Task management

The `task_*` tool prefix gives agents 1:1 parity with the `noetic tasks <verb>` CLI. Tools are registered by the harness factory and are **default-on**; opt out via `tools.tasks: false` in `noetic.config.ts`. A read-only variant exposes only `task_show`, `task_list`, and `task_logs` — used in planning mode and other contexts where the agent must observe but not mutate.

```typescript
// TaskStoreContext — { fs: FsAdapter; projectRoot: string }
const ctx: TaskStoreContext = { fs, projectRoot };

// Full task surface (mutators + queries).
const tools = taskTools({ ctx });

// Read-only — only task_show, task_list, task_logs.
const ro = taskTools({ ctx, readOnly: true });
```

All tools resolve tasks by their `T-<10 chars>` id and return JSON-shaped objects. Each tool delegates to the same handler the CLI verb uses, so behaviour is identical across surfaces. Storage layout, atomicity guarantees, and lifecycle semantics are spelled out in `specs/21-tasks.md`.

#### Identity & state types

```typescript
type TaskSource = 'manual' | 'worktree';
type TaskReviewStatus = 'not_started' | 'reviewing' | 'needs_changes' | 'approved';
type TaskLifecycleStatus = 'active' | 'merged' | 'cleanup-blocked' | 'removed';
type KanbanColumn =
  | 'triage' | 'in_progress' | 'needs_changes' | 'ready_to_merge'
  | 'done' | 'cleanup_blocked' | 'removed' | 'archived';
```

Hierarchy entities use the same `<prefix>-<10 chars>` shape with prefixes `ML` (milestone), `SL` (slice), `F` (feature), `A` (assertion), `V` (validator run), `FX` (fix lineage), `IV` (interview session).

#### Mutating tools

```typescript
// task_create — create a manual task. Optional description seeds description.md.
input:  { title: string; description?: string }
output: { task: Task }

// task_move — atomic kanban move. Computes the minimum patch across
// archivedAt / lifecycleStatus / reviewStatus.
input:  { taskId: string; column: KanbanColumn }
output: { task: Task }

// task_merge — try `wt merge <branch>`; fall back to `git merge` if `wt`
// is missing. Both paths emit task:reviewStatusChanged on success.
input:  { taskId: string; branch?: string }
output: { task: Task; via: 'wt' | 'git' }

// task_log / task_comment / task_steer — append to log.jsonl. `task_steer`
// also writes/appends steering.md (read by the steering context layer when
// NOETIC_TASK_DIR points at this task).
input:  { taskId: string; message: string }
output: { entry: LogEntry }     // task_log, task_comment
output: { entry: LogEntry; steeringPath: string }  // task_steer

// task_attach — copy a file into <taskDir>/attachments/.
input:  { taskId: string; sourcePath: string }
output: { taskId: string; destinationPath: string }

// task_pause / task_unpause — toggle pause on the active agent-ci runner.
input:  { taskId: string }
output: { outcome: 'paused' | 'already_paused' | 'no_runner' | 'resumed' | 'already_running' }

// task_archive / task_unarchive — set/clear archivedAt.
input:  { taskId: string }
output: { task: Task }

// task_delete — hard-delete the task directory; emits task:archived
// before the rm -rf.
input:  { taskId: string }
output: { taskId: string; deleted: true }

// task_duplicate — copy task.json + description.md + attachments under a new id.
input:  { taskId: string; title?: string }
output: { task: Task }
```

#### Hierarchy tools

```typescript
// task_plan — run the live AI-driven interview to build a hierarchy.
// TUI-only; throws in headless contexts because the interview asks the
// user multiple-choice questions through AskUserService.
input:  { taskId: string; description?: string }
output: { taskId: string; hierarchy: TaskHierarchy }

// task_add_milestone — append a milestone.
input:  { taskId: string; title: string; verification: string; description?: string }
output: { milestone: Milestone }

// task_add_slice — append a slice under a milestone.
input:  { taskId: string; milestoneId: string; title: string; verification: string; description?: string }
output: { slice: Slice }

// task_add_feature — append a feature under a slice.
input:  { taskId: string; sliceId: string; title: string; acceptanceCriteria: string; description?: string }
output: { feature: Feature }

// task_add_assertion — append an assertion under a milestone, optionally
// covering specific feature ids.
input:  { taskId: string; milestoneId: string; title: string; assertion: string; featureIds?: string[] }
output: { assertion: Assertion }

// task_activate_slice — mark a slice 'active'; with triage:true, also
// triages every defined feature into a leaf task under the same parent.
input:  { taskId: string; sliceId: string; triage?: boolean }
output: { outcome: { sliceId: string; triagedFeatureIds: string[] } }

// task_autopilot — toggle the autopilot flag for a structured task.
input:  { taskId: string; enabled: boolean }
output: { task: Task }
```

#### Read-only tools

```typescript
// task_show — full record + recent log + hierarchy summary if present.
input:  { taskId: string; logTail?: number }
output: { task: Task; recentLog: LogEntry[]; hierarchy: TaskHierarchy | null }

// task_list — filterable list. Without filters, returns active tasks for
// the current project; --all surfaces archived too.
input:  {
  column?: KanbanColumn;
  source?: TaskSource;
  all?: boolean;
}
output: { tasks: Task[] }

// task_logs — tail of the most recent log entries.
input:  { taskId: string; n?: number }   // default n=50
output: { entries: LogEntry[] }
```

The full set is 23 tools, mirroring the 23 mutating + read CLI verbs (everything except `--help`). See `specs/21-tasks.md` for the verb table and the complete `Task` / `Milestone` / `Slice` / `Feature` / `Assertion` / `ValidatorRun` / `FixLineage` / `InterviewSession` schemas.

## Context Layer Hooks

Each hook call (`init`, `recall`, `store`, `onSpawn`, `onReturn`, `onParentUpdate`, `onComplete`, `dispose`, `onDecision`, `beforeToolCall`, `afterModelCall`, `onSteer`, `projectHistory`, `onItemAppend`) opens a `layer.hook` child span (`NoeticEvent.LAYER_HOOK`) under the span of the context it runs in, ended when the hook settles and exported to the harness `traceExporter`. Attributes (`NoeticAttr.LAYER_*`): `noetic.layer.id`, `noetic.layer.hook`, `noetic.layer.status`, recall-only `noetic.layer.item_count` and `noetic.layer.budget.{allocated,used,yielded}`, and `error: true` + `error.message` on failure. `status` is `ok`, `error`, `timeout`, or `skipped` (disabled layer, kept init state, or `onReturn` with no child state; a zero-length span). Spans come from the optional `ExecutionContext.trace.createSpan(name)` (returns an `ExecutionSpan` whose `end()` exports it); a hand-built context without it gets a `layer.hook` span event instead, with flattened keys `{ layerId, hook, duration, status, itemCount?, 'budget.allocated'?, 'budget.used'?, 'budget.yielded'?, 'error.message'? }`. Peek recalls record nothing.

### onItemAppend

Called when input items (user messages, tool outputs) are about to be appended to the ItemLog. Enables middleware-style item transformation and context re-rendering.

```typescript
interface OnItemAppendParams<TState> {
  items: Item[];         // Items to be appended (may be transformed by prior layers)
  log: ItemLog;          // Full log (read-only)
  ctx: ExecutionContext;
  state: TState;
}

interface OnItemAppendResult<TState> {
  items: Item[];           // Items to append (filter, transform, or inject)
  state?: TState;          // Updated layer state
  rerender?: boolean;      // Request context re-render
  timing?: 'immediate' | 'batched';  // When to apply re-render
  scope?: RerenderScope;   // Which layers to re-recall
}

type RerenderScope = 'self' | 'slot-after' | 'all';  // default: 'slot-after'
```

**Pipeline behavior:** Items flow through layers in slot order. Each layer receives the output of the previous layer. Returning an empty array stops the pipeline.

**Re-render triggers:** When `rerender: true`, the harness re-runs `recall()` for affected layers based on `scope`:
- `'self'`: Only the triggering layer
- `'slot-after'`: Triggering layer and all higher-slot layers (default)
- `'all'`: All layers

**Layer configuration:**
```typescript
interface ContextLayer<TState> {
  // ... other fields
  rerenderTiming?: 'immediate' | 'batched';  // default for this layer's re-renders
}
```

**Example: Content filtering**
```typescript
const contentFilter = {
  id: 'filter',
  slot: Slot.STEERING - 10,
  scope: 'execution',
  hooks: {
    async init() { return { state: null }; },
    async onItemAppend({ items }) {
      return {
        items: items.map(item => ({
          ...item,
          content: redactSensitive(item.content),
        })),
      };
    },
  },
} satisfies ContextLayer<null>;
```

**Example: Keyword-triggered context injection**
```typescript
const keywordWatcher = {
  id: 'keyword-watcher',
  slot: Slot.STEERING + 5,
  scope: 'execution',
  rerenderTiming: 'immediate',
  hooks: {
    async init() { return { state: { docs: [] } }; },
    async onItemAppend({ items, state }) {
      const keywords = extractKeywords(items);
      if (keywords.length === 0) return { items };
      
      const docs = await fetchRelevantDocs(keywords);
      return {
        items,  // pass through unchanged
        state: { docs },
        rerender: true,
        scope: 'self',
      };
    },
    async recall({ state }) {
      return {
        items: state.docs.map(d => createMessage(d.content, 'developer')),
        tokenCount: estimateTokens(state.docs),
      };
    },
  },
} satisfies ContextLayer<{ docs: Doc[] }>;
```

### renderDelta

Called for an anchored layer whose pinned output has gone stale, to describe the change compactly instead of re-sending the block. Signature, fallback behaviour, and when it earns its keep: [Prompt-cache anchoring](#prompt-cache-anchoring-placement).

### onDecision

Called after every `decide` step completes, in slot order. Return new state to record the decision; return `undefined` to leave state alone. A `decide` step never runs `store()`, so this is the only way a layer learns about decisions. `decisionsHistoryLayer` is the built-in implementation.

```typescript
interface ContextLayerHooks<TState> {
  // ...
  onDecision?(params: OnDecisionParams<TState>): Promise<{ state: TState } | undefined>;
}

interface OnDecisionParams<TState> {
  state: TState;
  record: DecisionRecord;   // stepId, at, modelId, source, answers
  ctx: ExecutionContext;
}
```

The harness runs these hooks through `harness.notifyDecision(layers, record, ctx)`.

### onSteer

Called while a steer (a `between-rounds` or `next-item` message) is queued, at each steer point of a running model call: `item_done` (applying stops the stream), `before_tool_call` (applying skips the rest of the round), `before_round`, `held` (applying skips the held calls nobody has decided). The model is told that a skipped call never ran, or that it may have taken effect when its tool may have begun. Layers run in slot order as a pipeline; each sees the action and items the previous layer left. Omitted fields keep their value. Throw/timeout (default 5 s) leaves the steer unchanged. Applied items then pass through `onItemAppend`.

```typescript
import { SteerAction, SteerPoint } from '@noetic-tools/core';

interface ContextLayerHooks<TState> {
  // ...
  onSteer?(params: OnSteerParams<TState>): Promise<OnSteerResult<TState>>;
}

interface OnSteerParams<TState> {
  steer: { id: string; items: Item[] };   // id = the messageId
  point: SteerPoint;                       // 'held' | 'item_done' | 'before_tool_call' | 'before_round'
  action: SteerAction;                     // 'apply' | 'defer' | 'drop' — mode default, as changed so far
  pendingCalls: ReadonlyArray<FunctionCallItem>;
  ctx: ExecutionContext;
  state: TState;
}

interface OnSteerResult<TState> {
  action?: SteerAction;
  items?: Item[];   // replace what the model sees
  recall?: boolean; // re-run recall once applied (any layer asking is enough); a resume repeats it once
  state?: TState;
}
```

The harness runs these hooks through `harness.onSteer(layers, params, ctx)`. A harness without it applies each steer at its delivery mode's default point and appends it unchanged.

### RecallOptions.peek

```typescript
interface RecallOptions {
  peek?: boolean;
}

harness.recallLayersAtomic(layers, query, ctx, budgets, { peek: true });
harness.recallLayersEventual(layers, query, ctx, budgets, { peek: true });
```

A peek renders without leaving a trace: each `recall()` gets a deep copy (`structuredClone`) of its state, state it returns is not committed, and eventual-layer output is not cached. A layer whose state cannot be copied (it holds functions) is skipped. `decide` always peeks. Without it, a decision would drain state meant for the next model call, such as the steering layer's queued guidance.

## Per-Layer Context Usage (`ctx.lastLayerUsage`)

After every successful `callModel`, the runtime records a snapshot of how the context window decomposed across its contributors and stores it on `ctx.lastLayerUsage`. The same snapshot is mirrored on `HarnessResponse.lastLayerUsage` for callers that have already released the `Context`.

```typescript
interface LayerUsageEntry {
  readonly layerId: string;
  readonly tokenCount: number;
  readonly items: ReadonlyArray<Item>;
  readonly placement: 'anchor' | 'live';  // band the layer actually rendered into
  readonly served: 'fresh' | 'pinned';    // 'pinned' = a replay of an earlier render
  readonly changed: boolean;              // fresh output differed from the pin, so it was superseded
  readonly churnRate: number;             // share of watched assemblies that changed, 0–1
  readonly rebillTokens: number;          // tokens those changes would have re-billed unpinned
}

interface EpochUsage {
  readonly id: string;
  readonly age: number;          // assemblies served by this epoch, including this one
  readonly anchorTokens: number;
  readonly liveTokens: number;
  readonly deltaTokens: number;
  readonly reanchorReason?: ReanchorReason;  // set only on an assembly that re-anchored
}

interface LastLayerUsage {
  readonly executionId: string;
  readonly modelId: string;
  readonly layers: ReadonlyArray<LayerUsageEntry>; // sorted by layerId
  readonly systemPromptTokens: number;
  readonly toolsTokens: number;
  readonly historyTokens: number;
  readonly totalUsedTokens: number;
  readonly epoch?: EpochUsage;   // absent when contextCache is off
}
```

- `layers[i].tokenCount` comes from each context layer's own `recall()` `tokenCount`. For a pinned layer, `items` and `tokenCount` are the pinned bytes — what the model saw — not the fresh render.
- The other three buckets are estimated via the framework's 4-chars-per-token heuristic.
- `placement`, `served`, `churnRate`, and `epoch` are what a `/context` view needs to explain *why* a layer costs what it does — a high `rebillTokens` on an anchored layer is the saving anchoring bought.
- Use this to power introspection UIs (e.g., the CLI `/context` command). The snapshot is overwritten on the next call — export to your span if you need historical retention.

## ToolExecutionContext

Available inside tool `execute` functions:

```typescript
interface ToolExecutionContext {
  ctx: Context;                 // Step execution context (ctx.harness also available)
  harness: AgentHarness;        // AgentHarness instance (guaranteed non-undefined)
  fs: FsAdapter;                // Filesystem adapter (from harness)
  shell: ShellAdapter;          // Shell adapter (from harness)
  context: ToolContext;         // Per-layer state accessor (get/set by layer id)
  assembledView: Item[];        // Current conversation view
  lastStepMeta: StepMeta | null;
}
// Access harness params: toolCtx.harness.config.params
// Or via context: toolCtx.ctx.harness.config.params
// Filesystem: toolCtx.fs.readFileText('/path')
```

## CLI Plugin Hooks

Plugins loaded by `@noetic-tools/cli` implement the `NoeticPlugin` interface, exported
from that package's barrel (the CLI itself is developed in a separate repository, so
there is no `packages/cli` source to read here — see
`packages/web/content/docs/code-agent-cli/plugins.mdx` for the authored reference). The
hooks below aggregate contributions from every loaded plugin alongside the CLI's
built-ins.

### `lspServers?(ctx): ReadonlyArray<LspServerContribution>`

Register additional language servers beyond the four builtins (TypeScript/JavaScript,
Python, Go, Swift). Contributions share the same extension index as the
builtins — a plugin can **override** a builtin by reusing its `id`, or **add**
a new language by claiming a novel extension.

```typescript
import type { LspServerContribution } from '@noetic-tools/cli';

export default {
  name: 'my-rust-lsp',
  version: '1.0.0',
  lspServers: () => [
    {
      id: 'rust-analyzer',
      extensions: ['.rs'],
      rootMarkers: ['Cargo.toml', 'rust-project.json'],
      launch: {
        strategy: 'githubRelease',
        owner: 'rust-lang',
        repo: 'rust-analyzer',
        asset: (platform, arch) =>
          `rust-analyzer-${arch}-${platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-gnu'}.gz`,
        args: [],
      },
    },
  ],
} satisfies NoeticPlugin;
```

**`LaunchSpec` strategies** (pick one per contribution):

| strategy | use for | spawn behavior |
|---|---|---|
| `path` | toolchain-distributed binaries (gopls, sourcekit-lsp, rust-analyzer installed via rustup) | `which <bin>`; errors with `installHint` if absent |
| `bunx` | npm-distributed servers (typescript-language-server, pyright-langserver) | `bunx <bin> <args>` — zero-install |
| `githubRelease` | standalone prebuilt binaries | download from GitHub release, cache in `~/.noetic/lsp/<id>/<version>/`. Gated by `NOETIC_DISABLE_LSP_DOWNLOAD=1` |

**Conflict policy**: same `id` → plugin overrides builtin. Different `id` but
overlapping extension → first-registered wins (builtins register before
plugins). The single model-facing tool (`lsp`) stays constant — the operation
list, schemas, and output format never change across contributions.

## JSON Workflow Runtime

Portable JSON workflow definitions that can be generated by an LLM and executed by the harness.

### WorkflowDocumentSchema

```typescript
import { WorkflowDocumentSchema, validateWorkflow } from '@noetic-tools/core';

const doc = validateWorkflow({
  version: 1,
  root: { kind: 'callModel', id: 'step-1', instructions: 'Hello' },
});
```

Node kinds: `callModel`, `invokeTool`, `runCode`, `compute`, `decide`, `conditional`, `routeSwitch`, `inParallel`, `spawn`, `withContext`, `loop`, `sequence`, `schedule`, `subflow`, the connection nodes `call`, `wait`, `verify` (see [Connections, Profiles, and Verification](#connections-profiles-and-verification)), plus `acp-agent`.

A `conditional` node's `routes` are tried in order; each route has a `target` and exactly one test (the schema rejects both or neither): `match` — a case-insensitive substring of the input's text (an object input, such as a `decide` node's answers, is matched on its string values only) — or `expr` — a JSONata test run against the input parsed as JSON (raw string if it does not parse). An `expr` route is taken on `true`, skipped on `false` or no value (a path that matches nothing); any other result throws `EXPRESSION_FAILED`, and an `expr` that does not parse fails validation with `WORKFLOW_VALIDATION_FAILED`. Both kinds mix in one node; `default` runs when no route passes.

```json
{ "kind": "conditional", "id": "pick",
  "routes": [
    { "expr": "n = 0", "target": { "kind": "compute", "id": "done", "expr": "{ \"total\": total }" } },
    { "match": "urgent", "target": { "kind": "callModel", "id": "rush", "instructions": "Handle this now." } }
  ],
  "default": { "kind": "subflow", "id": "again", "ref": "countdown" } }
```

A `subflow` node runs another workflow document as one step — inline (`document`) or by name (`ref`, resolved lazily from `HydrationContext.workflows` / `parseAndRunWorkflow`'s `workflows` option). Exactly one of `document`/`ref` is required. Unknown refs raise `UNKNOWN_WORKFLOW_REFERENCE` at execution. Named workflows may recurse (directly or transitively); a `conditional` (or other router) supplies the base case. Each level hydrates lazily with ids suffixed by the calling subflow node's id. `maxRecursionDepth` (default `100`, `Infinity` allowed; on `HydrationContext`, `parseAndRunWorkflow`, and `workflow()`) bounds named-ref resolutions per path — exceeding it throws `WORKFLOW_RECURSION_LIMIT` at execution; an invalid value throws `INVALID_MAX_RECURSION_DEPTH`. There is also a `workflow({ id, document | ref, tools?, layers?, workflows?, maxRecursionDepth?, isolation?: 'inherit' | 'spawn' })` builder (its own `ref` counts as the first resolution) that runs a document as a composable `StepRunCode` (main entry only, not `/portable`). Expressions (`compute.expr`, route `expr`, until `{ kind: 'expr' }`) run under `expressionLimits` — `{ steps: 1e6, depth: 500, length: 1e6, timeout: 1e3 }` by default, each a positive integer or `Infinity`, set on `parseAndRunWorkflow`, `dynamicWorkflow`, `workflow()`, or `HydrationContext`; tripping one throws `EXPRESSION_LIMIT_EXCEEDED`, a bad value `INVALID_EXPRESSION_LIMITS`. Keep `steps` finite on Workers: it is the only bound that holds when the clock is frozen.

### hydrateWorkflow / hydrateNode

```typescript
import { hydrateWorkflow, hydrateNode } from '@noetic-tools/core';
import type { HydrationContext } from '@noetic-tools/core';

const ctx: HydrationContext = {
  tools: new Map([['search', searchTool]]),
  executeStep: harness.run.bind(harness),
  // Optional: resolve acp-agent nodes and generative-UI output codecs.
  // acpAgents: createAcpAgentRegistry(claudeCode(), codex()),
  // uiLibraries: new Map([['dashboard-lib', openUi(dashboardLibrary)]]),
};

const step = hydrateWorkflow(doc, ctx);
```

A `callModel` node opts into a generative-UI codec with `output: { codec: 'openui', library: '<ref>' }`; the hydrator resolves `<ref>` from `ctx.uiLibraries` to a live `OutputCodec` and throws `UNKNOWN_UI_LIBRARY_REFERENCE` if it is unregistered. See [Generative UI](#generative-ui-openui).

**`inParallel` path dependencies.** A node in the `paths` of an `all` or `settle` `inParallel` may carry `"dependsOn": ["<path id>", ...]`. Its input is then the JSON text `{ "input", "outputs" }`. `"merge": "results"` gives a JSON array in path order: outputs in `all`, `{ stepId, status, value?, error?: { kind, message }, failedDependency? }` in `settle`. Bad or misplaced `dependsOn` fails with `WORKFLOW_VALIDATION_FAILED`. `"onFailure": "hold"` (`settle` only) keeps the graph open as above; an `output` given by a decision becomes text.

```json
{ "kind": "inParallel", "id": "tasks", "mode": "settle", "merge": "results", "paths": [
  { "kind": "callModel", "id": "build", "instructions": "Build it." },
  { "kind": "callModel", "id": "deploy", "dependsOn": ["build"], "instructions": "Deploy outputs.build." }
] }
```

**Named context layers.** Both `withContext` (`layers`, required) and `spawn` (`layers`, optional) node kinds resolve layer names from `ctx.layers` (a `ReadonlyMap<string, ContextLayer>`); an unregistered name throws `UNKNOWN_LAYER_REFERENCE`. A `spawn` node with no `layers` inherits the parent's layers — the default spawn behaviour; naming them replaces the inherited set for the child. Without `ctx.layers` supplied, named layers resolve to `[]` and the harness defaults apply.

### dynamicWorkflow

LLM generates a workflow as JSON, then the harness hydrates and executes it.

```typescript
import { dynamicWorkflow } from '@noetic-tools/core';

const agent = dynamicWorkflow({
  model: 'openai/gpt-4o',
  tools: [searchTool, calcTool],
  maxDepth: 5,
  maxRevisions: 3,
});
```

`connections` (a `ConnectionAllowlist`) is required for the planner to use connections at all; it is shown only the allowed connections and operations. `parseAndRunWorkflow` takes the same option. A manifest asking for more fails with `CONNECTION_NOT_ALLOWED`. The same allowlist narrows `callModel` / `acp-agent` `{ "connection", "ops"? }` tool entries: the name must be granted and each `ops` glob must lie inside a granted one. Inline `{ "mcp" }` entries need `mcp: McpAllowlist`; the planner is shown only its granted URLs. A `runCode` node may name a harness subprocess adapter only when `runCode: RunCodeGrant` (`{ subprocess?: string[] }`) lists it — none by default, else `CONNECTION_NOT_ALLOWED`; `HydrationContext.resolveSubprocess` needs no grant, and `workflow()` / `hydrateWorkflow` documents are not held to one.

### parseAndRunWorkflow

Run a pre-built JSON workflow directly.

```typescript
import { parseAndRunWorkflow } from '@noetic-tools/core';

const result = await parseAndRunWorkflow({
  json: workflowJson,
  harness,
  ctx,
  tools: [searchTool],
});
```

On its own `harness.createContext()` a run never parks: a durable `wait` holds the process. To wait for days, run the document as `agentGraph: workflow({ id, document })` with `park` on, or call this inside a turn's step with that step's `ctx`.

Emits a root `workflow.run` trace span carrying the static DAG (`NoeticAttr.WORKFLOW_DOCUMENT`, `.WORKFLOW_NODES`, `.WORKFLOW_EDGES`). Per-call `llm.call` and `tool.call` spans (`invokeTool` steps open a `tool.call` too), and the `spawn` / `inParallel.path` spans of child contexts, nest under it. Each `callModel` step's first `llm.call` span carries its `noetic.context.*` anchoring attributes. All are flushed to the harness `traceExporter` (default `NoopExporter`).

### UntilPredicateSchema

Named predicates for loop termination in JSON: `maxSteps`, `maxCost`, `maxDuration`, `noToolCalls`, `never`, `outputContains`, `outputEquals`, `converged`. Combinators: `any`, `all`. A plain `decide` node with exactly one boolean question is also a predicate (alone or inside `any`/`all`): yes stops, no/refusal continues; walk/graph/id suffixing treat it as a child of its loop.

`{ "kind": "expr", "expr": "n = 0" }` tests the loop's last output with a JSONata expression (a string output is parsed as JSON when it parses): `true` stops (reason `expr gave true: n = 0`); `false` or no value (path matches nothing) continues; any other value, or a run-time failure, fails the loop with `EXPRESSION_FAILED` (or `EXPRESSION_LIMIT_EXCEEDED`) instead of stopping it. A syntax error anywhere in the predicate tree, `any`/`all` included, fails parsing with `WORKFLOW_VALIDATION_FAILED`.

`loop.maxIterations` is a positive integer or exactly `"infinity"` (hydrates to `Number.POSITIVE_INFINITY`; default 1000).

## Generative UI (OpenUI)

`@noetic-tools/openui` makes an agent respond with a UI built from components you register, following the [OpenUI](https://www.openui.com) standard. It depends only on `@noetic-tools/context` + `@noetic-tools/types`; core sees two dialect-agnostic contracts (`OutputCodec`, `UiFragment`) and never imports the package. Three surfaces, adopted independently.

### Output codec on callModel

```typescript
import { createLibrary, defineComponent, openUi } from '@noetic-tools/openui';
import { z } from 'zod';

const library = createLibrary([
  defineComponent({ name: 'Card', description: 'Titled container', props: z.object({ title: z.string(), children: z.array(z.unknown()).optional() }) }),
  defineComponent({ name: 'Text', props: z.object({ value: z.string() }) }),
  defineComponent({ name: 'Stack', props: z.object({ children: z.array(z.unknown()) }) }),
]);

const dashboard = callModel({ id: 'dashboard', model: 'claude-sonnet-5', output: openUi(library) });
// output resolves to a UiDocument; the model emits OpenUI Lang, streamed as openui.* events.
```

`openUi(library): OutputCodec<UiDocument>` generates the system prompt from the component signatures, folds it into the step's instructions, keeps itself off the JSON-schema output format, and drives an incremental parser that emits `openui.node` / `openui.state` / `openui.query` framework events. `Query`/`Mutation` data bindings resolve against the step's own `tools` array.

### openUiSurface() — server-authoritative UI state

Install as a context layer so the SERVER owns the mounted document, reactive `$vars`, and interaction record — the client renderer is a projection of this state.

```typescript
import { openUiSurface, ui } from '@noetic-tools/openui';

const surface = openUiSurface({ library });   // ContextLayer<OpenUiSurfaceState>, slot 120, scope 'thread'

const harness = new AgentHarness({ name: 'ui', agentGraph: dashboard, params: {}, contextLayers: [surface] });
```

| Hook | Behavior |
|------|----------|
| `init` / `store` | load from + write through to `ScopedStorage` (thread scope → survives resume + reconnect) |
| `onItemAppend` | reduce client `ui-event` items into `vars`/`interactions`; drop keystroke noise; request immediate re-render |
| `recall` | render a budget-trimmed `<ui_surface>` block so the model sees the current UI |
| `projectHistory` | collapse superseded renders in history to a one-line placeholder |
| `afterModelCall` | validate each render against the library; guide/repair before the client sees it |

**Waiting for a submit** — predicates read the live surface, so the interaction loop is plain composition:

```typescript
const checkout = loop({
  id: 'checkout',
  steps: [callModel({ id: 'render', model, tools: [quoteShipping], output: openUi(library) })],
  until: ui.submitted(surface, 'checkout-form'),   // also: ui.interacted(surface, kind?), ui.toAssistant(surface)
});
```

### Tool-authored UI

A tool declares `ui` render functions so its calls/results carry their own fragments (like Claude Code tools rendering their own output). `fragment(library)` compiles typed constructors from the library's Zod schemas — a typo'd component or bad prop fails at typecheck.

```typescript
import { fragment } from '@noetic-tools/openui';
const f = fragment(library);

const quoteShipping = tool({
  name: 'quote_shipping', input: QuoteIn, output: QuoteOut, event: QuoteProgress,
  ui: {
    call: (args) => f.Card('Quoting…', [f.Text(args.carrier ?? '…')]),
    progress: (events) => f.Progress(events.at(-1)?.pct ?? 0),
    result: (out) => f.Table(out.quotes),
  },
  async *execute(args, ctx) { yield { pct: 40 }; return quotes; },
});
```

`ToolUiDeclaration` methods (`call`/`progress`/`result`/`error`) each return a `UiFragment | null`. The runtime emits them as `openui.fragment` framework events from BOTH model-requested tool calls and direct `invokeTool` steps — and works even without the codec installed (deterministic tool cards, zero prompt cost).

### Transport (`@noetic-tools/openui/server`)

`serveOpenUi(harness, { surface }): (request) => Promise<Response>` — a runtime-neutral (no `node:*`) fetch handler speaking the OpenUI wire protocol. `POST { prompt }` runs a turn and streams the surface as SSE; `POST { event }` ingests a client interaction; `GET` returns the current snapshot for reconnect rehydration. Pair with the client descriptor `noeticStreamAdapter()`.

### JSON workflow

A `callModel` node references a codec: `"output": { "codec": "openui", "library": "<ref>" }`, resolved from `HydrationContext.uiLibraries` (see [hydrateWorkflow](#hydrateworkflow--hydratenode)).

## Connections, Profiles, and Verification

Specs 35–37. Docs: `framework/connections.mdx`, `framework/connection-profiles.mdx`, `framework/verification.mdx`. Core receives providers, profiles, and a verifier from the caller and never imports `@noetic-tools/mcp`, the MCP SDK, a profile package, or `@noetic-tools/verify`.

### Harness options

```typescript
import { AgentHarness, cron } from '@noetic-tools/core';
import { mcp } from '@noetic-tools/mcp';
import { browser } from '@noetic-tools/profile-browser';
import { verifier } from '@noetic-tools/verify';
import { createFileArtifactStore } from '@noetic-tools/platform-node';

const harness = new AgentHarness({
  name: 'qa',
  params: {},
  connections: {
    browser: mcp({ command: 'npx', args: ['@playwright/mcp@latest'] }),   // bare provider = { provider }
    slack: { provider: mcp({ type: 'http', url: SLACK_MCP }), policy: { approve: ['chat.post'], deny: ['com.slack.admin.*'] } },
    browsers: { provider: mcp({ command: 'npx', args: ['playwright-noetic-mcp'], profiles: [browser] }), pool: { max: 8, warm: 1, waitMs: 3e4 } },
    morning: cron('0 8 * * *', { timezone: 'America/New_York' }),
  },
  triggerTurnOn: [{ id: 'daily', connection: 'morning', event: 'tick', input: () => 'Write the daily summary' }],
  verification: verifier(),
  environment: {
    secrets: { resolve: async (name) => process.env[name.toUpperCase().replace('.', '_')] ?? '' },
    artifacts: createFileArtifactStore({ dir: '.noetic/artifacts' }),
  },
});
```

| Entry field | Meaning |
|---|---|
| `provider` | `mcp(…)`, a source, or any `ConnectionProvider` |
| `pool` | `{ max, warm?, waitMs? }` — fresh connections on demand (provider must implement `provision`) |
| `policy` | `allow` / `deny` / `approve` globs over operation names |
| `expose` | `'eager'` (default: profile-eager ops + `<name>_ops` / `<name>_call`), `'all'`, `'call'` (only `<name>_ops` / `<name>_call`, no view layer; two or more merge into one `ops` + one `call` taking `target`), `'none'` |
| `look` | read name → `'turn'` \| `'effect'` \| `'ask'` |

`connections` is a record keyed by name, or a list of named entries: `connections: [mcp({ name: 'linear', type: 'http', url, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] })]`. A record key that disagrees with `mcp({ name })`, or an unnamed list entry, is `CONNECTION_INVALID`.

`mcp(config)` takes ACP's `McpServer` shape, so an ACP server config passes as it stands: `{ name, type: 'http' | 'sse', url, headers?: [{ name, value }], auth?, fetch? }`, `{ name, command, args?, env?: [{ name, value }], cwd?, spawn? }` (`type: 'stdio'` optional; `spawn(command) => Promise<ByteStream>` starts the stdio server elsewhere — where an ACP agent runs, a container), or `{ transport }`; beside them the options `webhooks: { receiver }`, `profiles`, `extensions`, `timeoutMs` (1e4), `requestTimeoutMs`, `pollIntervalMs`, `enableUiExtension`, `answer`, `protocolVersions`, `logLevel`, `clientInfo`. A header or environment variable given twice is `CONNECTION_INVALID`. `auth` is `{ kind: 'bearer', token }` or `{ kind: 'oauth', provider, issuer? }` (an `OAuthClientProvider`, re-exported from `@noetic-tools/mcp`; with no person: `ClientCredentialsProvider`, `PrivateKeyJwtProvider`, `StaticPrivateKeyJwtProvider`, `CrossAppAccessProvider`, `WorkloadIdentityProvider({ clientId, expectedIssuer, assertion, scope? })`, all exported there; `dpop()` returning a `DpopSession` binds tokens to a key; it must store the `issuer` field of what it saves; finish a redirect with `finishSignIn(server, callbackParams)`); `auth` with an `Authorization` header is `CONNECTION_INVALID`. The credential — `auth` or an `Authorization` header — stays on the server's origin and is scrubbed like a secret. Each manifest operation may carry `annotations` (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) copied from the MCP tool — hints for choosing a default `policy`, never trusted in place of a `policy` or `guarded`; `destructiveHint: true` also counts as a lasting effect for `step.call` and code calls. `@noetic-tools/mcp` also exports `createTasks`, `toTaskStatus`, `TaskContext`, and `TaskSession` for standalone SEP-2663 task polling (`tasks/get` + `tasks/result`). `@noetic-tools/core/connections` (and `@noetic-tools/core`) exports `PendingConnectionEntry`, `ResumeDecision`, `stepIdempotencyKey`, `toolIdempotencyKey`, `sameInstance`, `resumeDecision`, and `gatedAwaitTask`.

**MCP protocol.** `mcp()` speaks 2026-07-28 back to 2024-11-05 and finds out which the server has (`McpConnection.server`: `protocolVersion`, `name`, `version`, `instructions`, `capabilities`, `answers`). `answer: { form?, url?, sampling?, samplingWithTools?, roots? }` are hooks for a server's questions; a server is told only of the kinds given (`samplingWithTools` gets the server's `tools` and returns the model's pick unrun; `McpConnection.announceRootsChanged()` says the folders changed). A hook gets `{ params, route, from?, open, signal }`: `route` is `'new-request'` (2026-07-28: the tool is called again with the answer), `'open-request'` (older: the answer goes to the open call) or `'task-update'`; `from` is absent when an older server did not name the call. `McpConnection.call(op, args, opts)` also takes `beforeSend(send)` (awaited before every send; a throw stops it), `returnInputRequired: true` (→ `{ status: 'input_required', round, inputRequests, requestState }`), `resume: { round, inputResponses, requestState }` and `onProgress`. A `tools/call` is sent once; `error.details.delivery` is `'not_sent' | 'refused' | 'answered' | 'unknown'`. Host-side methods: `listResources`, `listResourceTemplates`, `readResource`, `subscribeResource`, `listPrompts`, `getPrompt`, `complete`, `onNotification`, `pauseTimeouts`.

**In-process server.** `inMemoryServer(() => new McpServer(...))` from `@noetic-tools/mcp/server` → `{ transport, servers, close() }`; use it as `mcp({ name, transport: server.transport })`. The entry re-exports `McpServer`, `ResourceTemplate`, `TasksExtension`, `InMemoryTaskStore`, `inputRequired`, `acceptedContent`, `completable`.

**MCP Apps.** A tool's `_meta.ui` is `manifest.operations[op].ui` = `{ resourceUri?, visibility?: ('model' | 'app')[] }`. An operation whose `visibility` lacks `'model'` is in no model tool, and a model's call to it is `steering_denied`; a document that calls it is `CONNECTION_UNSATISFIED`, before its first call on that connection (in a `ref` subflow, `steering_denied` at the call); a `step.call` in host code may make one. For a host that renders apps: `mcp({ …, enableUiExtension: true })` advertises `io.modelcontextprotocol/ui`; on the `McpConnection`, `uiResources` (`ReadonlyMap<uri, McpResource>`), `readUiResource(uri, { signal })` (pages a tool names or the server listed only) and `includeRaw: true` on `call()` / `tasks.result()` (→ `raw: McpToolResult` beside `output`). Pages and `raw` are not scrubbed. `CallOptions.toolCallId` is the tool call's id (derived when a step runs a model tool itself). `@noetic-tools/mcp` exports `UI_EXTENSION`, `UI_RESOURCE_MIME_TYPE`, `McpUiMeta`.

**Attaching at three levels** — the same entry gives the same tool names, gates, results, events and spans wherever it is attached:

```typescript
const linear = mcp({ name: 'linear', type: 'http', url: LINEAR_MCP, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] });
new AgentHarness({ name, params, agentGraph, connections: [linear] });  // harness life
await harness.execute(input, { connections: [linear] });        // this turn: connected at its start, released at its end
callModel({ id: 'triage', model, tools: [linear, search] });    // this step: offered only by steps listing it
callModel({ id: 'read', model, tools: [connectionTools('linear', { ops: ['get_*'] }), search] });  // part of one, by name
```

JSON equivalents: a node's `tools` take `{ "mcp": { "name": "linear", "type": "http", "url": "…", "headers": [{ "name": "Authorization", "value": { "$secret": "linear.token" } }] } }` or `{ "connection": "linear", "ops": ["get_*"] }`; a document's `connections` take the same `"linear": { "mcp": { … } }` entry (key = name; no `from` / `fresh` / `setup`), attached for the run.

- A name already attached (harness → turn → step) must carry the same provider and options, else `CONNECTION_NAME_TAKEN`.
- Step entries are found by walking the graph's eager `tools`; a function-form `tools` may only return entries the harness or turn attached (`CONNECTION_INVALID` otherwise). Turn and step entries cannot set `pool` (`CONNECTION_INVALID`).
- A pick by name must name a connection the turn can see once its entries attach, else `CONNECTION_UNKNOWN` (also for JSON `{ "connection" }`).
- `toolChoice: { tool }` naming a connection tool is checked when the turn's tool set is built (`UNKNOWN_TOOL_CHOICE`). Spawned children see the root turn's connections.
- Handles (`step.call` / `step.wait` / `step.verify` / `connection()`) reach harness and turn connections; triggers reach harness connections only.

Harness methods: `start()` (connects providers, starts triggers; implicit on first `execute`/`run`), `getConnectionStatus(name?)`, `artifacts.listRun(executionId)`, `restore(executionId, { rerun?: ['app'] })`, `close()` (also closes ACP sessions).

### Handles and steps

```typescript
import { connection, connectionTools, secret, step, refId } from '@noetic-tools/core';
import { browser } from '@noetic-tools/profile-browser';
import { chat, ChatMessageSchema } from '@noetic-tools/profile-chat';

const app = connection('app', browser, { from: 'browsers', fresh: 'path', setup: { url: 'http://localhost:5173' } });
const team = connection('team', chat);                 // default range ^<installed version>; chat.range('^1.1') overrides

const fill = step.call({ id: 'password', connection: app, op: 'ui.fill',
  args: { element: 'textbox "Password"', text: secret('app.password') } });   // op/args/output typed by the profile

const approval = step.wait({
  id: 'approval', connection: team, event: 'chat.message.created',
  filter: (e) => /approve/i.test(ChatMessageSchema.parse(e.payload).text),
  around: step.call({ id: 'ask', connection: team, op: 'chat.reply', args: { thread, text: 'Approve?' } }),
  timeoutMs: 18e5,
});                                                     // output { event, around }

callModel({ id: 'turn', model, instructions, tools: [connectionTools(app, { ops: ['ui.*'] })] });
```

- `connectionTools(nameOrHandleOrEntry, { ops? })` returns a `ConnectionPick`, not tools: it narrows the turn's tool set to that connection's tools under their harness names (`<name>_<op>`, `<name>_ops` / `<name>_call`, merged `ui_tap` with `target`). Each tool is cut to the pick: a merged tool's `target` enum and routing reach only picked connections, and `<name>_ops` / `<name>_call` only the operations and `'ask'` reads matching `ops`. A pick from an entry attaches it to the step; a `fresh` handle, an unnamed entry or a malformed name is `CONNECTION_INVALID`.

- `connection(name, profile?, { from?, fresh?: 'run' | 'path', setup?, extensions? })`. `setup` without `fresh` throws `CONNECTION_INVALID`.
- `step.call({ id, connection, op, args? })` — `connection` is a handle or a harness connection name; `op` is a profile operation (`'ui.tap'`) or a plain server's tool name (`'create_issue'`); a malformed name is `CONNECTION_INVALID`. The JSON by-name shorthand (`{ "ui.tap": … }`) needs a dot; write other names as a `call` node. `args` is a value or `(input, ctx) => value`. Long upstream operations (SEP-2663 tasks) are awaited.
- `step.wait({ id, connection, event, filter?, around?, timeoutMs? })` — `timeoutMs` must be positive; without one the step waits until the event comes (parked with no wake time on a `replay: 'durable'` event, holding the process on any other). `around` is a step or an array of steps (runs in sequence — there is no `step.sequence`).
- Values: locators (`'button "Pay"'`, resolved to exactly one element or refused `ambiguous`), refs (`Ref` with `connection`/`kind`/`id`, sealed; `refId(ref)`), blobs (`{ $blob: { uri, mimeType, bytes, sha256 } }` in the artifact store), secrets (`secret(name)`, only in `sensitive` fields; resolved by `environment.secrets`; redacted everywhere as `"<redacted>"`).
- Gates, in order: operation declared → args match schema → refs issued to this thread → `policy` / `guarded` approval → `beforeToolCall` + approver → secrets filled, sent. A refusal fails a step with `steering_denied`.

### Triggers and sources

```typescript
const deploys = defineSource({
  events: { 'deploy.failed': DeployFailedSchema },
  async start({ emit, cursor, signal }) { /* consume from cursor, await emit({ type, id, payload, cursor }) */ },
});
await deploys.emit({ type: 'deploy.failed', id: run.id, payload });   // push from host code

triggerTurnOn: [{ id: 'mentions', connection: 'slack', event: 'chat.message.created',
  arguments: { mentionsAgent: true }, filter: (e) => …, input: (e) => …, thread?: (e) => … }]
```

Each event starts or joins a turn (message id `<connection>:<trigger>:<event id>`), delivered once via a durable inbox; the event is attached as a `noetic:connection_event` item. `cron(schedule, { timezone })` is a source with one `tick` event (`{ scheduledFor }`).

### Profiles (`@noetic-tools/types`)

```typescript
import { defineProfile, defineExtension, ref, target, sensitive, blob, receipt } from '@noetic-tools/types';

const chat = defineProfile({
  name: 'chat', version: '1.0.0',
  extends: { /* ui: ui.range('^1') inherits; ui: '^1' only declares */ },
  operations: { 'chat.reply': { description, input, output: z.object({ message: ref('chat.message'), receipt: receipt() }), eager: true, effects: true, once: true } },
  reads: { 'chat.thread.recent': { schema, sense: 'state', look: 'effect' } },
  events: { 'chat.message.created': { payload, arguments, sense: 'state', replay: 'durable', thread: 'thread' } },
  setup: { schema, hostOnly: [] }, determinism: { reset: 'none', replayPrefix: 'unsafe', time: 'wall', observation: 'exact', actions: 'irreversible' },
});
```

Flags: `eager`, `effects` (returns a receipt `{ actionId, cursor }`), `once` (idempotency keys honored), `guarded` (needs approval), `sense`, `required: false`. Senses: `ui`, `net`, `log`, `route`, `state`, `signal`, `storage`, `time`, `visual`, `x-…`. Catalog v1: `ui@1`, `screen@1`, `browser@1`, `app@1`, `device@1` (the last three extend `ui@^1`), `chat@1`. Extensions: `defineExtension({ id: 'com.vendor.name', version, requires, operations, extend })` — additions live under `ext["<id>"]`. Server error codes (`connection_failed.error.code`): `undeclared`, `unsupported`, `unresolved`, `ambiguous`, `unavailable`, `guarded`, `malformed`, `stale_reference`, `not_found`, `permission_denied`, `rate_limited`, `busy`, `conflict`, `outcome_unknown`, `cancelled`. `checkConformance({ server, profile, extensions?, driver })` from `@noetic-tools/mcp/conformance`.

### step.verify (`@noetic-tools/verify` matchers)

```typescript
import { net, ui, state, event, sense, verifier } from '@noetic-tools/verify';

const checkout = step.verify({
  id: 'checkout', subject: app,                       // or [ios, android] → { outcome, subjects }, ids <id>.<name>
  intent: 'Paying places an order',
  expect: [net('POST /api/orders 201').once(), ui('heading "Order confirmed"'), state('cart.total').equals(0)],
  never: [net('5xx')],
  witnesses: ['orders'],                              // look-only connections; x- senses: sense('x-orders-db', 'orders.count').count(1)
  act: [step.call({ id: 'pay', connection: app, op: 'ui.tap', args: { element: 'button "Pay"' } })],
  close: { until: 'quiet', quietMs: 500, timeoutMs: 15e3 },   // until: 'quiet' | 'event' (+ event) | 'done' | 'exit'
});
// output: { outcome: 'pass'|'fail'|'partial'|'unknown', verdicts, violations, gaps, repairs, run: BlobRef }
```

With a list subject, write `act: (subject) => step.call({ id: 'open-' + subject, connection: subject, … })` so each verify acts on its own subject (a fixed `act` naming one of them is `VERIFY_INVALID`). A witness is refused any effects call during `act`, however its connection is named. Exactly one of `expect` / `claims` (OVP), at most one of `never` / `constraints`. Runs Declare → Check before → Listen → Act → Close → Judge (OVP `adjudicate()` per claim, on its own senses only) → Record (blob + `noetic:verification_run` item). A claim already true before `act` is `unknown`. Never throws for `no`/`unknown`; `act` throwing → `verify_act_failed` (run still recorded).

### JSON

```json
{ "version": 1,
  "connections": { "app": { "profile": "browser@^1.2", "from": "browsers", "fresh": "path", "setup": { "url": "http://localhost:5173" } },
                   "deploys": { "events": ["deploy.failed"] } },
  "root": { "kind": "sequence", "id": "main", "steps": [
    { "kind": "call", "id": "pw", "connection": "app", "op": "ui.fill", "args": { "element": "textbox \"Password\"", "text": { "$secret": "app.password" } } },
    { "kind": "verify", "id": "checkout", "subject": "app",
      "expect": [{ "net": "POST /api/orders 201", "count": 1 }], "never": [{ "net": "5xx" }],
      "act": [{ "ui.tap": { "element": "button \"Pay\"" } }] } ] } }
```

Values: `{ "$expr" }` (with `$steps.<id>`, `$refId(x)`, `$item`), `{ "$literal" }`, `{ "$secret" }`, refs/blobs as returned; `$`-prefixed keys are reserved. An op written by name (`{ "ui.tap": {…} }`) in any step array is a `call` on the enclosing connection. A server with no profile is declared `"tracker": {}`, and a `call` node names its operation as the server does (`"op": "create_issue"`). `wait` filter expressions read `{ event, input }`. Fan-out: `inParallel` with `over: ["ios","android"]` and `"connection": { "$expr": "$item" }`.

### Errors

Config (`NoeticConfigError`): `CONNECTION_UNKNOWN`, `CONNECTION_UNSATISFIED` (`missing`: profile/extension/operation/event/sense), `CONNECTION_NOT_ALLOWED`, `CONNECTION_INVALID`, `CONNECTION_TOOL_COLLISION`, `VERIFY_NOT_CONFIGURED`, `VERIFY_INVALID`. Run time (`NoeticError` kinds): `connection_unavailable`, `connection_failed`, `connection_ref_invalid`, `connection_secret_refused`, `connection_input_required`, `connection_resume_refused`, `verify_act_failed`. Framework events: `connection_changed`, `connection_event`, `connection_task`, `stream_changed`, `trigger_unobservable`.

### Testing

`createInMemoryConnection({ surface, senses, operations: { 'ui.tap': { effects: true, run: (args, call) => { call.connection.emit('browser.request', {...}); return {...}; } } }, events, resources, provision? })` implements the whole provider contract; the returned provider exposes `.connection` (`calls`, `emit`, `gap`, `terminate`, `replace`, `bumpEpoch`), `.provisioned`, `.connects`. Throw `inMemoryRefusal(code, message)` to refuse. See `examples/verify-e2e.ts`.
