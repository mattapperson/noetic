# Platform Packages

> **Depends On:** `08-runtime` (FsAdapter, ShellAdapter, SubprocessAdapter, createLocal* factories), `23-durable-execution` (durable IPC, agent-ipc, step-bootstrap)
> **Exports:** (per-package, see below)
> **Source of truth:** `packages/platform-node/src/`, `packages/platform-browser/src/`
> **Docs:** `packages/web/content/docs/framework/platform-packages.mdx`

---

## Overview

`@noetic-tools/core` is the minimal, runtime-agnostic package. It defines the `FsAdapter`, `ShellAdapter`, `SubprocessAdapter`, and `StorageAdapter` contracts, and ships **in-memory adapters only** as built-in implementations. Every concrete backend that requires a specific runtime — Node's `fs/promises`, `child_process`, unix sockets, IPC framing, or browser APIs like OPFS — lives in a platform package.

Two platform packages ship:

- **`@noetic-tools/platform-node`** — Node.js ≥ 20 backends: local filesystem, local shell, local subprocess (OS child-process lifecycle, POSIX signals, unix-domain-socket IPC, and `open` for processes whose stdio the caller holds), subprocess adapters that reach a remote runner (`createWebSocketSubprocessAdapter`, `createCommandSubprocessAdapter`), durable outbound queue, agent-ipc client/server, step bootstrap entry, file-backed storage.
- **`@noetic-tools/platform-browser`** — Browser, Cloudflare Worker, and Vercel Edge adapter glue. Currently re-exports core's runtime-neutral in-memory adapters for ergonomic imports; native OPFS / IndexedDB adapters are a future consideration (see below).

Each platform package declares only the peer dependencies relevant to its runtime. A consumer targeting Node installs `@noetic-tools/platform-node`; a consumer targeting a browser installs `@noetic-tools/platform-browser`. Neither pulls dependencies from the other, so bundle size stays proportional to the chosen runtime.

## Motivation

Prior to this split, Node-only code lived inside `@noetic-tools/core` under the `@noetic-tools/core/adapters/node` subpath export. Browser consumers either imported that subpath (and paid for `node:child_process` bundler shims) or hand-rolled their own adapters. Each package now carries exactly the deps it needs:

- `@noetic-tools/core` — zero runtime-specific deps, zero third-party peers beyond `zod` and the OpenRouter SDK. Safe in every environment. Exports only contracts, in-memory adapters, and the agent harness.
- `@noetic-tools/platform-node` — Node APIs (`node:fs/promises`, `node:child_process`, `node:net`, `node:path`), `ws`, and `@noetic-tools/acp` for the keeper its local adapter starts agents through.
- `@noetic-tools/platform-browser` — web platform APIs only (`navigator.storage`, `BroadcastChannel`, `fetch`); no `node:*` imports.

Consumers opt into the surface they want. Test suites that need the Node subprocess adapter add `@noetic-tools/platform-node` to their devDependencies; code-agent and cli (which are Node-only by nature) depend on it directly. Browser apps and edge workers depend on `@noetic-tools/platform-browser`. Runtime-agnostic consumers (eval) stay on `@noetic-tools/core` alone and inject whichever adapters the caller supplies.

## Package Layout

### `@noetic-tools/core`

Only platform-neutral adapter implementations ship in core: the in-memory ones, and two subprocess adapters built on a link someone else opens. Everything else is a contract or part of the agent harness / interpreter / memory stack.

```typescript
// Adapter contracts (types only)
export type {
  FsAdapter, FsStats,
  ShellAdapter, ShellExecOptions, ShellExecResult,
  SubprocessAdapter, SubprocessHandle, SubprocessRequest, /* … */
  StorageAdapter,
} from './types/...';

// In-memory adapter factories
export { createInMemoryFsAdapter } from './adapters/in-memory-fs-adapter';
export { createInMemoryShellAdapter } from './adapters/in-memory-shell-adapter';
export { createInMemorySubprocessAdapter } from './adapters/in-memory-subprocess-adapter';

// Subprocess adapters that need no platform: one from `open` alone, and the
// host's end of a remote runner over any frame link (08-runtime § Subprocess Abstraction)
export { createLinkSubprocessAdapter } from './adapters/link-subprocess-adapter';
export { createRunnerSubprocessAdapter } from './adapters/runner-subprocess-adapter';

// Harness, interpreter, context, builders — unchanged
export { AgentHarness, /* … */ } from './harness/agent-harness';
```

Peer dependencies after the split:

- `zod`, `@openrouter/agent` (unchanged).
- No runtime-specific peers (no Node-only packages).

### `@noetic-tools/platform-node`

Exports (all stable):

```typescript
// Filesystem, shell, subprocess
export { createLocalFsAdapter } from './local-fs-adapter';
export { createLocalShellAdapter } from './local-shell-adapter';
export { createLocalSubprocessAdapter } from './local-subprocess-adapter';

// A remote runner (`noetic-acp serve`), dialled by WebSocket or started by a command
export {
  createWebSocketSubprocessAdapter,
  createCommandSubprocessAdapter,
} from './runner-subprocess-adapters';

// Durable execution glue
export { createFileStorage } from './file-storage';
export { createSqliteStorage } from './sqlite-storage';
export { createDurableOutboundQueue } from './durable-outbound-queue';

// Per-task IPC (see 08-runtime § Per-Task IPC for Live Chat)
export { createAgentIpcServer } from './agent-ipc-server';
export { createAgentIpcClient } from './agent-ipc-client';
export { AgentIpcProtocol } from './agent-ipc-protocol';

// Subprocess step bootstrap entry
export { runStepBootstrap } from './step-bootstrap';
```

Peer dependencies: none. Runtime imports: Node built-ins (`node:fs/promises`, `node:child_process`, `node:net`, `node:path`, `node:os`, `node:crypto`), `ws` for the WebSocket runner adapter, and `@noetic-tools/acp/stdio`, whose `openLocalLink` opens the local adapter's links (`27-acp-agent-steps` § A local agent outlives its host).

`createLocalSubprocessAdapter(options?)` does all three jobs of a subprocess adapter on this machine: it runs `step` requests, runs `process` requests, and has `open`. Its `keeper`, `keeperDirectory`, `beforeKeeperStart`, `logDetachedStderr`, `detachedTimeoutMs`, `wrap`, `onStderr`, `onLaunch` and `agentId` options shape what `open` holds. It is the adapter a Node harness names to run ACP agents: `environment: { subprocess: createLocalSubprocessAdapter() }`.

The local adapter accepts `activity: createLiveHandles()` for run-owned ACP activity (spec 27). Native `spawn` events use the adapter's `subscribe` independently. The runner factories do not take `activity`.

`createWebSocketSubprocessAdapter({ url, token, ca? })` and `createCommandSubprocessAdapter({ command, args, env? })` are core's `createRunnerSubprocessAdapter` over a link they open: a `ws` socket whose upgrade carries the bearer token (TLS off the loopback interface), or the stdio of a command that starts the runner (`ssh host …`, `docker exec -i …`).

### `@noetic-tools/platform-browser`

Exports (all stable):

```typescript
// Re-exports of core's in-memory adapters for ergonomic imports
export {
  createInMemoryFsAdapter,
  createInMemoryShellAdapter,
  createInMemorySubprocessAdapter,
} from '@noetic-tools/core';
```

Peer dependencies: none. Runtime imports: browser platform APIs only. No `node:*` imports — bundlers targeting browsers succeed without polyfills.

### `@noetic-tools/platform-cloudflare-worker`

Exports (all stable):

```typescript
export { createD1Storage, createDurableObjectStorage };          // StorageAdapter, with swap
export { durableObjectEnvironment, durableObjectHolder };        // a harness a Durable Object owns
export { eventEndpoint, EventEndpointStatus, standardWebhookVerifier };
export { alarmWake, sharedAlarm };                               // wake preset: Durable Object alarm
export { runTurn, startTurn, wakeTurn, turnInstanceId, TURN_WAKE_EVENT }; // wake preset: Cloudflare Workflows
export { cronTurn, cronWake };                                   // Cron Trigger ticks: a harness turn, a scan
export { createSocketSubprocessAdapter, createFetchSubprocessAdapter };   // a remote runner over a WebSocket
```

A Worker cannot start a process, so its subprocess adapters run processes through a remote runner (`noetic-acp serve`, `27-acp-agent-steps` § The remote runner), each core's `createRunnerSubprocessAdapter` over a WebSocket:

- `createSocketSubprocessAdapter(accepted)` — the runner's host dialled in, and a Durable Object accepted the socket. `accepted()` is called once per link and returns an accepted socket no other link uses (`WebSocketLike`: `send`, `close`, `addEventListener`, `readyState`, and `terminate` where it has one); closing the link closes it, and waits two seconds at most for the far end to agree. A socket accepted for hibernation delivers its messages to the object's handlers, not to listeners, so such an object builds a `FrameLink` from those and calls `createRunnerSubprocessAdapter` itself.
- `createFetchSubprocessAdapter({ url, token, fetch? })` — the Worker dials: each link is a `fetch` upgrade (`Upgrade: websocket`, `Authorization: Bearer <token>`) to the `https:` form of a `wss://` URL, whose `response.webSocket` it accepts. `ws://` is refused except to a loopback host.

Like every runner adapter they refuse a `step` request and a `process` request with `stdin` (`08-runtime` § Request Dispatch).

Peer dependencies: none. It imports neither `cloudflare:workers` nor a Cloudflare types package: every helper takes a structural type naming the part of a binding it calls (`D1DatabaseLike`, `DurableObjectSqlLike`, `DurableObjectLike`, `BlobStoreLike`, `AlarmStorageLike`, `WorkflowStepLike`, `WorkflowBindingLike`, `CronTick`, `UpgradeFetchLike`, `UpgradedSocketLike`, core's `WebSocketLike`), so the real bindings fit and a test passes its own. No `node:*` imports. See § Cloudflare Workers.

### Migrating `@noetic-tools/core/adapters/node`

The existing `@noetic-tools/core/adapters/node` subpath export is removed. Consumers update imports:

```diff
- import { createLocalFsAdapter } from '@noetic-tools/core/adapters/node';
+ import { createLocalFsAdapter } from '@noetic-tools/platform-node';
```

## Dependency Direction

```
@noetic/plugin-*  ──→  @noetic-tools/cli  ──→  @noetic-tools/code-agent  ──┐
                                                                ├──→  @noetic-tools/platform-node  ──→  @noetic-tools/core
                                                                │              └──→  @noetic-tools/acp  ──→  @noetic-tools/types
                                                                │                                     ↑
                                                                └─────────────────────────────────────┘
                                                                                                      ↑
browser/edge consumer  ──→  @noetic-tools/platform-browser  ───────────────────────────────────────────┘
                                                                                                      ↑
@noetic-tools/eval  ────────────────────────────────────────────────────────────────────────────────────────┘
```

- `@noetic-tools/core` has no dependency on any platform package.
- `@noetic-tools/platform-cloudflare-worker` depends only on `@noetic-tools/core` and imports neither of its two siblings.
- Platform packages depend only on `@noetic-tools/core` (plus their runtime's built-ins and any declared peers), with one exception: `@noetic-tools/platform-node` also depends on `@noetic-tools/acp`, for the keeper its local subprocess adapter starts agents through. `@noetic-tools/acp` depends only on `@noetic-tools/types`, so there is no cycle, and it never imports a platform package.
- Node-only consumers (`@noetic-tools/cli`, `@noetic-tools/code-agent`, `@noetic/plugin-*`) depend on `@noetic-tools/platform-node`.
- Runtime-agnostic consumers (`@noetic-tools/eval`) depend only on `@noetic-tools/core` and inject whichever adapters they need via their API surface.
- Browser consumers depend on `@noetic-tools/platform-browser`.

## Sentrux Rules

Two new layer entries, both at order 81 (the existing `adapters/` tier):

```toml
[[layers]]
name = "platform-node"
paths = ["packages/platform-node/**"]
order = 81

[[layers]]
name = "platform-browser"
paths = ["packages/platform-browser/**"]
order = 81
```

Boundary rules prevent cross-platform imports:

```toml
[[boundaries]]
from = "packages/platform-node/**"
to = "packages/platform-browser/**"
reason = "platform packages must stay runtime-isolated; neither may import from the other"

[[boundaries]]
from = "packages/platform-browser/**"
to = "packages/platform-node/**"
reason = "platform packages must stay runtime-isolated; neither may import from the other"

[[boundaries]]
from = "packages/core/**"
to = "packages/platform-node/**"
reason = "core is runtime-agnostic; it cannot depend on a specific platform"

[[boundaries]]
from = "packages/core/**"
to = "packages/platform-browser/**"
reason = "core is runtime-agnostic; it cannot depend on a specific platform"
```

Context layer boundaries extend to forbid importing platform packages directly:

```toml
[[boundaries]]
from = "packages/context/src/**"
to = "packages/platform-node/**"
reason = "context layers are platform-independent; platform packages are platform-specific"

[[boundaries]]
from = "packages/context/src/**"
to = "packages/platform-browser/**"
reason = "context layers are platform-independent; platform packages are platform-specific"
```

## Migration Path

The split replaces the `@noetic-tools/core/adapters/node` subpath export with `@noetic-tools/platform-node`. There is no transitional shim: callers update their imports in a single pass.

Mechanical migration:

1. Replace `from '@noetic-tools/core/adapters/node'` with `from '@noetic-tools/platform-node'` in every import.
2. Add `@noetic-tools/platform-node` (or `@noetic-tools/platform-browser`) to the package's `dependencies`.

`@noetic-tools/code-agent` and `@noetic-tools/cli` migrate in lockstep with the package creation because they consume the Node adapters directly. `@noetic-tools/eval` does not import Node adapters today; its migration is a documentation update only.

## Tree-shakability Guarantees

- Importing `@noetic-tools/core` into a browser bundle must produce no `node:*` references in the output. Enforced by a CI test that bundles `@noetic-tools/core` with a browser target and fails on any `node:` specifier.
- Importing `@noetic-tools/platform-browser` similarly produces no `node:*` references.
- Importing `@noetic-tools/platform-node` may reference `node:*`; bundling for a browser target surfaces the mismatch as a build-time error, which is the desired behaviour.

## Storage

Both Node storage adapters implement `StorageAdapter.swap` (`23-durable-execution` § One writer per turn), so sessions on them run under a turn lease.

- **`createFileStorage({ root, pretty })`** — one JSON file per key. Pass `pretty: true` to pretty-print stored JSON (useful for diff-friendly cassette files under `39-cassette-replay`). `swap` holds a per-key lock directory (`mkdir` is the atomic step) while it compares and writes, so processes sharing `root` agree. A lock older than 10 s was left by a process that died and is removed.
- **`createSqliteStorage({ database, table? })`** — one row per key in one table (default `noetic_storage`, created when missing). `database` is an open handle the caller owns: a `Database` from `bun:sqlite`, a `DatabaseSync` from `node:sqlite`, or a `better-sqlite3` database. The package imports no SQLite driver. Each statement is atomic across the processes that open the file, and a write that fails throws.

## File Artifact Store

`@noetic-tools/platform-node` provides `createFileArtifactStore({ dir,
retention })`, the Node implementation of the `ArtifactStore` contract
(`08-runtime` § Artifact Store). Blobs are written once under
`<dir>/sha256/<aa>/<hex>` with a sidecar metadata file, and each run's manifest
under `<dir>/runs/<executionId>.json`. `@noetic-tools/platform-browser` re-exports
core's in-memory store; a browser host may implement the contract over
IndexedDB or a remote store.

## Webhook Receiver

`@noetic-tools/platform-node` provides `createWebhookReceiver({ port, publicUrl })`, an HTTP receiver passed to `mcp({ webhooks })` for servers that deliver events by webhook (`35-connections` § Events). `@noetic-tools/platform-browser` provides none; a serverless host implements the contract over its own routing.

The contract `mcp()` consumes is transport only: `register(handler)` opens an endpoint and returns `{ url, close() }`; each POST reaches `handler` as `{ headers, body }` (lowercase header names, raw body text) and is answered with the `{ status, body? }` the handler returns (the body answers a verification challenge). `mcp()` verifies deliveries itself with the secret it sent in `events/subscribe`. The Node receiver also accepts `register({ onDelivery, secret?, signal? })`, for which it verifies each delivery (Standard Webhooks signature, five-minute timestamp window, duplicate ids) before calling `onDelivery`. Either way it refuses methods other than POST (405), bodies over `maxBodyBytes` (413) and unknown or closed endpoints (404).

## Cloudflare Workers

A Worker has no process between requests, no filesystem and no timers that outlive a request. `@noetic-tools/platform-cloudflare-worker` supplies what a durable harness needs there: storage with `swap`, a way in for events, and something to call `harness.wake()`.

### Storage

Both adapters implement `StorageAdapter.swap` and `getMany`, store each value as its JSON encoding in one table (default `noetic_storage`, created when missing) and throw when a write fails.

The Durable Object SQLite and in-memory adapters also support optional `swapGuarded({ key, prev, next, guard })`. They check a second key through a synchronous guard in the same storage operation as the compare-and-set. A spill adapter runs the guard at the row swap after staging blobs. This gives spawn admission one ordering point with the caller lease. Other adapters may keep ordinary `swap`; they cannot accept a guarded spawn.

All `swap`-capable storage adapters (in-memory, Durable Object SQLite, D1, spill, Node SQLite, and Node file storage) also support optional `deleteIf({ key, prev, guard? })`, which atomically deletes `key` only when it still matches `prev` and any `guard` holds on a second key. Open-graph compaction and cleared-path cleanup use `deleteIf` so a stalled worker can never delete a newly written or reused record.


- **`createD1Storage({ database, table?, scope?, spill? })`** — one row per key in a D1 database. Every Worker bound to the database shares the storage. `swap` is a single conditional statement (`INSERT … ON CONFLICT DO NOTHING` for a missing key, `UPDATE … WHERE key = ? AND value = ?` otherwise) and wins when it changed one row. The table is made on first use.
- **`createDurableObjectStorage({ sql, table?, scope?, spill? })`** — one row per key in a Durable Object's SQLite storage (`ctx.storage.sql`). One object is one storage. `swap` reads, compares and writes with no `await` between, which an object runs as one atomic step.

`getMany` reads up to 90 keys a statement, since both databases bind at most 100 parameters.

#### Scopes

`scope` lets many storages share one table: one per tenant, user or environment. A scoped adapter reads and writes only the rows of its scope, and `list` returns only its keys.

| | Table | Primary key |
|---|---|---|
| no `scope` | `(key TEXT, value TEXT NOT NULL)` | `key` |
| `scope` | `(scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL)` | `(scope, key)` |

A table has one shape: every adapter on it is scoped, or none is. Each adapter checks the table's columns (`PRAGMA table_info`) before its first read or write: a scoped adapter on a table made without the column, or an unscoped one on a table with it, throws then, so an unscoped adapter never reads, overwrites or deletes every scope's rows. The Durable Object adapter checks when it is made, D1's on its first call. `scope` is any non-empty string. It is bound as a parameter, never written into a statement. Dropping a tenant is one statement the host runs: `DELETE FROM noetic_storage WHERE scope = ?`.

#### Values larger than a row

The SQL adapters use a conservative 2 MB inline row budget, and core keeps a thread's whole history in one value. A value that does not fit cannot be written, and under a turn lease a record that cannot be written stops the turn (`ledger_write_failed`, `23-durable-execution` § Fail-stop). `spill` moves such values out of the row:

```typescript
interface SpillOptions {
  /** Where large values go: an R2 bucket binding (`env.BUCKET`), or anything with its `get`, `put` and `delete`. */
  blobs: BlobStoreLike;
  /** A value whose JSON is over this many UTF-8 bytes is spilled. Default 1 MiB (`DEFAULT_SPILL_BYTES`). */
  maxBytes?: number;
  /** Leads every object key. Default `noetic-storage`. At most 985 UTF-8 bytes with the scope. */
  prefix?: string;
  /** Object key prefixes, besides `prefix`, whose pointers are followed: for moved rows. */
  movedPrefixes?: ReadonlyArray<string>;
}

interface BlobStoreLike {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string): Promise<unknown>;
  delete(key: string): Promise<unknown>;
}

function spillStorage(storage: StorageAdapter, options: SpillOptions): StorageAdapter;
```

`spill` on either factory is `spillStorage` around that adapter, with the scope added to the prefix. `spillStorage` is exported for any other `StorageAdapter`.

- **Writing.** A value whose JSON is over `maxBytes` is written to the blob store, and the row holds a pointer to it: the value `{ "noetic:spilled": "<object key>" }`. The SQL adapters also spill when the JSON, key, scope, and SQLite record overhead would exceed their inline row budget. A value shaped exactly like a pointer is refused: it would be read as one.
- **Only its own pointers.** A pointer is followed, and its object deleted, only when the object key starts with `<prefix>[/<scope>]/` or one of `movedPrefixes`. Any other row shaped like a pointer is read as a plain value, so a row written some other way cannot reach another scope's, or anyone's, objects.
- **One object per write.** Each spilled write makes a new object, `<prefix>[/<scope>]/<key, cut to 200 UTF-8 bytes>/<uuid>`, within R2's 1024-byte key limit; a prefix and scope that leave no room for that are refused when the adapter is made, and never overwrites one. So a pointer names one value for as long as it exists, and two writers never share an object. The write that replaces or deletes a pointer deletes the object it pointed at.
- **Reading.** `get` and `getMany` follow a pointer and return the value. A writer may delete an object between a reader's row read and its object read, so a missing object means the row is read again, up to three times. An object still missing behind an unchanged pointer is an error, not an absent key: reading it as absent would restart a turn from nothing.
- **`swap`.** The storage underneath decides the winner, in one compare-and-set, as it does without `spill`. For a spilled `prev` the adapter first reads the row and its object, and returns `false` unless the object's text is `prev`'s JSON. It then swaps on the pointer. Since an object is written once, the same pointer is the same value. The loser's new object is deleted, as is the winner's old one.
- **A write that fails** deletes the object it made only when a read shows the row does not point at it. When the row cannot be read to tell, the object is kept: an orphan costs storage, a deleted object the row points at loses the value. A swap that throws after it landed is reported as won, so a lease holder is not told it was replaced.
- **Deleting a replaced object is cleanup.** A failure to delete it is logged and leaves an orphan; the write, or the won swap, still succeeds.
- **`spillStorage` needs `swap` underneath to offer `swap`.** Over an adapter without it, the result has none.
- **Changing `maxBytes`** is safe. Rows written under the old limit still read, and `swap` matches a stored value whichever side of the new limit it is on.

D1 with `batch` and Durable Object SQL capture the displaced row in the same database operation as each `set` or `delete`. Concurrent writers can then clean up the objects they actually displaced. With a custom D1 binding without `batch`, or with the standalone `spillStorage` wrapper, those operations read the prior row separately and concurrent writes can leave an orphan. Core's contended keys use `swap` under a lease.

#### Moving rows from another table

An app that already keeps harness storage in a table of its own copies it across once, with the Workers that write to it stopped: one `INSERT … SELECT` that yields `key`, the `value` as JSON text, and `scope` when the target is scoped.

```sql
INSERT INTO noetic_storage (scope, key, value)
SELECT scope, key, value FROM old_table;
```

Rows that point at spilled objects in another format are rewritten to this package's pointer in the same statement; the objects stay where they are, because a pointer holds the whole object key, and the adapter is given their key prefix as `movedPrefixes` so it follows them. For a table whose spilled rows hold `<marker><object key>` as text:

```sql
INSERT INTO noetic_storage (scope, key, value)
SELECT scope, key,
  CASE WHEN substr(value, 1, length(:marker)) = :marker
    THEN json_object('noetic:spilled', substr(value, length(:marker) + 1))
    ELSE value
  END
FROM old_table;
```

To keep the old table instead, pass its name as `table`. It then needs exactly the columns above under those names; a further column must be nullable or have a default, since the adapters do not write it.

### Event endpoint

A webhook is the host's business: core has no webhook concept (`35-connections` § Events). `eventEndpoint({ emit, verify?, toEvent, harness? })` is the last step, from a request the host accepts to an event a source emits. It returns a `fetch`-shaped handler:

| Answer | When |
|---|---|
| `405` | The request is not a POST. |
| `401` | `verify(request, body)` returned false or threw. |
| `400` | `toEvent(body, request)` threw. |
| `204` | `toEvent` returned `undefined`: a delivery that carries no event. |
| `503` | `harness.start()` or `emit` rejected: the event is not stored, and the provider should send it again. |
| `200` | `emit` resolved, which is when every listening trigger has stored the event. |

Before the harness has started, no trigger is listening: a source then holds an emitted event in memory for its first listener and `emit` resolves, though nothing durable has the event, and a Worker's memory does not outlive the request. Given `harness`, the endpoint awaits `harness.start()` before it emits, so the first request of a cold Worker stores its event. `start()` is idempotent.

`standardWebhookVerifier({ secret, toleranceMs?, now? })` throws when it is built with a secret that is not base64, not on each delivery. It is a `verify` for Standard Webhooks signatures on Web Crypto. It does not drop a repeated `webhook-id`; a trigger's inbox dedupes by event id, so `toEvent` uses the `webhook-id` as the event's id.

### Waking parked turns

A harness in a Worker is built with `park: { autoWake: false }`: its own timers do not outlive the request. The host picks one preset.

**Alarm.** `alarmWake({ harness, alarms, now? })`, in a Durable Object, with `alarms` the object's `ctx.storage` and `now` the clock the harness runs on when it is not `Date.now`. In place of `alarms` the host may pass `schedule`, when the object needs its one alarm for work of its own (below).

- It listens with `harness.onWakeTimeChange()` and keeps the object's alarm at the time it hears, deleting the alarm when there is none. The host sets no alarm itself: the first is set when the harness starts, and a turn that parks does not answer until its alarm is set. Given `schedule`, it calls `schedule(at)` wherever it would have set or deleted the alarm, and sets nothing itself.
- `wantedAt()` is the time it last asked for, or undefined.
- `alarm()`, called from the object's `alarm()` handler, calls `harness.start()`, `harness.wake()` and `harness.waitForIdle()`, then sets the alarm to `harness.getNextWakeTime()`, since the alarm that fired is spent even when the time did not change. `getNextWakeTime()` covers a turn a dead Worker was cut off in: it is due when that Worker's lease runs out, so the alarm is neither dropped nor fired in a loop before then. Starting the harness is what makes a `cron()` source deliver the ticks that fell due while nothing ran. A wake time that is still in the past after the pass (something due that this pass could not do) is not set as it is, since an alarm in the past fires at once: the alarm is set 30 seconds ahead. It does not throw for a turn that failed, since a throw makes the runtime retry the alarm.
- `stop()` stops the listening.
- A turn that was cut (`23-durable-execution` § Cut turns) is due after its back-off, so the alarm brings it back, and gives up after `lease.cut.attempts`. The host does not catch `lease_lost` or `ledger_write_failed` itself.

**One alarm, several owners.** A Durable Object has one alarm, and a real object needs it for its own work too. `sharedAlarm(ctx.storage)` merges the times each part wants:

- `schedule(name)` returns a `schedule` function for one part, which `alarmWake` takes: each part says the time it wants, or undefined for none.
- Outside the alarm handler a part's time only ever moves the stored alarm earlier: after the isolate restarts the other parts' times are no longer in memory, and an alarm that fires early does no harm.
- Updates to the stored alarm run one at a time, so two parts asking at once leave it at the earlier time.
- `alarm(handler)`, called from the object's `alarm()`: it forgets every time that has come, runs `handler`, in which each part does its work and says its next time again (`alarmWake`'s `alarm()` does), and then sets the alarm to the earliest time any part wants, deleting it when none does. A part whose time has not come keeps it. If `handler` throws, any due part that did not say a time again is kept at `now + 30s`, and the stored alarm is not deleted when no part wants a time (such as after an isolate restart); the throw still reaches the runtime, which retries the alarm, and when setting the alarm fails as well, the handler's error is the one thrown.

```typescript
export class Session extends DurableObject {
  #alarms = sharedAlarm(this.ctx.storage);
  #harness = buildHarness({ holder: this.ctx.id.toString(), turnOptions: (turn) => this.optionsFor(turn) });
  #wake = alarmWake({ harness: this.#harness, schedule: this.#alarms.schedule('noetic') });
  #retry = this.#alarms.schedule('retries');

  async alarm() {
    await this.#alarms.alarm(async () => {
      await this.#wake.alarm();
      await this.#retry(await this.retryWrites());
    });
  }
}
```

**The lease holder.** An object passes its own id as the lease holder, `environment.storage.lease.holder = ctx.id.toString()` (`23-durable-execution` § One writer per turn): the object that comes back after its isolate died takes its turns over at once, and the alarm finds them due at once rather than one lease period later. The package exports `durableObjectHolder(ctx)` for it.

A `cron()` trigger therefore runs on the alarm preset as it does on Node, with the schedule written once.

**Cloudflare Workflows.** One Workflow instance per turn. `runTurn({ harness, step, turn, options?, maxWaitMs?, now? })` is called from the Workflow's `run`:

1. Step `turn-0` delivers the message with `harness.execute()` and reads the response.
2. While the response is parked, `step.waitForEvent('wait-<n>', { type: TURN_WAKE_EVENT, timeout })` sleeps until the turn's deadline or a wake event. With no deadline it sleeps `maxWaitMs` (default 24 hours). A wait that times out is the deadline arriving, not an error.
3. Step `turn-<n>` finds the turn by its message id in `harness.getStoredThread()` and calls `harness.wake({ threadId, executionId, options })` for it, then reads the response. A turn woken with nothing to do parks again and the loop repeats. A turn that was cut (`23-durable-execution` § Cut turns) waits the same way, until its `wakeAt`. A turn that has finished, here or on another harness, is answered with its recorded answer.
4. It resolves `{ text }`, or `{ text: '', gone: true }` when the turn ended without an answer or there was none left to wake. A thread keeps the answers of its last 20 turns (`23a-step-level-resume` § Sessions), so an instance that looks after 20 more have finished resolves `gone` for a turn that may have been answered. A turn that is there but could not be woken, because another Worker holds its lease or is running it, is not gone: the instance looks again later.

`runTurn` needs a harness with durable storage: the record says which turn has the message and whose answer is whose. A turn that leaves no record fails with `WORKFLOW_TURN_NOT_RECORDED`, after it ran: before that, a thread with no record looks like a new one. The step returns that it found none and `runTurn` throws outside it, so Workflows does not retry the step and the turn runs once.

Several people may share a thread, with an instance for each message. An instance passes its `options` to its own turn only, and resolves that turn's answer only:

- **Given up.** A message whose turn was interrupted, aborted or abandoned resolves `gone`, and the turn that replaced it is left to its own instance. The record names such messages (`dropped`, `23a-step-level-resume` § Sessions), so a retried step, or another Worker, does not run them again. A message aborted before its turn began, or before its cut turn went on, while it waited for the lease, is one of them. On D1, which cannot guard a write with the lease, `abort()` from a Worker that has nothing in hand does not stop a turn that a live Worker is running, or that a dead one still holds the lease of. It gives up a failed or cut turn whose lease has run out. A turn that failed or was cut is not given up, even once another message has replaced it: its message is delivered again.
- **Taken as a steer.** A steer that a running turn took shares that turn's outcome: its answer if it finishes, and `gone` if it is interrupted or aborted, on every storage. An `interrupt` does not hand it on to the turn that replaces its own. If the turn fails and is not run again, the steer is still on record, and runs as a turn of its own.
- **Run by another instance.** The harness that ends a turn goes on with the messages kept behind it, in that Worker and without the options they were sent with (`23-durable-execution` § A message for a parked thread). The first instance still answers with its own turn's answer, and the second finds its turn parked or finished.
- **Several messages in one turn.** The turn runs with the options of the first, so that one's instance wakes it. The others wait, and resolve the same answer. If the turn failed and the first one's instance is out of retries, another delivers its own message again. That runs the whole turn again, with the harness's `turnOptions` and not the later message's options, and the later instance fails with it if it fails again.

What an instance does next comes from the thread's record alone. Each time it looks, the message is in one of these states:

| The record says | The instance |
|---|---|
| Its turn finished | Resolves the recorded answer. |
| Its message is `dropped`, as is a steer that `keptSteers: 'drop'` dropped | Resolves `gone`. |
| Nothing about it, on the first step or while no Worker has taken it yet | Delivers it, with its own options and `deliveryMode`. |
| It is to run again (`retry`): its failed or cut turn, or the one that took it as a steer, was replaced by another message's | Delivers it, with its own options and `deliveryMode: 'next-turn'`. |
| Nothing about it, and another Worker is running the thread's turn | The delivery waits for the lease. If it does not get it, the instance looks again later and delivers the message then. |
| Nothing about it any more: 20 turns have finished since its own, the thread was forgotten, or an earlier version of the package gave it up | Resolves `gone`. |
| Its turn is parked, before or past its deadline | Wakes it by `executionId` with its own options. |
| Its turn is running in this Worker | Waits for it, and does not deliver it again. |
| Its turn is running in another Worker | The wake waits for the lease. If it does not get it, the instance looks again later. |
| Its turn failed, or a crash cut it | Runs it again, with its own options. A failure fails the step, and Workflows retries it. |
| Its turn is stuck (`23-durable-execution` § Versions) | Looks again later. The host finds the turn with `listStuckRuns()` and settles it. |
| It waits, and no turn is on record | Delivers it, with its own options and `deliveryMode: 'next-turn'`. |
| It waits behind a turn that is parked with a deadline | Leaves that turn to its own instance until ten minutes past the deadline. Then wakes it. |
| It waits behind a turn that is parked with no deadline | Looks again later. An answer to the held call, or the turn's own instance, moves it on. |
| It waits behind a parked turn that was decided about (`decided`), and that nobody has resumed | Looks again. Ten minutes after it first saw the turn so, it wakes it: the Worker that took the decision is gone. |
| It waits behind a turn that is neither parked nor stopped: running in some Worker, or cut by a crash | Looks again. Ten minutes after it first saw the turn so, it wakes it. A live Worker holds the lease, so that wake does nothing there. |
| It waits behind a turn that failed, or was aborted and left on record | Looks again. Ten minutes after it first saw the turn so, it delivers its own message, which replaces that turn. |
| It is a later message of a turn that failed | Looks again. Ten minutes after it first saw the turn so, it delivers its own message, which runs the turn again without this message's options. A failure fails the step, and Workflows retries it. |
| It waits behind a stuck turn | Looks again later. The host finds the turn with `listStuckRuns()` and settles it. |

**Delivered again.** A message is sent with the caller's `deliveryMode` until a Worker has taken it, and as `next-turn` after that: an `interrupt` sent again would replace a turn that was sent after it. So is one that no Worker took, once the turn that kept it out has made way for another. A Worker that dies after it was given an `interrupt` and before it recorded it leaves nothing to tell, so the retry interrupts.

An instance names the turn ahead by `executionId` and passes no `options` when it wakes it, so the harness's `turnOptions` supplies them; without `turnOptions` that turn runs with none. If the wake fails, the instance looks again later.

**What it leaves to the host.**

- `abort()` acts on the turn in flight. A message that waits behind it, or that is to run again, is not given up by it, and its instance runs it later. To stop one, terminate its instance.
- An abort that lands between an instance's look and its delivery is taken for one that came before a new send: the message runs.
- `forget()` before the first step of an instance is recorded leaves nothing to tell, so the retried step delivers the message to the new thread.
- An instance that looks after its message has left the record's last 100 unanswered ones resolves `gone`, also for one that was to run again.
- A given-up message runs again when the host calls `execute()` with its id. `startTurn()` finds the instance that already ended.

**The grace.** A turn past its deadline may still have its instance: Workflows retries a step that throws, five times by default, 10 seconds apart and doubling, which takes about five minutes. The ten minutes let it come back. If a slower one comes back after its turn was woken, nothing is repeated: the lease lets one of them run the turn, and the other finds its answer on record.

**How long it sleeps.** Nothing tells an instance that a turn it does not wake has moved on, so it looks again after about as long as it has waited so far: a minute at least, two hours at most. It also looks when the grace of the turn ahead ends, but not sooner than an eighth of that time. `wakeTurn()` makes it look at once, and does not lengthen the next sleep. A look is two Workflow steps, `wait-<n>` and `turn-<n>`. At two hours apart that is 24 steps a day: the 1,024 a Workflow has on the Free plan last about six weeks, and the default 10,000 on the Paid plan more than a year.

The harness may also set the message aside while a step waits for it: it waited for the lease, and the turn ahead parked meanwhile. The step then ends with what the record says, rather than wait for an answer that is not coming.

The step result carries since when the message has waited, whether any Worker has taken it yet, and since when it has seen the turn ahead neither parked nor over, or decided about (`waiting`), so a replay sleeps as long. For a message no Worker has taken, it names the turn that kept it out (`waiting.undelivered`). Results stored by an earlier version of the package have none of these, and replay as they are: their messages count as taken.

`startTurn(binding, turn)` creates the instance under `turnInstanceId(threadId, messageId)`, so a message delivered twice starts one instance. The id is a readable part cut to fit, then `_` and a hash of the two ids as a pair, so `('a-b', 'c')` and `('a', 'b-c')` are different instances and the id is never over the 100 characters Workflows allows. `wakeTurn(binding, instanceId)` sends the wake event; Workflows keeps an event sent before the instance reaches its wait.

The Workflows preset has no object that is always there, so a `cron()` trigger needs something to start the harness at each tick: a Cloudflare Cron Trigger whose `scheduled` handler calls `harness.start()` and awaits `harness.waitForIdle()`.

The Workflow decides only when the harness runs. What a turn did is in the harness's storage, so a Workflow step that is retried, and a turn woken twice, replay from the step ledger. The ledger lasts as long as its turn is on record. If a turn failed or was cut and another message ran before its retry, the retry is a new turn, and steps that had finished run again. A tool with side effects therefore needs an idempotency key that is the same on every run, such as one made from the message id.

### Cron Triggers

A Cloudflare Cron Trigger calls the Worker's `scheduled` handler with `{ cron, scheduledTime }` (`CronTick`). Unlike an alarm it needs no earlier run to set it, so it reaches an object that has never run. The package turns a tick into durable work two ways. Both ignore a tick whose `cron` is not the one they were given, so one `scheduled` handler passes every tick to each.

**A turn of a Durable Object's harness.** The Worker routes both `fetch` and `scheduled` to one named object, and the object owns one harness for as long as its isolate lives: requests, alarms and ticks all reach it by the same `harness.execute()`.

```typescript
export class Agent extends DurableObject<Env> {
  #harness = new AgentHarness({ name: 'agent', agentGraph, environment: durableObjectEnvironment(this.ctx) });
  #wake = alarmWake({ harness: this.#harness, alarms: this.ctx.storage });
  #digest = cronTurn({
    cron: '0 8 * * *',
    name: 'digest',
    harness: this.#harness,
    wake: this.#wake,
    input: 'Write the morning digest.',
  });

  async alarm() {
    await this.#wake.alarm();
  }

  async tick(tick: CronTick) {
    await this.#digest(tick);
  }

  async message(text: string, messageId: string) {
    await this.#harness.execute(text, { threadId: 'main', messageId });
    return (await this.#harness.getAgentResponse({ threadId: 'main' })).text;
  }
}

export default {
  async fetch(request, env) {
    const { text, messageId } = await request.json();
    return Response.json(await env.AGENT.getByName('main').message(text, messageId));
  },
  async scheduled(controller, env) {
    await env.AGENT.getByName('main').tick({ cron: controller.cron, scheduledTime: controller.scheduledTime });
  },
} satisfies ExportedHandler<Env>;
```

- **`durableObjectEnvironment(ctx, { table?, scope?, spill? }?)`** returns the harness's `environment`: `{ storage: { adapter, lease: { holder }, park: { autoWake: false } } }`, with `adapter` a `createDurableObjectStorage` over `ctx.storage.sql` and `holder` the object's id (`durableObjectHolder`). The harness is built once, in a field of the object, not per request: an isolate that comes back builds a new one over the same SQLite.
- **`cronTurn({ cron, name, harness, wake, input, options? })`** returns the handler for a tick, `(tick) => Promise<void>`:
  1. It calls `wake.alarm()` to start the harness and resume any work that is due. A cut turn still in backoff keeps its alarm.
  2. It calls `harness.execute(input, { threadId, messageId, deliveryMode: 'next-turn' })`. Both ids are `cron:<name>:<scheduledTime>`. The preset sets the identity and delivery mode. The host may supply other `execute()` options and build the message from the tick.
  3. It awaits `harness.getAgentResponse({ threadId })` for that tick. The handler resolves when its turn finishes, parks or cuts. A failed turn rejects the handler so the host can report the failure or retry the same tick.
- **One thread per tick.** The object's requests and ticks share a harness. Separate threads keep different ticks from batching, replacing one another's checkpoints or pushing completed receipts out of a shared history. Queued delivery lets a duplicate join an active turn. A completed tick replays from its stored receipt as long as the host keeps its thread.
- **Recovery.** The turn's record and ledger live in the object's SQLite. An alarm or a later tick resumes due work after eviction. A newer tick can run while an older turn waits out its backoff. Parked and cut turns stay on the harness's wake path. Redelivering a failed tick reuses its thread and message id.

**A scan.** `cronWake({ cron, name, storage, run, now? })` is for work that keeps its own cursor and is not a harness turn: it returns `(tick, env) => Promise<void>`, which calls `run(env, tick.scheduledTime)` to scan for everything due.

- `storage(env)` is any `StorageAdapter` with `swap`; without it the handler throws. The scan's state is one key, `noetic/cron/<name>`: the last tick a scan covered, and a lease while one runs.
- A scan that succeeds covers every earlier tick, so a tick at or before the last one covered is dropped. A tick that arrives while another Worker's scan holds the lease is dropped too.
- A scan that throws leaves the tick uncovered, and the throw reaches the runtime; the next tick scans again. A Worker that died keeps its lease for 16 minutes, one more than a Cron Trigger invocation may live, and a tick after that takes over.
- `run` may be called again after a partial pass, so the work keeps its own cursor and uses stable keys for its effects.
- A harness whose triggers observe connections (`35-connections` § Observed connections) is driven from `run`: built with `triggerObservation: { schedule: 'manual' }`, it is given `harness.start()`, `harness.runDueObservations({ budgetMs })`, `harness.wake()` and `harness.waitForIdle()`. The plan, the snapshot and the place in a long listing are in the harness's storage, so each tick does a bounded part and the next goes on from it.

A `cron()` trigger (`35-connections` § Triggers) needs neither: on the alarm preset it runs as it does on Node, with the schedule written once, and its first alarm is set when the harness starts.

## Future Considerations

- **`@noetic/platform-deno` / `@noetic/platform-bun`**: if divergence between runtimes grows large enough, per-runtime packages with their own adapter implementations may land. The current `createLocalFsAdapter` works under Bun via Node API compatibility, so this is not yet needed.
- **Native OPFS / IndexedDB adapters**: `@noetic-tools/platform-browser` today re-exports in-memory adapters. A standalone `createOpfsFsAdapter` may be added once a consumer needs an OPFS-backed filesystem.
- **Worker-side adapters**: Web Worker and Service Worker environments may warrant a third `@noetic/platform-worker` package if their API surface diverges enough from the main-thread browser runtime. Current assumption: browser platform package covers them.
