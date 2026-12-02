# Spawn: Child Execution with Context Boundary

> **Depends On:** `01-step-type` (Step<I,O>), `07-context-and-event-log` (Context, Item, ItemLog), `11-context-layer-system` (ContextLayer.onSpawn/onReturn/onParentUpdate)
> **Exports:** `spawn()`, `SpawnOpts`

---

## Overview

`spawn` is the most important variant. It's what makes Ralph Wiggum loops, recursive LLMs, and Slate thread weaving possible. Without it, you can't express "run this work with a different context window."

```typescript
interface SpawnOpts<TContext, I, O> extends StepReplay<TContext, I> {
  id: string;
  child: Step<TContext, I, O>;
  context?: ContextConfig | ContextLayer[];
  timeout?: number;
  /** Whether the child takes steers sent to the session while it runs. Default `'hold'`. */
  steers?: 'forward' | 'hold';
  /**
   * Per-step subprocess adapter override. Takes precedence over the harness
   * default when the interpreter dispatches this spawn. See "SubprocessAdapter
   * Routing" below.
   */
  subprocess?: SubprocessAdapter;
}
```

---

## Design

A stored JSON workflow can name a registered peer context on its spawn. In that case the child runs as a leased session turn with its own history, configured layers, and explicitly passed Items. The caller receives the pinned invocation's reply. Its trail reports the invocation and execution IDs with each observed phase. See [Named context invocations](23a-step-level-resume.md#named-context-invocations).

The child starts with an **empty ItemLog** by default. All context flow across the spawn boundary is controlled by context layers:

- **`onSpawn` hooks** provide items to the child's initial ItemLog and set up child-side layer state.
- **`onReturn` hooks** transform the child's result before it reaches the parent. Each layer's `onReturn` receives the previous result, forming a transformation pipeline.
  A hook that throws or times out does not fail the spawn: its step in the pipeline is skipped, the result passes on unchanged, and the failure is reported as a `spawn_summary_failed` diagnostic (see `09-error-model`).

The optional `context` field on `StepSpawn` provides **spawn-local context layers** that replace parent layer propagation. When `context` is set, only the specified layers are active in the child — parent layers do not propagate. This gives full isolation control.

When `context` is not set, parent context layers propagate to the child normally, and each layer's `onSpawn` hook determines what state crosses the boundary:

- A layer can return `{ childState }` to provide initial state in the child.
- A layer can return `null` to disable itself in the child: none of its hooks run for the child's execution. An `onSpawn` that throws or times out disables the layer the same way.
- A layer can inject items into the child's initial ItemLog via `{ childState, items }`. `{ childState: null, items }` injects the items without giving the child any state.

---

## Spawn Lifecycle with Context Layers

```
Parent calls spawn(opts)
│
├─ Determine active layers:
│   ├─ If opts.context is set → use spawn-local layers (parent layers do not propagate)
│   └─ If opts.context is not set → propagate parent layers
│
├─ Child starts with empty ItemLog
│
├─ For each active context layer (sequential, SLOT ORDER; ties by array index):
│   └─ onSpawn() → returns child state + optional items for ItemLog (or null to disable)
│
├─ Child execution runs with its ItemLog + context layer states
│
├─ Child completes with result
│
└─ For each active context layer (sequential, SLOT ORDER; ties by array index):
    └─ onReturn(result) → transforms result, output feeds into next layer's onReturn
```

Both hooks run in slot order, like every other multi-layer pipeline (`recall`, `onItemAppend`, `projectHistory`): the `onReturn` result pipeline composes from the lowest slot to the highest, and `onSpawn` items enter the child's ItemLog in the same order. Only `init`, `onComplete`, and `dispose` use array order.

The result transformation pipeline means layers compose naturally. A logging layer can observe the result without modifying it; a summarization layer can compress it; an extraction layer can parse structured data from it. Each layer receives the output of the previous layer's `onReturn`.

---

## Context Layer Interaction

Context layers are the single system for all context flow across spawn boundaries. There is no separate ItemLog strategy — layers handle everything:

- **Providing context to the child**: A layer's `onSpawn` hook can inject items into the child's initially-empty ItemLog. A layer that injects the parent's full conversation history achieves the equivalent of the old `inherit` pattern. A layer that injects a filtered subset achieves `subset`.
- **Transforming results for the parent**: A layer's `onReturn` hook receives the child's result (or the previous layer's transformed result) and returns the value the parent sees.
- **Isolation via spawn-local layers**: Setting `context` on the spawn step replaces all parent layers with the specified set, giving complete control over what crosses the boundary in both directions.

This unified approach means there is one system to learn, one set of hooks to implement, and full composability between layers.

---

## Parent Updates to Live Children

A child does not run sealed off from its parent. The parent's layers can keep changing while the child runs — a coordinator revises its plan, or an `inParallel` sibling's result is merged into the parent — and a child can react through the opt-in `onParentUpdate` layer hook (see `11-context-layer-system`).

- **Which children.** Every child opened through a layer child boundary: each `spawn` child and each `inParallel` path. A child is live from the moment it starts running (after `onSpawn`) until it returns. `harness.detachedSpawn` opens no layer boundary of its own — it runs no `onSpawn` or `onReturn`, so its context receives no parent updates; a `spawn` inside it is a child of the detached context and hears that context's writes. A step that a subprocess adapter runs in another process receives none either: the agent IPC protocol carries no layer state.
- **Which writes.** Every write of the parent's state for a layer through the layer state store (`set(parentExecutionId, layerId, state)`): `store()` and every other hook that returns state, provides functions, and the `onReturn` merge of a finished sibling. In-place mutation of a state object, with no write, is not an update. The child hears the update on the same layer id only, and only when its layer defines `onParentUpdate` and is not disabled for the child (an `onSpawn` that returned `null` opts the layer out of updates too).
- **What the hook gets.** `{ parentState, childState, childCtx }`: the state the parent just wrote, and the child's state for the layer when the hook starts. It returns `{ childState?, items? }` or nothing. `'childState' in result` writes the child's state (so `undefined` clears it); `items` are appended to the child's ItemLog. **The child is never forced to accept an update** — returning nothing ignores it.
- **Asynchronous.** The parent's write returns at once. Deliveries run in the background and never block or fail the write.
- **Ordering.** Each child takes its updates one at a time, in write order. Different children take theirs independently. A delivery is not ordered against the child's own hooks: it reads the child's state when it starts and writes it when it finishes, so a child hook running at the same time can overwrite its result, or have its own overwritten. Layers that need both to survive merge instead of replace.
- **Nesting.** A delivery that writes the child's state is itself a parent write for the child's own live children, so an update flows down the tree.
- **Timeout and errors.** Each call runs under `timeouts.onParentUpdate` (default 5 s) and records a `layer.hook` span under the child's span (see `10-observability`). A hook that throws or times out is logged as a diagnostic (`hook: 'onParentUpdate'`) and the update is dropped; the child keeps running.
- **When the child finishes.** Before `onReturn` runs, the child stops taking updates: queued deliveries are skipped and a running one finishes first, so the merge sees its result. A child that fails is forgotten when its state is cleaned up; the result of a delivery still running then is discarded. No reference to a finished child survives.

---

## Tool Inheritance and Usage Roll-up

A child's **unified tool set** is the union of the tools collected from its own step tree, its layer-provided tools, and the **parent's unified tools** (deduplicated by name, with the child's own tools winning on collision). Sub-agents that resolve their tools dynamically from `ctx.unifiedTools` therefore keep the harness toolset across the spawn boundary instead of seeing an empty set; a child that needs a restricted toolset filters explicitly.

A child's token and cost usage **rolls up into its parent** at the moment it is spent: a sub-agent's spend is the parent's spend. Every model call charges the calling context and then each ancestor on its `usageParent` chain (see `07-context-and-event-log`), so nested sub-agents propagate their usage to the root, and `ctx.tokens` / `ctx.cost` and `until.maxCost` account for the full sub-agent tree. Because the charge happens at spend time rather than when the child settles, a child that **fails** after spending still bills its parent — no spend is lost to an error, a cancellation, or an abandoned `race` path, and an ancestor's budget sees descendants' spend while they are still running. Detached spawns roll up the same way (their child context is created with `parent`); a detached step run out-of-process by a subprocess adapter has its own root context and does not.

## Steers

A steer sent to the session while a child runs (see `08-runtime` § Steers) stays queued by default: the child is isolated, and in a fan-out no child is the obvious target. With `steers: 'forward'`, the child's model calls take the session's steers as the parent's would, and a nested spawn forwards further only if it too sets `'forward'`. A held steer reaches the parent's next model call after the child returns.

## Tracing

The child context carries a `spawn` span, a child of the parent's `ctx.span`. Everything the child traces — model and tool spans, a nested loop's `loop.verdict` events — nests under it. The span ends when the child settles, failed or not (see `10-observability`, Child Context Spans).

---

## Detached Spawn

In addition to synchronous spawning, the agent harness supports **detached spawns** — background sub-agents that run concurrently while the parent continues working.

```typescript
interface DetachedHandle<O> {
  readonly id: string;
  readonly status: DetachedStatus;    // 'running' | 'completed' | 'failed'
  readonly result: O | undefined;
  readonly error: string | undefined;
  await(timeout?: number): Promise<O>;
}
```

### Usage

```typescript
const handle = harness.detachedSpawn(subAgentStep, input, ctx);
// Parent continues immediately — handle.status === 'running'

// Later, check status or await result:
const result = await handle.await();        // blocks until done
const result = await handle.await(5_000);   // throws on timeout
```

### Lifecycle

```
Parent calls harness.detachedSpawn(step, input, ctx)
│
├─ Creates child Context with parent: ctx
├─ Starts run(step, input, childCtx) without awaiting
├─ Wraps promise in DetachedHandle
├─ Returns handle immediately
│
├─ Child runs concurrently
│   ├─ On success: handle.status → 'completed', handle.result → output
│   └─ On failure: handle.status → 'failed', handle.error → message
│
└─ Parent can:
    ├─ Poll handle.status
    ├─ Await handle.await() or handle.await(timeout)
    └─ Use channels to receive notifications on completion
```

### Context in Tools

Tools receive a `ToolExecutionContext` as their second argument, which provides `{ ctx, harness, fs, shell, context, assembledView, lastStepMeta, turnContext? }`. `harness` is always present: every `Context` belongs to a harness, so a tool can reach spawn and channels without checking. Tools that spawn sub-agents **must use `toolCtx.ctx`** (the parent context) rather than creating a new root context via `harness.createContext()`. Creating a root context breaks depth tracking, `threadId`/`resourceId` inheritance, context layer propagation, and observability tracing.

`harness.run(step, input, ctx)` executes `step` on the context it is given — it does not open a boundary. To run a sub-agent in its own child context, wrap it in a spawn: `harness.run(spawn({ id, child }), input, toolCtx.ctx)` blocks until the child settles, and `harness.detachedSpawn(child, input, toolCtx.ctx)` runs it in the background. Both create the child context from `toolCtx.ctx`, so the tool simply forwards the context it received.

### Integration with Loop Inbox

Detached spawns pair naturally with the loop inbox channel (see `05-loop-and-until`). A common pattern:

1. LLM agent calls a `launch_agent` tool that creates a detached spawn
2. The tool registers a `.then()` callback that sends the result to the loop's inbox channel
3. The loop parks on the inbox after `until` says stop
4. When the sub-agent completes, the inbox message wakes the loop
5. The LLM sees the result as a developer message and incorporates it

---

## SubprocessAdapter Routing

Every `runCode(...)`, `spawn(...)`, and `harness.detachedSpawn(...)` dispatches through a `SubprocessAdapter`. In-process vs out-of-process is a property of the adapter, never of the step. The harness always holds one; `AgentHarness` defaults to `createInMemorySubprocessAdapter()` so zero-config callers keep their current synchronous, in-process behaviour.

### Adapter Resolution

When the interpreter dispatches a `runCode` or `spawn`, it resolves the active adapter as:

```
resolveStepAdapter(step, detachedOverride) =
  detachedOverride.subprocess ?? step.subprocess ?? harness.subprocess
```

Precedence:

1. **Per-call override** — the `overrides.subprocess` argument to `harness.detachedSpawn(step, input, ctx, overrides)`.
2. **Per-step override** — the `subprocess` field on `StepRunCode` / `StepSpawn`.
3. **Harness default** — `harness.subprocess`.

Other step kinds (`callModel`, `invokeTool`, `conditional`, `inParallel`, `withContext`, `loop`, `schedule`) always fall through to the harness default; they do not carry their own `subprocess` field.

### The Step Request

Every dispatch builds a `StepSubprocessRequest`:

```typescript
interface StepSubprocessRequest {
  kind: 'step';
  stepId: string;                    // registry key
  serializedInput: unknown;          // input passed to the step
  executionId: string;               // stable id (the child context id)
  parentExecutionId?: string;        // the dispatching context; absent for runCode
  overrides: {                       // applied to the child context
    threadId?: string;
    resourceId?: string;
    cwdInit?: string;
  };
  metadata?: Record<string, unknown>; // adapter-specific tags
}
```

and calls `adapter.spawn(request)`. The adapter returns the running `SubprocessHandle` and a `settled` promise that resolves with the final handle the moment the child finishes. For `runCode` the interpreter awaits `settled` and unwraps `handle.metadata.result` (or rehydrates `handle.metadata.error`); for `detachedSpawn` the spawn is wrapped in a `DetachedHandle` whose `.await()` waits on the same promise. Nothing polls, so a step's result reaches its caller on the next microtask, whatever the nesting depth. Once a handle settles the adapter forgets it. On a durable run, a `spawn` or `detachedSpawn` an adapter runs out of process is linked to the run's root (`execution:<rootId>:child:<childId>`) before it is dispatched, so `harness.forget()` of the run finds and forgets it (`23-durable-execution` § Forgetting); an adapter that runs steps in the calling process needs no link.

### Step Registry and Cross-Process Lookup

When an adapter crosses a process boundary, the child runtime must locate the step body by id. Every step builder auto-registers its result in a shared **step registry** (`@noetic-tools/core/runtime/step-registry`):

- `registerStep(step)` — called automatically by `runCode()`, `callModel()`, `invokeTool()`, `spawn()`, `withContext()`, `loop()`, and other constructors whenever `step.id` is non-empty.
- `lookupStep(id)` — called by the child runtime (after importing the user's entry module) to retrieve the step definition.
- `getRegistry()` — read-only view, mainly for tests and debugging.

Registry policy is **latest registration wins**. Dispatch-and-lookup happen in the same tick, so the live entry is always the one the caller just built. Strict duplicate-id rejection is a tracked follow-up; today the registry silently overwrites on collision.

Cross-process callers share the registry by importing the same entry module. The out-of-process adapter's bootstrap reads `NOETIC_REGISTRY_ENTRY` (or equivalent adapter configuration), imports that module, and then resolves `stepId` via `lookupStep`.

### Out-of-process children

The bootstrap runs the step on a harness of its own, built with no `environment`: in-memory `fs`, `shell` and `subprocess`, each a set of one called `default`. The parent's adapters are objects in the parent's process and are not rebuilt in the child, so:

- **A step that names an adapter fails.** `step.acpAgent({ subprocess: 'builder' })`, or any `ctx.adapters.<kind>.get('builder')`, under a `spawn` the local adapter runs out of process fails with `NoeticConfigError` `ADAPTER_NOT_IN_CHILD`. Its message says named adapters do not reach an out-of-process child, and to run the step in-process or name no adapter in it.
- **A step that names none uses the child's in-memory adapters**, not the parent's defaults: a file it writes through `ctx.fs` is gone when the child exits, and an ACP agent it starts fails with `SUBPROCESS_CANNOT_OPEN`, since the in-memory subprocess adapter has no `open`.

A step that needs the harness's adapters runs in-process: leave `registryEntry` off the adapter, or give the step an in-process adapter as its own `subprocess`.

### Durable Handle Manifests

Adapters that opt into durability persist a manifest per handle through the harness's `StorageAdapter`:

- `handleId` — opaque adapter identifier.
- `stepId` — the step being executed.
- `serializedInput` — input argument.
- `executionId` — the request's `executionId`: the context the step runs in (the child context for `spawn` / `detachedSpawn`).
- `parentExecutionId` — the request's `parentExecutionId`: the context that created the child, used to correlate with `harness.restore(parentExecutionId)`. Absent for `runCode`, where `executionId` already names the dispatching context.
- Transport-specific identity (pid + `pidStarttime` for OS processes; `socketPath` for unix-socket IPC).
- Caller-supplied tags on `metadata` (e.g. `taskRole: 'planner'`, `taskId: 'T-...'`, `featureId: 'F-...'`).

On host restart the surviving handle can be rediscovered via `adapter.listLive()` and re-bound via `adapter.reattach(handleId)`. A rehydrated handle carries the same `handle.metadata` as the live one: the caller's tags, plus `executionId` and `parentExecutionId` (adapter keys win over caller tags of the same name). The parent context can be rehydrated by `harness.restore(parentExecutionId)` against the matching `CheckpointStore` snapshot. Full model, storage layout, and IPC semantics live in `23-durable-execution`.

### Idempotency Guidance

Durable execution means the same step body may be replayed under certain failure paths — for example, a crash that lands between step completion and the following checkpoint write. The framework cannot make arbitrary `runCode` bodies idempotent. Use stable step ids, and write step bodies whose side effects are safe to re-execute or guarded by an external idempotency key.

