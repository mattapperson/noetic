# Control Flow: `conditional` and `inParallel`

> **Depends On:** `01-step-type` (Step<I,O>), `09-error-model` (NoeticError)
> **Exports:** `conditional()`, `inParallel()`, `ConditionalOpts`, `InParallelOpts`, `SettleResult`, `MergeFn`

---

## `conditional()` — Conditional Routing

Inspects a value and selects which step to execute next. Returns the actual `Step`, not a string node name.

```typescript
interface ConditionalOpts<I, O> {
  id: string;
  route: (input: I, ctx: Context, run: ExecuteStepFn) => Step<I, O> | null | Promise<Step<I, O> | null>;
}
```

The `route` function may be sync or async. Async routes enable embedding-based semantic routing and AI-driven conditions without blocking the type system.

`run` executes a step through the interpreter — with its span, ledger entry, and layer hooks — for a route that must run a step to choose. `routeSwitch()` (spec 32) uses it to run a `decide` step and route on its answers. Routes that only inspect the input ignore it.

```typescript
const routeByLanguage = conditional<CodeFile, AnalysisResult>({
  id: 'route-by-language',
  route: (file, ctx) => {
    switch (file.language) {
      case 'typescript': return typescriptAnalyzer;
      case 'python':     return pythonAnalyzer;
      case 'rust':       return rustAnalyzer;
      default:           return genericAnalyzer;
    }
  },
});
```

LangGraph's conditional edges return string node names (`return "node_a"`), which TypeScript can't verify. Here, the router returns actual `Step` objects — TypeScript enforces that all routes return compatible output types.

Returning `null` is a no-op (skip this route). This is useful in loops where some iterations don't need a particular route.

### Semantic Condition Helpers

The `conditions` module provides helpers for building async route functions:

- **`when(condition, step)`** — pairs an async condition with a step
- **`otherwise(step)`** — fallback marker for use with `semanticRoute`
- **`semanticRoute(...clauses)`** — evaluates when-clauses in order, returns first match or otherwise
- **`semanticSwitch({ embed, cases, ... })`** — embedding-based routing: embeds the input and all case labels, picks the best cosine-similarity match above a threshold
- **`embeddingMatch(embed, label, threshold)`** — condition that checks if input is semantically similar to a label via embeddings
- **`aiCondition({ model, prompt })`** — condition that asks an LLM a yes/no question (gets client from `ctx.harness` internally)
- **`anyCondition(...conditions)`** — true if any sub-condition is true (short-circuits)
- **`allCondition(...conditions)`** — true if all sub-conditions are true (short-circuits)

All embedding conditions accept an optional `cache: StorageAdapter` for persistent label embedding caching across ephemeral invocations.

---

## `inParallel()` — Parallel Execution

Splits execution into parallel paths and merges results.

### Modes

| Mode     | Behavior                               | Use Case                          |
|----------|----------------------------------------|-----------------------------------|
| `all`    | Wait for all paths, fail if any fails  | Task tree parallel children       |
| `race`   | Return first to complete, abort others | Competitive search, fastest model |
| `settle` | Wait for all, collect results + errors | Fault-tolerant batch processing   |

### Type-Safe inParallel Options

The `merge` function is mandatory for `all` and `settle` modes — this eliminates a per-path result wrapper from the public API and ensures `inParallel` always produces `O`:

```typescript
type InParallelOpts<I, O> =
  | { id: string; mode: 'race';   paths: PathFactory<I, O> | Step<I, O>[]; concurrency?: number }
  | { id: string; mode: 'all';    paths: PathFactory<I, O> | (Step<I, O> | DependentPath<I, O>)[]; merge: MergeFn<O>; concurrency?: number }
  | { id: string; mode: 'settle'; paths: PathFactory<I, O> | (Step<I, O> | DependentPath<I, O>)[]; merge: MergeFn<O, SettleResult<O>>; concurrency?: number }

type PathFactory<I, O> = (input: I, ctx: Context) => Step<I, O>[];

// `R` is the element type of `results`: `O` in `all` mode, `SettleResult<O>` in `settle` mode.
type MergeFn<O, R = O> = (results: R[], ctx: Context) => O;
```

```typescript
interface SettleResult<O> {
  stepId: string;
  status: 'fulfilled' | 'rejected' | 'skipped';
  value?: O;
  error?: NoeticError;
  failedDependency?: string; // with 'skipped': the failed path behind the skip
}
```

`skipped` only appears when paths declare dependencies.

### Path Dependencies

Paths given as an array can wait for each other. An entry `{ step, dependsOn }` starts as soon as every path named in `dependsOn` has completed, whatever its other siblings are doing:

```typescript
interface DependentPath<I, O> {
  step: Step<DependentPathInput<I, O>, O>;
  dependsOn: ReadonlyArray<string>;
}

interface DependentPathInput<I, O> {
  input: I;                               // the inParallel's own input
  outputs: Readonly<Record<string, O>>;   // by the id of each path in dependsOn
}
```

```typescript
inParallel({
  id: 'tasks',
  mode: 'settle',
  concurrency: 4,
  paths: [
    a,
    c,
    e,
    { step: d, dependsOn: ['c'] },  // starts when c completes; e may still be running
  ],
  merge: (results) => results,
});
```

- **Ids.** A path's id is its step's id. An array of steps used as a path has the id its sequence gets: its step ids joined by ` > `.
- **Input.** A path that declares `dependsOn`, an empty list included, takes `DependentPathInput`. Every other path takes the `inParallel` input unchanged. A dependent's item log and state are seeded from the parent, as for any path, so what its dependencies said reaches it only in `outputs`. Its layer state is seeded from the parent's when it starts, by when its dependencies have merged theirs back (§ Context Layers).
- **Validation.** `inParallel()` throws `INVALID_PATH_DEPENDENCY` when a `dependsOn` names its own path or one that is not in the array, when the dependencies form a cycle, when two paths share an id, or when the mode is `race`. Ids are only required to be unique when some path declares `dependsOn`.
- **Order.** Ready paths start in array order. `concurrency` counts running paths only; a path that is waiting takes no place under it.
- **Failure in `settle`.** A failed path skips the paths that depend on it, at any distance, and nothing else. Each is reported as `skipped`, and `failedDependency` names the path that failed, not the skipped one in between. When several of its dependencies did not complete, the first one in `dependsOn` order counts, whichever ended first.
- **Failure in `all`.** Fail-fast, as without dependencies. Paths that had not started appear in `fork_partial.failed` as `cancelled`.
- **Resume.** Paths are keyed by id in the step ledger, so completed paths replay when the turn resumes (`23a-step-level-resume` § The execution path). A turn whose running paths are all waiting can park (`23-durable-execution` § Parked turns).

### Dynamic Fan-Out

`paths` can be a function of the input instead of an array. This enables LangGraph-style `Send` without a separate API:

```typescript
const dynamicSearch = inParallel({
  id: 'parallel-search',
  mode: 'all',
  paths: (query, ctx) => {
    const engines = ['google', 'bing', 'arxiv', 'github'];
    return engines.map(engine =>
      runCode({
        id: `search-${engine}`,
        execute: async () => searchEngine(engine, query),
      })
    );
  },
  merge: (results, ctx) => deduplicateAndRank(results),
  concurrency: 3,
});
```

### State Isolation

Each parallel path receives a **deep clone** of the parent's `Context.state`. Mutations in one path do NOT affect other paths or the parent. After the `inParallel` completes:

- **`mode: 'all'`** / **`mode: 'settle'`** — The `merge` function receives the merged results. The parent's `Context.state` is NOT automatically updated from child mutations. If child state changes need to propagate, the `merge` function must return them as part of `O`.
- **`mode: 'race'`** — The winning path's `Context.state` replaces the parent's state.

This mirrors `spawn`'s deep-clone guarantee (see `04-spawn`) and prevents race conditions between concurrent paths.

### Context Layers

A parallel path is a child execution. Each path inherits the parent's context layers and unified tool set, so `callModel` steps inside a path keep their context projection and layer tools, and a nested `spawn` has parent layers to inherit.

Layer **state** is per-path, bracketed by the same hooks `spawn` uses (see `11-context-layer-system`):

- `onSpawn` seeds each path's layer state from the parent's before the path runs. Unlike `spawn`, items returned by `onSpawn` are NOT appended — an `inParallel` child already inherits the parent's full item log, which is what those items exist to seed for an otherwise-empty spawn child.
- `onReturn` merges a path's contribution back into the parent when the path **succeeds**. Failed paths are not merged (matching `spawn`, whose `onReturn` is skipped when the child throws) and their layer state is discarded.
- Merges are serialised across paths even though paths run concurrently: each `onReturn` is a read-modify-write of one parent state, so an unserialised merge would drop siblings' contributions.

Layers that merge concurrent children should namespace by `childCtx.executionId` rather than merging keys shallowly — see `taskState({ mergeData: 'namespace' })` in `12-builtin-context-layers`.

### Usage Roll-up

Every path's token and cost usage is charged to the parent context as it is spent (see `07-context-and-event-log`, Usage Accounting), in every mode and regardless of outcome: a path that fails, is cancelled by fail-fast, or loses a `race` still bills the parent. A `race` loser whose in-flight model call completes after the race has resolved charges the parent when that call lands. Because charges arrive live, an enclosing loop's `until.maxCost` sees all paths' spend at its next check.

### Tracing

Each path's context carries an `inParallel.path` span, a child of the parent's `ctx.span`, stamped with the path id, the `inParallel` id, and the path index. A path's model calls, tool calls, and loop verdicts land on its own span, so sibling traces never interleave. A path that declares `dependsOn` is also stamped with the ids it waits for. Every path span ends when its path settles; a path that never starts ends as cancelled (see `10-observability`, Child Context Spans).

### Error Behavior

- **`mode: 'all'`** — If any path fails, cancel remaining paths and throw `fork_partial` (see `09-error-model`) with both succeeded and failed results. Cancellation is cooperative: paths still queued behind the `concurrency` limit or waiting for a dependency are not started, in-flight siblings are aborted and awaited (they stop at their next step boundary or blocked channel operation), and cancelled paths appear in `failed` with `{ kind: 'cancelled' }`. If the parent context itself is aborted mid-execution, the `inParallel` throws `cancelled`, not `fork_partial`.
- **`mode: 'settle'`** — A path's failure never throws. Failed paths appear as `{ status: 'rejected' }` in the merge function's `SettleResult[]`, and paths that depend on one as `{ status: 'skipped' }`. A path that failed stays failed when the turn stops and resumes (`23a-step-level-resume` § Failed parallel paths). If ALL paths reject, the merge function still runs with an array of all-rejected `SettleResult` entries — it is the merge function's responsibility to handle this case (e.g., by throwing).
- **`mode: 'race'`** — First success wins. If all fail, throw `fork_partial`.
