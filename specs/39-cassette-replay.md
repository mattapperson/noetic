# Spec 39: Cassette Replay Mode

## Purpose

Cassette Replay Mode is a dev-tooling, debugging, and deterministic testing mode on `AgentHarness`. It records every external provider boundary (model rounds, tool calls, decisions, ACP agents, connection `call`/`wait`/`verify`, embeddings, approval holds, loop elapsed time, and `inParallel` settle order) into `environment.storage.adapter` under `cassette:*` keys. On subsequent runs over the same storage:

- Matching boundaries replay recorded outputs with zero live calls and `billedCost: 0`.
- On the first divergence (`strict: false`, the default), execution emits a `step_diverged` framework event (`{ threadId, path?, stepId?, reason, diff? }`), switches to live mode for the affected branch, completes the turn, and commits the updated turn (writing staged blobs/embeds and the turn document, updating `meta` via compare-and-swap, then deleting stale trailing turn documents).
- In CI / regression testing (`strict: true`), Noetic guarantees zero live calls and zero storage writes (including making `forget()` a no-op for cassette keys), throwing `NoeticError` (`kind: 'replay_diverged'`) with a structured diff on any miss, schema change, unconsumed entry, or unconsumed trailing turn.

## Public API

### `AgentHarnessOpts.cassette`

```ts
export interface CassetteConfig {
  strict?: boolean;
}
```

Enabled on `new AgentHarness({ ..., environment: { storage: { adapter } }, cassette: true | { strict?: boolean } })`.

- `environment.storage.adapter` is required when `cassette` is enabled (`CASSETTE_STORAGE_REQUIRED`).
- `environment.storage.adapter` backs **only** `cassette:*` keys. All non-cassette runtime state (in-flight layer state, session history, display output) runs on a fresh throwaway in-memory `StorageAdapter` and `LayerStateStore`, so there is no double storage.
- Combining `cassette` with explicit `durability: true`, `environment.storage.checkpointStore`, `environment.storage.layerStateStore`, `environment.storage.lease`, or `environment.storage.park` throws `NoeticConfigError` (`CASSETTE_DURABILITY_CONFLICT`).
- `forceAtomicRecall` is forced `true` in cassette mode for deterministic layer assembly.

### Supporting Public Additions

- `Tool.version?: string` — optional version string included in tool call cassette fingerprints so bumping a tool's implementation invalidates prior recordings.
- `CreateFileStorageOptions.pretty?: boolean` (`@noetic-tools/platform-node`) — optional pretty-printed JSON output for git-diffable cassette files on disk.
- `NoeticError` variant `replay_diverged` (`threadId`, `path?`, `stepId?`, `reason`, `diff?`), registered in `TURN_ENDING_KINDS`.

## Storage Layout

All keys live under `cassette:<encodeURIComponent(threadId)>:`:

- `cassette:<tid>:meta` — `{ schemaVersion: 1, turnKeys: string[] }`
- `cassette:<tid>:turn:<turnKey>` — `{ schemaVersion: 1, clockMs, tzOffsetMinutes, messageCount, entries }`
- `cassette:<tid>:embeds` — `{ schemaVersion: 1, entries: Record<hash, number[]> }`
- `cassette:<tid>:blob:<sha256>` — `{ mimeType, base64 }` for native `BlobRef` payloads

`harness.forget({ threadId })` deletes all `cassette:<tid>:*` keys and resets the thread's turn cursor (no-op in `strict: true` mode so strict runs perform zero storage writes).

## Provider Boundaries & Determinism

- **Model rounds**: `<stepPath>/round#<n>` (or `<stepPath>/call` for `_testCallModel`). A `harness.callModel()` that a `runCode` step's code makes records at the step's path when it is the first of the attempt, and at `<stepPath>/!model:<hash of the request>#<n>` when it is a later one, so calls that run side by side keep recordings and held calls apart. An older cassette kept all of them at the step's path: a later call that has no entry of its own is given the one there, when that was recorded for the same request. What code starts is numbered in the order it starts it, whatever its execution path (`23a-step-level-resume` § The execution path). Replays emit `item_appended` plus synthetic `response.output_text.delta` / `response.reasoning.delta` (carrying `itemId`, no `outputIndex`) so text/reasoning/item streams match live runs.
- **Tool calls**: `<roundPath>/call#<ordinal>:<toolName>` and `<stepPath>/tool:<toolName>` for `invokeTool`. Replays regardless of `Tool.durable`, validates against `tool.output` (`schema_changed` on mismatch), and captures/reapplies `layerWrites`, `lastStepMeta`, `cwd`, and `appendedItems` (without re-running `onItemAppend`). Tools that mutate `ctx.state` or write to foreign layer state are marked non-replayable and re-run live.
- **Decisions**: `<stepPath>/decide#<ordinal>` via `DecideRequest._billTo`. A hit
  returns the recorded answers and provenance with zero billed cost and no
  provider lookup. The decide step emits `decision_completed` with a fresh
  invocation ID and `replayed: true`. Older recordings lack provider omission
  markers. Provider and parse failures are surfaced during recording rather
  than stored as successful decision answers.
- **Extractions** use `<stepPath>/extract` (kind `extract`). The request fingerprint keeps the image assets in order because Clairic reads them by position.
- **Extraction in dynamic plans** uses `<stepPath>/plan-extract` (kind `plan-extract`) when the planner offers extraction. Replay uses that entry to keep the planner prompt stable without an OpenRouter key.
- **Layer model calls**: `<stepPath>/layer-call#<ordinal>`.
- **Embeddings**: `ctx.memoizeEmbed` per-text content-hashed cache in `cassette:<tid>:embeds`.
- **Connections & ACP**: `<stepPath>/call`, `<stepPath>/wait`, `<stepPath>/verify:<id>` (or `<stepPath>/verify` for list-subject `verify`), `<stepPath>/acp` (hashing `cwd` only when `step.cwd` is explicitly configured so cassettes stay portable across working directories), with native `BlobRef` persistence/restoration and stateful prefix guards (`stateful_prefix_required`).
- **Effect prefix guard**: Replaying a `Tool.durable === true` tool (or `once`/`effects`/`annotations.destructiveHint: true` connection call) followed by a live miss on the same turn (excluding sibling legs of an active `inParallel` that do not depend on the leg that replayed it) or a subsequent turn throws `replay_diverged` (`effect_prefix_required`).
- **Approval & result holds**:
  - `askApproval` records `<stepPath>/hold#<ordinal>` with `{ source: 'approver' | 'decision' | 'deadline', approval }`. On replay, `approver` consults `approveToolCall` and compares the result, `decision` re-raises the hold so `pending()` surfaces and compares the incoming decision, and `deadline` replays the recorded timeout decision immediately.
  - Result holds (`hold()` returned by a model-invoked tool or `invokeTool`) record `<toolPath>/hold#result` with `{ source: 'decision' | 'deadline', reason: 'result', request, resolution }`. On replay, `decision` re-raises the hold without re-running `tool.execute`, reapplies the tool body's recorded side channels, and compares the incoming answer; on a non-strict answer mismatch it taints the lane, re-records the updated hold and tool output while preserving the body's recorded side channels, and records a `Tool.durable === true` body in the replayed effect prefix so any subsequent live call throws `effect_prefix_required`. `deadline` replays without re-running `tool.execute` (re-raised as already overdue in model rounds so it settles after later siblings with zero wall-clock wait).
  - Held-call settle order: when a model round has several held calls, `<stepPath>/round#<n>/held-order` (`kind: 'held_order'`) records `{ settleOrder }`. On replay, overdue deadline holds are deferred while any earlier-recorded held call is still open and eligible calls are settled in recorded order, so mixed decision and deadline holds preserve exact round output order.
  - A connection step (`call`, `wait`, `verify`) that replays its result asks nobody: the holds recorded beneath it count as read.
  - **Limit.** A round with several held calls of which one is a connection's operation, or with a denied operation, does not replay. Strict mode throws `replay_diverged`. Otherwise the round goes live, and a normal tool beside the denied operation runs again.
- **Loop elapsed time**: `<loopPath>/until#<iter>` records and replays `Snapshot.elapsed`.
- **Parallel execution**: `<inParallelPath>/order` records `{ settleOrder, rejectOrder?, outcomes, winner?, decided? }`, isolates sibling taint except from a path to the paths that depend on it, and gates `bridge.settle` (or leg completion when no layers are configured). `decided` holds, per path of an open graph (`03-control-flow` § Open Graphs), the decision that ended it, and replay applies it without asking again. A graph that takes additions is not recorded: what is added to it is in no document, so a harness with a `cassette` refuses to run one (`OPEN_GRAPH_UNREACHABLE`).
- **Retries**: On `attempt > 0`, stale entries beneath `<stepPath>` are dropped and unnamed-lane side channels are folded into `<stepPath>/retry#<attempt>` so unmodified replay hits cleanly.
- **Content clock & timezone**: Each turn freezes `(clockMs, tzOffsetMinutes)` and threads them to `temporal()`, `plan()`, `taskState()`, `steering()`, and `verify`.
- **Steers**: Mid-turn delivery modes (`between-rounds`, `next-item`, `interrupt`) are rejected with `replay_diverged` (`steer_unsupported`).

## Closing

Always call `await harness.close()` at the end of a cassette run or test:

- `close()` closes context streams, ends the event stream of every thread nothing can still write to, and waits for in-flight root `run()` calls and session turns to finish committing (waking any `messageCount` shortfall waiters). A turn reading such a stream therefore receives `{ done: true }` after any buffered events, finishes, and commits rather than blocking `close()`.
- A thread can still be written to while it has a session turn in flight or, on an interactive harness, a root `run()` (only there does a root write to its thread's stream), including one a tool runs on another thread. Its stream stays open until that work is done, so a reader sees its last event.
- A stream a ring of waits hangs on is ended too, since no thread in a ring can move: some thread is parked reading the stream while the stream's own thread waits, directly or through other threads (`run()`, `getAgentResponse()`, `waitForIdle()`, or a stream read), on that reader. The shortest ring is a turn reading its own thread's stream. A thread that waits on a ring from outside it keeps its stream: it wakes once the ring breaks. Waits are tracked per thread, so a thread at work while one of its reads is parked in a ring (in another `inParallel` leg, or a read it does not await) counts as in the ring; its stream ends at `close()` and the turn still finishes and commits.
- `close()` sees only the waits a step or tool makes through its own harness (`ctx.harness`, `toolCtx.harness`). A step that reads a stream or awaits a turn through the host's harness reference is not tracked, and can block `close()`.
- Any turn still held waiting on a person or future deadline at `close()` — or transitively blocked awaiting another held turn (`run()`, `getAgentResponse()`, `waitForIdle()`, or session streams on `ctx.harness`) — is abandoned: nothing is committed to cassette storage (including staged embeds), its thread's event stream is left open so that nothing reading it wakes, and its thread is exempted from the trailing-turn `unconsumed_turns` check. Unrelated in-flight turns still finish, commit, and undergo strict verification.
- In `strict: true` mode, `close()` runs `verifyStrictClose()`, throwing `NoeticError` (`kind: 'replay_diverged'`) for any unconsumed trailing recorded turns (`unconsumed_turns`) or any unobserved/swallowed strict replay error (including a latched strict error on a held turn).

## Config Error Codes

- `CASSETTE_STORAGE_REQUIRED` — `cassette` enabled without `environment.storage.adapter`.
- `CASSETTE_DURABILITY_CONFLICT` — `cassette` combined with explicit durability options.
- `CASSETTE_THREAD_ID_REQUIRED` — `createContext()` called without `threadId` on a root context in cassette mode.
- `CASSETTE_EMPTY_STEP_ID` — key-owning step dispatched with an empty `id` in cassette mode.
- `CASSETTE_CONCURRENT_ROOT` — overlapping root `harness.run()` calls on the same `threadId` in cassette mode.
