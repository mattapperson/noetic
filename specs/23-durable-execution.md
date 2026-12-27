# Durable Execution

> **Depends On:** `07-context-and-event-log` (Context, ItemLog), `08-runtime` (AgentHarness, SubprocessAdapter, StorageAdapter), `21-tasks` (planner/implementer subprocess pattern), `22-cli-architecture` (CLI subprocess wiring)
> **Exports:** `CheckpointSnapshot`, `CheckpointSnapshotSchema`, `CheckpointSchemaVersion`, `CheckpointStore`, `createCheckpointStore`, `FrontierFrame`, `CwdSnapshot`, `ItemLogSnapshot`, `PendingAskUserSnapshot`, `RestoreContextOptions`, `createFileStorage`, `DurableOutboundQueue`, `createDurableOutboundQueue`, `reattachLiveChildren`, `PendingSpend`, `SpendSettlement`, `SpendKind`, `ReconcileSpendOptions`, `WriteOffSpendOptions`
> **Source of truth:** `packages/core/src/runtime/checkpoint-store.ts`, `packages/core/src/runtime/durable/harness-checkpoints.ts`, `packages/core/src/runtime/file-storage.ts`, `packages/core/src/types/checkpoint.ts`, `packages/core/src/runtime/durable/spend-log.ts`, `packages/core/src/harness/spend.ts`, `packages/core/src/harness/model-price.ts`, `packages/types/src/types/spend.ts`, `packages/core/src/adapters/node/durable-outbound-queue.ts`, `packages/core/src/adapters/node/agent-ipc-{client,server,protocol}.ts`, `packages/cli/src/cli/reattach-live-children.ts`
> **Docs:** `packages/web/content/docs/framework/durability.mdx`

---

## Overview

Hosts crash. Tabs close. Users `kill -9` the TUI. The long-running children those hosts launched — planner subprocesses, implementer worktree agents, custom out-of-process sub-agents — keep running. Durable execution is the contract that lets a restarted host rediscover those children, rebuild the parent context they belong to, and resume as if nothing happened.

Four subsystems participate:

1. **Checkpoint store** — `harness.checkpoint(ctx)` serialises the execution's frontier, layer state, cwd, ask-user queue, item log, and the stored state of the channels it used (see `06-channels`, Lifecycle) to a `StorageAdapter`. `harness.restore(executionId, opts?)` reverses it, with `opts` carrying back the host wiring a snapshot cannot serialise.
2. **Subprocess adapter durability** — `adapter.listLive()` and `adapter.reattach(handleId)` persist and recover the handle manifest for every child the adapter launched.
3. **Durable IPC** — `DurableOutboundQueue` numbers every outbound IPC frame with a monotonic seq, persists them through a `StorageAdapter`, and resumes from the client's last-acked offset on reconnect. Protocol v2 frames (`durable`, `durableResume`, `durableAck`) carry the wire envelope.
4. **Spend log** — a record of every paid provider call, written before it is sent, so a call cut off by a crash or a cancel is settled at its real cost later, or held at a bound until it is (see § Paid dispatches).

Durability follows storage. A zero-config harness has no storage adapter, so every surface is a no-op and behaviour is ephemeral. A harness given `environment.storage.adapter` gets a `CheckpointStore` over that adapter by default, so a later harness built over the same storage resumes this one's executions — step-level resume (`23a-step-level-resume`) included — with no further wiring. The harness option `durability: false` turns every durability surface off, keeping the adapter for layer persistence only. Durability never leans on in-memory state: a run retried in place and a session turn read what storage holds (`23a-step-level-resume` § Storage is the only record). A CLI configured with `createFileStorage({root: '~/.noetic/checkpoints'})` and `createLocalSubprocessAdapter({storage: fileStorage})` gets full durable execution.

## `CheckpointSnapshot` schema

```typescript
const CheckpointSchemaVersion = 3;

interface CheckpointSnapshot {
  schemaVersion: 3;
  executionId: string;
  threadId?: string;
  resourceId?: string;
  frontier: FrontierFrame[];
  layers: Record<string, unknown>;        // layerId → serialised state
  cwd: CwdSnapshot | null;
  askUser: PendingAskUserSnapshot[];
  itemLog: ItemLogSnapshot;               // the run baseline — see below
  occurrences: Record<string, number>;    // dispatch counts at the same moment
  customItemTypes?: string[];             // custom item types the context accepted (spec 34)
  keysByPlace?: boolean;                  // the calls of code are keyed by place; absent from an earlier release (spec 35 § Durability)
  state?: unknown;                        // ctx.state, when it survives JSON encoding
  usage?: { tokens: TokenUsage; cost: number };
  channels?: ChannelSnapshot[];           // stored state of channels the execution used; topics skipped
  capturedAt: string;                     // ISO-8601
}

type ChannelSnapshot =
  | { name: string; mode: 'value'; value?: unknown; hasValue: boolean }
  | { name: string; mode: 'queue'; capacity: number; queue: unknown[] }; // oldest first

interface FrontierFrame {
  stepId: string;                         // points at a registry entry
  input: unknown;                         // serialisable input to the step
  state?: unknown;                        // optional per-frame state snapshot
}

interface CwdSnapshot {
  current: string | null;                 // active cwd
  previous?: string | null;               // enables `cd -` parity after restore
}

interface PendingAskUserSnapshot {
  id: string;
  input: unknown;                         // AskUserInput payload
  createdAt: number;                      // epoch ms
}

interface ItemLogSnapshot {
  items: unknown[];                       // re-parsed via ItemSchemaRegistry on load
}
```

`schemaVersion` is a literal, not a range. `restore()` validates the observed version via the Zod schema; a mismatch surfaces `NoeticConfigError` with `code: 'CHECKPOINT_SCHEMA_MISMATCH'` and a hint pointing to `CheckpointStore.clear()`. Future bumps must enumerate a migration path; the framework does not silently coerce.

Version history:

- **v2 → v3** — `itemLog` holds the run baseline (the log when the run in flight began) instead of the log at capture time, and `occurrences` records the dispatch counts from that same moment. A resumed run's replayed steps put their items back (`23a-step-level-resume` § The run baseline); a v2 log already holds them, so restoring it would duplicate history. No migration — discard and start fresh.
- **v1 → v2** — built-in layer ids changed (`working-context` → `scratchpad`, `static-content` → `instructions`, `observational-context` → `observations`, `file-reference` → `filesystem`, `history-window` → `history`, and `durable-task-state` → `task-state`). `layers` is keyed by layer id, so a v1 snapshot carries state under ids no current layer reads; restoring it would silently drop that state. No migration — discard via `CheckpointStore.clear()` and start fresh.

`frontier` is intentionally permissive: frame `state` is `unknown` because each step's state is user-defined. Callers that need specific shape guarantees parse at the call site.

`layers` is keyed by `layerId`; `restore()` re-inserts each entry into `harness.layerStateStore` under the original `executionId` so projections observe continuity. Layers that didn't publish state at snapshot time are absent from the record (not `null`).

`itemLog.items` is serialised as `unknown[]` and re-parsed on load via `harness.itemSchemas.parseMany(...)` — the same gate production traffic passes through, so extension item shapes are validated identically.

`itemLog` and `occurrences` are the **run baseline**: the item log and dispatch counts as they stood when the outermost `run()` on the context began, or the live values when no run is in flight. `layers`, `channels`, `state`, and `usage` are live. Replay rebuilds the rest of the log from the step ledger, while it redoes none of the live parts — see `23a-step-level-resume` § The run baseline.

## Checkpoint lifecycle

### Firing boundaries

`harness.checkpoint(ctx)` fires automatically:

1. **Run start** — when the outermost `run()` on a root context begins, after the context fixes its baseline. A run whose first step dies still leaves a snapshot.
2. **Post-`execute()`** — after each step completes, anywhere in the tree. `inParallel` paths and `spawn` children checkpoint through their parent to the root, so their usage, state, and layer folds roll into what a resumed root restores.
3. **Post-`runAppendPipeline`** — after the append pipeline resolves. Layer state can mutate as items land, and the snapshot must follow that mutation.
4. **Run end** — when the outermost run finishes, capturing the live log and counts as the next run's starting point. A run that fails skips this, so its start stays the resume point. A step that a failed run left going does not hold its end up for the turn that is resumed on the same harness: that is a run of its own, with a start of its own, and what the first one left is over. It can start or send nothing more, and its result is not recorded.

Ask-user enqueue is the host's boundary: the code-agent host pushes pending prompts through the store. `detachedSpawn()` is not a boundary — a `DetachedHandle`'s settle is only observable through `await()`, which would consume the result the caller holds; the adapter's `listLive()`/`reattach()` manifest covers detached children.

Captures for one execution are serialised: each waits for the one before it, so an older snapshot can never land after a newer one. Any caller may additionally invoke `harness.checkpoint(ctx)` explicitly.

### Idempotency

Snapshots are keyed by `executionId` under a single storage key (`execution:<id>:snapshot`). Successive snapshots for the same execution overwrite the prior record. There is no journaling and no CRDT merge; what a run did since its start lives in the step ledger, one key per step. Writes are single-key `StorageAdapter.set()` operations, which the file-backed adapter implements via write-temp-then-rename for atomicity on POSIX filesystems.

### Failure handling

A failing `store.save` is logged via `console.warn` and swallowed. **A failing checkpoint never aborts an otherwise-successful step.** Durability is a best-effort recovery mechanism, not a correctness invariant of the current turn. Because history is rebuilt from the step ledger, a stale snapshot costs only the live parts (layer folds, state, usage) since its capture. A run whose end-of-run snapshot fails keeps its ledger, since the stored snapshot still points at that run's start.

## One writer per turn

Two harnesses on one storage can reach for the same thread's turn: a host that restarted while the old process was still alive, or two workers handed the same message. A **turn lease** makes exactly one of them its writer.

The lease needs storage that can compare-and-set:

```typescript
interface StorageAdapter {
  // Store `next` only when what is stored equals `prev` (`null`: nothing stored).
  swap?<T>(key: string, prev: T | null, next: T): Promise<boolean>;
}
```

`swap` is optional. The check and the write must be one atomic step for every process sharing the storage, and values compare by their JSON encoding. A harness whose storage has no `swap` behaves as it always has: durable, with nothing stopping a second harness from driving the same turn.

With `swap`, every session turn (`harness.execute()`) runs under a lease:

- **The record.** `turn-lease:<threadId>` holds `{ term, holder, heldUntil }`. `term` goes up by one each time the lease is taken, and never goes back: where what is stored cannot be read as a lease, the next term is above its `term` if it has one, and the clock in epoch ms if not, so earlier entries in the ledger never outrank the new holder.
- **Taking it.** Before a turn reads anything, the harness swaps the record to `term + 1`. A lease another harness holds is waited on for up to `waitMs` (default: one `ttlMs` and a second more), which is long enough to take over from a holder that died; if it is still held then, a message that the record does not have fails with `lease_lost`, and so does a `wake()` that names the thread. A message that the record has by then, kept or in a turn, does not fail, a copy of one that runs elsewhere included: the harness that goes on with the thread runs it, and whoever sent it here is told of it from the record (`23a-step-level-resume` § Sessions). Should that harness die, the next `wake()` after its lease ends takes the turn over, and answers here. So `waitMs` is no limit on how long `getAgentResponse()` takes: a caller that needs one sets its own. An `abort()` ends the wait, and so does an `interrupt`, which takes the waiting messages into its own turn (`08-runtime` § Delivery Modes). When several harnesses find the lease free, one swap wins, and the others wait for the lease as they would for one already held. The swap compares against the stored value exactly as read, so a record this version cannot parse is taken over rather than left to wedge the thread. Taking a stopped turn off the record needs the lease too, but takes it only while nobody holds it, a turn that opens on the same harness included. A lease under the harness's own holder that no turn in its process has counts as free: storage failed to take it back, or the process that had it died and came back under the same holder. A harness with another holder waits until it runs out, at most one `ttlMs`.
- **Keeping it.** The holder renews every third of `ttlMs` (default 30 s) while the turn runs, and hands the lease back when the turn ends, whether it finished or failed. One renewal runs at a time, and the hand-back waits for one in flight.
- **Fencing.** Every step-ledger entry carries its writer's term, and a sequence number is claimed with `swap` rather than set. A harness that finds a higher term in its way has been replaced: it stops with `lease_lost` and its context is aborted. An entry from a lower term is a replaced harness's late write, and the current holder overwrites it. On load, an entry with a lower term than one before it in sequence order is ignored.
- **Clearing.** Storage deletes whatever is at a key, so a harness that stalled right before a delete would take what the new holder has stored there since. Until its execution is over, a held call, a tool's intent or a pending entry is therefore cleared as the records of an open graph are (`03-control-flow` § Adding Paths, Clearing): the exact value that was read is swapped for a mark, `{ "cleared": true, "writeId": … }`, that is unlike any other. A question asked again, or a tool begun again, under the same call id is never the same value: each such record is written with a value of its own (a `nonce`, or a pending entry's `writeId`). A read can come back late too, with what the new holder has asked since. So the run asks after each read of a held call whether it still has its lease, and if not, neither opens, renames nor closes the call. As a turn begins it notes which decisions it takes up, and asks the same after each read there: a decision given since is the new holder's to take up, and wakes the turn if it has parked.
- **Records of an open graph.** A run that opens a graph puts its lease's term on the graph's record and on those of the graph's paths, and on each path's record as it writes it, whether or not anything else in them changes. A write that the run before it had under way then finds another value than the one it read. It reads again, sees the higher term, and leaves the record as it is, also when its clock says that it still has the lease. Decisions and changes to the graph from outside bear no term and are never fenced.
- **Before paying.** The lease is read back from storage before each paid dispatch. A harness whose stored term is no longer its own stops there, before it spends again.
- **The thread record.** `session:<threadId>` carries the term of the last turn that wrote it. The turn's own writes (recording the turn, storing its history, parking) go through `swap`, carry the lease's term, and are refused when the record already holds a higher one. Every other write to the record (usage, kept steers, a seeded history) is a compare-and-set that is tried again on what the other writer left, so no writer drops another's fields. Without `swap`, one harness's writes to a thread's record still run one at a time, whichever call makes them.
- **Everything else.** A harness that knows it lost its lease writes no checkpoint, no pending entry, and deletes no ledger entry.

Time decides only when a quiet holder may be replaced; the term decides whose writes count. A holder whose clock runs behind can go on believing it holds a lease another harness took. Its writes to the thread record are refused by the term, and it stops at its next paid dispatch or its next conflicting ledger write. Between those points it can still do work that is thrown away: one model round at most, since each round begins with a paid dispatch.

Each harness needs its own `holder` name. The default is a random id; two harnesses given the same name would take each other's lease without waiting.

That is what a host with a stable identity wants. A Cloudflare Durable Object runs one instance at a time, so it passes its own id (`ctx.id.toString()`) as `holder`: the object that comes back after its isolate died takes its threads' leases over at once, and `getNextWakeTime()` says a turn the dead isolate was running is due now, not one `ttlMs` later. The rule that comes with it: one holder name must drive a given thread from one place at a time. An object may build a harness per turn, since leases are per thread, but two harnesses of the same object must not run the same thread at once.

`harness.run(step, input, ctx)` on a context the host built itself takes no lease; the host owns that execution's identity.

Settings live under `environment.storage.lease`: `holder` (default: a random id per harness), `ttlMs`, `waitMs`, and `now`.

### Fail-stop

Under a lease, a durable write that fails stops the turn instead of being logged. A step-ledger entry or the thread record that cannot be written raises `ledger_write_failed`: the turn ends there, with everything before it recorded, rather than running on with work no resume could replay. The records a step goes by, a pending entry, a dispatch's intent or a held call, raise the same error when they cannot be read or written: the step has not failed, storage has. When a tool ran the step, the error passes through the tool (one about another harness's execution does not): the model is not told that a call failed which may have had its effect. Without a lease nothing cuts a turn and runs it again, so there a failed read fails the step like any other error, and a retry may help. What finishes within a path of an open graph is the exception: an entry that storage refuses twice, while the lease is still held, holds that path in place of stopping the turn (`23a-step-level-resume` § Results of an open graph's paths).

Without a lease the rule in § Failure handling stands: writes are best-effort. The write that puts the start of a thread's turn on record is not, on any storage: if it fails, no step of the turn starts, and its response rejects with `ledger_write_failed`. The message can be sent again. A write that landed though storage says that it failed counts as made.

**The end of a turn, without `swap`.** If the write that puts the end of a turn on record is lost, its response rejects with `ledger_write_failed` though its work is done. The same message sent again next goes on with that turn, and repeats nothing on record. But another message is not held back by a turn that has no end on record: once it has begun a turn of its own, nothing on the thread's record tells of the first one, and the first message sent again runs from the start, its actions included, with nobody asked. With `swap` the turn is cut (§ Cut turns), and the other message waits behind it. So actions that must not be repeated need storage with `swap`.

**Notes around an action.** On any storage, an action that must not be repeated unasked (the call of a `durable` tool or of one that a person approved, an operation with a lasting effect) begins only once that is on record. If the note cannot be written, the action does not begin: the run ends with `ledger_write_failed`, whose cause says that the call was not made, and all of it can be tried again. The note is taken back where that is possible, since a write can land though storage says that it failed; if it is not, a person is asked about an action that never was. So too for a question that is asked before the action and cannot be put on record. When a `durable` tool has acted and left its result to a person, and that question cannot be put on record, the run ends with `ledger_write_failed` as well, but the note stays: the next run asks what came of the call (`outcome`). Once the action is over, what it came to stands. Storage that fails while the notes about it are tidied away changes neither a result nor the action's own error. That is tried once more: only if it fails both times does a later run ask about the action, or stop with `connection_outcome_unknown`.

The ledger's retention caps (`23a-step-level-resume` § Retention) are a policy, not a failure. An entry dropped for size or count is still dropped, and its step runs again on resume.

### Cut turns

A turn is **cut** on `lease_lost`, `ledger_write_failed` (a failed read of the lease and a park that storage refuses included), `acp_link_lost` with a keeper handle or `connection_outcome_unknown` with a known task or a safe same-key retry. A replacement reads the same execution and replays its completed steps before recovering the pending operation.

- **The response.** `getAgentResponse()` resolves, rather than rejects, with `cut: { reason, attempt?, wakeAt }`, an empty `text` and the items so far. `reason` is the error kind, `attempt` counts this turn's cuts (1 for the first; absent for `lease_lost`), and `wakeAt` is when a wake will run it again. The runner emits `{name}:turn_cut` with the same fields in place of `turn_aborted`. Whoever follows the turn is told how it ends, on whichever harness that is, as for a parked turn (`23a-step-level-resume` § New or a copy).
- **The record.** The turn is not marked `stopped`. Its record gains `cut: { reason, count, at }`, best-effort: storage that just refused a write may refuse this one too, so the harness also keeps the mark in memory for as long as it lives. Its checkpoint, ledger, held calls and pending entries stay.
- **Messages.** Messages queued in the process for the thread are kept in storage, as for a park (§ A message for a parked thread), and a message that arrives while the turn is cut is set aside the same way. A message leaves the process only once storage has it. When storage refuses one, it and those behind it stay queued, and the runner opens a turn with them next: that sets them aside behind the cut turn if storage works again, and otherwise `getAgentResponse()` rejects with the storage error and the messages can be sent again. A steer that the turn had taken, and that storage refused as it was sent, is queued again for this. Re-delivering the turn's own message ids resumes it at once.
- **Waking.** A cut turn is due `delay(count)` after it was cut: `delayMs * 2^(count - 1)`, at most `maxDelayMs`, and never before another holder's lease runs out. `getNextWakeTime()` reports that time and listeners hear it before the response resolves; a routine `wake()` leaves the turn alone until then and resumes it after, with `turnOptions` (§ Parked turns). A resumed turn keeps its execution id. One whose checkpoint could not be written does too: it runs again from the input on its record. (Storage without `swap` has no lease, and cuts no turn. There, two harnesses that take up the same message at once can each begin a turn for it: the later one takes the other's place on record under an execution id of its own, with the steers that one had taken.) The count goes on with it, and is cleared when the turn ends, parks or is dropped.
- **Giving up.** The cut that would be number `attempts + 1` is not a cut: the turn fails as before, with the error, `turn_aborted`, and a `stopped` mark, so a routine wake leaves it alone. `attempts: 0` turns cutting off.
- **A replaced harness.** For `lease_lost` the turn is another holder's, so this harness writes nothing to it, counts nothing, and leaves its own queue in the process: the messages queued behind the turn start the next turn here as they always did. A steer the record holds is the exception: before one starts a turn, this harness takes the lease and reads the record again. One no longer there was applied by the other holder and is dropped here; one still there stays with the turn while that is unfinished, or when the turn had taken it; otherwise it runs here. The turn is cut only while the record still names its execution, with `wakeAt` when the other holder's lease runs out: should that holder die, the turn is a cut-off turn any wake resumes. When the record no longer names it (the other holder finished or replaced it), there is nothing to cut, and the response rejects with `lease_lost` as before. `attempts` does not apply.

Settings live under `environment.storage.lease.cut`: `attempts` (default 3), `delayMs` (default 1 000) and `maxDelayMs` (default 60 000).

`turn_stuck` is never a cut: running the turn again would stop at the same step.

## Parked turns

A turn that reaches a `wait` step holds its process until the event comes. What it waits for is already in storage: the wait's pending entry carries the connection, the event, the cursor and the deadline (`35-connections` § Durability). A **parked** turn gives the process up.

Parking is on when `environment.storage.park` is set and the turn runs under a lease.

**When its harness closes.** `harness.close()` takes a turn's connections away, so a turn on record that has any, and waits for a person, parks at once: without `graceMs`, and also where parking is off or the storage cannot give a lease. Its lease is handed back, nothing is recorded as failed or done, also when the code of a step or a tool caught that its wait was stopped, and the next harness takes the answer and does what it allows. One at work beside that parks as soon as all of it waits. A turn that waits only for an event or a long operation is cut off, as `23a-step-level-resume` § Failed parallel paths says. `close()` waits two seconds at most, all in all, for the park to be on record, and then for each turn whose connections it took to end, so that the next harness does not begin one that still ends here: a storage that does not answer, or code that does not end, holds it up no longer. A turn without connections goes on where it is. So does one without storage, which no other harness can take: `close()` does not wait for it, and an answer to it still ends it, over connections that are closed by then.

**When a turn parks.** The harness tracks the steps in flight. A turn parks once every innermost one has been a resumable wait for `graceMs` (default 100): a `wait` on an event whose manifest says `replay: 'durable'`, with its deadline, if it has one, still ahead; a `call` waiting on a long operation whose id is on record; a held tool call; a held path of an open graph (`03-control-flow` § Open Graphs); or an open graph that waits for more paths (§ Adding Paths there). A step doing anything else — a model call, user code, a tool, a wait on an event that cannot be replayed — keeps the turn live. So does a step between two children, and an `inParallel` path that has finished until the paths waiting for it have started. A tool that runs a step waits with that step (`23a-step-level-resume` § Steps that a tool runs), unless an ACP agent made the call.

**What parking does.**

1. The turn's record gains `parked: { until }`, the earliest time one of its waits is due: at its deadline or, on a source that can tell in advance (`cron()`), when its next event comes, whichever is first. The wait's cursor moves past an event it turns down, for its type or by its filter, so the next event is always a later one. While a graph that the turn has open has a path that this host's flow lacks and that could go on (`03-control-flow` § Open Graphs), it is a minute from now at the latest. With no such time among them (held calls, held paths, graphs that wait for more paths, waits with no `timeoutMs` on other sources) there is no `until`: only an answer, an event the harness that parked it hears (`autoWake`), or `wake({ threadId })` resumes the turn.
2. Its context is aborted, its connections are released, and its lease is handed back.
3. Its checkpoint, ledger and pending entries stay; they are what the turn resumes from.
4. `getAgentResponse()` resolves with `parked: { wakeAt }`, an empty `text`, and the items so far. The runner emits `{name}:turn_parked` in place of `turn_completed`.

A parked turn is rows in storage and nothing else. It survives the process ending, a deploy, and a move to another machine.

**Waking.** `harness.wake()` resumes stored turns by delivering their own message ids again, which is what resumes a cut-off turn (`23a-step-level-resume` § Sessions):

- `wake()` looks at every stored thread. A parked turn is resumed once its `until` has come. A turn cut off by its process dying is resumed at once. A turn that failed or was cancelled in a live process is marked `stopped` and left alone, or every routine wake would run it again; what is kept behind it does start (§ A message for a parked thread).
- `wake({ threadId })` resumes that thread's turn whether or not it is due. A host calls it when it knows the event a parked turn waits for has arrived.
- `wake({ threadId, executionId })` resumes that run and no other: the thread's turn in flight, or the invocation it runs next. When the thread has gone on to another run, it wakes nothing. A caller that learned of a run earlier, from an invocation's receipt or a held call, names it so that a late wake never starts the next one. The wake after a held call's answer, after a stuck turn is settled, and of an auto-wake watcher each name their run. When the named run was cancelled, the messages kept behind it run next, without the wake's `options`, which were for that run (its `keptSteers` still counts).
- A turn another harness holds, or one already running here, is left alone.
- An answer to a held call that lands while the turn's harness still holds the lease cannot wake it. The write that parks the turn records that it is answered, which makes the turn due at once, so that it is resumed even if the harness dies there. The harness checks again as soon as it has parked and released, and wakes the turn itself. An answer wakes a turn once: it is marked seen when a run takes the turn up, and stays on record for its call, which may sit in a held path and be asked for only when that path runs again.
- An answer to a turn that is not running here is recorded, then the turn is marked due and wake-time listeners are told, and then it is woken. An answer that is stored and not marked seen makes a parked turn due by itself, so a process that dies at any point after taking the answer leaves a turn that the next `wake()` resumes.
- `options` are the `execute()` options the turn runs with. A stored turn keeps none of its own: options hold live objects (tools, layers, connections with their credentials) that storage cannot. When `wake()` is given none, the harness asks `AgentHarnessOpts.turnOptions(turn)` for them, with `turn` the stored turn (`{ threadId, executionId, messageIds, startedBy, resourceId?, version?, parked?, cut?, stopped?, decided? }`); with neither, it runs with none, so a connection it waits on must be one the harness defines. Auto-wake uses the options the turn ran with in this process, and so does a turn that a message or a decision resumes, unless they are for that turn. On the harness that took it, a decision whose options still count goes before `options`. See § Which options a turn runs with.

A woken turn replays its ledger, so no finished model call is made again, and its wait listens from the recorded cursor until the recorded deadline. If nothing has arrived it parks again, with the same `until`. A turn woken for a scheduled event first gives the source 30 seconds to send it, and if it does not come, looks again a minute later. If the deadline has passed, the wait fails as it would have live. A wait with no deadline listens until the event comes.

`harness.getNextWakeTime()` resolves the earliest time the harness has something to do: the earliest `until` among parked turns (now, for one whose answer is on record), or the next event of a scheduled source a trigger listens to, such as a `cron()` tick (`35-connections` § Triggers). A turn this harness is running counts too, one lease period ahead: should the process running it be gone, that is when its lease has run out and it can be picked up. Listeners hear that time as the turn begins, so a host that sleeps between requests has an alarm set for a turn that a deploy cuts off. It resolves `undefined` when there is none of these. A host with no process of its own between events schedules its next `start()` and `wake()` from it, and awaits `harness.waitForIdle()` before it lets its process go.

`harness.onWakeTimeChange(listener)` calls `listener` with that time whenever it changes, and returns a function that stops it. The first call comes when the harness starts. After that the harness checks when a turn parks or ends, when a trigger is added or removed, and when a trigger reads an event of a scheduled source; it calls the listener only when the time differs from the one last heard.

- A parking turn waits for the listener before it answers. If the listener throws, the turn's response rejects with that error: a turn nothing will wake does not look safely parked. The turn's record stays parked, so a later `wake()` still resumes it, and so does a steer that came as it parked.
- Anywhere else, a listener that throws is logged and the harness goes on.
- The listener is told; it does not take over. Auto-wake, below, is unchanged by it.

**Long waits.** A wait's deadline may be further away than one platform timer can count (2^31 − 1 ms, about 24.8 days). A live wait and an auto-wake watcher both set another timer when the first runs out, so the deadline is the only limit on a wait's length.

**The clock.** `AgentHarness({ now })` is the clock wait deadlines, leases and wake times are read from. It defaults to `Date.now`.

**Auto-wake.** A harness wakes the turns it parked, unless `park.autoWake` is `false`. For each parked turn it keeps a watcher:

- a timer for the turn's `until`;
- a listener on each event the turn waits for, on the same harness connection, from the cursor the wait recorded. A stream that ends or cannot be opened is opened again, from the last cursor seen, after 1 s and then further apart up to 30 s: a wait may have no deadline to fall back on;
- a poll, every `taskPollMs` (default 5 s), of each long operation one of its calls waits on. An operation has no event to listen for, so its state is read; the turn is woken when the state changes from the one it last woke for. An operation that goes back to `working` and then asks again is news again: a second question wakes the turn as the first did.

Either one calls `wake({ threadId, executionId })` for the turn it watches, with the options that turn ran with. A watcher knows the event's type but not the wait's `filter`, which is code in the flow, so it wakes on any event of that type; a turn whose filter turns the event down parks again. The watcher waits `wakeDebounceMs` (default 250) after the first event so a burst wakes the turn once.

A woken step reads its event, or the state of its operation, by itself, a while after the turn resumes. Until it has heard what the turn was woken for it does not count as waiting, so the turn does not park before; after 30 s without it the step counts as waiting again, and the turn may be woken for it anew. The step tells the watcher what it heard and turned down, and the next watcher listens from there, or from what it last woke the turn for when the step has not come to that. A turn is not woken again for an event it turned down, nor for one it was woken for, ran, and did not come to, whether or not the event has a cursor. When the wake failed before the turn began, the next `wake()` watches it from before that event.

A result that is recorded just as the turn parks leaves that step nothing to wait for. The turn is then due at once.

A watcher stands in for one turn. Before it wakes the thread it checks that the thread's parked turn is still that one: a turn another harness woke, which then failed or parked anew, is not woken by a watcher left over from before. The wake names the turn too, since it waits for a runner that is busy: a turn that replaced the watched one meanwhile, and parked, is left to its own watcher, with its own options and deadline. When a wake cannot be done for a while (the runner is still closing the turn out) the watcher tries again, and if every try fails it goes back to watching after `taskPollMs`, from before the event it could not wake the turn for.

A watcher lives in the process. When the process ends the parked turns stay in storage, and the next process rebuilds a watcher for each one its first `wake()` finds. So a long-lived host calls `wake()` once, at boot.

A host with no process between requests sets `autoWake: false` and wakes turns itself: `wake()` from an alarm it sets in `onWakeTimeChange()`, and `wake({ threadId })` when an event arrives.

### A message for a parked thread

A thread has one turn in flight. A message that arrives while that turn is parked must not start another, which would abandon the parked one:

- `next-turn` (the default) is kept in storage and runs as the next turn once the parked turn ends.
- A steer (`between-rounds`, `next-item`) is kept and wakes the turn. A turn stuck on held tool calls offers it to the context layers at the `held` steer point (`08-runtime` § Steers): applied, the held calls that nobody has decided are skipped, and the round goes on with the message once the others are settled as they were decided. One that comes as the turn parks, too late for its steps to be offered it, is stored with the park and wakes the turn once that is over. It does so once: a steer that the layers defer stays with the turn and does not wake it again.
- `interrupt` replaces the turn, as it does a running one, unless it was sent with a decision about the turn (`08-runtime` § Sessions and the Message Queue) or is one of the turn's own messages delivered again, or was sent for another turn that is over by now, when it is kept as a `next-turn` message (`08-runtime` § Delivery Modes). Its checkpoint, ledger and held calls are cleared.

Messages still queued in the process when a turn parks are moved to storage the same way. A steer is on record since it was sent (`08-runtime` § Steers): one that was sent to that harness after them stays behind them. So is a message that reaches the runner while the turn is still closing out its park, and one that arrives for a thread whose turn is stuck (§ Versions): neither starts a turn. It is kept only while that turn is still there, and still waiting: should the turn be abandoned or go on in the same moment, the message is handled as one that comes after that.

A kept message belongs to the thread, not to the harness it was sent to. The turn that goes on takes every message on record as its start write lands, also one another harness kept a moment before. When there is no such turn any more, because it was abandoned or because a plain message replaces one its host died in, the kept messages are taken as the input of the next turn, ahead of the message that starts it and in the order they were kept. A message that is sent again while it is kept stays in its place, whichever harness it is sent to, with what was sent last. It is moved only when another harness kept it behind a message that was sent to this harness after it: it then goes ahead of that one. What the other harness kept in between goes ahead too when it was sent no later than this message; the rest stays behind. No clock tells which was sent later, as those of two hosts differ: the record counts the messages it has kept (`keptCount`), and each kept message has the count that its harness read when it was sent there first (`sentAfter`). Likewise, a message that is kept late does not go ahead of one with a lower count: another harness was sent that one before it. Two that have the same count were both sent before the record could tell them apart, and stay in the order they were kept. Whatever its place, a message is heard once. It still has that place when it is part of the delivery too. A message that comes again and was sent before the first of the kept ones goes ahead of those, also of what another harness keeps while it waits. An `interrupt` goes ahead of the kept messages: they were kept for after the turn that it replaces. But those whose own turn was opening as it came go ahead of it, in its turn (`08-runtime` § Delivery Modes). Those that are delivered with it go right behind it, in the order they were kept. The messages of the turn itself stay in front of the `interrupt` when they come again before it, whatever was kept: what that turn had finished stands (`23a-step-level-resume` § New or a copy). So they do when a kept message comes first and its turn is about to replace theirs: a turn that is replaced leaves the record in the write that begins the next one, so an `interrupt` that comes before that still finds it. A message that is delivered with the `interrupt`, and was sent after a kept one, waits behind that one. The turn runs with the options of the message that starts it, and with none of a kept one's: it must not run for the `resourceId` of another message. For the same reason, kept messages that run because the turn before them went away take no options of the call that ended it (§ Which options a turn runs with). Kept steers are not folded into that input: they stay steers, offered to the next turn as it runs (`08-runtime` § Steers). The one exception is a steer that was kept, or sent to the same harness, before a message whose opening an `interrupt` ends, when the thread had kept one of those: it goes ahead of the `interrupt` in its place, as input of that turn, so no layer's `onSteer` sees it. With `keptSteers: 'drop'` from the `interrupt` that starts that turn, its own or taken over from the opening it ended, it is dropped as any other. A steer that its turn left waits at the harness it was sent to as a message for the next one, in the order sent: it is on record before what waits there, and does not go ahead of that.

With a lease, kept messages do not need a message or the host that kept them to run. When a thread has some and no turn on record, because a host died just after it dropped the turn, `getNextWakeTime()` reports it as due and any `wake()` starts them. So it does when the turn on record was aborted or failed, and its host died before the next turn began: the stopped turn goes off the record, and what was kept behind it runs. The messages of the failed turn are `retry` then, as when a message that its host had queued replaces it (`23a-step-level-resume` § Sessions), and so are the steers it had taken, which are not started. A failed turn with nothing else kept behind it stays, and so does one that `wake({ threadId })` names: that wake runs the failed turn again, and what is kept follows it.

One rule says who owns a kept message, on every kind of storage. The record does, whichever harnesses have read it, until a delivery has its turn on record. The write that begins the turn checks that all the kept messages it starts with are still there, and takes them off. When one is gone, the delivery starts nothing: messages sent to the harness with it open a turn again without it. A delivery of kept messages only starts nothing while another turn is on record either. A kept message that a finished turn has answered, or that has nothing in it, is no input: the same write takes it off, and it does not run. It follows that:

- A kept message that is delivered again before that write is not dropped as one the harness already has, since that harness may never get to run it.
- Once the write has landed, the messages are the turn's, and the harness drops every other copy of them that it has queued, but for an `interrupt`: it was sent to cancel the turn. A wake it has queued for another turn goes too: that turn is gone, and the wake only names its messages.
- A message of a decided turn that comes again together with others resumes that turn. If another harness finishes the turn first, it is answered from the record. If the turn is gone without an answer, the message runs, ahead of those of its delivery that were sent after it.
- When the turn was aborted, the copies of its messages, and of the steers it had taken, that the harness has in hand as it ends the turn go with it: they were sent before anyone was told of the end. The others of that delivery run without them. One delivered after that runs as a new turn (`23a-step-level-resume` § Sessions).
- A harness that queued a kept message and waited for the lease runs nothing when another harness's turn took the message meanwhile, even if that turn was interrupted. It runs one all the same when that turn has not ended, nobody aborted it, and an `interrupt` delivered with or before the message replaces it: then the message runs with the `interrupt`.
- A kept message in a harness's queue is a copy of what the record holds, and another harness can have run the message since. A turn that begins drops such copies and queues what the record still holds.

Details that keep a parked turn whole:

- **Its messages come back together.** `wake()` hands the turn all its message ids as one arrival. A re-delivery of some of a turn's messages resumes that turn; it does not start another.
- **An answer that lands as the turn parks is not lost.** A decision that arrives while the turn is still coming to rest wakes it once it has.
- **A flow cannot catch its way out of a park.** Parking cancels the wait with `cancelled`. A flow that catches that and returns is parked all the same: its return value is discarded, and the woken turn goes back to the wait. That goes for what any step or tool made of work of its own that the park stopped. Code that asks a person and does not wait for the answer looks the same: if the turn parks while it still does something else, it runs again once the question is answered. A wait that really runs out of time fails with a timeout, which a flow may catch.
- **A filter is work.** While a `wait`'s `filter` runs on an event, the turn does not park.
- **`harness.abort({ threadId })` drops a parked turn.** Its checkpoint, ledger, held calls and pending entries are cleared, on whichever harness is asked. It rejects when storage fails to drop the turn.
- **A harness that was replaced says nothing about the turn.** It does not mark it stopped; the turn is the new holder's.

### Which options a turn runs with

The messages of one thread can come from different people, each with their own `resourceId`, `tools`, `contextLayers`, `connections` and `state`. One rule decides whose a turn has, and one function applies it on every path (`turnOptionsFor` in `harness/session.ts`):

- **A turn that starts** has the options of the message that starts it: the first of its delivery, or the `interrupt` that ended that one's wait to open (`08-runtime` § Delivery Modes). A kept message that the turn takes in ahead of that delivery brings its input and nothing else.
- **A turn that resumes** has, in this order:
  1. those of the last decision about that very execution that still counts. An `abandon` is not one. A change that adds paths to an open graph or closes it is (`03-control-flow` § Adding Paths);
  2. those its wake chose: the options given to `wake()`, or `turnOptions` when it names none;
  3. those of the message that started the turn, when it is delivered again. A message with that id is another one when both it and the turn have a `resourceId` and the two differ;
  4. those that very execution ran with, in the process it ran in: its own, by 2, 3 or 5, and never a decision's. Sharing messages with a turn that ran there is not enough;
  5. what `turnOptions(turn)` returns, or none without that hook.

  No other message counts, whether it wakes the turn, only finds it, or arrives in the same delivery. The options in 1 and 3 count when they say how to run: they have `state`, `tools`, `connections`, `contextLayers` or `extraContextLayers`. A decision sent with a `threadId` alone does not take the turn's tools away, nor those of a decision before it. Only a `restart` does the latter: it gives up what was decided about the turn before.

  **A decision's options count until the turn next comes to rest by itself after a run took the decision up, on any host.** A turn comes to rest when it ends, parks, fails or gets stuck. A cut, or a host that dies, is no rest: the next run goes on with what was decided, so it has the options too, also when the decision is delivered again to another harness. A run takes a decision up when it begins with it, or hears it while it runs. What was decided need not be finished by then. After that the turn goes on as if nobody had decided anything, with options of its own.

  A decision that no run has taken up when the turn comes to rest goes on counting: one that landed as the turn parked, or the second of two when a run heard only the first. A `restart` gives up every decision before it, and so does the end of the turn.

  So the options count whatever brings the turn back: the decision itself, a message that was opening at the same moment, or a `wake()` with options of its own. The choice is made as the turn opens, with the lease held. A decision that is being stored right then is waited for. A run that is going on when a decision lands goes on with the options it has; should it be cut before it comes to rest, the next one has those of the decision. A turn that is opening counts as going on from the moment its options are chosen, for its connections and context are made with them: when Carol's steer is opening the turn and Bob's approval lands before it begins, that run takes the approval up with the options it has. A `restart` that lands then has the turn open again, and choose again: what it gave up has no say. So does the end of the turn, on any harness: an opening that finds it gone does not write it back. Messages sent again after that run as a new turn, those that came again before it go with the turn (`23a-step-level-resume` § New or a copy), and a wake runs nothing.

  Counting ends with the run and not with the work, so three things can go on with the turn's own options:

  - A path that was added, or is to run again, behind one that is held. The turn parks on the held one, and the path runs whenever that is answered, which can be days later.
  - A turn that fails before it comes to what was decided, and is tried again.
  - A decision sent again once the turn has rested after it. It counts for nothing new. Sent again before that, it does count, for the harness it was sent to.

  A decision about a path that a later one replaces before any run took it up need not count either: nothing is left of it to do.

  What such a path needs in any case belongs to the harness, or to `turnOptions`.

  **The record says which decisions count.** The stored turn has a list of their names (`decided`), each with whether a run has begun with it (`begun`). The name comes from what storage holds of the decision: the `answerId` of an answer, the attempt of a path, the revision of a graph. A settlement of a stuck turn makes its own. Storage does not hold the options themselves, so a harness has only those of the decisions sent to it. The life of a name:

  - **It goes on the record** once the decision is stored, whether it has options or not, as long as no run has taken it up. If a run takes it up first, or the harness that accepted it dies in between, that run puts it there, before storage says that it was taken up. It does the same with one that it does away with unheard: a call that it skips, drops or holds for something else, or a graph that is over. One that comes later than that is refused, so none is accepted and then missing. A settlement puts its name there in its own write. Nothing goes on a turn that is marked to `restart`.
  - **It is `begun`** when a run begins with it on record, or puts it there itself. From then on its `keptSteers` no longer counts. A cut changes nothing.
  - **It leaves** in the write that brings the turn to rest, unless storage says that no run has taken it up. A `restart` takes off every name but its own, and what those decisions stored is cleared before the turn runs. The end of the turn takes the list with it.
  - **Not on the record, and taken up or gone from storage,** it is over: the turn has rested since, or was restarted. A harness that is late to put it there does not, and the decision sent again brings no turn back.

  The list holds the last 200 names. A run that hears more before it rests treats the oldest as over.
- **A turn that fails to start changes nothing.** The options a parked turn ran with, and the watch over its waits, are replaced once the start is on record, and stay when it is refused.
- **A resumed turn keeps its own `resourceId`**, whoever resumes it. Its `state` is the checkpoint's unless the options bring one.
- **A kept message has its own options**, and never those of the call that set it running (a `wake()`, an `abandon`, an `abort()`) or of the turn before it. In the process it was sent to, that is all of them. Storage keeps only its `resourceId`, so another harness runs it for that `resourceId` with the harness's own tools, layers and connections.

`keptSteers` is not about how the turn runs but about the steers the record keeps, so it holds from any of these calls. It is used once. When an `interrupt` replaces a turn before a run has begun with it, the policy of the call that was to run it goes to the interrupt's turn, unless the interrupt has its own. So it does when another host takes that turn off the record just as the interrupt's turn begins. That of a decision counts only until a run takes the decision up, and not until that run comes to rest: when the run is cut, the next one must not drop the steers that were accepted in between. A turn's own options are kept without it for the same reason.

A harness with no `turnOptions` resumes a turn in a fresh process with its own tools, layers and connections, unless a decision, the `wake()` or the starting message brings some. A steer brings none, also on a thread that only one person writes to. A host that passes options to `execute()`, and whose turns may resume in another process, sets `turnOptions`.

`turnOptions(turn)` tells whom a turn is for by `turn.startedBy`, the id of the message that started it, and `turn.resourceId`. The first of `turn.messageIds` can be another person's: a kept message goes ahead of the one that starts the turn. The record holds `startedBy` only when it is not the first in the list; `StoredTurn` always has it.

A message is known by its `messageId` alone, so ids are unique within a thread, whoever sends the message.

In the table Alice's message started the turn, or is kept behind it, and the other message, decision or call is Bob's. "Host" is `turnOptions(turn)`.

| Path | `resourceId` | `tools`, `contextLayers`, `connections` | `state` |
|---|---|---|---|
| `execute()` on an idle thread, or an `interrupt` by Bob | The sender's | The sender's | The sender's |
| Messages of Alice and Bob delivered together | Alice's, who is first | Alice's | Alice's |
| Bob's message starts a turn that takes in Alice's kept one | Bob's | Bob's | Bob's |
| The same, tried again after its start was refused, because another harness took the kept one | Bob's | Bob's | Bob's |
| Alice's kept message runs because the turn before it was abandoned, aborted, cut, or is gone, by whichever call of Bob's | Alice's | Alice's; on another harness, the harness's own | Alice's; on another harness, none |
| `wake({ options })` by Bob | Alice's | Those options', unless a decision brought some | Those options', else the checkpoint's |
| `wake()` with none: routine, for a thread, or for a run | Alice's | Host's | Host's, else the checkpoint's |
| Auto-wake: a deadline, an event or an operation | Alice's | Those it ran with | As above |
| A steer of Bob's wakes the parked turn | Alice's | Those it ran with, else the host's | As above |
| Bob decides something about the turn, and it is resumed, by whatever call and however often, before it next comes to rest | Alice's | Bob's, if his decision brings some; else as for a steer | Bob's, else as for a steer |
| Bob decides something while the turn runs, which hears it and goes on | Alice's | Those it runs with | As it runs |
| The same, and that run is cut before it comes to rest | Alice's | Bob's, if his decision brings some; else as for a steer | Bob's, else as for a steer |
| Either turn is brought back once it has come to rest after that, by whatever call, whether or not what Bob decided is done | Alice's | As if Bob had decided nothing | As if Bob had decided nothing |
| Bob restarts a stuck turn, which others decided about before | Alice's | Bob's, if he brings some; else as for a steer | Bob's, else as for a steer |
| Bob's plain message finds the turn decided or stuck | Alice's; Bob's message then runs for Bob | As for a steer; then Bob's | As for a steer; then Bob's |
| Alice's message, which started the turn, is delivered again | Alice's | Alice's | Alice's, else the checkpoint's |
| Bob's message has the id of the one Alice started the turn with | Alice's | As for a steer | As for a steer |
| Another message of the turn is delivered again | Alice's | As for a steer | As for a steer |
| A trigger's event | None | The harness's own | None |
| A trigger's event finds the turn decided | Alice's; the event's turn follows with its own | As for a steer | As for a steer |
| A `cronTurn()` tick | That of the handler's `options` | Those options' | Those options' |
| A tick's turn the object was evicted in, woken | The tick's | Host's | Host's, else the checkpoint's |

## Versions

A flow changes while turns are in flight. `AgentHarnessOpts.version` names the flow a harness runs: any string the host changes when the flow changes, such as a release tag or a hash. Old versions do not stay deployed. What a turn begun under an old version does depends on what its flow is made of:

- **A flow that is data resumes on itself.** A JSON workflow (§ Stored flows) is stored with each turn that begins on it, and a turn resumed by a harness on another version runs the flow it began under, rebuilt from what it stored.
- **A flow that is code moves forward.** A graph built in TypeScript closures has no source to store. A turn moves forward to the version that resumes it, under the rules below.

The rules for a turn that moves forward:

- **Recorded.** The turn record stores the version the turn runs under. Every ledger entry stores the version that recorded it.
- **Resume keeps what still matches.** The ledger matches per step, by id, kind and input hash (`23a-step-level-resume` § Identity). A turn resumed under another version replays every entry the new flow still agrees with and runs live from the first difference.
- **A recorded effect is not thrown away unasked.** An entry is marked `effect` when its step had a lasting effect: a `call` to a connection operation declared `once`, `effects`, or `annotations.destructiveHint: true`, or a `durable: true` tool, called by a model or by an `invokeTool` step. When a resume would discard such an entry recorded under a different version, the turn stops with `turn_stuck`, naming the step's path and both versions. Nothing is redone. What the code of a tool or of a `runCode` step starts is named by its input (`23a-step-level-resume`), so there a new input finds no entry. It stops the turn in the same way while an effect that a step with the same id had there, or a model call of that code, has not been come to in this run. A newer version can start such steps in another order, and add some after the recorded ones.
- **Stuck turns wait for the host.** The turn record is marked `stuck`. `harness.wake()` skips it, and a re-delivery of its message stops the same way. `turn_stuck`, `lease_lost` and `ledger_write_failed` end the turn whichever step they surface in: a `run` step neither retries them nor wraps them in `step_failed`.

```typescript
harness.listStuckRuns(): Promise<StuckTurn[]>;   // { threadId, executionId, path, from, to, questionId?, reason?, calls?, rebuild? }

// the host's decision, passed to execute() on the stuck thread
harness.execute({ type: 'noetic:decision', action: 'continue' | 'restart' | 'abandon', questionId? }, { threadId });
```

| Action | What happens |
|---|---|
| `continue` | The host accepts the difference. The turn resumes on this harness's flow and version, and the step that no longer matches runs again. |
| `restart` | The turn is marked, the ledger, held calls and pending entries of the turn are cleared before it runs again, and it runs from the top on this harness's flow and version. Every step runs again, effects included. The snapshot is kept: it holds the turn's input. |
| `abandon` | The turn is dropped and its checkpoint cleared. Its trail is kept. The messages kept behind it run at once, and the thread's next message after them. |

What marks an entry as an effect, and what keeps the mark:

- A durable tool a model calls marks its own call record and its round's record, which is what a cut-off step has on record.
- An entry replayed on a resume keeps its mark, so the parent that then records over it is marked too.
- `turn_stuck` reaches the harness from anywhere: a path of `inParallel` (it is not folded into `fork_partial`), a `settle` merge, a loop's `onError` (which may not retry or skip it), the `act` of a `step.verify`, the code of a tool that a model calls (the model is not told), a `step_failed` cause.

What settling does, precisely:

- `continue` and `restart` write this harness's version to the turn record, and the turn stores this harness's flow in place of the one it held (§ Stored flows).
- `continue` lets the turn go past the one stop that was named. Another recorded effect further on that no longer matches stops the turn again. For a changed flow version the choice is kept until the turn ends, so a host that dies part way through going on does not find the same step stuck. For what an earlier run did at that step or beneath it, and for calls with other arguments, it counts for the run that follows (`23a-step-level-resume` § Actions that no step came to).
- `restart` puts a trail mark down for every entry before it clears the ledger: what the first run did still happened.
- One decision settles a stuck turn. It is taken when the turn's record is written, and one that finds the turn settled in another way is refused and changes nothing (§ A decision sent again). So `restart` clears nothing itself: it leaves a `restart` mark on the record, from which moment the turn's calls are no longer held. The harness that takes the turn up, under its lease, stops the agents the turn left running, clears what it recorded and only then removes the mark. One that dies part way leaves the mark, and the next one does it again. One that is slow renews its lease meanwhile. One that stalls until another harness has the turn leaves that harness's records alone: it checks its lease again after each record it reads, and replaces that record by compare-and-set rather than deleting it (§ One writer per turn), so that none of the new run's can go. This holds for held calls, intents, pending entries, and open graphs with their paths. The ledger's entries it deletes, by the keys it read when it began. The new run's are not under those keys: it goes on from the sequence numbers the trail holds. When the write fails, `execute()` rejects, and the caller cannot know whether it was stored (§ A decision sent again).
- A message that arrives for a stuck thread is kept in storage and runs after the turn is settled (§ A message for a parked thread). It does not replace the stuck turn; `interrupt` does. An `abort()` drops the turn as `abandon` does, and what the thread kept behind it runs.

**A decision sent again.** `execute()` can reject because storage failed as it wrote a decision, and that write may have been stored after all. The caller sends the same decision again, on this harness or another.

- It counts once. The thread's record keeps how its last stuck turn was settled (`settled`: the execution, the stop and the action). With no stuck turn there, a decision with that same action is the same one. If no run has taken the turn up yet, it is resumed by the harness that hears the decision, without a `wake()`; otherwise nothing is left to do. An `abandon` finishes what the first one left: it clears what the turn stored, and what the thread kept behind it runs. A decision with another action is refused. A stuck turn that goes without a decision, by an `abort()` or an `interrupt`, counts as settled with `abandon`, so no copy of an older `continue` or `restart` is taken for it.
- A message sent with a decision that is sent again never replaces a turn at rest, as one sent with the first never does (`08-runtime` § Sessions and the Message Queue): not the settled turn, wherever a run has brought it, and not a newer one. An `interrupt` is a `next-item` steer there. A newer turn whose host died is resumed first, and the message follows. Only a turn that failed, or was aborted, makes place for it, as for any message.
- Every stop has a `questionId`, in `listStuckRuns()`. A decision that carries it settles that stop only, however late it comes, also when this turn or a later one is stuck at another. A decision without it is for whichever stop the turn is stuck at as it arrives.
- An answer to a held call is the same: the same answer again is accepted, and the turn that waits for it here is told. Once the call has gone on with it, or the turn is over, it is refused with `hold_refused`, and a message beside it is not sent.

Any other decision for a thread with no stuck turn is refused with `decision_refused`. The decision is never written to the conversation, and other input passed beside it is delivered after it, so `abandon` and the next message can go in one call. A turn settled with `continue` or `restart` is resumed before that input runs, whatever its delivery mode (`08-runtime` § Sessions and the Message Queue).

A harness with no `version` and no JSON workflow in its graph has no versions to compare: a resumed turn discards whatever no longer matches and runs it again. An entry recorded under no version never makes a turn stuck by these rules. A call with an effect that code makes with other arguments stops the turn in any version, and in none (`23a-step-level-resume` § Actions that no step came to).

An author keeps an effect step matching across edits with `replayKey`, which keys its entry by a stable name instead of its position (`23a-step-level-resume` § `replayKey` and `durable: false`).

### Stored flows

A flow that is data does not have to move forward: the harness keeps it, with the turn.

A flow has a **source** when its root step runs a JSON workflow: the step `hydrateWorkflow(doc, ctx)` returned, or a `workflow({ document })` or `workflow({ ref })` step. The source is `{ document, ref, workflows }`: the document, or the name it is looked up by, and every named workflow the step was given, since a subflow `ref` runs one of them. A document nested through a `subflow` node's `document` is part of the document that holds it. The builders remember, with the step, the source and how to build a step from one. Nothing else has a source, and a host has no call or option to give a step one: a host with a flow format of its own compiles it to a workflow document and runs that.

**The version.** A harness that names no `version` takes `workflow-<hash>`. The hash covers the source of every step in the graph that has one: the root, one step of several, or one nested inside other steps. Keys are sorted before hashing, so the same document is the same version whatever order its keys come back in from a database. Editing any of it is a new version. An explicit `version` wins as the name; the source is stored and resumed the same way. A source is read when its step is built: a named workflow registered later is outside the version.

**What is stored, and when.** When a turn begins, and the root step of its flow has a source, the harness writes `{ version, hash, source }` to `execution:<executionId>:flow`, and the turn's record keeps the hash in `flow`. `hash` is the hash above, whatever the version is called. The copy is the turn's alone: turns share none, and nothing counts who else uses one. A turn that resumes on the flow it stored writes nothing. The write is best-effort: a turn whose flow could not be stored runs, and resumes as one with no source.

A graph whose root has no source stores nothing, although a workflow step inside it still names the version: the steps around it are code, and code cannot be stored.

**Resuming.** A stored turn that is delivered again — cut off by a crash, cut, parked and woken, or its message re-delivered — is looked at before it runs:

1. Its record names the harness's own version and source hash: it runs the harness's flow.
2. It stored no flow: it moves forward to the harness's flow, as a turn on a flow that is code does.
3. It stored a different flow: the harness checks the stored source against the hash pinned by the turn, builds it, and checks the rebuilt step tree against the same hash. The turn runs that tree and records under its own version. Completed steps replay from the ledger and incomplete steps follow their own recovery rules.

The rebuilt flow is the old documents run by the new code. Tools, agents, connections, context layers and the hydration context are the running harness's; only the documents are old. The named workflows are the stored ones, with any the harness holds that the source does not name beside them. A harness builds a given stored flow once.

**When the rebuild fails.** The turn does not move forward silently. It falls back to the rules above (replay what matches, `turn_stuck` on a recorded effect) on the harness's flow and version, and the reason is told twice: the runner emits `{name}:flow_rebuild_failed` with `{ threadId, executionId, version, reason, message }`, and the turn's record keeps `{ version, reason, message }` until the turn ends, where `listStuckRuns()` returns it as `rebuild` should the turn stop as stuck.

| `reason` | What happened |
|---|---|
| `no_builder` | The harness's root step has no source, so nothing builds a flow from one. |
| `unreadable` | What the turn stored is not the flow of its version. |
| `build_failed` | The build threw; `message` is its error. The stored document no longer validates against `WorkflowDocumentSchema`, or names a tool, agent or UI library the harness no longer has. |
| `hash_mismatch` | The rebuilt tree does not hash to the stored `hash`: it runs a document that was not stored. |

A `workflow()` step hydrates its document when it first runs; rebuilt from a stored source it hydrates the root document once at once, so a missing tool fails the rebuild and not the turn. A named workflow is hydrated when a `subflow` first runs it: one that names a missing tool fails the turn there with `UNKNOWN_TOOL_REFERENCE`, as it would live. A storage read that throws is not a failed rebuild: the turn does not start, and its next delivery tries again.

**A turn that moves forward stores the flow it moved to.** A turn that begins on the harness's flow while it holds another — its rebuild failed, or the host settled it — has the harness's source written in place of the old one, or the old one deleted when the harness's flow has no source. So `restart` and `continue` both leave the turn holding the flow of the harness that was asked, and a later resume by any harness rebuilds that one. `abandon` drops the turn and its stored flow.

**New turns.** A new turn on the thread runs the harness's flow and stores its own copy.

**Lifetime.** The stored flow goes when the turn's checkpoint is cleared: the turn ends, the host abandons or aborts it, an `interrupt` replaces it, or a `forget` covers its execution (§ Forgetting). A turn that resumes keeps its execution id (§ Cut turns), and so its copy.

**Two harnesses, two versions.** During a rollout a harness on the old flow and one on the new share storage. The lease (§ One writer per turn) decides which of them writes a turn, and the stored flow belongs to that turn, so the answer is the same either way. The old harness finds its own version on the record and runs its own flow. The new one finds another version, reads the source the turn stored, and runs the same flow rebuilt.

**Secrets.** A stored source holds no secret value. A workflow document carries secret names only, as `{ "$secret": name }`, resolved when a call is sent (`35-connections` § Secrets), and the source is stored as it was written, before anything is resolved.

**Size and cost.** A stored flow is one value written through the `StorageAdapter`: one write when a turn begins, one read when it resumes under another version, one delete when it ends. Each unfinished turn holds a copy, so storage in use grows with the number of turns in flight times the size of their documents, and falls back as they end. Storage that keeps a value too large for a row elsewhere (`25-platform-packages` § Values larger than a row) does that for a large document as for any other value, and deletes it with its key.

**Outside this.** A step a subprocess adapter runs out of process is built by that process from its own code: the stored flow does not reach it. `dynamicWorkflow` and `parseAndRunWorkflow` run a document that arrives at run time, on a context the harness or the host already made. Their document is not the harness's flow, is not part of its version, and is not stored: a host that runs its own document with `parseAndRunWorkflow` and edits it between runs names the `version` itself, or makes the document its `agentGraph` with `workflow()`.

## The trail

The trail is what a run did, step by step, kept after the ledger that produced it is gone.

```typescript
harness.getAuditTrail(scope: { threadId } | { executionId }): Promise<TrailMark[]>;

interface TrailMark {
  executionId: string;
  path: string;        // the step's ledger path
  stepId: string;
  kind: string;
  completedAt: string; // ISO time
  version?: string;    // the flow version the step ran under
  term?: number;       // the lease term of the harness that ran it
  holder?: string;     // that harness's name in the lease
  receipt?: unknown;   // the `receipt` field of the step's output, when it has one
}
```

- A live ledger entry is read as a mark. When an entry is pruned (`23a-step-level-resume` § Retention) it leaves a mark behind under `execution:<id>:trail:<seq>`, without its output or items.
- Marks do not count toward `maxEntries`.
- A mark is kept under the sequence number of the entry it came from, and no new entry is given a number a mark already has.
- A thread's trail covers every turn it began, in order: its record keeps each turn's execution id in `executions`.
- Only `forget` deletes a mark (§ Forgetting), unless the host passes `keepTrail`. `clearCheckpoint`, an abandoned turn, and ledger pruning leave them.

## Restore flow

`harness.restore(executionId, opts?)` reverses a snapshot:

1. Reads the snapshot via `checkpointStore.load(executionId)`, and the step ledger (`23a-step-level-resume`). Returns `null` only when neither is recorded; with a ledger but no snapshot it takes the ledger-only path below.
2. Validates `schemaVersion` (throws `CHECKPOINT_SCHEMA_MISMATCH` on mismatch). A mismatched snapshot is never bypassed in favour of the ledger — the host clears and starts fresh.
3. Replays `layers` into `harness.layerStateStore` keyed by the original `executionId`, so context projectors and `ctx.context[layerId]` accessors observe continuity across the restart.
   Refills `channels` into the harness's channel store — value-mode values and queued items — for every channel with no live state, and records the execution as a user of each (see `06-channels`, Lifecycle). A snapshot without `channels` restores no channel state.
4. Re-parses `itemLog.items` through `harness.itemSchemas`, widened to accept `customItemTypes`, to recover typed `Item[]`. A custom item declared on a step outside the harness's `agentGraph` is accepted this way: the step that declares it has not run again yet.
5. Calls `harness.createContext({...opts, state: opts?.state ?? snapshot.state, threadId, resourceId, cwdInit: snapshot.cwd?.current})`, makes the context accept `customItemTypes`, then appends the parsed items, producing a fresh context seeded with the snapshot's item log, state, identity, and cwd. A run that rebuilds a context from storage before a retry accepts `customItemTypes` the same way.
6. Seeds the context's dispatch counts from `occurrences` and its tokens and cost from `usage`.
7. Overrides the returned context's `.id` to the original `executionId` so downstream adapter-correlation keeps working.
8. Attaches the recovered step ledger (`23a-step-level-resume`) keyed to that same id.
9. Holds the execution's pending paid calls on the context — `heldCost` is set before `restore` returns — and starts reconciling them in the background (§ Paid dispatches).

**Ledger-only restore.** A run whose snapshot writes failed (a save failure is swallowed, see above) leaves its step ledger behind. `restore` then builds the context as `createContext(opts)` would — empty item log, no restored layer or channel state, the harness's root cwd, a fresh thread id — overrides its `id` to `executionId`, and attaches the recovered ledger. Recorded steps replay; the rest run fresh. Layer `init` runs normally on the first `run()`, since there is no restored state for it to keep.

The returned `Context` stands where the interrupted run began: its item log and dispatch counts are that run's baseline, with the live layer state, channels, state, and usage. The caller resumes by running the same step on the same input — every recorded step replays and the run continues live from the first that was not. A context restored after a finished run stands after it, so the next step dispatched — a new user turn — runs fresh.

`harness.execute()` sessions do this themselves: a re-delivered cut-off turn resumes on its recorded execution (`23a-step-level-resume` § Sessions). The step it runs is the harness's `agentGraph`, or, when the turn began under another version and stored its flow, the flow rebuilt from that source (§ Stored flows); its ledger then records under the turn's version, not the harness's.

`harness.restore()` and `harness.run()` on a context the host built take the step the host passes: the host owns that execution's flow.

### Host context wiring is the caller's to supply

A snapshot recovers **data**. It cannot recover the **live objects** a host attached when it built the original context — event broadcasters, message queues, abort registrations. Restoring without them hands the host a bare context, and the failure is silent: nothing throws, streaming and mid-turn injection simply stop, on exactly the runs that already crashed once.

`restore()` therefore takes a second argument:

```typescript
interface RestoreContextOptions {
  parent?: Context;
  rollUpUsage?: boolean;
  state?: unknown;                        // wins over the snapshot's state when given
  contextLayers?: ContextLayer[];
}
```

It is `createContext`-shaped on purpose — a host passes back the same wiring it passed the first time:

```typescript
const restored = await harness.restore(executionId, {
  _broadcaster: session.broadcaster,   // internal seam, core-only
  state: session.state,
});
```

Two rules govern it:

- **Snapshot-owned fields are not accepted.** `items`, `threadId`, `resourceId`, and `cwd` always come from the persisted record. They are absent from `RestoreContextOptions` so a caller cannot pass a value that would be ignored; core spreads `opts` first and overwrites them second, so the snapshot wins regardless.
- **Post-construction decoration stays the host's job.** Fields a host `Object.assign`s onto a context, and abort registration, are applied to the context `restore()` returns — its `id` is already the original `executionId`, so anything keyed by execution id lands correctly.

## `CheckpointStore` API

```typescript
interface CheckpointStore {
  save(snapshot: CheckpointSnapshot): Promise<void>;
  load(executionId: string): Promise<CheckpointSnapshot | null>;
  list(): Promise<ReadonlyArray<{ executionId: string }>>;
  clear(executionId: string): Promise<void>;
}

function createCheckpointStore(opts: { storage: StorageAdapter }): CheckpointStore;
```

`CheckpointStore` is a typed wrapper over the harness's `StorageAdapter`. It owns the key layout (reserving the `execution:<id>:` prefix), validates every load through `CheckpointSnapshotSchema`, and surfaces typed errors for schema-version drift. Future sharded schemes (splitting frontier, layers, and item log under separate keys) can be added without bumping `schemaVersion` by reserving auxiliary suffixes under the same prefix — `CheckpointKeys` enumerates the suffix constants.

`list()` scans the storage for the execution prefix so hosts can inventory every known execution on boot. It returns only execution ids; callers that need the full snapshot pair it with `load`.

`clear(executionId)` deletes the snapshot. Used by `restore()` callers who catch `CHECKPOINT_SCHEMA_MISMATCH` and want to start fresh.

## Paid dispatches

The step ledger records work that finished. A model call in flight when the host dies, or when `cancel(ctx)` cuts it off, finished nothing, yet the provider may have billed it — a cut-off stream is billed for every token generated, including tokens generated after the client went away. Without a record written before the call, a restarted host cannot tell whether the call was billed or for how much, so a host with a spending limit must either hold its whole remaining budget as unknown or block on a person.

Every paid provider call therefore leaves a **dispatch record** in the harness's storage before it is sent: each `callModel` round on the OpenRouter client, and each native `decide()` call (an estimated `decide()` is `callModel` rounds, recorded as such). A harness with no checkpoint store records nothing.

### The record

```typescript
interface PendingSpend {
  id: string;                  // dispatch id
  unreadable?: true;           // the stored value no longer reads — see below
  kind: 'model' | 'decide';
  model: string;
  requestHash: string;         // hash of the request body sent
  inputTokens: number;         // the most prompt tokens the call can cost — see § Ceilings
  maxOutputTokens?: number;    // the request's output cap, when it set one
  executionId?: string;        // the root context's id
  threadId?: string;
  path?: string;               // ledger key: `<step path>/round#<n>`, or the decide step's path
  generationId?: string;       // the provider's id, saved as soon as headers arrive
  sentAt: string;              // ISO-8601
  ceiling?: number;            // USD the call can have cost at most — see below
}
```

A `spend:<id>` value that does not read as a record — torn by a crash mid-write, corrupted, or hand-edited, including one a store reads as nothing while its key still lists (`createFileStorage` reads an unparsable file that way) — is still evidence that a paid call was sent, so it is never skipped. It is listed as an **unreadable dispatch**:

```typescript
{
  id: string;                  // from the key
  unreadable: true;
  executionId?: string;        // kept when the damaged value still names one as a non-empty string
  threadId?: string;           // likewise
  // Placeholders for the fields the record lost:
  kind: 'model'; model: 'unknown'; requestHash: ''; inputTokens: 0;
  sentAt: '1970-01-01T00:00:00.000Z';
}
```

Nothing else in the damaged value is trusted. The placeholders keep `PendingSpend` one shape, so host code that reads `kind`, `model`, or `ceiling` compiles unchanged; code that trusts those fields checks `unreadable` first. An unreadable dispatch has no ceiling and no generation id, so it is treated as an unbounded hold that can never be priced (§ Ceilings, § Reconciliation): `pendingSpend` lists it, `restore()` holds it and `spend_pending` flags it `{ id, unreadable: true, unbounded: true }`, it adds nothing to `heldCost` or `until.maxCost`, and reconciliation leaves it held. It leaves storage only through `writeOffSpend`, which deletes it and charges the assumed cost like any write-off. One that names no execution may be any execution's: it is listed, held, and flagged with every execution, and a write-off charges the context it was last held on.

Records live under `spend:<id>`, outside the `execution:<id>:` prefix, so `clearCheckpoint`, an abandoned session turn, and every other discard leave them alone. A record leaves storage only when it is settled or written off; `forget` settles a thread's or execution's records before it deletes anything (§ Forgetting). Evidence of spend is never discarded with the run that made it.

**Lifecycle of one dispatch:**

1. **Before send** — the record is written (awaited). A failed write is logged and the call goes ahead: like a checkpoint, the record is best-effort and never blocks the call.
2. **Headers arrive** — the OpenRouter client's response hook reads `x-generation-id` and saves it to the record before the body is read. The model client and the decisions client share that hook, and each request carries its dispatch id in an `x-noetic-dispatch` header, so a `callModel` round and a native `decide()` both save their id when headers arrive. A stream that carries the id only in its `response.created` event saves it from there. A call cut off before any response byte has no id.
3. **Response complete** — the round's cost is counted, and then the record is deleted. The cost reaches the run through `LLMResponse.cost`, including when the loop rejects the response and asks again (a terminal status in a 2xx body, or no output), since the provider billed it. A call that throws instead of returning carries what its rounds spent on the error, and the step charges it to its context. A cancel that lands after the response arrived still counts that response's cost. A 2xx response that fails to parse was billed, so its record stays. A call the provider refused with an HTTP error status (400 or above) and no id is deleted too, as is one aborted before it was sent: nothing was generated.
4. **Anything else** — cancel, a steer that stops the stream, an idle timeout, a dropped connection — leaves the record. It becomes **pending**: held at its ceiling and reconciled in the background straight away.

A dispatch in flight in this harness is never pending: `pendingSpend` and `reconcileSpend` skip it, so its cost is counted once, by the call itself. Run one harness per storage at a time when reconciling; a second harness cannot see the first's live calls. A harness that finds a priced dispatch's record already gone from storage does not charge it: another harness settled it.

A crash in the few milliseconds between a response completing and the run recording it leaves no record and no ledger entry: the round is asked again, and the first bill is lost. Every earlier moment is covered.

### Ceilings

A pending dispatch's ceiling is an upper bound on what the provider can bill for it: its model's published price applied to its token bounds.

```
inputTokens = UTF-8 bytes of the request body + 1,024 + 4,096 × media parts
prompt      = min(inputTokens, context length)
ceiling     = prompt price × prompt + completion price × output cap + request price
output cap  = maxOutputTokens ?? the model's published max completion tokens
```

With neither output cap, the prompt and output share the context, so the ceiling is the dearer end of that trade: `max(prompt price × prompt + completion price × (context length − prompt), completion price × context length) + request price`.

The request body is what was sent: for a `callModel` round, its instructions, input, tools (each input schema as the JSON Schema the wire carries), and output format; for a native `decide()`, its state and questions. `inputTokens` bounds the prompt on three assumptions:

- **At most one token per UTF-8 byte of text.** Byte-level BPE tokenizers (GPT, Claude, Llama 3) and SentencePiece with byte fallback (Gemini, Mistral) never emit more tokens than the text has bytes, and the JSON body holds every byte of the prompt's text. A character-count estimate is not a bound: a provider's native tokenizer can count far more tokens than chars / 4.
- **At most 1,024 tokens of the provider's own framing per request**: chat template, role markers, the preamble a provider adds for tool use.
- **At most 4,096 tokens per media part** (`image_url`, `input_image`, `file`, `input_file`, `input_audio`, `input_video`, `video_url`). An image sent by URL is a few bytes of body that cost hundreds of tokens. A long PDF or audio file sent by URL can exceed this allowance, and its call then exceeds its ceiling.

A prompt longer than the context is refused or trimmed by the provider, so the context length caps it. The context length is the widest the model publishes, its own or its top provider's, since OpenRouter may route to any provider.

Prices come from the provider's model metadata (`GET /models/{author}/{slug}`), looked up once per model per harness and only when something is held, so a healthy call makes no extra request. Each price is the dearest the model publishes under any condition: the prompt price is the highest of the prompt and cache-write prices, the completion price the highest of the completion and reasoning prices, each across the base pricing and every override (long-context and time-of-day tiers).

The ceiling does not cover fees outside these prices: per-image prices above the media allowance, server-tool fees (web search, and the fetched content a server tool adds to the prompt), or a fallback provider that charges more than the model's published price or allows more output than its top provider. A record with no output cap anywhere, or a model with no published price, has no ceiling: it is flagged `unbounded: true` on `spend_pending`, listed by `pendingSpend`, and adds nothing to `heldCost`, so `until.maxCost` cannot see it either. A host with a budget that sees an unbounded or unreadable dispatch holds the rest of its allowance itself, or writes the dispatch off at an amount it asserts. Set `params.maxTokens` on paid steps to keep every ceiling finite.

### Reconciliation

```typescript
interface AgentHarness {
  pendingSpend(executionId?: string): Promise<PendingSpend[]>;
  reconcileSpend(opts?: { executionId?: string; patienceMs?: number }): Promise<SpendSettlement[]>;
  writeOffSpend(id: string, opts: { assumedCost: number }): Promise<SpendSettlement | undefined>;
}

interface SpendSettlement {
  id: string;
  executionId?: string;
  threadId?: string;
  cost: number;                // USD the provider billed, or the written-off amount
  inputTokens: number;
  outputTokens: number;
  model?: string;              // the dispatch's model
  path?: string;               // ledger key of the round or step that made the call
  writtenOff?: true;
  unbounded?: true;            // written off at 0: nothing bounded the call (§ Forgetting)
}
```

- `pendingSpend` lists unsettled dispatches, all of them or one execution's, each with its ceiling, and every unreadable dispatch (§ The record).
- `reconcileSpend` prices each pending dispatch that has a generation id through the provider's generation lookup (`GET /generation?id=`). The lookup answers 404 until the provider has priced the call — 7 to 32 seconds in practice — so it polls, backing off from 1 s to 10 s, for up to `patienceMs` (default 60 s). A priced call, cancelled or not, settles at the provider's `total_cost`. A dispatch with no id cannot be priced: it stays held until written off. A call already being looked up is joined, not looked up twice. The poll timers do not keep a host process alive.
- `writeOffSpend` settles one pending dispatch at an amount the host asserts, for a call that can never be priced. It is the only way an unreadable dispatch is settled.

Reconciliation runs on its own: after `restore()` for the restored execution, and for each dispatch the moment it is left pending — which covers `cancel(ctx)`, rounds a graceful stop cuts off at its deadline (`08-runtime` § Graceful Stop; `drain_finished.cutOff` names each by `dispatchId` and `generationId`), steers, and errors. A host can call `reconcileSpend()` again at any time, for example at boot for every execution.

**Where a settlement goes.** A settlement is charged once:

1. To the dispatch's root context while a run is in flight on it — through `recordUsage`, so `cost`, `billedCost`, `tokens`, and a session turn's usage pick it up.
2. Otherwise to the thread's stored session, when the dispatch's thread has one: `SessionUsage.cost` and `billedCost` grow.
3. Otherwise to the root context this harness restored or ran it on, when it has one.

The record is deleted before the charge, so a crash mid-settlement can lose a settlement but never count one twice. A settlement whose delete fails charges nothing and leaves the dispatch held, for a later reconcile. Every settlement is returned by `reconcileSpend`, whoever it was charged to.

### Held spend

Until settled, a pending dispatch is **held** at its ceiling:

- `Context.heldCost` is what the root context's pending dispatches are held at. `restore()` sets it from storage before it returns, taking over holds this harness kept on the execution's earlier context; a dispatch left pending in this harness adds to it; a settlement takes its ceiling back off.
- `SessionUsage.heldCost` and `HarnessResponse.heldCost` report the same beside `cost` and `billedCost`, for the thread's or turn's pending dispatches this harness knows of.
- The until `Snapshot` carries `heldCost`, and `until.maxCost` stops at `cost + heldCost`, so a resumed run cannot overspend the budget its cut-off attempt may already have used.

`heldCost` is a bound, not a bill: it never enters `cost` or `billedCost`.

### Events

| Event | When | Data |
|---|---|---|
| `{name}:spend_pending` | A dispatch is left pending, or `restore()` finds one | `{ id, kind, model, generationId?, ceiling?, unbounded? }`, or `{ id, unreadable: true, unbounded: true }` for an unreadable dispatch |
| `{name}:spend_settled` | A pending dispatch is settled or written off | `{ id, cost, writtenOff? }` |

Both go to the broadcaster of the dispatch's root context, else its thread's session.

### What stays bounded, not priced

- A call cut off before any response byte has no generation id, and is held at its ceiling.

## Forgetting

A host that is done with a thread or an execution tells the harness, and the harness deletes what it keeps for it. A host never builds a storage key itself: it finds what is stored with the listing calls and discards it with `forget`.

```typescript
interface AgentHarness {
  forget(scope: { threadId: string } | { executionId: string }, options?: ForgetOptions): Promise<ForgetReport>;
  listStoredThreads(options?: { prefix?: string }): Promise<string[]>;
  listStoredExecutions(options?: { prefix?: string }): Promise<StoredExecution[]>;
}

interface ForgetOptions {
  keepTrail?: boolean;  // keep the trail marks (§ The trail). Default false: keep nothing.
  patienceMs?: number;  // how long to wait for the provider to price a pending call. Default 60 000.
  waitMs?: number;      // how long to wait for another harness's lease on the thread to run out. Default 0.
  subprocesses?: SubprocessAdapter[];  // adapters that may run the runs' children out of process (below)
}

interface ForgetReport {
  threadId?: string;
  executionIds: string[];       // every execution forgotten
  spend: SpendSettlement[];     // every pending dispatch settled or written off, priced ones first
}

interface StoredExecution {
  executionId: string;
  parts: ExecutionPart[];       // what is stored for it
  resumable: boolean;           // a snapshot or ledger entries are stored: `restore()` can rebuild it
}

type ExecutionPart = 'snapshot' | 'ledger' | 'trail' | 'held' | 'intent' | 'pending' | 'child' | 'flow' | 'other';
```

A scope with neither a `threadId` nor an `executionId` is refused with `NoeticConfigError` `INVALID_FORGET_SCOPE`: a forget never falls back to the default thread.

### What a thread's forget deletes

`forget({ threadId })` covers every execution the thread ran: the turn in flight, parked, stopped, or stuck, and every turn that finished. The thread's record lists them in `executions`, the ids of every turn it began, oldest first, so a turn that has dropped out of the remembered `done` turns is still found. A record written before `executions` was kept names only its remembered turns and its turn in flight; executions older than those are not found. Nor is the flow (§ Stored flows) of a turn whose host died after storing it and before the turn was on record: `execution:<id>:flow`, which holds the workflow document with its named workflows, and no messages or answers. `listStoredExecutions()` lists that execution with `flow` as its only part, and `forget({ executionId })` removes it. For each execution it deletes what an execution's forget deletes (below). Then it deletes, in order:

1. Context-layer state kept at the thread's scope key, `layers/<layerId>/<threadId>/`, for every layer that may keep state there: the harness's thread-wide `contextLayers`, every layer this harness has kept durable state for, and every layer the thread's record names in `layers` (the record keeps those ids as turns begin and end, so a harness that never ran the thread still finds them). A key that also lies under another stored thread's scope key — thread `a/b`'s `layers/<id>/a/b/` while forgetting `a` — is left to that thread. A layer that writes storage of its own outside these keys deletes it itself.
2. The thread's display output (`output:<threadId>`), after any write still queued for it has landed.
3. The thread's record (`session:<threadId>`): its history, usage, turn, remembered turns, and kept steers.
4. The thread's turn lease (`turn-lease:<threadId>`).

The lease goes last, while the forget still holds it (below). A forget cut off part way leaves the thread listed by `listStoredThreads`, so a later sweep finishes it. The harness also stops watching a parked turn of the thread and drops the thread's session and display output from memory.

### What an execution's forget deletes

`forget({ executionId })` deletes everything under `execution:<id>:` — the checkpoint snapshot (through the configured `CheckpointStore`), the step ledger, held calls and their intents, pending entries, the flow its turn stored, the trail unless `keepTrail`, and any other key there. Core keeps layer state durably only at thread, resource, and global scope, so an execution has none to delete. A thread's record is not touched: forgetting the execution of a thread's turn leaves the thread naming an execution with nothing stored, and the turn starts over on its next delivery. Forget the thread for that. The flow the execution's turn stored (§ Stored flows) goes with it, so that turn starts over on the harness's flow. No other turn's flow is touched: each turn stores its own.

A key under `execution:` is read as the execution its part's suffix names (`:snapshot`, `:ledger:<seq>`, `:trail:<seq>`, `:held:`, `:intent:`, `:pending:`, `:child:<childId>`, `:flow`); when more than one reading is well formed, the longest execution id wins, so `a:child:trail:1` is execution `a:child`'s trail. Any other key belongs to the longest execution id that other keys name and that it starts with, else to the id before its first colon; so `execution:a:b:custom` is execution `a:b`'s when `a:b` has records of its own.

**Children spawned out of process.** A spawn run in process records its steps under its run's root, so forgetting the run covers it. A `spawn` or `harness.detachedSpawn` a subprocess adapter runs elsewhere is an execution of its own, under its own id. Before dispatching it, a durable run writes a link, `execution:<rootId>:child:<childId>`, naming the step and where its adapter came from — the harness's `environment.subprocess` (`harness`), the step's own `subprocess` (`step`), or the adapter a `detachedSpawn` call passed (`call`) — and marks the link `settled` once the child has finished, however it ended. An adapter that runs steps in the calling process — core's in-memory adapter — gets no link.

A thread's forget also stops the ACP agents its unfinished turns left running (`27-acp-agent-steps` § A local agent outlives its host).

A forget follows the links, transitively, and forgets each child as part of its run. Before it settles or deletes anything it stops every one still running, so none spends or writes again under what is deleted:

1. A child whose link is not `settled` is asked of the adapter that ran it: the one this harness dispatched it through, when it did; else, by the link, the harness's `environment.subprocess` or the step's own `subprocess`, found by step id among the steps built in this process. The adapters the host passes in `subprocesses` are asked too.
2. Each such adapter, the harness's `environment.subprocess`, and every adapter the harness has dispatched a child through are asked for handles still running one of the forgotten executions, and each is stopped.
3. A child that has not finished, whose adapter none of these can be — a `call` child this harness did not dispatch, or a link that does not read — refuses the forget with `NoeticConfigError` `FORGET_CHILD_UNREACHABLE` before anything is settled or deleted, unless the host passed `subprocesses`: it then answers for which adapters may run them.

The children's spend is settled with the run's, and then what each child keeps is deleted as an execution's forget deletes it. `ForgetReport.executionIds` lists every run before its children.

An execution's forget also covers the connection-pool leases (`35-connections` § Pools and leases) of its run: a lease this harness still holds for it — a failed run keeps its lease for a resume — is released, which hands its connection back to the provider, and every stored lease record of the run is deleted, those a crashed process left included. A lease record names the run that holds it; one written before it did is the run's when its holder is the run (`<executionId>`) or one of its parallel paths (`<executionId>:path:…`). A thread's forget does this for each execution it forgets.

Deleting goes through the `StorageAdapter`, so storage that keeps a large value elsewhere (a spilled object, `25-platform-packages` § Values larger than a row) deletes it with its key.

### Spend is settled before anything is deleted

A forget never discards evidence of spend unaccounted for. Before it deletes anything it settles every pending dispatch (§ Paid dispatches) that names the thread, or one of the executions it forgets:

1. Each is priced through the provider's generation lookup, waiting up to `patienceMs`, as `reconcileSpend` does. A lookup already running for the dispatch, with a patience of its own, is waited on no longer than `patienceMs`.
2. Each the provider did not price is written off at its ceiling. One with no ceiling — its model publishes no price, its request set no output cap, or its record is unreadable — is written off at 0 and its settlement carries `unbounded: true`, so the host knows the bill was unknown.
3. A dispatch whose record could not be deleted, so it could not be settled, stops the forget with `ledger_write_failed` (`path` is `spend:<id>`) before anything is deleted, and the thread's lease is handed back.

Each settlement is charged as any other (§ Reconciliation) and returned in `ForgetReport.spend`, with the dispatch's `model` and `path`, so a host can attribute it. A settlement that lands after the thread's record is gone — a reconcile on another harness — charges nothing to it: a usage write never creates a thread's record. An unreadable record that names no execution and no thread is left alone: it is not known to be the thread's.

### A live turn is not forgotten, and none starts meanwhile

- A thread whose turn is running in this harness — in flight, queued, or being delivered — or an execution with a run in flight in this harness, is refused with `lease_lost`. So is a second forget of a thread this harness is already forgetting.
- While this harness forgets a thread, a message sent to it on this harness waits for the forget to end, its closing of the thread's agent sessions included, then starts the thread afresh; a `wake()` skips it. Several messages keep their order. When the forget fails, only its caller hears of it, and the messages go on with the thread as it is.
- On storage with `swap`, a thread's forget takes the thread's lease (§ One writer per turn) before anything else, waiting up to `waitMs` for a lease another harness holds; a lease still held elsewhere after that is refused with `lease_lost`. It renews the lease for as long as it runs, so another harness cannot start a turn of the thread meanwhile, and checks it still holds it before each execution it deletes and before deleting the record and the lease. A forget that finds the lease lost stops with `lease_lost`. A forget that fails hands the lease back. Taking the lease raises its term, so a harness that stalled mid-turn and comes back loses its next write and stops.
- On storage without `swap`, nothing fences another process. The host must make sure no other harness runs the thread.

### Listing what is stored

- `listStoredThreads` lists every thread with a record, a lease, or display output stored: any one of them is something a forget deletes. `prefix` narrows to thread ids that start with it.
- `listStoredExecutions` lists every execution with anything stored under `execution:<id>:`, or a snapshot in the configured `CheckpointStore`, with the parts stored. `resumable` is what a host checks to decide whether a run can be picked up: a trail alone is history, not a checkpoint. `prefix` narrows to execution ids that start with it.

Neither reads values, only keys. Both are empty without storage, except that a non-durable harness lists the threads whose display output it holds in memory.

## Subprocess adapter durability contract

### `reattach(handleId)` and `listLive()`

Every `SubprocessAdapter` implements two durability hooks:

```typescript
interface SubprocessAdapter {
  // ... standard methods ...
  reattach(handleId: string): Promise<SubprocessHandle | null>;
  listLive(): Promise<ReadonlyArray<SubprocessHandle>>;
}
```

- `listLive()` enumerates every handle the adapter currently treats as live. Used by host recovery to rediscover running children on startup.
- `reattach(handleId)` rebinds to a persisted handle, returning `null` when the id is unknown or the underlying execution is gone.

Those two cover a child the adapter ran to completion. An adapter built from `open` alone (`createLinkSubprocessAdapter`, and the runner adapters over it) keeps no manifest: its processes end with their link, so its `reattach` returns `null` and `listLive` lists only what runs now.

An ACP agent uses a `SubprocessLink` from the adapter's `open`. For a recoverable step, the pending record stores the launch handle and resolved adapter name. A replacement host uses the named adapter's `attach`; a changed name fails with `ACP_SESSION_ADAPTER_CONFLICT`. The check compares names, not adapter instances. An activity-enabled adapter neither stores nor uses a recovery handle, even if the name still matches. See `27-acp-agent-steps` § Resuming a step.

### Manifest shape (local adapter)

The local OS-process adapter persists one manifest entry per live handle:

```typescript
interface LocalSubprocessManifest {
  handleId: string;
  stepId: string;
  serializedInput: unknown;
  executionId: string;                    // context the step runs in
  parentExecutionId?: string;             // context that created it (see 04-spawn)
  pid: number;
  pidStarttime: string;                   // ps -p <pid> -o lstart= snapshot
  socketPath: string;
  cwd: string;
  metadata: Record<string, unknown>;      // caller-attached tags
}
```

Entries live under the harness's `StorageAdapter`, default root `~/.noetic/subprocess/` (via `createFileStorage({root: resolveSubprocessRoot()})`). On `reattach(handleId)` the adapter:

1. Loads the manifest entry.
2. Re-queries `pidStarttime` against `ps -p <pid> -o lstart=`. A mismatch means the pid was recycled and the original child is gone — the handle is marked `stopped` and the manifest cleared. A match means the original child is still alive.
3. Rebinds the unix-domain socket at `socketPath` so the IPC server resumes accepting frames.
4. Returns a rehydrated `SubprocessHandle` whose `status` reflects current liveness.

`listLive()` scans the manifest prefix and filters by liveness. Stale entries (pid gone or starttime drift) are pruned as they are detected.

### Manifest shape (in-memory adapter)

The in-memory adapter is the default zero-config backend and the framework's test double. When constructed without a `storage` option it keeps handles in a `Map` and returns the empty set from `listLive()`; `reattach` always returns `null`. When given a `storage: StorageAdapter` it additionally persists each handle's step request and metadata, and implements `reattach(handleId)` as an **idempotent replay** of the persisted step request — "reattach" here means "re-execute the step from the original input", not "resume mid-flight". This semantics is honest about the in-memory adapter's role (fast, deterministic, in-process) and matches the test double's purpose: verify the surface area without simulating a real OS process.

### Host recovery

On CLI startup, the host calls:

```typescript
import { reattachLiveChildren } from '@noetic-tools/cli';

const { handles, contexts } = await reattachLiveChildren(harness);
```

The helper enumerates `harness.subprocess.listLive()`, invokes `harness.restore(executionId)` per handle that carries an `executionId`, and returns a `Map<handleId, Context>` keyed by handle id so the TUI can target each restored context with its pending ask-user replay and live chat. When no durable storage is configured, both the handle list and the map are empty — the call is a cheap no-op.

## Durable IPC

### `DurableOutboundQueue`

When an IPC server wants its outbound frames to survive parent crashes (so chat can resume exactly where the peer left off), it wraps its send path in a `DurableOutboundQueue`:

```typescript
interface DurableOutboundQueue {
  append(frame: string): Promise<{ seq: number; frame: string }>;
  frameRange(startSeq: number): Promise<ReadonlyArray<{ seq: number; frame: string }>>;
  ackUpTo(throughSeq: number): Promise<void>;
  lastAckedSeq(): number;
  headSeq(): number;
  close(): Promise<void>;
}

function createDurableOutboundQueue(opts: {
  storage: StorageAdapter;
  socketPath: string;
}): Promise<DurableOutboundQueue>;
```

The queue is a pure transport primitive. It knows nothing about frame shape; frames are opaque strings (encoded by the server before enqueue). Each queue is namespaced under `durableOutboundQueue:<socketId>:` where `socketId` is a stable derivation of `socketPath` with reserved filesystem chars escaped.

Storage layout:

```
durableOutboundQueue:<socketId>:meta         → { lastAckedSeq, headSeq }
durableOutboundQueue:<socketId>:frame:<seq>  → "<frame string>"
```

Invariants:

- `headSeq` is the highest seq ever assigned. Appends start at `headSeq + 1`. Monotonic across the queue's lifetime; never reused even after full compaction.
- `lastAckedSeq <= headSeq`. No frame with `seq <= lastAckedSeq` is persisted.
- `ackUpTo(throughSeq)` deletes every frame whose seq is at most `min(throughSeq, headSeq)`, then advances `lastAckedSeq` to that value; a delete that fails leaves `lastAckedSeq` where it was, so the same ack can be given again. Mutating calls (`append`, `ackUpTo`, `clear`) run one at a time.

Recovery: on load, the queue walks the `frame:` prefix and merges with the cached `meta` doc. A crash between frame write and meta flush leaves a frame whose seq is above the cached `headSeq`; the scan detects it and bumps `headSeq = max(cachedHead, scannedSeq)`.

### Protocol v2 frames

The on-wire protocol is newline-delimited JSON validated by Zod at both ends. Protocol v1 covered basic subscribe / send / hello / item / event / status / ack / error / bye frames. Protocol v2 adds three frames for the durable outbound path:

```typescript
// Server → Client: wrap an outbound frame with its assigned seq.
// The inner frame is carried as unknown to dodge recursive Zod schemas; the
// client re-parses it as a ServerFrame after unwrapping.
interface DurableFrame {
  type: 'durable';
  seq: number;
  frame: unknown;
}

// Client → Server: "I've seen up to seq N — replay anything past that".
// ackedThrough: 0 means "replay every still-persisted frame".
interface DurableResumeFrame {
  type: 'durableResume';
  ackedThrough: number;
}

// Client → Server: "I've processed every durable frame with seq ≤ N —
// you may compact them from the queue".
interface DurableAckFrame {
  type: 'durableAck';
  throughSeq: number;
}
```

`PROTOCOL_VERSION = 2` in `agent-ipc-protocol.ts`. The new frames are backwards compatible: servers and clients that do not opt into durable delivery neither emit nor receive them, and v1 peers continue to interoperate against the unwrapped frames.

### Server integration

A server that composes a `DurableOutboundQueue` wraps every non-handshake outbound frame:

1. Encode the original frame (e.g. an `item`, `event`, `status`, or `askUserRequest`) as a JSON string.
2. `const { seq } = await queue.append(encoded)`.
3. Send `{ type: 'durable', seq, frame: originalFrameObject }` on the socket.

On a client reconnect that carries a `durableResume { ackedThrough }` handshake, the server replays `queue.frameRange(ackedThrough + 1)` in order before resuming live emission. On a `durableAck { throughSeq }` the server calls `queue.ackUpTo(throughSeq)` to compact.

### Client integration

Clients track the highest seq they have successfully processed. On every reconnect they send `durableResume { ackedThrough: <last processed seq> }` immediately after the server's `hello`. For each `durable` frame received, they re-parse `frame` as a `ServerFrame`, apply it, and eventually send a `durableAck` once the frame is durably consumed by the application (persisted to the chat JSONL, rendered to the TUI, etc.).

## Host-restart recovery flow

End-to-end restart sequence for a CLI host:

1. **Boot** — CLI constructs `harness` with a durable `StorageAdapter` (e.g. `createFileStorage({root: '~/.noetic/checkpoints'})`), a durable `SubprocessAdapter` (e.g. `createLocalSubprocessAdapter({storage: createFileStorage({root: '~/.noetic/subprocess'})})`), and a `CheckpointStore`.
2. **Reattach** — calls `reattachLiveChildren(harness)`. The helper lists `harness.subprocess.listLive()`, calls `harness.restore(executionId)` per handle carrying an `executionId`, and returns the handles + restored contexts.
3. **Reopen sockets** — for each handle the host reopens the unix-socket IPC client against `manifest.socketPath`. The client sends `durableResume { ackedThrough: <persisted last-ack> }` after the handshake; the server replays missed frames in order.
4. **Replay ask-user** — snapshots with non-empty `askUser` arrays are re-delivered to the TUI modal queue so pending prompts resume from the pre-crash UI state.
5. **Resume** — each restored context continues to receive frames from the IPC server. User input on the restored chat flows through `harness.execute` as normal.

When any piece of the chain is misconfigured (no storage, no checkpoint store, no durable adapter), the corresponding recovery step returns an empty set or null and the system degrades gracefully to "fresh start".

## Storage layout

The CLI's durable execution uses three distinct on-disk roots so tools and operators can locate each concern independently:

| Concern | Default root | Owner | Shape |
|---|---|---|---|
| Subprocess handle manifests | `$HOME/.noetic/subprocess/` | `SubprocessAdapter.reattach`/`listLive` | One JSON file per manifest key. |
| Checkpoint snapshots | `$HOME/.noetic/checkpoints/` | `CheckpointStore.save`/`load` | One JSON file per `execution:<id>:snapshot` key. |
| Durable IPC outbound queues | `$HOME/.noetic/subprocess/` (or a caller-supplied storage) | `DurableOutboundQueue.append`/`frameRange` | One JSON file per `frame:<seq>` + one per `meta`. |

Subprocess and IPC queue storage share a root because the adapter already provides a `StorageAdapter` and wiring a second one would force callers to coordinate two storage adapters per launch. Keeping the checkpoint-snapshot root distinct makes "discard all recovery data" a single directory removal.

A thread's display output (`08-runtime` § Display output) is kept in the harness's `StorageAdapter` under `output:<threadId>`, one key per thread holding every snapshot. It is outside the `execution:<id>:` and `session:<threadId>` keys: `clearCheckpoint`, an abandoned turn and ledger pruning leave it alone, `restore()` never reads it, and nothing replays from it. `forget({ threadId })` deletes it (§ Forgetting).

The flow a turn stored (§ Stored flows) is kept in the harness's `StorageAdapter` under `execution:<executionId>:flow`, one key per unfinished turn holding `{ version, hash, source }`; the turn's record (`session:<threadId>`) keeps the hash. It lies under `execution:<id>:` with the turn's checkpoint and ledger and goes when they do: `clearCheckpoint`, the turn ending or being abandoned, and a `forget` of the execution or its thread delete it. Ledger pruning and `restart` leave it; a restarted turn replaces it when it begins again.

Both root defaults respect `NOETIC_HOME` (if set, the roots become `$NOETIC_HOME/subprocess` and `$NOETIC_HOME/checkpoints`), so embedders that run under sandboxed or isolated home directories can relocate them with a single env var.

## Guarantees and limitations

**What durable execution guarantees:**

- Every completed step, every finished model-loop round, every spawned child, and every ask-user prompt survives a host crash when durable storage is configured. A new harness over the same storage resumes the execution, replaying what finished and sending the first unfinished model call exactly the history it had.
- Restart rediscovers running children and rebuilds the parent context for each.
- IPC replay is exactly-once at the frame level when the client tracks `durableAck` correctly — no losses, no duplicates.
- Schema version drift surfaces as a typed error, not silent corruption.
- On storage with `swap`, one harness at a time writes a thread's turn (§ One writer per turn), and a failed durable write stops the turn (§ Fail-stop).
- A turn that began on a JSON workflow finishes on that workflow, whatever version the harness that resumes it runs, as long as that harness can still build it (§ Stored flows).
- With parking on, a turn waiting on a replayable event holds no process, and resumes on any harness over the same storage with no finished model call made again (§ Parked turns).
- Every paid model call is recorded before it is sent. A call cut off after its response headers arrived is settled at the provider's exact cost once the provider has priced it; one cut off earlier is held at its ceiling. Neither is dropped by a discard (§ Paid dispatches).

**What durable execution does not guarantee:**

- **LLM mid-stream.** A round cut off mid-stream is asked again on resume; the rounds before it replay. Its first bill is settled from its dispatch record, not lost.
- **Prices for every cut-off call.** A call cut off before any response byte has no generation id, so it can only be bounded, never priced: it stays held until written off.
- **The tool interrupted mid-round.** The one tool call running when the host died runs again on resume, with the same idempotency key. Calls that had finished do not, in a recorded round or a cut one.
- **Non-idempotent `runCode` bodies.** A crash between a step's side effect and its ledger append re-runs the step body, whose side effects already landed. The framework cannot make arbitrary user code idempotent; use stable step ids and idempotent bodies where durability matters.
- **Third-party state outside the framework.** If a `runCode` mutates an external database, the database's state is not part of the snapshot. Callers that need cross-system consistency must integrate with their database's own transaction / idempotency primitives.
- **Adapter-specific identity drift.** The local adapter's `reattach` verifies `pidStarttime` against `ps`, which is a best-effort check; a truly adversarial pid recycle within `<1s` can evade detection. Out-of-the-box this is safe enough for interactive workloads; production-critical usage should run the child under a supervisor that owns pid identity.

## Examples

### Survive a host crash: file-backed storage

```typescript
import { AgentHarness, createFileStorage, createCheckpointStore } from '@noetic-tools/core';
import { createLocalSubprocessAdapter } from '@noetic-tools/core/adapters/node';

const storage = createFileStorage({ root: `${process.env.HOME}/.noetic/checkpoints` });
const subprocess = createLocalSubprocessAdapter({
  storage: createFileStorage({ root: `${process.env.HOME}/.noetic/subprocess` }),
});
const checkpointStore = createCheckpointStore({ storage });

const harness = new AgentHarness({
  name: 'durable-agent',
  agentGraph: myAgent,
  params: {},
  environment: {
    subprocess,
    storage: { checkpointStore },
  },
});
```

Any `detachedSpawn` through this harness lands a manifest entry; any `execute()` turn lands a checkpoint. Restart the process, construct the same harness, call `reattachLiveChildren(harness)`, and every live child comes back with its parent context rebuilt.

### Durable IPC server

```typescript
import { createDurableOutboundQueue } from '@noetic-tools/core/adapters/node';

const queue = await createDurableOutboundQueue({ storage, socketPath });

// On each outbound frame:
const encoded = JSON.stringify(frame);
const { seq } = await queue.append(encoded);
socket.write(encodeFrame({ type: 'durable', seq, frame }));

// On client durableAck:
await queue.ackUpTo(ack.throughSeq);

// On client durableResume:
for (const entry of await queue.frameRange(resume.ackedThrough + 1)) {
  socket.write(encodeFrame({ type: 'durable', seq: entry.seq, frame: JSON.parse(entry.frame) }));
}
```

The queue is transport-agnostic — any framed byte stream (unix socket, WebSocket, TCP) can use the same pattern.

## Future Considerations

- **LLM mid-stream resume.** If providers expose resumable streams, durable execution can carry an in-flight stream id across the restart boundary. Today the cut-off round is asked again.
- **Checkpoint coalescing.** Snapshots after every step boundary may become a bottleneck for very tight turns. A configurable debounce window (e.g. "don't snapshot more than once per 50ms") would reduce I/O without losing recovery guarantees — the next snapshot simply includes both changes.
- **Adapter-level durability for distributed backends.** `AgentHarness` already takes any `CheckpointStore`, so a distributed backend (Temporal event store, Inngest step state, etc.) plugs in by implementing that surface against its own persistence layer — the schema is portable. No separate harness class is needed.
- **Handle manifest GC.** Today stale manifests are pruned when `reattach` or `listLive` detects liveness drift. A periodic GC pass that compacts manifests older than the oldest live `lastSeenAt` would bound disk usage on long-running hosts.
