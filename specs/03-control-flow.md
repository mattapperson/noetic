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
  | { id: string; mode: 'race';   paths: PathFactory<I, O> | PathEntry<I, O>[]; concurrency?: number }
  | { id: string; mode: 'all';    paths: PathFactory<I, O> | (PathEntry<I, O> | DependentPath<I, O>)[]; merge: MergeFn<O>; concurrency?: number }
  | { id: string; mode: 'settle'; paths: PathFactory<I, O> | (PathEntry<I, O> | DependentPath<I, O>)[]; merge: MergeFn<O, SettleResult<O>>; concurrency?: number;
      onFailure?: 'hold' }  // § Open Graphs

type PathFactory<I, O> = (input: I, ctx: Context) => PathEntry<I, O>[];
type PathEntry<I, O> = Step<I, O> | NamedPath<I, O>;  // § Path Ids

// `R` is the element type of `results`: `O` in `all` mode, `SettleResult<O>` in `settle` mode.
type MergeFn<O, R = O> = (results: R[], ctx: Context) => O;
```

```typescript
interface SettleResult<O> {
  stepId: string;
  status: 'fulfilled' | 'rejected' | 'skipped';
  value?: O;
  error?: NoeticError;
  failedDependency?: string; // with 'skipped': the failed or withdrawn path behind the skip
}
```

`skipped` only appears when paths declare dependencies, or when a path of an open graph was withdrawn. The withdrawn path itself has no `failedDependency`.

### Path Ids

A path's id names it in `merge`'s results, in `dependsOn`, in decisions (§ Open Graphs) and in the step ledger, where a resumed run looks for what the path had finished. An entry of `paths` can give it:

```typescript
interface NamedPath<I, O> {
  id: string;
  step: Step<I, O>;   // or an array of steps
}
```

- **With an `id`** the path runs its step, or its array of steps, as a `sequence` with that id. One step is wrapped too, so that the path is the same one whatever it runs: a path that finished stays finished when its step is renamed, replaced or joined by others. Until it has finished, its steps are matched one by one as in any array (`23a-step-level-resume` § Identity): one that was renamed or moved runs again. Any mode takes such an entry, from an array or a factory; a factory's cannot declare `dependsOn` (`INVALID_PATH_DEPENDENCY`). A blank id throws `EMPTY_STEP_ID`. A path whose one step has `durable: false` is not recorded, as without an `id`.
- **Without one** the path has its step's id; an array of steps has the id its sequence gets, its step ids joined by ` > `. Renaming the step, or adding one to the array, then makes it another path.
- Giving an entry an `id` changes what the path is recorded as, so a graph that is already open may run the path again. Entries have theirs from the start.
- In a JSON workflow a path's id is its node's required `id`.

### Path Dependencies

Paths given as an array can wait for each other. An entry `{ step, dependsOn }` starts as soon as every path named in `dependsOn` has completed, whatever its other siblings are doing:

```typescript
interface DependentPath<I, O> {
  id?: string;                            // § Path Ids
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

- **Input.** A path that declares `dependsOn`, an empty list included, takes `DependentPathInput`. Every other path takes the `inParallel` input unchanged. A dependent's item log and state are seeded from the parent, as for any path, so what its dependencies said reaches it only in `outputs`. Its layer state is seeded from the parent's when it starts, by when its dependencies have merged theirs back (§ Context Layers).
- **Validation.** `inParallel()` throws `INVALID_PATH_DEPENDENCY` when a `dependsOn` names its own path or one that is not in the array, when the dependencies form a cycle, when two paths share an id, or when the mode is `race`. Ids are only required to be unique when some path declares `dependsOn`.
- **Order.** Ready paths start in array order. `concurrency` counts running paths only; a path that is waiting takes no place under it. A resumed turn goes on with the paths that had started before it starts any other.
- **Failure in `settle`.** A failed path skips the paths that depend on it, at any distance, and nothing else. Each is reported as `skipped`, and `failedDependency` names the path that failed, not the skipped one in between. When several of its dependencies did not complete, the first one in `dependsOn` order counts, whichever ended first.
- **Failure in `all`.** Fail-fast, as without dependencies. Paths that had not started appear in `fork_partial.failed` as `cancelled`.
- **Resume.** Paths are keyed by id in the step ledger, so completed paths replay when the turn resumes (`23a-step-level-resume` § The execution path). A turn whose running paths are all waiting can park (`23-durable-execution` § Parked turns).

### Open Graphs

`onFailure: 'hold'` on a `settle` `inParallel` keeps the graph open when a path fails. The path is **held** for a decision, the paths that need it stay blocked, and every other path goes on. The graph completes, and `merge` runs, once every path has ended.

```typescript
inParallel({
  id: 'tasks',
  mode: 'settle',
  onFailure: 'hold',
  paths: [build, docs, { step: deploy, dependsOn: ['build'] }],
  merge: (results) => results,
});
```

A held path is a held call (`08-runtime` § Held tool calls) with `reason: 'path'`: `pending()` lists it, `onHeld` is asked about it, and a decision item passed to `execute()` settles it, from any process over the same storage. A turn left with nothing but held paths and waits parks (`23-durable-execution` § Parked turns), so an open graph holds no process while it waits for people.

**Decisions.** A decision names a path by its `callId`, its place in the execution, or by its id when no other open path of the turn has that id. What it does depends on where the path stands:

| The path is | `{ output }` | `allow` | `deny` |
|---|---|---|---|
| held | completes it with that output | runs it again | leaves it failed: `rejected`, its dependents `skipped` |
| waiting to start | completes it without running it | refused: it has not failed | withdraws it: it never starts, and it and its dependents are `skipped` |
| running | is kept, and completes the path if it fails | refused | refused |
| ended | refused | refused | refused |

- **Ended is final.** A path that completed, was left failed or was withdrawn takes no other decision. Once the graph has completed there is no path to decide on, and a decision is refused as for any call that is not held (`hold_refused`).
- **One decision wins.** Each path has one record, and starting, failing, completing and deciding are each a compare-and-set on it. A path is either withdrawn or started, never both; of two different decisions the second is refused, and the same one again changes nothing. So decisions may arrive together, twice, from several processes, and at any moment of the turn: running, coming to rest or parked.
- **`argsHash`** names one failure of one path. A decision that carries the hash of an earlier failure is refused, so an `allow` delivered late does not run the path once more. It is also the path's `questionId`. A decision that carries neither is refused when it repeats one that was made about an earlier failure of the path (`08-runtime` § Held tool calls).
- **Running again** goes on from the path's last recorded step: steps that completed replay, and the one that failed runs. A path that is allowed to run again replays its own finished results too: the `allow` is not for them. A `wait` among them that ran out gets its `timeoutMs` anew, from the cursor it had, and a connection call whose long operation failed is made again, under the idempotency key it had. An agent that refused, or whose answer the step could not take, is prompted anew in a new session, and a command or subprocess that ended in failure is started again. A call whose approval was refused is put to a person again. A path may also have failed because nobody knew whether an effect landed (`error.kind` is `connection_outcome_unknown`, `acp_outcome_unknown` or `subprocess_outcome_unknown`). Then `allow` is the person's word that this one effect may be repeated, and the step acts once more. When something else in the path was cut off mid-effect as well, the path is held again under that error before it runs, so each effect in doubt is asked about on its own. When the effect did land, complete the path with an `{ output }` instead. A path that ran without storage starts from its beginning.
- **A path set to run again** and denied before it starts goes back to failed.
- **Behind an ended path.** A path skipped because one it needs was left failed or withdrawn can still be completed with an `{ output }` for as long as another path keeps the graph open.
- **The output** given for a path is taken as it is; it is not checked against the type of the path's step.
- **Concurrency.** A held path takes no place under `concurrency`. One that runs again waits for a place, in array order with the paths that are ready to start.

**Seeing the graph.** `harness.getStoredThread(threadId)` lists the paths of the thread's open graphs, whether its turn is running or parked and from any process:

```typescript
interface ParallelPath {
  id: string;
  callId: string;
  parallel: string;                  // the inParallel's id
  dependsOn: ReadonlyArray<string>;
  status:
    | 'pending'      // waits for its dependencies, or for a place
    | 'running'      // started, also while all it does is wait
    | 'held'         // failed, and waits for a decision
    | 'blocked'      // a path it needs, at any distance, is held
    | 'done'
    | 'failed'       // failed, and left so
    | 'withdrawn'
    | 'skipped';     // a path it needs was left failed or withdrawn
  blockedBy?: string;                // on 'blocked' and 'skipped': the path in the way
  error?: { kind: string; message: string };  // on 'held' and 'failed'
}
```

A path that the flow the turn runs does not have is not run, and its record stays as it is, unless an added path depends on it (§ Adding Paths). Nothing tells an older flow from a newer one, so a host still on an older release does not cost the paths a newer one added; a run on a flow that has the path finds it as it was. Until then the path stays listed and can be decided on, and the next run on a flow that has it acts on the decision. While such a path of a graph that the turn has open could go on (it was running, or it is pending and what it depends on is done), a turn that parks is due again within a minute, so that a routine `wake()` on a host that has the path brings it back. For a path that a flow dropped for good, that goes on until the graph completes or, if the path has not started, a person denies it. The graph does not wait for such a path: it completes once the paths of the flow it runs have all ended, which drops what was held or pending beneath the others. The records are deleted when the graph completes; what became of each path is then in `merge`'s results.

**What an open graph does not hold.** Only a path's own failure is held. A path whose result, or what a step in it gave, cannot be stored, tried twice, counts as failed (`23a-step-level-resume` § Results of an open graph's paths). An error that ends the turn (a cancelled turn, a lost lease, storage that failed) ends it as anywhere else, and a turn that resumes goes by the records. A call, agent or subprocess whose outcome is unknown, and that nothing can pick up again, would end the turn elsewhere; here its path is held, since a person can find out. A turn that is aborted, or a graph that loses an enclosing `race`, leaves no path behind. A graph cancelled because a sibling failed holds no path either, but keeps what was decided on its paths, for when what encloses it runs it again.

**Prerequisites outside the graph.** A path can stand for work that is done elsewhere. It checks whether that work is done and throws when it is not; it is then held, and whoever finishes the work sends the decision: `allow` to have the path check again, or `{ output }` to complete it. Where the work announces itself as a connection event, a `wait` with no `timeoutMs` does the same (`35-connections`).

### Adding Paths

A graph in a JSON workflow (`26-json-workflow-runtime` § `inParallel`) can take more paths while it is open. `"open": true` beside `"onFailure": "hold"` says so. Such a graph does not end when its paths have: it stays open until it is closed, also when it has no paths at all. With nothing to do but wait, its turn parks and holds no process.

A change to its paths is an item passed to `execute()` on the graph's thread, as a decision is. It names the graph by the id of its node:

```typescript
type PathsItem = { type: 'noetic:paths'; parallel: string } & (
  | { key: string; add: ReadonlyArray<WorkflowNode> }  // more paths, each with an id and maybe `dependsOn`
  | { close: true }                                    // no more paths: end once they have
  | { drop: ReadonlyArray<string> }                    // forget paths that have ended
  | { compact: { beforeRevision?: number; beforeMs?: number } }  // prune historical tombstones and receipts
);

harness.execute(item: PathsItem, options?): Promise<PathsReceipt>;  // { status: 'applied' | 'duplicate', compacted?: ... }
```

`execute()` resolves as soon as the change is stored. It waits for no path, for no turn and not for the graph. A change is taken at any moment of the turn: running here or in another process, coming to rest, parked, or left behind by a process that died. A parked turn is woken by an addition and by the close. One that cannot be made fails with `paths_refused` and changes nothing:

| `code` | Because |
|---|---|
| `not_open` | the thread has no turn, its turn has not reached the graph yet or is past it, or the node is not `open` |
| `closed` | the graph was closed |
| `key_reused` | the key was used for an addition with other content |
| `id_used` | the graph has, or had, a path with that id |
| `in_use` | a path to be dropped has not ended, or another path depends on it |
| `invalid` | the item is malformed, a node is not valid or asks for something the document does not have, or its dependencies cannot run |

**Adding.**

- **All or nothing.** Every node of an item is checked before any is added.
- **As the document's own.** An added node is checked and run as if the document had it in the graph's `paths`. It can use the tools, connections, agents, named workflows and params the document can, and no others. Two things only the document can have: `customItems`, which the harness accepts by what its flow declared, and a further `open` graph.
- **`dependsOn`** names paths of the graph, of the same item, or both. A path that has completed counts as satisfied, and its output is in `outputs`. One that is held or has not started is waited for. One that was left failed, withdrawn or skipped has the added path skipped in the end. The `dependsOn` of a path does not change once it is there.
- **`key`** names the addition. While its addition receipt is retained in the same graph execution, the same key with the same content is a `duplicate`: nothing changes, also after a restart, from another process, after the graph was closed, and when the paths were dropped since. Content is compared as JSON, whatever the order of fields. A sender that was not told what became of an addition can rely on deduplication only if the graph execution is unchanged and compaction could not have pruned the receipt of a landed addition. Otherwise the key may be treated as new. For uncertain side-effecting work, reconcile against independent durable effect records before resending; absence of the path or receipt is not evidence of nonexecution. To prevent duplicate effects beyond graph retention, enforce a separate durable business-level idempotency record at the effect boundary. A graph that a loop runs again, or that a turn restarts from the top, starts with no added paths or keys.
- **From then on** an added path is like a declared one: it is listed, decided on, held, and kept over a restart. A turn that a host takes up without something the node needs (a tool that a later release dropped) holds the path instead of running it. A path that has completed keeps its result there. The same goes for a path that an earlier release declared and an added path depends on, when the workflow no longer has it.

**Closing.** After `close` the graph takes no more paths. It ends, and `merge` runs, once every path has ended; a held path still waits for its decision. Closing twice is a `duplicate`.

**Dropping.** A graph that is open for weeks gathers paths that ended long ago. `drop` forgets them: their records, their results and their nodes. Only a path that has ended can be dropped, and only when each path that depends on it is dropped before or with it, since a resumed run gives a path the outputs it had. The id and the key stay used until compacted. The mark of a cleared record (below) stays in place of the path's until the turn cleans up leftovers or compacts. A dropped path is no longer in `getStoredThread().paths` and not in `merge`'s results. A later path may still depend on one that had completed: it is satisfied, and `outputs` is without it. Dropping what was dropped is a `duplicate` while its drop tombstone is retained. A drop does not wake a parked turn: the results are deleted when it next runs.

**Compacting.** Long-lived open graphs can prune historical addition receipts, drop tombstones, cleared marks, and pruned trail stubs either explicitly with `{ type: 'noetic:paths', parallel, compact: { beforeRevision?, beforeMs? } }` or automatically by setting `retention: { minAgeMs?, maxTombstones? }` on the `open` `inParallel` node (`maxTombstones` caps total retained tombstones even if excess entries are newer than `minAgeMs`). Compaction never prunes past `heard`, paths still awaiting leftover cleanup, or tombstones of statically declared document paths. It follows the same compare-and-set `pending` protocol so a mid-sweep crash resumes cleanly, and fences stale lease terms via `compactedTerm`. Once a revision is compacted, duplicate `add` keys from it are treated as new, previously dropped path ids may be reused, and new paths cannot declare `dependsOn` a compacted path id. Graphs that never call `compact` and omit `retention` keep forever-retention semantics.

**Several changes at once.** Each graph has one record, and a change is made by one compare-and-set on it: the change is written there whole, then carried out on the records of the paths, then taken off again. Whoever comes upon a change that its process never carried out does so first. So additions from several processes are all kept, of two with one id one is refused, and a process that dies leaves either all of an addition or none. A change has to fit in one value of the storage, and one with a path id that the storage has no key for (a file name has a length) is refused before anything is written.

**In order.** In a list, every item is read before any is acted on; then decisions and changes are taken in order. One that is refused throws, and those before it stay. Only an item passed on its own is answered with a receipt.

**A decision about the turn.** A change is a decision about the thread's turn in every other way too. The turn that an addition or a close brings back runs with the options that came with it, until the turn next comes to rest (`23-durable-execution` § Which options a turn runs with). A path that waits longer than that, behind one that is held, later runs with the turn's own options. The same change made again counts as that one change: until then its options count too, and it brings back a turn whose host died before. A message in the same list is handled as one sent with a decision (`08-runtime` § Sessions and the Message Queue), also when the change is a duplicate or a drop: the turn goes on, and is not replaced by the message.

**Where a graph can be open.** In the document that a thread's turn runs, at a place whose ids are known beforehand: not in a subflow, in an `each` template, or in a document a model wrote (`dynamicWorkflow`, `parseAndRunWorkflow`). A graph that nobody could add to or close does not start: a harness with a `cassette`, or a run outside a thread, fails with `OPEN_GRAPH_UNREACHABLE`. So does a flow in which two workflows have an open graph with the same id, since a change names its graph by that id alone. A turn that is restarted from the top (`23-durable-execution` § Versions) starts its graph over, without what was added. A change that another process is still making at that moment is one to the graph that is gone: nothing of it is a part of the new one, whose keys and ids are free. The same change sent again is made anew, and counts as a decision of its own. For that, a graph's record has a `nonce`, and each record that a change makes names it.

**Clearing.** Storage deletes whatever is at a key, so a process that stalled right before a delete would take what a new graph has there since. While the execution can still go on, a record of a graph is therefore not deleted: with `swap`, the exact value that was read is replaced by the mark `{ "cleared": true, "writeId": … }`, and the swap fails if anything else is there by then. The mark counts as no record, and a new record takes its place. Each mark has a `writeId` of its own, so a process that was slow to write over one fails if there was a record since that is cleared again. The marks are deleted with everything else of the execution, once its turn has finished or is abandoned, and by `forgetExecution` and `forgetThread`. The records of the graphs go first then. So a process that finds nothing at its graph's key after a late write knows that the execution is over, and deletes what it wrote. If it dies before that, `forgetExecution` or `forgetThread` deletes it. Storage without `swap` has one process, which deletes.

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

Each path's context carries an `inParallel.path` span, a child of the parent's `ctx.span`, stamped with the path id, the `inParallel` id, and the path index. A path's model calls, tool calls, and loop verdicts land on its own span, so sibling traces never interleave. A path that declares `dependsOn` is also stamped with the ids it waits for. Every path span ends when its path settles; a path of an open graph has one span per attempt, so a held path has none open. A path that never starts ends as cancelled (see `10-observability`, Child Context Spans).

### Error Behavior

- **`mode: 'all'`** — If any path fails, cancel remaining paths and throw `fork_partial` (see `09-error-model`) with both succeeded and failed results. Cancellation is cooperative: paths still queued behind the `concurrency` limit or waiting for a dependency are not started, in-flight siblings are aborted and awaited (they stop at their next step boundary or blocked channel operation), and cancelled paths appear in `failed` with `{ kind: 'cancelled' }`. If the parent context itself is aborted mid-execution, the `inParallel` throws `cancelled`, not `fork_partial`.
- **`mode: 'settle'`** — A path's failure never throws. Failed paths appear as `{ status: 'rejected' }` in the merge function's `SettleResult[]`, and paths that depend on one as `{ status: 'skipped' }`. A path that failed stays failed when the turn stops and resumes (`23a-step-level-resume` § Failed parallel paths). With `onFailure: 'hold'` it is held for a decision first (§ Open Graphs). If ALL paths reject, the merge function still runs with an array of all-rejected `SettleResult` entries — it is the merge function's responsibility to handle this case (e.g., by throwing).
- **`mode: 'race'`** — First success wins. If all fail, throw `fork_partial`.
