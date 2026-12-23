# Step-Level Resume

> **Depends On:** `23-durable-execution` (CheckpointSnapshot, CheckpointStore, restore flow), `01-step-type` (Step), `03-control-flow` (inParallel/conditional), `05-loop-and-until` (loop, schedule), `07-context-and-event-log` (Context, ItemLog)
> **Exports:** `StepLedgerEntry`, `StepLedgerEntrySchema`, `StepLedger`, `StepLedgerStore`, `StepLedgerWindow`, `createStepLedgerStore`, `StepLedgerRetention`, `StepLedgerStats`, `DEFAULT_STEP_LEDGER_RETENTION`, `resolveStepLedgerRetention`
> **Source of truth:** `packages/core/src/runtime/durable/step-ledger.ts`, `packages/core/src/interpreter/execute.ts`, `packages/core/src/interpreter/step-recording.ts`, `packages/core/src/runtime/context-impl.ts`, `packages/core/src/runtime/durable/harness-checkpoints.ts`, `packages/core/src/harness/model-rounds.ts`, `packages/core/src/harness/thread-record.ts`, `packages/core/src/runtime/durable/session-store.ts`

---

## Problem

`23-durable-execution` rebuilds an execution's context: `harness.restore(executionId)` returns its item log, layer state, cwd, and identity. A restored context knows *what happened*, but not *how far it got*.

That gap matters as soon as a run is more than one model call. A loop on its twentieth iteration, a fan-out of eight workers with five finished, an agent on its fifth tool round — when the host dies or the network drops, re-running from the top pays for every finished call again, re-runs every finished tool, and produces different answers than the ones the rest of the run already saw.

Step-level resume closes the gap. A run cut off on one harness resumes on a new harness built over the same storage: every step that finished replays its recorded result instantly and for free, and the run continues live from the first step that did not finish.

## Why the frontier is not enough

The checkpoint frontier records which steps were **in flight**; a finished step leaves no trace in it. For an `inParallel` of 8 workers with 5 finished, the frontier holds the `inParallel` and the 3 in flight — the 5 finished ones are invisible.

Skipping finished steps would not be enough anyway. Steps consume the previous step's output, and a `callModel` step re-run to catch up returns a different value than the one the rest of the run observed. Resume therefore *replays recorded outputs*. It is memoization, not fast-forward.

## The ledger

One entry per successfully completed step:

```typescript
interface StepLedgerEntry {
  path: string;          // ledger key — the execution path, or `key:<replayKey>`
  positions?: string[];  // on a `key:` entry, the execution paths of the steps that share it
  stepId: string;
  kind: string;          // Step['kind'], or 'callModel:round' for a model-loop round
  output: unknown;       // replayed verbatim
  inputHash?: string;    // hash of the step's input when it ran
  items?: Item[];        // items the step appended to its context's item log
  completedAt: string;   // ISO-8601
  streamed?: number[];   // indices into `items` of emitted items
  displayItems?: unknown[]; // named completions with separate display IDs or isolated child history
  steers?: string[]; // message ids of the steers taken by the step or beneath it (§ Sessions)
  runs?: number;         // a JSON workflow `loop` node's body runs, so a replayed loop still answers `$runs` (`33-expressions`)
}
```

`streamed` marks items emitted through `emitItems` (`01-step-type` § Emitting items) and completed provider items from named steps. `displayItems` records named ACP output with a separate display ID and named output from an isolated child. A replay restores history and emits missing named display completions. If the display lookup stalls, replay proceeds with stable item IDs so display storage can merge the completions. Set `emitItemsOnReplay` to emit every recorded completion as `item_appended`. Marks and display items travel with enclosing receipts so an outer replay can repair its children's display while preserving each child's private history.

Failures are not recorded: a step that threw runs again. Retry policies and `onError` handling are unchanged.

Entries are stored one key per entry under `execution:<id>:ledger:<seq>`, so an append is a single `set()` however long the run is. `load()` lists the prefix and reads every key in one batch (`storageGetMany`): adapters that implement `StorageAdapter.getMany` serve it in one query, the rest fall back to a parallel `get` sweep. `load()` walks the keys sorted — the zero-padded `<seq>` suffix is dispatch order — so a later entry at a path wins over an earlier one.

Sequence numbers are reserved synchronously, before the append's `await`. Concurrent `inParallel` legs record through one shared ledger, and a counter read after an await would let two legs write the same key. `load()` reports `nextSeq` from the stored keys rather than from the entry count, which pruning gaps would place inside the live set.

## Identity

### The execution path

`stepId` alone cannot key the ledger: a loop re-executes its body under the same ids every iteration. The key is the parent step's path plus the step's id and a per-parent occurrence ordinal:

```
/plan#0/review-loop#0/body-llm#2
```

`#n` is the n-th time that `stepId` has been dispatched under that parent path. `execute()` takes the ordinal at dispatch, from one counter per `(parent path, step id)` kept on the context.

Paths form a tree: each lane holds the counters for the steps dispatched beneath it and builds its path string only when something reads it — a ledger key, a checkpoint baseline, a child context's prefix. A run without a ledger never builds one, so deep recursion stays linear in depth. When a step settles, the counters beneath it are dropped, since nothing dispatches under a finished path again; its own counter, held by its parent, stays for the next dispatch of the same step id. A baseline lists every counter live when it is taken, in the flat `<parent path>/<step id>` form.

**Every dispatch runs on its own lane.** `ContextImpl.enterStep` returns a *lane*: a view of the context that shares everything (state, item log, usage, abort, ledger) except its execution path and the record of items appended through it. `execute()` hands the lane to the step, so whatever the step dispatches — through the interpreter or by calling `harness.run(child, input, ctx)` on the context it was given — hangs under that step's path. Concurrent dispatches on one context therefore cannot interleave each other's paths, and the in-flight frontier is a set of frames, so frames may settle in any order. `inParallel` and `spawn` children get their own `ContextImpl`, prefixed with the dispatching lane's path plus a segment in brackets.

**Determinism.** A path depends only on the parent's path, the step id, and the dispatch ordinal, never on settle order:

- An `inParallel` path's segment is `[<path id>]`, so a path is found again whatever order the paths are listed in and whatever else the flow has gained. Paths that share an id are told apart by their order: `[a]`, `[a,2]`. `%`, `/`, `,`, `[` and `]` in an id are percent-encoded.
- Concurrent calls with different step ids under one parent always get distinct, stable paths (`/left#0`, `/right#0`).
- Concurrent calls with the same step id under one parent are numbered in dispatch order (`/worker#0`, `/worker#1`). That is stable across a resume only when dispatch order is; when it is not, give the step a `replayKey`.

**A failed dispatch gives its ordinal back.** A resumed run never sees a failed attempt — only a `settle` path's failure is recorded, under a key of its own (§ Failed parallel paths) — so if a retry took the next ordinal, every later dispatch would sit one position past where the resume looks for it. When a step throws, its lane returns the ordinal (and drops the counters beneath it) as long as no later dispatch of the same key has taken the next one. A retry then runs at the failed attempt's path.

### The input hash

A path names *where* a step ran, not *what* it ran on. Every entry therefore records a hash of the step's input (`hashStepInput`: a 53-bit hash of its JSON encoding, computed once per dispatch on contexts with a ledger), and replay requires the new dispatch's input to hash the same. A replayed output becomes the next step's input after a JSON round trip, and `JSON.stringify` gives the same text for a value and its round-tripped copy, so a resumed run hashes the inputs the first run did.

The hash is what keeps a resumed context from answering the wrong question: a new user turn dispatched where an earlier one was recorded has a different input, so it runs fresh. An input that cannot be encoded has no hash; an entry recorded without one matches on identity alone.

### `replayKey` and `durable: false`

Every step accepts an `execution` setting with optional `durable`,
`replayKey`, and `retry` fields. The retry policy counts attempts and controls
backoff for ordinary dispatch failures. It propagates cancellation and
turn-ending recovery errors. A failed dispatch that already started a child stops without an in-place retry.
Recovery can replay the child by its existing ledger identity.

The legacy top-level durability and replay key fields and the `runCode`
retry field remain valid for existing steps. A nested field takes precedence
over its top-level counterpart.

- **`replayKey`** replaces the path with a content key. The ledger records and looks the step up under `key:<replayKey(input, ctx)>`, so a leaf call finds its output wherever it runs — the fix for concurrent workers pulling timing-dependent batches from a shared queue. Keys are scoped to the execution, not to a parent: two dispatches that compute the same key share one entry, so the key must encode everything that makes the call distinct.
- **`durable: false`** keeps the step out of the ledger: no entry is replayed, none is recorded, and the step runs again on every resume. The opt-out is per step and does not propagate — children of a non-durable parent resolve their own keys. Its effects re-run with it, including channel sends and `ctx.state` writes, which the checkpoint already restored.

`execute()` resolves the key once per dispatch (`resolveLedgerKey`): none when `durable === false` or the kind is `schedule`; `key:<replayKey>` when a `replayKey` is set; the path otherwise. A `replayKey` that throws costs that dispatch its durability, never its run: the interpreter warns and executes the step without replay or recording.

JSON workflow nodes accept the same `execution` setting. The hydrator turns the declarative `replayKey` (`true` or `{ from: [...] }`) into a function (`26-json-workflow-runtime` § Replay keys).

## Recording and replay

**Recording.** On successful return, `execute()` records the step's output, its input hash, and the items it appended to its context's item log through its lane. Each lane's record also feeds its parent lane's, so a composite step's entry holds everything appended beneath it on the same context.

**Replay.** Before dispatch, `execute()` looks the key up:

1. If an entry at that key matches the `stepId`, `kind`, and input hash, the interpreter restores its items through the step's lane and returns the recorded output. It emits `step_replayed` and repairs missing named display completions as `item_appended`. With `emitItemsOnReplay`, it re-emits every recorded completion.
2. If an entry exists but diverges, it is discarded and the step runs fresh. A diverging path entry also discards every entry beneath it (paths starting with `<path>/` or `<path>[`): the subtree belongs to a run that no longer exists. A diverging `key:` entry discards only itself.
3. If recorded items no longer parse through the context's item schemas, the step runs fresh rather than half-replaying its history.

**Replay happens at the coarsest completed granularity.** A composite step is an ordinary step — the hydrator builds `sequence` as a `runCode` — so a parent that finished records its whole subtree's output and items, and a resumed run replays the parent without descending. Divergence detection therefore catches a changed step *at* a recorded path, not a changed step *beneath* one: a host that edited a workflow clears rather than resumes (`harness.clearCheckpoint`).

### Failed parallel paths

A `settle` step takes a path's failure as its result. If the turn parks or its process ends before the step completes, running the failed path once more could repeat its side effects and give the step a different answer. So the failure is recorded when it happens, at `<path>/!rejected` with kind `inParallel:rejected` and the hash of the path's input. A resumed run that takes the entry fails the path with the recorded error, without running it, and skips the paths that depend on it as before. With `onFailure: 'hold'` the path's own record says where it stands instead (`03-control-flow` § Open Graphs): a resumed run finds it held, completed by a decision, or set to run again. The error in it is recorded the same way. One that holds a live object, such as `model_parse_error`, still holds the path: after a `deny` the merge gets a `step_failed` whose `cause` has the error's message, and its kind as `name`.

- The recorded error keeps its `NoeticError` kind and fields. An `Error` inside it comes back with its name, message and cause.
- Like any entry, the record carries the connections and lasting effects of the steps beneath the path, so a replaced connection discards it (`35-connections` § Durability).
- Not recorded: a cancelled path, an error that ends the turn, a path of an aborted turn, a path cut off by `harness.close()` (next point), a step marked `durable: false`, and an error that holds a live object, such as `model_parse_error`. Such a path runs again.
- `harness.close()` ends the event stream a wait listens on, and may cut off a call in flight. A path that loses a connection to it has no result, so the `settle` step does not merge: it stops the turn, as mode `all` does, and a resumed run runs the path again. Long operations and ACP sessions on sibling paths are left running for that run to pick up; a run no later process continues, one without a ledger or a recipient invocation (§ Durable recipient invocations), cancels them.
- When the `settle` step itself fails, because its merge function throws or a failed sibling of the step cancels it, its records are dropped, so a retry runs every failed path again. They are kept when the whole run was aborted (which is also how a turn parks), when an error ended the turn, and when the step completed without being recorded.

### What must not be memoized

- **`schedule`** — replaying its output would collapse a schedule into a value.
- **Steps marked `durable: false`** — see above.

## The run baseline

The checkpoint and the ledger divide the work. The ledger records what each finished step produced, including the items it added to history; the checkpoint records where the run started from.

A `CheckpointSnapshot`'s `itemLog` and `occurrences` are the run's **baseline**: the item log and dispatch counts as they stood when the outermost `run()` on the context began. Everything else in the snapshot — layer state, channels, `ctx.state`, usage — is live, captured at each checkpoint, because replay does not redo those: a replayed step neither folds into layers, nor writes state, nor spends tokens.

- **Run start.** When the outermost `run()` on a root context begins, the context fixes its baseline and queues a checkpoint. A run whose first step dies still leaves a snapshot to restore.
- **During the run.** Every completed step checkpoints its root — including steps on `inParallel` paths and `spawn` children, whose contexts checkpoint through their parent. Captures for one execution are serialised, so an older snapshot can never land after a newer one on a networked adapter.
- **A run that finishes** becomes the next run's starting point: the context drops its baseline, checkpoints the live log and counts, and — once that snapshot has landed — drops every positional ledger entry, which no later resume can reach. `key:` entries stay.
- **A run that fails** keeps its baseline and its ledger: it is what a resume repeats.

Restoring therefore stands the context where the interrupted run began, and re-running the same step on the same input replays every recorded step — each putting its items back on the log in order — and continues live from the first one that was not recorded. Because history is rebuilt from the ledger rather than read from the snapshot, it is correct on every context: an `inParallel` path or `spawn` child, whose log the snapshot never held, and a root whose latest snapshot failed to save.

The ledger and the snapshot are separate writes. A crash between a step's ledger append and the checkpoint after it replays that step with its items (from the entry) but without the layer folds and usage it produced (from the snapshot that did not land). The gap is one step wide.

## Model-loop rounds

One `callModel` step can run many rounds — the model asks for tools, the harness runs them, the model answers again. The step records only when the loop ends, so the loop records each finished round itself (`harness/model-rounds.ts`) under `<step path>/round#<n>`, with kind `callModel:round`, the step's input hash, and an output carrying what the round added: the model's output and tool-result items, the conversation input entries they became, and the round's usage and cost. Items the round appended to the item log (messages injected between rounds) ride in the entry's `items`.

A resumed loop replays rounds in order and stops at the first one it does not find; every round after that runs live, because a recorded round belongs to the conversation the earlier recorded rounds built. A replayed round runs none of its tools and adds its recorded usage to the step's response — it was paid for once. When the step finishes and records, its rounds are pruned with the rest of its subtree. A `durable: false` step's rounds are not recorded.

A round records while it streams, too. Each time the stream finishes an output item (`response.output_item.done`), the loop records the round as `cut` at the same key: the items the round has so far, the conversation input the round began with, and no usage, since the provider reports none until the response ends. The round's own record replaces it. A cut record is dropped when the loop rejects the round, whether it asks again or gives up, and when the round ends the loop, which the step's own record covers; otherwise a retry would get back an answer the step went on to reject. Once a stream fails, the call writes no more cut records.

A resume that finds a cut round goes on from its items:

- With function calls among them, it runs those calls, records the round, and asks the model again. The tool round adds each call with its output to the conversation, as it does for a round that finished, so the model is asked what an uninterrupted run would ask.
- With an assistant message and no function calls, the message is the answer and the loop ends. A stream cut between a message and the function calls after it ends the loop on that message.
- With neither, such as a lone reasoning item, there is nothing to go on from: replay stops and the round is asked again.

The items a resume goes on from are not made again, and they keep their ids. A tool call that finished before the host died is not run again either (§ Tool calls in a round); the one that was running is (§ The side-effect boundary). When a round records, the record of the round after it is dropped: it can only be left from an earlier attempt of the same step, such as a steering retry, and replay stops at the first missing round.

Each record that lands emits `{name}:model_round_recorded` with `{ round, itemIds, done }` (`08-runtime` § Framework Events): `itemIds` are the ids of the items the record holds, and `done` is false for a cut round's record. A resume will not make an item listed in a landed record again, unless that record is later dropped as above. `model_call_completed` and `model_call_steered` fire before the round records, so they are not that signal.

A round the loop rejects and asks again (`02-step-variants` § Limits and recovery) is not recorded on its own, yet the provider billed it. Its usage and cost ride in the record of the next round the loop goes on from, so a resume that replays that record still counts them. A step that throws charges its context with every round it paid for, recorded or not, so a failed run reports its whole bill. A retry in place replays the recorded rounds on that same context, so the harness remembers, in memory, which recorded rounds a failure charged, and their replay counts nothing. A new harness resuming from storage starts from the restored context, which never saw that charge, so its replay counts them as usual.

An abort that lands mid-call is not a round: the step surfaces cancellation, and the round is not recorded. Items it finished before the abort keep their cut record, so a later resume goes on from them.

## Tool calls in a round

A round can ask for several tool calls, and the round records only once all of them are done. So each call is recorded as it finishes, under `<step path>/round#<n>/call:<callId>`, with kind `callModel:call`, a hash of the call's name, its arguments and the step's input, and the result the round went on with: the output, the structured result, whether it was an error or was approved, and the id of the result item it appended. The structured result is stored only where the output does not already say it (as its text, or as its JSON), so a record is about the size of the result and one up to the entry cap fits. A result over the cap is not recorded and its call runs again on resume; the ledger warns once per execution (§ Retention).

A resumed round walks its calls again in order. A call with a record goes on with the recorded result and its tool does not run; `tool_call_completed` carries `replayed: true`. The result item it appends has the id it had the first time, and a tool with a `ui` draws the call and its result again, since the process that resumed starts with an empty surface. A call whose name or arguments differ from the record is not the same call and runs. The round's own record, when it lands, prunes the call records beneath it, and drops the next round's record together with the calls recorded beneath that: they belong to the conversation an earlier attempt had.

The record holds the output text and the structured result, never what the tool's `toModelOutput` made of them (`02-step-variants` § What the model is given). A replayed call is passed to `toModelOutput` again with its recorded result, so the model is given what it was given the first time. A round that finished records the conversation entries it added, the model's copy of each result included, and replays them as they were.

A replayed call also drops what its first run may have left in storage, its intent and its answered hold. A host can die after it records a result and before it removes them, and the record is what says the call is done.

Every model tool call also gets an **idempotency key**, `<execution>:tool:<step path>/round#<n>:<callId>`, as `ToolExecutionContext.idempotencyKey`. It is the key connection tools send (`35-connections` § Durability). The call id comes from the model's item, which a resumed round keeps, and the step path and round number are the same on a resume, so a call made again carries the key it carried the first time. The path and round are in the key because a call id is only as unique as the provider that made it up: one that numbers its calls from `call_1` in every response would otherwise give two different writes one key. A run with no ledger has no path, and its key is `<execution>:tool:<callId>`. A tool run by an `invokeTool` step gets a key too, `<execution>:tool:<the step's ledger path>`, which a resumed step repeats.

**Which calls a resume brings back.** `harness.recordedToolCalls(executionId): Promise<RecordedToolCall[]>` reads an execution's ledger from storage and lists every tool call whose request it holds — a `function_call` item in a completed step's items, or in a round record's output or appended items — in record order. Each is `{ callId, name, path, settled }`: `path` is the entry that holds the request, and `settled` is true when the call's result is on record too (a `function_call_output` in the same entry, or a call record beneath the round), so a resume replays it and the tool does not run. An unsettled call is the one that was running when the host died: a resume has no result to replay for it, so it runs again with its idempotency key — or, for a `durable: true` tool, is held for a person, and a call that needs approval waits for one. A call id is matched within the entry that holds it, since a provider may reuse ids across responses. A step recorded under a `replayKey` replays from `key:<key>`, so when it records, what recorded beneath its positional path (its rounds, their calls, its child steps) is dropped, and its calls are listed once, under the key. The list is empty without durable storage. When a run finishes and its snapshot lands, its positional entries are dropped, but `key:` entries stay for a later run on the same context to replay, so their calls stay listed until `clearCheckpoint`. A host that keeps its own journal of tool traffic uses it to append nothing a resume already brings back; with rounds and calls recorded, such a journal has nothing left to add.

Together these bound what a crash can repeat to the one call that was running, and give that call the means to land once: a tool with a lasting effect passes the key to whatever it writes to.

**`durable` on a tool** says how its calls behave on resume, as it does on a step:

| `durable` | Result recorded | A call that was running when the host died |
|---|---|---|
| unset | yes | runs again, with the same key |
| `true` | yes | is **held** as `outcome` until a person answers (`08-runtime` § Held tool calls) |
| `false` | no | runs again, as does every call of that tool in a resumed round |

A `durable: true` tool writes an intent record, `execution:<root id>:intent:<callId>`, before its body runs, and drops it once the call's result is on record. A resumed round that finds the intent with no result knows the call started and cannot know whether its effect landed, so it does not run the tool: it holds the call. The answer is an output ("it landed, and this was its result"), `allow` ("run it again", with the same key), or `deny`/`guide`. A result too large to record keeps the intent, so a resume asks rather than repeats.

## Storage is the only record

Durability never leans on what a harness holds in memory. Everything that decides how a run or a session resumes is read from storage at the moment it is needed, so a harness that served the last run and a harness built a moment ago behave the same:

- **A run retried in place.** When a run starts on a context whose last run never finished, the context rebuilds from storage before the run begins: its item log and dispatch counts from the stored snapshot's baseline, its replayable entries from the stored ledger. A retry on the same context object therefore replays exactly what a new harness's `restore` would. Without a stored snapshot (its save failed), the baseline the context fixed when the failed run began stands in.
- **Sessions.** Every turn reads the thread's history and in-flight turn from its stored record; seeding history and settling a turn's usage are read-modify-writes of that record. A harness keeps no thread history of its own while durability is on.

Memory holds only what the current dispatch is doing, and copies of stored values that sync reads need (`getUsage()`), refreshed whenever the record is read or written.

## Usage on replay

Replayed work keeps its figures and costs nothing now, so usage reports both. `tokens`, `usage`, and `cost` are what the work cost — replayed steps contribute their restored or recorded spend, so budgets such as `until.maxCost` stop a resumed run where an uninterrupted one would. `billedCost` is what was actually paid now: an `LLMResponse` reports `cost` less what its replayed rounds supplied, a `Context` counts only this attempt's live calls (a restored context starts at 0), and `HarnessResponse` and `SessionUsage` carry the same split. A charge recorded with `recordUsage` is billed at its `cost` unless it gives a `billedCost`.

A model call cut off with the run is not in the ledger, but its bill is not lost: its dispatch record is held as `heldCost` until reconciliation settles it into `cost` and `billedCost` (`23-durable-execution` § Paid dispatches).

Session totals add each turn's increase in usage rather than its context's totals, because a resumed turn's context starts with the spend its cut-off attempt left in the snapshot.

## Sessions

`harness.execute()` runs each turn of a thread on a fresh execution. With durability on, each thread keeps a stored record under `session:<threadId>` (`runtime/durable/session-store.ts`): the history after the thread's last finished turn, what its turns have spent, and the turn in flight.

- Every turn reads the thread's history from the record. `seedSessionHistory` writes to it.
- Before a turn runs, the record names the turn's execution and the ids of the messages it delivers, and adds the execution to `executions`: every execution the thread began, which `forget` and the thread's trail read (`23-durable-execution` § Forgetting).
- A leased turn saves its baseline before any step can dispatch. When a turn finishes, the thread atomically stores the history and delivery receipt and clears the active turn. Its checkpoint and ledger are discarded only after that commit. A lost commit acknowledgement is checked against the stored receipt.
- A turn that begins on a JSON workflow stores the workflow's source under `execution:<id>:flow`, and its record names the version and the source's hash (`23-durable-execution` § Stored flows).
- When a turn is cut off, its record stays. If the same message ids arrive again — a host with at-least-once delivery re-sends what it never saw answered — the turn resumes on its recorded execution: finished steps replay and the turn continues. A turn whose record names another version than the harness's, and that stored its flow, runs that flow rebuilt, so every entry's path and input hash (§ Identity) are the ones recorded. Different messages, except on a harness that is closing (`27-acp-agent-steps` § Session reuse and lifetime), abandon the cut-off turn: its checkpoint is cleared, an ACP agent it left running is stopped (`27-acp-agent-steps` § A local agent outlives its host), and they start a fresh turn. A message of the abandoned turn that is delivered again later, or while the turn that abandons it is still waiting to start, belongs to no turn any more: it runs as a new one.

- A steer (`08-runtime` § Steers) sent while a turn runs is kept in the record until the turn ends. The next turn to start — a resumed one included — puts kept steers back in the queue. A steer whose items are already in the conversation, because a replayed round or step applied it, is taken off the queue without being applied again; a text steer's item id is `steer-<messageId>` for this check. An ACP step offers a kept steer to its agent again under the message's id, and the keeper answers for one already sent (`27-acp-agent-steps` § Messages for a running step). The entry of a step names the steers taken by it or beneath it (`steers`, message ids), and replaying the entry takes them off the queue: a spawned child's conversation, where one may have gone, does not come back. When a turn ends, a queued steer already in the conversation is taken off the queue, the record keeps only the steers still queued and those another harness stored that this one never saw, and a turn that takes a kept steer as its input drops it from the record. A turn that stops, parks, is cut or is stuck names the steers it had taken (`turn.takenSteers`): resumed, it may need them again; aborted, or replaced by another turn, they go with it. A steer rewritten by an `onSteer` or `onItemAppend` layer has new item ids, so after a crash in the step that took it, it can be applied twice.
- A host resuming a turn after its sending connections are gone can pass `keptSteers: 'drop'` through `execute()`, `wake({ options })` or `turnOptions`. The turn clears those steers in the write that records its start, using the lease's term when held. Once the write succeeds, it emits `{name}:steer_dropped` with `{ messageId, reason: 'kept_steers' }` for each removed steer that was absent from the saved conversation. Steers already recorded can still be replayed. Ordinary queued messages, messages still in the live queue, and messages this harness saved for a parked turn stay eligible for delivery. Use the default `'apply'` when retrying a turn whose sending connections are still live. A steer waking a parked turn supplies the wake options. An automatic wake in the same harness carries forward the parked turn's options.
- `getStoredThread(threadId)` (`08-runtime` § AgentHarness) answers what the record holds without the host reading it: `undefined` when the thread has no record, otherwise `{ threadId, hasHistory, turn?, paths? }`, `turn` the stored turn as `turnOptions` sees it and `paths` those of its open graphs. A host that keeps its own copy of the conversation seeds history (`seedSessionHistory`) only when the thread has none stored.

Resuming a turn therefore requires the host to pass stable `messageId`s to `execute()`.

A thread also remembers its last 20 finished turns: the message ids each delivered and the answer it gave. A message delivered again after its turn finished — a queue that delivers at least once, a webhook the sender retried — is answered with that turn's recorded answer and nothing runs. `getAgentResponse()` resolves with `replayed: true`, the recorded `text`, and the thread's history as `items`; the runner emits `{name}:turn_replayed`. Only a message given a `messageId` can be recognised; one left to a generated id is always new.

Deliveries to a thread are taken one at a time, so two arriving at the same instant cannot each miss the other. A message delivered again while the harness already has it in hand is dropped: its turn is running or about to resume, it is queued to run, or its turn finished and the runner has not gone idle yet. A turn that is only on record, left cut off by an earlier host, does not count: a message of it that arrives while the runner starts another turn is queued behind that turn. Queuing it would run the same message as a second turn once the first ended. The caller's `getAgentResponse()` resolves with the answer of the turn that has it.

A message is never run again unless it is delivered again. Delivered again after its turn ended without finishing, it runs:

| How its turn ended | What a redelivery does |
|---|---|
| Finished | Answered from the record. Nothing runs. |
| Abandoned by different messages, replaced by an `interrupt`, or settled with `abandon` | Runs as a new turn, on the history the thread has by then. |
| The turn failed | Resumes the turn, until different messages abandon it. |
| `abort()` while the turn ran, on storage with `swapGuarded` | Runs as a new turn: the abort took the turn off the record, so steps that had finished run again. |
| `abort()` while the turn ran, on any other storage | Resumes the turn, until different messages abandon it. Steps that had finished do not run again. |
| `abort()` of a turn an earlier host left cut off, on storage with `swapGuarded` | The turn's next resume ends it with `cancelled`: a wake, or the redelivery itself. A later redelivery runs as a new turn. |

## The side-effect boundary

Replaying an output replays a step's **value**, not its **effect**. A `runCode` step that wrote a file, or an `invokeTool` step that opened a PR, returns its recorded output on replay while the effect is not redone — correct only if the effect was durable when it happened.

Within a model loop, a recorded round's tools do not run again, and neither does a call that finished in a round that was cut off (§ Tool calls in a round). The one call that was running when the host died runs again on resume, with the idempotency key it had before. Core cannot know whether that call's effect landed. A tool whose duplication matters either passes `idempotencyKey` to what it writes to, or declares `durable: true` so the call is held for a person instead of repeated (§ Tool calls in a round). A call an ACP agent was waiting on is not repeated unless its tool is `durable: false` (`38-acp-tools` § Handing a call over).

## Interaction with context layers

Layer state is captured live and replayed into `layerStateStore` on restore. A replayed step therefore **bypasses the layer lifecycle** — no recall, no store, no append pipeline. Re-running `store` hooks against restored state would double-fold every observation the interrupted run already folded.

## Retention

Bounds are configured on the harness and validated at construction — a non-positive cap is a `NoeticConfigError` (`STEP_LEDGER_RETENTION_INVALID`), never a silent "records nothing":

```typescript
interface StepLedgerRetention {
  /** Largest entry, in UTF-8 bytes of the JSON of its output plus items. Default 128 KiB. */
  maxEntryBytes?: number;
  /** Most live entries per execution. Default 1000. */
  maxEntries?: number;
}

new AgentHarness({ /* … */ environment: { storage: { adapter, stepLedgerRetention: { maxEntries: 5e3 } } } });
```

`Infinity` on either axis disables that cap.

1. **Per-entry size.** Output, items, and named layer state all count toward `maxEntryBytes`. An entry over the cap runs again on resume. The cap is decided from `String.length`'s 1–3 bytes-per-code-unit bracket, so the common cases never encode the payload just to size it. An output that does not survive `JSON.stringify` at all is treated the same way.
2. **Live entries.** Once `maxEntries` are live, nothing more is recorded. A resume walks the run from the top, so the head of the ledger is what it reads first: keeping the head and dropping what follows keeps every replayed value consistent with the ones before it.
3. **Pruning.** When a step records, every entry beneath it is deleted: a resumed run replays the parent without descending, so they will never be read. The live count therefore tracks the open part of the run — the in-flight frontier and the finished siblings along it — rather than its length, and a parent may always record, since it frees its children.

**Results of an open graph's paths.** The record of a path of an open graph says that it is done (`03-control-flow` § Open Graphs), so its result has to be there for as long as the graph is. Such a result is recorded whatever its size, and takes no room under `maxEntries`. When storage refuses it twice, or JSON cannot carry it, the path is held in place of done, and a person can complete it with an `output` that fits. An entry from further within the path, a step's or a model round's, that storage refuses twice holds the path as well, before anything after it runs: cutting the turn would only run the step again, to be refused again. Whatever else ran in the path ends as it does when a sibling fails. (The exception is a tool call that an ACP step with a `replayKey` serves its agent: that still stops the turn.) What a step with a named context gave, in such a path, is recorded whatever the caps too, since the path's result cannot be recorded without it; under `maxEntries` it does take room. Three things still have a done path run again: a path whose step is not recorded, or in which a step that uses a named context is not (`durable: false`, or a `replayKey` that throws), which has no result on record; a change to whether the path declares `dependsOn`, which changes its input and with it the replay key; and a connection whose earlier use cannot be replayed, which discards what the run recorded since (`35-connections` § Durability).

A pruned entry leaves a trail mark: its path, step id, kind, time, term, holder, flow version and receipt, without its output or items (`23-durable-execution` § The trail). Marks are never read on resume and do not count toward `maxEntries`.

Every degradation reduces to one thing: a step with no entry re-runs. That costs work and repeats the step's effects, but never replays a value that disagrees with the recorded run. Retention is observable — `StepLedger.stats` counts what was recorded, dropped (oversize, unserialisable, full), and pruned — and the first drop of each kind warns. The result of a path of an open graph is the exception: when it cannot be stored, the path is held with the reason, and no drop is counted.

## Clearing a ledger

`harness.clearCheckpoint(executionId)` discards the snapshot **and** every ledger shard; trail marks stay. It also deletes the flow the execution's turn stored (`23-durable-execution` § Stored flows). A harness that names a `version` does not need a clear when the flow changes: a turn that began on a JSON workflow resumes on that workflow, and any other resumed turn keeps what matches and stops as stuck rather than redo a recorded effect (`23-durable-execution` § Versions). Hosts need it when the workflow changed (see "coarsest completed granularity" above) and when an execution is abandoned; `CheckpointStore.clear` alone strands the ledger's shards.

## Schema

The ledger lives under its own keys, outside `CheckpointSnapshot`. The baseline semantics of the snapshot's `itemLog` and `occurrences` are `CheckpointSchemaVersion` 3 (`23-durable-execution` § Version history).

## Test plan

- Loop body: crash mid-loop on one harness; a new harness over the same storage replays every finished iteration and sends the cut-off iteration exactly the history it was sent before.
- A run that dies on its first step can be restored.
- A new question on a restored context runs fresh, and the item log holds every turn once.
- A recorded step whose input changed runs fresh.
- An `inParallel` path resumes with its own history.
- Snapshot writes failing mid-run: the resumed call still sees the full history.
- A retried transient failure inside a loop leaves the run where a resume expects it.
- A cost budget and `ctx.state` carry over a resume.
- A finished run leaves no positional entries; `durability: false` writes nothing to storage and restores nothing, even with an adapter and a store.
- A failed run retried on the same context rebuilds from storage and replays like a new harness.
- Usage on replay: `cost` keeps the work's cost; `billedCost` counts only what was paid now.
- Two harnesses taking turns on one thread both read its history from storage; a seeded history is stored.
- Model loop: a tool loop cut off mid-round resumes on a new harness with every finished round replayed, every tool run exactly once, and replayed usage counted; a `durable: false` step records no rounds.
- Model loop: a round cut mid-stream resumes from the function calls it finished without asking that round again, and sends the model the input an uninterrupted run would; a cut answer ends the loop; a cut with nothing to go on from is asked again; a rejected round, retried or given up on, leaves no cut record; a retry after the step fails past the loop asks the final round again; each round the loop goes on from emits `model_round_recorded` once its record lands.
- Model loop: a round rejected and asked again counts in the response; its bill survives a resume in the next round's record; a failed step charges every round it paid for, a round whose record did not land included, and a retry in place counts each recorded round once.
- Sessions: a new harness continues a thread with its history; a re-delivered cut-off turn resumes on its execution; a different message after a cut-off turn starts fresh.
- Path dependencies: completed paths replay by id, in any order; a failed `settle` path stays failed and its dependents stay skipped; a `settle` step whose merge threw runs its failed paths again.
- Static inParallel: 5 paths, crash with 3 complete; resume replays 3, dispatches 2.
- Divergence: an entry at a path whose `stepId` changed is discarded with its subtree.
- Concurrent ordinal stability: concurrent `execute()` calls on one context get the same paths whichever settles first, and a resume replays both.
- Layer non-double-fold: layer state after resume equals layer state before the crash.
- Retention: defaults per axis; `Infinity` accepted; non-positive or `NaN` caps throw at construction; byte cap boundary at N−1 / N / N+1 and for multi-byte payloads; recording stops at the live cap; pruning frees the cap; a resumed ledger never reuses a sequence number.
- `durable: false` writes no entry and re-runs; a durable child under a non-durable parent still replays; `replayKey` hands each worker its own batch's output; a throwing `replayKey` skips the ledger without failing the step; `schedule` resolves no key.
- `harness.clearCheckpoint` removes the snapshot and every shard.
- Ledger entries with no snapshot restore a context with the original id; no snapshot and no ledger restores `null`; an unknown snapshot version throws `CHECKPOINT_SCHEMA_MISMATCH` even with a ledger.

## Durable recipient invocations

A channel route can use a dedicated recipient session with its own history, lease, and lifetime. A context address includes account, workspace, agent, conversation, name, and generation. An ephemeral context uses its invocation ID as the generation. Each revision pin identifies the compiled entry graph and remains stable across replay.

A workflow enters a persistent peer through a durable channel route. `StorageAdapter.swapGuarded` checks the caller's lease, expiry, and cancellation when the mailbox accepts its send. The mailbox owns delivery after admission, and intake checks the mailbox claim. An explicit turn abort records the cancelled execution in its lease before returning. Cancelling a branch records its dispatch path and closes admission from that branch and its descendants. The next holder preserves both kinds of cancellation during recovery.

Ordinary `spawn` keeps named logs and layer state within the child execution. The caller's checkpoints keep that private state while the same inline child can resume.

Root named steps rewind managed layer state and history when a handled failure releases the namespace to another step. A leased named step exposes `ctx.layerStorage` for explicit storage effects. The handle checks its originating step and lease when each write commits. The `init` handle accepts writes only during initialization.

A fenced step receipt commits its reply to the named history. On restart that history is available before the workflow revisits the step. Only a matching replay contributes the earlier step result to the workflow's response. When input changes, keep the committed reply in its original namespace and run the step on the new input.

The host registers a durable sweep before intake. The sweep keeps running while admissions are enabled or accepted work remains, even when a scan finds no runnable turn. For a route that supplies its own entry harness, `contextInvocations(harness, ensureWake).next(threadId)` identifies the saved revision. Each session commits history and the outcome receipt under one writer lease. Replay uses the same child execution. Parent apps can link their progress stream to that execution ID. Delayed handoff still finds the terminal fence after `prune()` removes the reply text, usage and failure. Forgetting the context leaves a retired-generation marker, so reusing the name requires a new generation.

A receipt tells a host what to do with the run without opening its turn. `waiting: true` marks a `running` invocation with nothing to do yet: it is parked and neither an answer nor its deadline has come, it was cut off and its back-off is not over, or it is stuck until the host settles it. A run is not waiting once one of its held calls has an answer it has not read, whether or not anyone woke it, nor once it is cancelled, since the wake that finds it is what ends it. A sweep that names runs skips the waiting ones: a named wake ignores back-off. `usage` holds the tokens the run had spent when it last parked, was cut off or ended, so a run withdrawn while parked keeps its figure. A `failed` receipt has `failure`, the kind of the `NoeticError` or the code of the `NoeticConfigError` that ended it, when one did. An error's message is never stored in a receipt, because it can hold the recipient's private data.

## Connection Steps

`call` and `wait` steps (`35-connections`) write a **pending entry** before
they reach a server: the call's idempotency key, the connection's identity,
and once known the task, the lease, the start cursor and the deadline. Against
the same identity, a pending read can retry, a known task can be awaited,
and a `once` write can recover its original outcome with the same key.
An unresolved write without a safe way to recover raises
`connection_outcome_unknown`. Against a replaced connection, recorded results describe a
world that is gone, so the connection's determinism decides: discard the
ledger from the first step that used it and run live from there (after a reset
when called for), or stop with `connection_resume_refused`
(`35-connections` § Durability). Everything after that point runs live too,
model rounds included. Binary outputs are blobs in the artifact store
(`08-runtime`), so screenshots do not hit the entry size cap. Pending entries
are specific to connection steps; other tools keep the at-least-once behavior
in § The side-effect boundary.

A wait that saved a match before its step finished checks that event against
the current filter when it resumes. A match the filter still accepts can
complete after the deadline. If the filter rejects it, a durable stream
replays from the original cursor within the original deadline. A wait without
a replayable starting cursor reports `connection_outcome_unknown` instead.
A pending `around` records the wait's path, input hash, and declared child
shape before running. Each descendant pins its path, input, and resolved
ledger key to its parent's dispatch order before it can run, including steps
built at runtime. Recovery refuses to run an action whose recorded identity
cannot be matched.

## Future Considerations

- **Mid-item resume.** A resume goes on from the last item the stream finished; an item cut off part way is made again. Providers that expose resumable streams would let a round resume where its stream stopped.
