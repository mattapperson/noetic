# AgentHarness Interface

> **Depends On:** `01-step-type` (Step), `07-context-and-event-log` (Context, Item, LLMResponse), `06-channels` (Channel, ExternalChannel), `11-context-layer-system` (ContextLayer, StorageAdapter), `10-observability` (Span)
> **Exports:** `AgentHarness`, `AgentConfig`, `FsAdapter`, `FsStats`, `createLocalFsAdapter`, `ShellAdapter`, `ShellExecOptions`, `ShellExecResult`, `createLocalShellAdapter`, `SubprocessAdapter`, `SubprocessSpec`, `SubprocessHandle`, `SubprocessExitInfo`, `SubprocessCapabilities`, `SubprocessIpcChannel`, `SubprocessServer`, `SubprocessKillSignal`, `createLocalSubprocessAdapter`, `AdapterConfig`, `NamedAdapter`, `NamedAdapters`, `AdapterSet`, `AdapterSets`, `AdapterInfo`, `SubprocessChoice`, `adapterSet`, `adapterSets`, `DEFAULT_ADAPTER_NAME`

---

## Filesystem Abstraction

The `FsAdapter` interface abstracts all filesystem operations used by the agent harness, tools, context layers, and skill discovery. This enables sandboxed, virtualized, or remote filesystem backends without changing agent code.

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

`createInMemoryFsAdapter(seed?)` is the harness default — a process-local, POSIX-like in-memory tree, optionally seeded with initial file contents. Hosts that need real disk access pass an adapter explicitly: `@noetic-tools/platform-node` provides `createLocalFsAdapter()`, backed by Node.js `fs/promises`.

`appendFile` is required to support append-only audit/event logs without read-then-write race windows. On POSIX, the local adapter opens the file with `O_APPEND`, which guarantees atomic placement at end-of-file for sub-`PIPE_BUF` writes (4 KiB on Linux/macOS) — concurrent writers see no interleaving as long as each call's payload stays under that ceiling.

`rename` enables the write-temp-then-rename pattern for publishing new versions of mutable JSON files atomically, so readers never observe a half-written state. `rm` supports recursive directory removal (e.g., hard-deleting a task directory).

---

## Shell Abstraction

The `ShellAdapter` interface abstracts all shell command execution used by the agent harness, tools, context layers, and skill processing. This enables sandboxed or emulated shell backends (e.g., `just-bash`) without changing agent code.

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
```

`createInMemoryShellAdapter()` is the harness default. It executes nothing — every `exec` returns exit code `127` with an explanatory stderr — so a portable harness surfaces a missing shell instead of silently depending on a host process. Hosts that need real execution pass an adapter explicitly: `@noetic-tools/platform-node` provides `createLocalShellAdapter(opts?)`, which spawns OS shell processes via `Bun.spawn`. Each command runs in a process group of its own, and a timeout or an abort sends SIGTERM to the whole group, so `exec` does not wait for processes the shell started; one that ignores SIGTERM or leaves the group is still waited for. The group is detached from the host's terminal, so a Ctrl-C there does not reach it. Any other backend — a Worker or container bridge, or an emulated shell wired to the same `FsAdapter` so emulated commands see the same files as the framework — is a host-supplied implementation of this one-method contract; core ships no emulated adapter.

The adapter is threaded through the same path as `FsAdapter`: `AgentHarness.shell` → `Context.shell` → `ToolExecutionContext.shell` → `ExecutionContext.shell`. Each of these is the default shell adapter; the others a harness names are reached through `adapters` (§ Named Adapters).

### rtk Output Filtering

The local shell adapter can wrap each command through [`rtk rewrite`](https://github.com/rtk-ai/rtk) before exec to filter and summarize output for token efficiency. `rtk` is a Rust CLI proxy that recognizes common dev commands (git, npm, ls, cargo, …) and rewrites their output into compact, model-friendly forms.

Wrapping is per-command and best-effort: each `exec` shells out to `rtk rewrite "<cmd>"`. If `rtk` knows the command (exit 0 with a rewritten string), the rewrite is run via `sh -c`. If `rtk` returns exit 1 or empty output (unknown command, timeout, spawn failure), the raw command runs unchanged.

```typescript
createLocalShellAdapter();                   // default: raw sh -c, no rtk
createLocalShellAdapter({ useRtk: true });   // opt in: wrap via rtk rewrite
```

The returned adapter exposes `rtkAvailable`, `rtkPath`, and `useRtk` for introspection so callers can fail fast on missing rtk instead of silently degrading.

`@noetic-tools/cli` opts in by default via the `shell` namespace in `noetic.config.ts` and fails fast at startup with install instructions when `rtk` is missing:

```typescript
export default {
  shell: { useRtk: true }, // CLI default
};
```

Other embedders of `@noetic-tools/core` keep the raw shell semantics unless they explicitly enable rtk.

---

## Virtual Filesystem Backends

`FsAdapter` and `ShellAdapter` are contracts, not backends. Harnesses may plug in any implementation that satisfies them — including ones that present a *unified* filesystem composed of multiple heterogeneous resources (local disk, RAM, S3, GitHub, Slack, Redis, SSH, …) mounted at POSIX-style paths. Core itself ships only in-memory adapters; concrete backends live in the platform packages (`25-platform-packages`) or in consumer-supplied adapter implementations.

---

## Subprocess Abstraction

The `SubprocessAdapter` interface abstracts long-lived child-process lifecycle and inter-process RPC. Tools, context layers, and CLI features that need to spawn helper processes (agent-ci runs, daemons, sub-agents, RPC services) call through this adapter rather than `node:child_process` or `node:net` directly. This enables the harness to run inside non-POSIX runtimes (Cloudflare Worker isolates, Durable Objects, remote workers) where a "subprocess" maps to a service binding or a separately-deployed worker.

The interface speaks in opaque ids and capability flags rather than POSIX-specific concepts (pid, signals) so non-POSIX backends are first-class.

```typescript
type SubprocessStatus =
  | 'starting'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'stale';

interface SerializedError {
  message: string;
  name?: string;
  stack?: string;
  noeticError?: unknown;     // structured NoeticError payload when present
}

/** Launch an OS-level child process. */
interface ProcessSubprocessRequest {
  kind?: 'process';          // default when omitted — preserves backward compatibility
  command: string;
  args?: ReadonlyArray<string>;
  cwd?: string;
  env?: Record<string, string | undefined>;
  detached?: boolean;
  stdin?: string;
  metadata?: Record<string, unknown>;
}

/** Dispatch a registered Noetic step. */
interface StepSubprocessRequest {
  kind: 'step';
  stepId: string;
  serializedInput: unknown;
  executionId: string;
  overrides: {
    threadId?: string;
    resourceId?: string;
    cwdInit?: string;
  };
  metadata?: Record<string, unknown>;
}

type SubprocessRequest = ProcessSubprocessRequest | StepSubprocessRequest;

interface SubprocessHandleMetadata extends Record<string, unknown> {
  result?: unknown;           // awaited step result on successful completion
  error?: SerializedError;    // serialised error on failure
  executionId?: string;       // echoed from StepSubprocessRequest
}

interface SubprocessHandle {
  activity?: { kind: 'command' | 'agent' | 'monitor'; sessionId: string; parentId?: string; label: string };
  capabilities?: { readonly stop: boolean; readonly attach: boolean };
  id: string;
  status: SubprocessStatus;
  startedAt: string;
  updatedAt?: string;
  metadata?: SubprocessHandleMetadata;
}

type SubprocessControlResult =
  | { kind: 'ok'; handle: SubprocessHandle }
  | { kind: 'unsupported'; handle: SubprocessHandle; message: string }
  | { kind: 'not_found'; handleId: string };

interface SubprocessStopResult {
  kind: 'stopped' | 'not_found';
  handleId: string;
  handle?: SubprocessHandle;
}

/** `settled` resolves with the handle in its final status the moment the child finishes. */
interface SpawnedSubprocess {
  handle: SubprocessHandle;
  settled: Promise<SubprocessHandle>;
}

type SubprocessEvent =
  | { type: 'started' | 'updated' | 'settled'; handle: SubprocessHandle }
  | { type: 'output'; handle: SubprocessHandle; data: string };

interface SubprocessControls {
  stop?: () => void | Promise<void>;
  terminalId?: string;
}

interface LiveHandles {
  add(handle: SubprocessHandle, controls?: SubprocessControls): SpawnedSubprocess;
  get(id: string): SubprocessHandle | undefined;
  values(): IterableIterator<SubprocessHandle>;
  update(handle: SubprocessHandle, controls?: Pick<SubprocessControls, 'stop'>): void;
  settle(handle: SubprocessHandle): boolean;
  output(id: string, data: string): void;
  subscribe(listener: (event: SubprocessEvent) => void): () => void;
  stop(id: string): Promise<boolean>;
  attach(id: string): string | undefined;
}

/**
 * An adapter holds a handle only while its child runs. When the child
 * finishes, the adapter resolves `settled` and forgets the handle: `get`,
 * `stop`, `pause`, and `resume` then treat the id as unknown.
 */
interface SubprocessAdapter {
  readonly activity?: LiveHandles;
  subscribe?(listener: (event: SubprocessEvent) => void): () => void;
  spawn(request: SubprocessRequest): Promise<SpawnedSubprocess>;
  /** A running handle, or null once it has finished or when unknown. */
  get(handleId: string): Promise<SubprocessHandle | null>;
  stop(handleId: string, reason?: string): Promise<SubprocessStopResult>;
  pause(handleId: string): Promise<SubprocessControlResult>;
  resume(handleId: string): Promise<SubprocessControlResult>;
  isAlive(handle: SubprocessHandle): Promise<boolean>;
  /**
   * Rebind to a handle persisted across a host restart. Returns null when no
   * manifest exists for the given id. Durability is an adapter-level
   * concern — the in-memory adapter returns null by default (handles are
   * ephemeral), while adapters configured with a durable StorageAdapter
   * consult their persisted manifest. See 23-durable-execution.
   */
  reattach(handleId: string): Promise<SubprocessHandle | null>;
  /**
   * Enumerate every handle the adapter currently treats as live. Used by host
   * recovery to rediscover running children on startup.
   */
  listLive(): Promise<ReadonlyArray<SubprocessHandle>>;
  /**
   * Open a link to where this adapter's processes run: through it a caller
   * starts a process and holds its stdio. Any process may be started this
   * way — an ACP agent, a stdio MCP server beside it, a command run to
   * completion. Absent on an adapter that hands back no stdio. See
   * 27-acp-agent-steps § The subprocess adapter.
   */
  open?: SubprocessOpen; // (options: SubprocessOpenOptions) => Promise<SubprocessLink>
}
```

`createLiveHandles()` is the same table adapters use to pair a handle with
its `settled` promise. `subscribe` observes `started`, `updated`, `output`
and `settled` events, each with `handle`, plus `data` for output. Subscribe
before launching to observe short-lived children. There is no replay; use
`values()` for a live snapshot. Link adapters forward stdout and the local
adapter forwards captured pipe output. An ignored stream stays ignored.

Configure the harness's `environment.subprocess` adapter with an optional
`activity` table for work reported by agents using that adapter (spec 27).
Observe and control those handles through `activity`; the adapter's native
`subscribe` and process controls remain scoped to its own spawned processes.

For host-owned commands, agents and monitors, pass trusted controls separately
to `live.add(handle, { stop, terminalId })`. Use a unique subprocess id, not
the terminal id. A duplicate live id is an error. `live.stop(id)` requests
cancellation; the producer calls `live.settle(finalHandle)` on actual exit.
`live.update(handle, {})` revokes stop. Only a PTY allocated at launch can
supply a terminal id. `live.attach(id)` returns that opaque reference for the
host to authorize, not a stream or a write grant. Metadata and serialized
capabilities never restore controls. Settlement forgets both controls and
the handle. A monitor or provider-owned activity can be observed without
either control by passing `{}`.

An adapter can reject with `SubprocessLaunchError` when it knows the request
did not start. A `runCode` step can retry that launch within its attempt
budget. A generic rejection leaves acceptance uncertain, so the runtime
does not resubmit the launch. A durable `runCode` step dispatched by a
custom adapter or a JSON command keeps its launch intent until the step
ledger records its completion. An unresolved intent reports `subprocess_outcome_unknown`
on redelivery. The intent notes that what was launched ended and the step failed, so that a path
of an open graph can run it again (`03-control-flow` § Open Graphs).

An adapter does each of its three jobs where it can:

| Adapter | Package | `step` request | `process` request | `open` |
|---|---|---|---|---|
| `createInMemorySubprocessAdapter({ open? })` | `@noetic-tools/core` | in this process | its `run` hook | the one it is given |
| `createLocalSubprocessAdapter()` | `@noetic-tools/platform-node` | a child Noetic runtime, or in this process | an OS child | this machine |
| `createLinkSubprocessAdapter(open)` | `@noetic-tools/core` | refused | over a link | the one it is given |
| `createRunnerSubprocessAdapter(dial)` | `@noetic-tools/core` | refused | over a link, without `stdin` | a remote runner, over any `FrameLink` |
| `createWebSocketSubprocessAdapter()`, `createCommandSubprocessAdapter()` | `@noetic-tools/platform-node` | refused | as the runner adapter | a runner dialled by WebSocket, or started by a command |
| `createSocketSubprocessAdapter()`, `createFetchSubprocessAdapter()` | `@noetic-tools/platform-cloudflare-worker` | refused | as the runner adapter | a runner over a WebSocket a Durable Object accepted, or one a Worker dials |

A `step` request needs the Noetic runtime and the program's code where it runs. An adapter that reaches only a remote runner (`noetic-acp serve`) has neither there and refuses the request with `NoeticConfigError` `SUBPROCESS_RUNS_NO_STEPS`.

`createInMemorySubprocessAdapter(opts?)` is the default test double. It dispatches step requests through the in-process execute pipeline via a closure the interpreter attaches to the request, records the handle in memory, and settles synchronously on the microtask queue. Options:

- `activity?: LiveHandles` — track agent work for the owning run, separately from native spawns.
- `open?: SubprocessOpen` — the adapter's `open`. Without it the adapter has none, so an ACP agent cannot run through it (`27-acp-agent-steps` § The subprocess adapter). A test gives it `loopbackLink(toAgent)` from `@noetic-tools/acp`.
- `storage?: StorageAdapter` — when supplied, the adapter persists handle manifests through the store so `listLive()` survives adapter re-creation within the process lifetime. `reattach()` is implemented as an idempotent replay of the persisted step request; "reattach" here is honestly a test-double semantic rather than a process resume, consistent with the adapter's role as the default in-process backend.
- `metadataInjector?: (request: SubprocessRequest) => Partial<SubprocessHandleMetadata>` — test ergonomics hook. The returned fields are merged onto `handle.metadata` before the caller sees it, so unit tests can stamp `taskRole`, `taskId`, etc. without mutating the request surface.

`createLocalSubprocessAdapter(opts?)` is the OS-child-process backend. Internals: `node:child_process.spawn` for process lifecycle, POSIX signals for pause/resume, `ps -p <pid> -o lstart=` for `pidStarttime` identity, and unix-domain sockets with length-prefixed JSON framing for typed IPC. Options:

- `storage?: StorageAdapter` — durable handle manifests. When set, every `spawn()` writes `{handleId, pid, pidStarttime, socketPath, cwd, stepId, serializedInput, executionId, metadata}` through the store; `reattach(handleId)` reads the manifest, verifies `pidStarttime` has not drifted (pid reuse), and returns a rehydrated handle; `listLive()` scans the manifest prefix and filters by liveness. Without storage, `listLive()` returns the empty set and `reattach()` returns null (no durability).
- `activity?: LiveHandles` — track agent work for the owning run. Tracked agents request stop on host exit and do not reattach.
- `signaller?: ProcessSignaller` — injection seam for testing signal delivery.
- `keeper?`, `detachedTimeoutMs?`, `wrap?`, `onStderr?`, `onLaunch?`, `agentId?` — shape the processes its `open` holds (`27-acp-agent-steps` § The subprocess adapter, § A local agent outlives its host). Its links come from `openLocalLink` in `@noetic-tools/acp/stdio`, which is why `@noetic-tools/platform-node` depends on `@noetic-tools/acp`.

`createLinkSubprocessAdapter(open, { runtime?, activity? })` builds an adapter from `open` alone, for a place reached only through a link. Its optional `activity: LiveHandles` tracks agent work for the owning run. `createRunnerSubprocessAdapter(dial)` uses that adapter over a remote runner but does not expose `activity`: `dial` opens one `FrameLink` per link, and the frames are the contract in `@noetic-tools/types` (`HostFrame`, `RunnerFrame`), so core never imports `@noetic-tools/acp`, which serves the runner's other end.

The adapter is threaded through the harness: `AgentHarness.subprocess` → `Context.subprocess`. Each is the default subprocess adapter; the others a harness names are reached through `adapters` (§ Named Adapters).

### Request Dispatch

`adapter.spawn(request)` is the single entry point. `request.kind === 'process'` launches an OS child; `request.kind === 'step'` dispatches a registered Noetic step.

A process request that carries `stdin` is a **run-to-result** call, the shape a JSON workflow `runCode` node sends (`26-json-workflow-runtime`). The local adapter pipes the child's stdio, writes `stdin` and closes it, and settles on `close` (after stdout has drained, so output larger than a pipe buffer arrives whole). Exit code 0 completes the handle with stdout as `metadata.result`. Any other code fails it, with the end of stderr (up to 2,000 characters) in `metadata.error.message`. A child that exits without reading its input is not an error. A process request without `stdin` runs with its stdio ignored and settles on `exit`, for long-lived children whose output nobody collects. The pipes belong to the adapter's process, so a run-to-result child does not outlive its host: reattaching to one after a restart finds it gone.

**A process request over a link.** An adapter built from `open` (`createLinkSubprocessAdapter`) runs a process request on a link of its own, opened with `whenHostExits: 'stop'`: it starts the command with the link's `spawn`, writes `stdin` and closes the input, reads stdout to the end, and settles the handle as the local adapter does — exit code 0 completes it, with stdout as `metadata.result` when the request carried `stdin`; any other code fails it with `Subprocess exited with code <n>`. The exit code comes from the stream's `exited` (`ByteStream.exited`); a link whose streams report none completes the handle when stdout ends. `metadata` carries `runtime`, `command`, `args`, `cwd` and `exitCode`, and no `pid`. Three things differ from the local adapter: a link carries no stderr, so a failure names the exit code alone; `detached` means nothing; and the command gets the environment a link's `spawn` gives — the MCP SDK's default list where it runs, plus the request's `env`. `stop` closes the stream and the link and settles the handle `stopped`; `pause` and `resume` are `unsupported`; `reattach` returns `null`, since a link's processes end with it. The handle settles first and the link is released just after.

A remote runner's frames carry no end of input (`27-acp-agent-steps` § The remote runner), so a runner adapter cannot close a command's stdin. It refuses a process request that has `stdin` — the shape a `runCode` node sends — with `NoeticConfigError` `SUBPROCESS_CANNOT_END_INPUT`, where it would otherwise leave the command waiting forever; a command it runs without `stdin` finds its input open and empty. The in-memory adapter always runs step requests in-process; the local adapter spawns `bun run <step-bootstrap>` with `NOETIC_REGISTRY_ENTRY` pointing at the user's entry module, passes the serialised input over stdin, and captures the result from stdout. The bootstrap's contract lives at `packages/core/src/adapters/node/step-bootstrap.ts`.

### Handle Metadata Contract

`SubprocessHandle.metadata` is a plain object adapters populate during the handle's lifecycle. Well-known keys:

| Key | Set when | Contract |
|---|---|---|
| `result` | Step request completes successfully | Awaited step return value; consumers unwrap. |
| `error` | Step or process request fails | `SerializedError` payload; `DetachedHandle.await()` rehydrates into `NoeticError` where possible. |
| `executionId` | Step request | Echoed from `StepSubprocessRequest.executionId` so hosts can correlate the handle with `harness.restore(executionId)`. |

Callers may attach arbitrary additional keys via `request.metadata`; the adapter preserves them on the returned handle. The tasks runner uses this to tag planner / implementer handles with `taskRole`, `taskId`, and (for implementer) `featureId` so `findLiveTaskHandle({adapter, taskId, taskRole})` can resolve a live handle without a separate sidecar file.

### Durability Contract (`reattach`, `listLive`)

`reattach(handleId)` and `listLive()` are adapter-level durability hooks. An adapter configured with a durable `StorageAdapter` persists handle manifests on `spawn()` and consults them on reattach/list; a zero-config adapter returns empty results. The host boot flow (`reattachLiveChildren(harness)` in `@noetic-tools/cli`) calls `harness.subprocess.listLive()` first and then `harness.restore(executionId)` per live handle. See `23-durable-execution` for the full model.

---

## Named Adapters

A harness runs against one filesystem, one shell and one place for processes, or against several of each: a laptop and a build host, a checkout and a scratch directory. `environment.fs`, `environment.shell` and `environment.subprocess` each take one adapter, or several by name. `storage`, `secrets` and `artifacts` take one.

```typescript
/** One adapter, or several by name. */
type AdapterConfig<A> = A | NamedAdapters<A>;

type NamedAdapters<A> = Readonly<Record<string, NamedAdapter<A>>>;

interface NamedAdapter<A> {
  adapter: A;
  /** A name for people, where the key is an id. */
  displayName?: string;
  /** What sets this adapter apart: the host it reaches, what it is for. */
  description?: string;
  /** Marks the adapter used when none is named. */
  default?: boolean;
}

/** A harness's adapters of one kind. */
interface AdapterSet<A> {
  /** The adapter called `name`, or the default without one. */
  get(name?: string): A;
  /** The name `get()` resolves to. */
  readonly defaultName: string;
  /** Every adapter, in the order the environment gave them. Frozen. */
  list(): ReadonlyArray<AdapterInfo>;
}

interface AdapterInfo {
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly default: boolean;
}

interface AdapterSets {
  readonly fs: AdapterSet<FsAdapter>;
  readonly shell: AdapterSet<ShellAdapter>;
  readonly subprocess: AdapterSet<SubprocessAdapter>;
}
```

```typescript
const harness = new AgentHarness({
  environment: {
    shell: createLocalShellAdapter(),
    subprocess: {
      laptop: { adapter: createLocalSubprocessAdapter(), default: true },
      builder: {
        adapter: createWebSocketSubprocessAdapter({ url, token }),
        displayName: 'Build host',
        description: 'Linux, 64 cores',
      },
    },
    fs: {
      laptop: { adapter: createLocalFsAdapter(), default: true },
      builder: { adapter: hostFs },
    },
  },
});

harness.fs;                          // the default: laptop
ctx.adapters.fs.get('builder');      // a named one
ctx.adapters.fs.get();               // the default
ctx.adapters.fs.defaultName;         // 'laptop'
ctx.adapters.fs.list();              // [{ name: 'laptop', default: true }, { name: 'builder', default: false }]
ctx.adapters.shell.get('default');   // one unnamed adapter goes by 'default'
```

- **The default.** Whatever names no adapter uses the default: `harness.fs`, `harness.shell`, `harness.subprocess`, the same three on `Context`, `fs` and `shell` on `ToolExecutionContext` and `ExecutionContext`, and every step that runs a child. A set of several marks exactly one entry `default: true`. A set of one needs no mark: its entry is always the default, so `default: false` on it leaves the set with none and is refused (`ADAPTER_DEFAULT_MISSING`).
- **One unnamed adapter** is a set of one called `'default'` (`DEFAULT_ADAPTER_NAME`): `get()` and `get('default')` return it, and `list()` returns one entry. A kind the environment leaves out is the in-memory adapter under that name.
- **The name `default`** means the default adapter in every set, so `get('default')` and `get()` never differ where both answer. A named set may call an entry `default` only when that entry is its default; any other entry of that name is refused (`ADAPTER_INVALID`). A set with no entry of that name has no `'default'`: `get('default')` is `ADAPTER_UNKNOWN` there.
- **The listing is frozen.** `list()` returns one frozen array of frozen entries, the same on every call: a caller that writes to it gets a `TypeError`, and nothing a caller does changes which adapter is the default. `defaultName` is the default's name, read from the set itself: the runtime never looks the default up in the listing.
- **Access.** `AgentHarness.adapters`, `Context.adapters`, `ToolExecutionContext.adapters` and `ExecutionContext.adapters` are the same `AdapterSets` — all three kinds, the subprocess set included, on a layer's `ExecutionContext` too — so a tool or a context layer reaches a named adapter the way it reaches the default. A context preview (`getCurrentContext(true)`) hands its layers every one of them read-only, as it does the defaults.
- **Who picks by name.** An ACP step names the adapters its agent uses, `acpAgentTool` passes the same three names to its step, and an agent preset names a subprocess adapter — a name, never an adapter object (`27-acp-agent-steps` § The subprocess adapter). A JSON `runCode` node names a subprocess adapter, which a document the host did not write may do only for the names the host's `runCode` grant lists (`26-json-workflow-runtime`). `spawn`, `runCode` and `detachedSpawn` steps take an adapter object, as before (`04-spawn`).
- **Names stay in the process that built the harness.** A step the local subprocess adapter runs out of process (`registryEntry`) runs on a child harness with in-memory adapters only: the parent's adapters, named or default, do not reach it. A step that names an adapter there fails with `ADAPTER_NOT_IN_CHILD`; one that names none uses the child's in-memory `fs`, `shell` and `subprocess` (`04-spawn` § Out-of-process children).
- **`environment.fs`, `.shell` and `.subprocess` are a union** (`AdapterConfig`): an adapter, or a named set. Code that read `environment.fs.readFile` reads `harness.fs` or `harness.adapters.fs.get(name)` instead.

A value is an adapter when it has the method every adapter of its kind has — `readFile`, `exec`, `spawn` — and a named set when it is a plain object whose entries each hold an adapter under `adapter`. A set's own entry of that name is an object, never a function, so no set reads as an adapter and no adapter as a set. A plain object that is both — it has the method, and a member that is an `{ adapter }` entry — is refused rather than read as either. The harness checks the three when it is built, so a value that passed before the union and is neither is refused now: a partial test double without its kind's method, or an empty object.

| `NoeticConfigError` code | When |
|---|---|
| `ADAPTER_INVALID` | The value is neither an adapter nor a plain object of entries (a test double lacking `readFile`, `exec` or `spawn` included), or both at once; an entry holds no adapter; or an entry named `default` is not the default. |
| `ADAPTER_SET_EMPTY` | A named set has no entries. |
| `ADAPTER_DEFAULT_MISSING` | Several entries, none marked `default: true`; or one entry marked `default: false`. |
| `ADAPTER_DEFAULT_AMBIGUOUS` | More than one entry marked `default: true`. |
| `ADAPTER_UNKNOWN` | `get(name)` for a name the set lacks. The message lists the names it has. |

`adapterSets({ fs, shell, subprocess })` builds an `AdapterSets` from the same three values, for a hand-written harness or a test double; `adapterSet({ kind, config, method })` builds one set.

## Artifact Store

Binary content the runtime must keep — screenshots, recordings, traces, files
an agent downloads or produces, verification runs — goes to the fifth platform
adapter, `environment.artifacts`, never inline into step outputs, the ledger,
checkpoints or traces. Those carry a `BlobReference` instead
(`35-connections` § Refs and blobs), which keeps ledger entries under the
`23a` size cap and lets a resumed run see the same bytes it saw before.

```typescript
interface ArtifactStore {
  /** Stores bytes; content-addressed, so identical content is stored once. */
  put(content: Uint8Array | ReadableStream<Uint8Array>, meta: ArtifactMeta): Promise<BlobReference>;
  get(uri: string): Promise<ReadableStream<Uint8Array> | null>;
  head(uri: string): Promise<BlobReference['$blob'] | null>;
  /** Associates a stored blob with a run; retention counts per run. */
  attach(uri: string, link: { executionId: string; stepPath?: string; source?: string }): Promise<void>;
  listRun(executionId: string): Promise<ReadonlyArray<ArtifactRecord>>;
  /** Drops a run's links; content no run links to is removed. */
  clearRun(executionId: string): Promise<void>;
}

interface ArtifactMeta {
  mimeType: string;
  /** Hints for retention and display; never part of the content address. */
  name?: string;
  sensitive?: boolean;
}

interface ArtifactRetention {
  maxBytesPerRun: number;     // default 512 MiB
  maxCountPerRun: number;     // default 1e3
  ttlMs?: number;             // unset: kept until deleted
}
```

- **Content addressing.** `uri` is derived from the SHA-256 of the content
  (`artifact://sha256/<hex>`), so storing the same screenshot twice costs
  nothing and a reference proves which bytes it means.
- **Retention.** A store enforces `ArtifactRetention` per run. When a run
  exceeds a cap, the oldest unpinned blobs attached to it are dropped and the
  drop is recorded in the run's artifact manifest, so a missing blob is
  reported, never silently absent; verification reports it as a
  `buffer-truncated` blind spot (`37-verification`). A blob referenced by a
  ledger completion entry or a verification run is pinned until its run is
  cleared; when pinned blobs alone exceed a cap, new blobs are still stored and
  the overage is reported on the run's manifest rather than evicting evidence.
- **Shared content.** Because content is shared across runs, there is no
  global delete: `clearRun` removes one run's links, and content is removed
  only when no run links to it.
- **Defaults.** Core ships `createInMemoryArtifactStore()`, used when
  `environment.artifacts` is unset; `@noetic-tools/platform-node` adds
  `createFileArtifactStore({ dir, retention })` (`25-platform-packages`).
  Hosted stores (object storage) implement the same contract.
- **Access.** `harness.artifacts.listRun(executionId)` lists a run's manifest;
  context layers and tool results resolve references to content through
  `ctx.artifacts` when they render.
- `sensitive` blobs (a stored session, a captured form) are never rendered to
  the model and never attached to traces; they are reachable only by the steps
  that hold their reference.

## The `AgentHarness` Interface

The agent harness is the engine. It's behind an interface with methods covering execution, session-scoped stream accessors, context management, channels, durability, cassette replay (`AgentHarnessOpts.cassette?: boolean | CassetteConfig`, see `39-cassette-replay`), context layer lifecycle, cancellation, and tracing.

```typescript
// TItem: the custom items `agentGraph` declares (its `'~customItems'` brand, spec 34);
// `never` when it declares none, which leaves every result type as it is without them.
interface AgentHarness<TParams extends Record<string, unknown> = Record<string, unknown>, TItem extends CustomItem = never> {
  // Agent configuration
  readonly config: AgentConfig<TParams>;

  // Filesystem abstraction
  readonly fs: FsAdapter;

  // Shell abstraction
  readonly shell: ShellAdapter;

  /**
   * Subprocess abstraction. Always present (non-optional internally).
   * Defaults to createInMemorySubprocessAdapter() when the harness is
   * constructed without an explicit `subprocess` option. All StepRunCode
   * and StepSpawn dispatches route through this adapter unless the step
   * or detachedSpawn override supplies one; see 04-spawn for precedence.
   */
  readonly subprocess: SubprocessAdapter;

  /**
   * Every filesystem, shell and subprocess adapter, by name. `fs`, `shell`
   * and `subprocess` above are each kind's default. See § Named Adapters.
   */
  readonly adapters: AdapterSets;

  /**
   * Typed wrapper over the harness's StorageAdapter used by checkpoint()
   * / restore(). Defaults to a store over `environment.storage.adapter`
   * when one is given. When absent, checkpoint/restore are no-ops and the
   * harness has no durable-execution guarantees. See 23-durable-execution.
   */
  readonly checkpointStore?: CheckpointStore;

  // Primary execution — enqueues input on the session identified by
  // options.threadId and returns once the message is accepted. The session
  // runner processes queued messages and emits events on the session
  // broadcaster.
  execute(input: ExecuteArgument, options?: ExecuteOptions): Promise<void>;

  // Session-scoped accessors. Each session is keyed by threadId (defaulting
  // to a single built-in thread). Accessors may be subscribed BEFORE execute()
  // is called; they stay alive across turns.
  getAgentResponse(scope?: SessionScope): Promise<HarnessResponse>;
  getItemStream(scope?: SessionScope): AsyncIterable<StreamingItem>;
  getTextStream(scope?: SessionScope): AsyncIterable<string>;
  getReasoningStream(scope?: SessionScope): AsyncIterable<string>;
  getFullStream(scope?: SessionScope): AsyncIterable<StreamEvent>;

  // Cancel the in-flight turn, and settle once it has ended. Queued messages are
  // preserved and run next, which this does not wait for. Rejects when storage fails
  // to end the turn. Not to be awaited in the turn it stops. With `drainMs`
  // the turn drains first and resolves with the drain's report (see Graceful Stop).
  abort(scope?: SessionScope & CancelOptions): Promise<DrainReport | undefined>;

  // Observability: a `run()` execution by its root context's id, or a session.
  getStatus(scope: ExecutionScope): ExecutionStatus;
  getStatus(scope?: SessionScope): HarnessStatus;
  getQueueSize(scope?: SessionScope): number;

  // Core execution
  run<I, O>(step: Step<I, O>, input: I, ctx: Context): Promise<O>;

  // Detached (concurrent) execution
  detachedSpawn<I, O>(
    step: Step<I, O>,
    input: I,
    parentCtx: Context,
    overrides?: {
      threadId?: string;
      resourceId?: string;
      cwdInit?: string;
      /**
       * Per-call subprocess adapter override. Takes precedence over both
       * step.subprocess and harness.subprocess. Pass a custom adapter to
       * dispatch this specific spawn through a different runtime (an
       * out-of-process adapter for real isolation, or a test double that
       * records the request).
       */
      subprocess?: SubprocessAdapter;
    },
  ): DetachedHandle<O>;

  // Context management
  createContext(opts?: {
    parent?: Context;
    rollUpUsage?: boolean;        // charge usage to `parent` as it is spent (default true; see 07 Usage Accounting)
    items?: Item[];
    state?: unknown;
    threadId?: string;
    resourceId?: string;
    context?: ContextLayer[];
    cwdInit?: string;             // override cwdState.cwd for this context
  }): Context;

  // Shared cwd state seeded into root contexts created by this harness
  readonly rootCwdState: CwdState;
  setRootCwd(nextCwd: string): void;  // host (e.g. TUI) reports a `! cd`

  // Channel operations (the agent harness owns the backing store)
  send<T>(channel: Channel<T>, value: NoInfer<T>, ctx: Context): Promise<void>;
  recv<T>(channel: Channel<T>, ctx: Context, opts?: { timeout?: number }): Promise<T>;
  tryRecv<T>(channel: Channel<T>, ctx: Context): T | null;

  // External channel handles
  getChannelHandle<T>(channel: ExternalChannel<T>, executionId: string): ChannelHandle<T>;
  getChannelStream<T>(channel: ExternalChannel<T>, executionId: string): AsyncIterable<T>;

  // Context layer lifecycle (see 11-context-layer-system for hook semantics)
  initLayers(layers: ContextLayer[], ctx: Context, storage: StorageAdapter): Promise<void>;
  recallLayers(layers: ContextLayer[], input: string, ctx: Context): Promise<RecallLayerOutput[]>;
  previewRequestItems(scope?: SessionScope): Promise<ReadonlyArray<Item>>;
  getCurrentContext(render?: true, scope?: SessionScope): Promise<ContextWindow | undefined>;
  getContextStream(scope?: SessionScope): AsyncIterable<ContextStreamEvent>;
  storeLayers(layers: ContextLayer[], response: LLMResponse, ctx: Context): Promise<void>;
  beforeToolCall(layers: ContextLayer[], toolName: string, toolArgs: unknown, ctx: Context): Promise<SteeringDecision>;
  afterModelCall(layers: ContextLayer[], response: LLMResponse, ctx: Context): Promise<SteeringDecision>;
  disposeLayers(layers: ContextLayer[], ctx: Context): Promise<void>;

  // Durability
  /**
   * Snapshot the execution state (frontier, layer states, cwd, channels,
   * state, usage, and the run's item-log baseline) through the
   * checkpointStore. Fires automatically at run start, after every step
   * anywhere in the tree, after runAppendPipeline(), and at the end of a
   * run that finished. Captures for one execution are serialised.
   * Keyed by ctx.id (the executionId); idempotent — successive snapshots
   * overwrite. No-op when checkpointStore is absent. A failed save is
   * logged via console.warn and swallowed; a failing checkpoint never
   * aborts an otherwise-successful step. See 23-durable-execution.
   */
  checkpoint(ctx: Context): Promise<void>;

  /**
   * Rebuild a Context from a previously-persisted snapshot and step ledger,
   * standing where the interrupted run began. Returns null when neither
   * exists. Surfaces NoeticConfigError with
   * code 'CHECKPOINT_SCHEMA_MISMATCH' when the snapshot's schemaVersion
   * is unrecognised — the caller discards via checkpointStore.clear()
   * and restarts with a fresh execution. The restored Context carries
   * the original executionId so downstream readers observe continuity
   * across a host restart.
   */
  restore(executionId: string, opts?: RestoreContextOptions): Promise<Context | null>;

  // Paid dispatches (see 23-durable-execution § Paid dispatches). Every paid
  // provider call is recorded before it is sent; one cut off by a crash, cancel,
  // or steer stays pending until its bill is known. Empty without durable storage.
  pendingSpend(executionId?: string): Promise<PendingSpend[]>;
  // Price pending calls through the provider's generation lookup, polling up to
  // patienceMs (default 60s). Runs on its own after restore() and whenever a call
  // is cut off.
  reconcileSpend(opts?: { executionId?: string; patienceMs?: number }): Promise<SpendSettlement[]>;
  // Settle a call that can never be priced at an amount the host asserts.
  writeOffSpend(id: string, opts: { assumedCost: number }): Promise<SpendSettlement | undefined>;

  // Forgetting (see 23-durable-execution § Forgetting). Delete everything the
  // harness keeps for a thread — its record, lease, display output, layer state,
  // and every execution it ran — or for one execution, after settling the spend
  // they left pending. Refused with `lease_lost` for a turn still running.
  forget(scope: { threadId: string } | { executionId: string }, options?: ForgetOptions): Promise<ForgetReport>;
  // What is stored, found by key, so a sweep never builds a key itself.
  listStoredThreads(options?: { prefix?: string }): Promise<string[]>;
  listStoredExecutions(options?: { prefix?: string }): Promise<StoredExecution[]>;
  // What a thread's stored record holds (see 23a § Sessions): undefined when it
  // has none. A host decides whether to seed history from this, never from keys.
  getStoredThread(threadId: string): Promise<StoredThread | undefined>;

  // Lifecycle. A string is the reason alone; `{ drainMs }` drains first and
  // resolves with the drain's report (see Graceful Stop).
  cancel(ctx: Context, options?: string | CancelOptions): Promise<DrainReport | undefined>;
  // Orderly shutdown: abort `ctx` and its descendants with `turn_cut` without
  // persisting a permanent cancellation or tearing down layers as aborted, so
  // kept ACP sessions detach and long-running tasks stay running for resume.
  detach?(ctx: Context): void;

  // Observability (see 10-observability)
  createSpan(name: string, parent: Span | null): Span;

  // Layer state access (used by ToolExecutionContext.context)
  getLayerState<T>(executionId: string, layerId: string): T | undefined;
  setLayerState<T>(executionId: string, layerId: string, state: T): void;
}

interface RecallLayerOutput {
  layerId: string;
  items: Item[];
  tokenCount: number;
}

interface ChannelHandle<T> {
  send(value: T): void;
  readonly closed: boolean;
  readonly channel: Channel<T>;
}

const DetachedStatus = {
  Running: 'running',
  Completed: 'completed',
  Failed: 'failed',
} as const;
type DetachedStatus = (typeof DetachedStatus)[keyof typeof DetachedStatus];

interface DetachedHandle<O> {
  readonly id: string;
  readonly status: DetachedStatus;
  readonly result: O | undefined;
  readonly error: string | undefined;
  await(timeout?: number): Promise<O>;
}
```

---

## Connections and Triggers

`connections` names the live things an agent works with — browsers,
devices, desktop apps, chat workspaces, in-process event sources — each backed
by an MCP server through `mcp()` or any `ConnectionProvider`, optionally as a
pool of fresh connections. It is a record keyed by name, or a list of entries
each named by its provider (`[mcp({ name: 'linear', … })]`). A harness entry
lives as long as the harness. A turn attaches its own with
`execute(input, { connections })`, and a model step with `tools: [entry]`;
those connect when the turn starts, before its tool set is built, and are
released when it ends (`35-connections` § Attaching connections). A step
picks part of any of them by name with `connectionTools('linear', { ops })`.
`triggers` declares which connection events start
or join a turn. `environment.secrets` resolves `secret()` values and
`environment.artifacts` stores binary content; `verification` registers the
verifier `step.verify` uses (`37-verification`). Providers connect in
`harness.start()`, which the first `execute()` or `run()` calls; construction
stays synchronous. Every turn waits for the start. A start that rejects, as when
one read of storage fails, fails the turns that waited for it and is not kept:
the next turn, or the next `start()`, starts what is not yet started. `harness.getConnectionStatus(name?)` reports each
connection's state, `harness.artifacts` is the artifact store, and
`harness.restore(id, { rerun })` names connections a restored run may drive
again although they were replaced. `harness.close()` shuts down everything
the harness holds open — triggers, connections, pool leases and ACP sessions —
and starts no ACP agent from then on. A turn on record that has connections is left
for the next host, also one that waits for a person; one without connections finishes (`35-connections`).
The registry, secret resolver and verifier are private to the harness. Connections are not adapters: the runtime never calls one,
only the model, steps and workflows do. See `35-connections`.

## Sessions and the Message Queue

`execute()` enqueues a message on a **session** keyed by `options.threadId` (or a default thread when omitted). Each session owns:

- a FIFO `MessageQueue`,
- a long-lived `EventBroadcaster` that relays SDK and framework events across all turns,
- an `itemLog` snapshot that carries conversation history from turn to turn.

**Messages keep the order they were sent in.** A thread takes messages in the order `execute()` was called on it, whether each is a string or Items and whatever its `deliveryMode` or `messageId`; what a delivery mode then does with its message is under § Delivery Modes. A message that is refused rejects its own call only, and those behind it go on in order. Threads do not wait for each other. An input that is only decisions is not a message: it neither waits for one nor holds one back. In an input with both, the decisions are recorded, then the message takes its place, and no message waits for a turn to come to rest, so a tool may send to its own thread and an `interrupt` reaches a turn that is being resumed. A message kept in storage behind a parked turn (`23-durable-execution` § A message for a parked thread) stays ahead of those sent after it, also when that turn is abandoned or given up.

**A decided turn goes on before anything else runs.** Recording a decision marks the stored turn as due (`answerReady`), whatever state it is in: parked, stuck, cut and backing off, failed, or left holding calls by a host that died. While that mark is there, a message does not start a turn: it is kept in storage, the turn is resumed, and the message follows as its delivery mode says. The mark goes when a run takes the turn up. A message sent with the decision and still waiting names the turn too, so a harness that dies as it resumes the turn does not leave it to be replaced: the harness with the message resumes it again. So a message sent with a decision never starts, or stops, a turn before the decided turn has been resumed:

| The decided turn | `next-turn` | `between-rounds`, `next-item` | `interrupt` |
|---|---|---|---|
| Running here | runs after the turn | a steer of the turn | stops the turn at once |
| At rest: parked, held by a host that died, cut and backing off, failed, or settled with `continue` or `restart` | the turn is resumed, the message runs after it | the turn is resumed and takes it as a steer | the turn is resumed and takes it as a `next-item` steer |
| Being resumed here | as at rest | as at rest | as at rest |
| Running on another harness | runs after the turn, or as at rest if that harness parks it or dies | the same | the same, never as an interrupt |
| Settled with `abandon` | the messages kept behind the turn run, then this one | the kept messages run and take it as a steer | the same, as a `next-item` steer |
| Gone: finished, or replaced | the decision is refused, and the message is not sent. The one that settled the thread's last stuck turn, sent again, is not refused: the message is sent | the same | the same, as a `next-item` steer |

What was decided is therefore always acted on: allowed calls run, denied ones are answered as denied, and an `interrupt` is not a way to throw them away. A steer skips only the held calls that nobody has decided, or waits for them under `steerWhileHeld: 'defer'`. That holds wherever the decision and the steer meet: in one `execute()`, one after the other, or on the harness that goes on with the turn when the first one dies. An `interrupt` sent on its own replaces a turn at rest, decided or not (`23-durable-execution` § A message for a parked thread). Once the message has its place, a failure to wake the turn is logged and does not reject `execute()`: sent again, the message would run twice. The next `wake()`, or the next message, brings the turn back. An input of decisions only does reject.

**A message has something in it.** `execute()` rejects with `NoeticConfigError` code `EMPTY_MESSAGE`, before anything is stored or queued, when its input is a blank string, an empty list, or only user messages whose content is empty or blank text. Text of only whitespace is blank: Anthropic refuses a request that holds it, and the thread's history would carry it into every later one. Images, files, audio, video, tool results and custom items are content, with or without text beside them. `isEmptyMessage(input)` (exported from `@noetic-tools/core` and `@noetic-tools/types`) implements this exact check so a host can validate input before persisting a turn or calling `execute()`. The one exception is a re-delivery: a `messageId` the thread already has names a message whose input is on record, so the call resumes or answers that turn (`23a-step-level-resume` § Sessions) whatever its input, and always as `next-turn`: it says nothing new, so it neither stops nor steers a turn that is running. When that message is still queued, running, or kept behind a parked turn, the empty re-delivery is dropped, and the message keeps its words. It is dropped as well when another message replaces the turn it names before it is read: there is nothing left for it to bring back. `wake()` takes no message. A flow that is run without anything to say, a scheduled one for example, is given an item or a line of text that says why it runs.

Before the first turn runs, the harness walks the step tree to collect all tools from callModel steps, merges them with layer-provided tools, and deduplicates by name. This **unified tool set** is stored on the turn's execution context as the pool every `callModel` step draws from. Every LLM call sends the full set, so the tool prefix stays prompt-cache stable across steps; a step's `tools` narrows the model to an allowed subset with `tool_choice: { type: "allowed_tools" }`, and the harness tool loop refuses calls to any other tool (see `02-step-variants` § Unified Tool Set). `run(step, input, ctx)` — `step` may be an array of steps, run in sequence (`01-step-type` § Arrays of steps) — does the same lazily: when an embedder drives a step directly on a bare `createContext()` context, `run` populates that context's unified tool set (the step's tools plus the harness tools) if it is not already set, so directly-driven steps — and any sub-agents they spawn — see the harness toolset. `run` also runs the configured context layers' `init()` hooks once per context (keyed by `ctx.id`) before executing, so a harness built with `contextLayers` + a storage adapter rehydrates prior layer state, recalls it, and persists updates on the bare `run()` path — the same guarantee the session/`execute()` path gives. The init is idempotent: nested or repeated `run()` calls and the session turn path never re-init (which would clobber accumulated in-layer state by re-hydrating from storage); a deliberate `disposeLayers(ctx)` clears the guard so a later `run()` re-hydrates.

A session's runner starts turns lazily whenever the queue goes non-empty while the runner is idle. Each turn:

1. Drains the queue (combining all queued messages into one turn's input).
2. Emits `{name}:turn_started` with the drained message IDs.
3. Invokes the initial step (which ultimately calls `callModel`).
4. Emits `{name}:turn_completed` (or `{name}:turn_aborted` on failure/cancellation, or `{name}:turn_parked` when the turn parks).
5. Returns to idle. If the queue became non-empty during the turn, the next turn begins immediately.

`waitForIdle()` waits for every message `execute()` was given before it: being checked, on its way to the queue, held up by a `forget()` of its thread, or queued. It never resolves between two turns while the second has messages. A message that is refused, or whose turn fails before it starts, stops counting then. One kept in storage behind a parked turn does not count. The turn that a decision, or a steer for a parked turn, wakes counts from the call of `execute()` too, also when it can be woken only once this harness is done parking it. What a `wake()` brings back counts once that call has resolved. A turn that awaits it waits for itself. So does an `onWakeTimeChange()` listener or `turnOptions`, since a turn that starts waits for both. It hides no failure: a rejection of `execute()` that nobody handles still reaches the process as unhandled.

### Response Shape

```typescript
interface HarnessResponse {
  readonly items: ReadonlyArray<Item>;
  readonly usage: { inputTokens: number; outputTokens: number; cachedTokens?: number; reasoningTokens?: number };
  readonly cost?: number;
  readonly text: string;
  readonly lastLayerUsage?: LastLayerUsage;
}

type StreamingItem = Item & { readonly isComplete: boolean };
```

### Stream Accessors

| Method | Returns | Description |
|--------|---------|-------------|
| `getAgentResponse(scope?)` | `Promise<HarnessResponse<Item \| CustomItemOf<TItem>>>` | Resolves once the session drains its queue and returns to idle. `items` holds final items: standard ones plus the graph's declared custom items (`34-custom-items`). Rejects with `cancelled` when the turn was aborted, whenever that was: as it opened, as it ran or while it was parked. A message that was set aside is waited for until its turn ends. Once this harness closes or forgets the thread, or finds that another one dropped the message, that is `cancelled` too. When its turn failed there, the call rejects with an error that says that it can be sent again. |
| `getTextStream(scope?)` | `AsyncIterable<string>` | Text deltas from the model, across all turns in the session. |
| `getReasoningStream(scope?)` | `AsyncIterable<string>` | Reasoning token deltas (reasoning models). |
| `getItemStream(scope?)` | `AsyncIterable<StreamingItem>` | Cumulative item snapshots. Replace, do not append. Carries the full session log: model output streams progressively from SDK events; framework-authored items (turn inputs, inbox injections, tool results, items a step emits) arrive already complete via `item_appended`. A declared custom item streams like a model reply: each `custom_item_event` as an in-progress entry (`isComplete: false`), then its final item, under one `id`. Typed `StreamingItem \| CustomStreamingItem<TItem>`. |
| `getFullStream(scope?)` | `AsyncIterable<StreamEvent \| CustomItemStreamEvent<TItem>>` | All raw events (SDK + framework) for the session, custom item events included. |

Stream accessors MAY be subscribed before any `execute()` call; the underlying `EventBroadcaster` replays buffered events so late subscribers observe turn history within the buffer window.

`getItemStream` matches each SDK event to its item by the item id the event names, so the items of model calls that stream at the same time (parallel branches, spawned agents) stay apart. An event that names no item is matched by round and output index, the round counted from `response.created`.

### Display output

Streams end with the process. An **interactive** harness, `AgentHarnessOpts.interactive: true` (default `false`), also keeps what each thread streamed, so a host can show the thread again: after a restart, on another machine over the same storage, or after a run that failed.

```typescript
// On the `AgentHarness` class. `AgentHarnessContract` does not carry them.
class AgentHarness {
  /** The thread's display output: the latest snapshot of every item it streamed. */
  getSessionOutput(scope?: SessionScope): Promise<OutputSnapshot[]>;
  /** Save display snapshots, each replacing the stored one with its id. Resolves the whole output. */
  saveSessionOutput(items: ReadonlyArray<unknown>, scope: SessionScope): Promise<OutputSnapshot[]>;
}

/** An item snapshot as `getItemStream` yields it, or whatever an adapter saved in its place. */
type OutputSnapshot = { type: string; id?: string; isComplete?: boolean; [key: string]: unknown };

class OutputStoreError extends Error {
  readonly scope: string;   // the thread id
  readonly cause: unknown;  // what storage, or the snapshot check, failed with
}
```

- **What is kept.** Every snapshot `getItemStream` would yield for the thread, folded from the same events, with a later snapshot of an item replacing the earlier one. An item that never finished stays as its last snapshot, `isComplete: false`. Snapshots are keyed by `id`, else by `type` and `callId`, else by content.
- **Recording needs no listener.** The harness observes the thread's `EventBroadcaster` directly (`EventBroadcaster.observe`), so output is kept whether or not any client reads a stream, and after every client has left.
- **Where.** In the harness's `StorageAdapter` under `output:<threadId>`, apart from checkpoints, the step ledger and the thread's history (`23-durable-execution` § Storage layout). With no storage configured it is kept in memory and ends with the harness.
- **It is for display only.** Nothing resumes, replays or assembles a model's context from it. A resumed run is rebuilt from its checkpoint and ledger as always.
- **When it is saved.** In the background while the thread streams, one write at a time. The harness waits for what is queued when a root run ends, when a run fails, and in `close()`. A write is tried three times.
- **A failed save never decides a run.** When a root run ends, finished or failed, a save that could not be made is logged and stays queued for the next flush; the run's own result or error stands, and its history is kept as usual. `getSessionOutput` and `close()` throw the `OutputStoreError` until a later write lands, every caller waiting on it alike. `close()` throws it after closing everything else.
- **Writers do not overwrite each other.** A harness keeps one store per thread, so its own writes queue. Over storage with `swap`, a write lands only if nothing was saved since it read, and otherwise merges over the newer value and tries again; two harnesses over the same storage then keep each other's snapshots. Without `swap`, the last write of two harnesses wins.
- **An event that cannot be read as display output** (an item type no schema knows, say) is left out with a warning; it does not fail the save.
- **Reading.** `getSessionOutput` first waits for what is queued, then reads storage. It works on any harness over the same storage, interactive or not. It throws `OutputStoreError` when storage fails or holds something else under the key.
- **`saveSessionOutput`** is for a protocol adapter that shows a thread in its own item shapes (an ACP server's plan entries, say): it saves them beside the streamed snapshots. Each item must be an object with a string `type`, or the call throws `OutputStoreError` and saves none of them. The model's history is untouched.

An interactive harness also makes a root context that a host builds part of its thread. `createContext({ threadId })` with no `parent` gets the thread's broadcaster, so `run(step, input, ctx)` on it streams through the thread's accessors and is recorded like a session turn. A root context built with no `threadId` is its own thread, named by its execution id; when its run ends the harness drops that thread's session and store from memory, and what was saved stays in storage under `output:<ctx.id>` for the host to read or delete. Child contexts are unchanged.

`OutputStore`, `OutputStoreError` and the `OutputSnapshot` type are exported from `@noetic-tools/core` and `@noetic-tools/core/portable/runtime` for a host that keeps display output for something other than a harness thread.

### Delivery Modes

Each queued message carries a `DeliveryMode`:

| Mode | Behaviour |
|------|-----------|
| `next-turn` (default) | Message runs as a new turn once the current turn completes. Safe and predictable. |
| `between-rounds` | A steer. Added to the conversation before the next model call of the running turn, including the first. If no turn is active, behaves like `next-turn`. Mirrors Claude Code's inbox-attachment pattern. |
| `next-item` | A steer. Applied as soon as the model finishes the output item it is writing: the stream stops at that item boundary, the finished items are kept, finished tool calls run, and the next round sees the message. Mirrors the Responses API's `response.steer`. If no turn is active, behaves like `next-turn`. |
| `interrupt` | Cancels the in-flight turn (if any), keeps the items the turn finished, places the message at the head of the queue, and restarts from the merged history. |

`AgentConfig.defaultDeliveryMode` (default `next-turn`) applies to messages that don't specify a mode. Callers may override per-call via `ExecuteOptions.deliveryMode`.

An `interrupt` keeps every item from rounds that completed before the cut, also those of an earlier run that a resumed turn has not put back yet. The steers that those rounds took count as heard, and do not run again. So it does each result on record for a call of the round that was cut. A tool call left without an output is answered, so the restarted turn's history stays valid input: with `"Interrupted while it was running. It may have taken effect."` when its tool had begun and then held the call (`hold()`, or an approval it asked for itself), when it is a `durable: true` call held because its outcome is unknown, or when the turn had resumed and not got back to the call, which the run before may have started, and with `"Cancelled before it ran."` otherwise. That is right of a turn that this harness ran from its start: the harness knows what it did not begin, the message stays in the history as given up and is no part of the next turn's input, and one sent again later is a new message at the end, whose calls are new too. A turn that had resumed in that round leaves a call known not to have started out instead, or says that it was not run, as in the second case below: whether the interrupt lands before or after it resumes makes no difference to the model. The half-streamed item is lost. A plain `abort()` keeps nothing from the turn. It settles when that turn has ended, and rejects when storage fails to end it (`23a-step-level-resume` § Sessions). Code that the turn waits for (a tool, a step, a layer hook, `turnOptions`) must not await it, since the turn and `abort()` would then wait for each other. It may call `abort()` without awaiting it. `getAgentResponse()` rejects with `cancelled` when the turn it waits for was aborted, whether or not the turn had started. That holds whatever the flow did once it was stopped: threw an error of its own or an `AbortError`, or returned as if nothing had happened. What it threw before the abort was requested stays its error. An `interrupt` is no such abort: the turn it cuts off ends with whatever its flow threw or returned.

An `interrupt` sent right behind a message, before that message has started its turn, stops that turn too: the message stays in the history, the `interrupt` runs next, also ahead of a queued wake and of what the thread kept, and a steer sent after it goes to its turn. One recorded in a cassette waits for the turn instead.

**An interrupt stops the turn that the thread has as it is sent, and no other.** That is the turn on record, or the one that opens or runs in the harness it is sent to. For an interrupt that ends a wake as that waits for the thread, it is the turn that the wake was to resume. It stays the same turn when another harness resumes, parks or restarts it meanwhile, or takes a steer into it. A turn that opens in one harness and that another begins with all the same messages, or with some of them, is the same one too. Begun with a message more, it is another turn: the interrupt never takes away a message that it was not sent for. So is one that another harness begins with a message the thread had kept, while its opening ends here: that message is the other harness's to run. When it is over by the time the interrupt can begin, and another turn that is to go on is on record, parked or stuck or decided about, the interrupt stops nothing: it waits behind that turn as a `next-turn` message does, in its place among the messages sent, and whoever waits for the turn is told nothing. So it does when the thread had no turn as it was sent. Sent again with the same id, it stays a copy, and stops nothing either. An interrupt with an id of its own is meant for the turn that the thread has now. A turn that was cut or failed holds nothing back: an interrupt replaces it as any message does. When storage could not be read as the interrupt was sent, it replaces the turn that it finds.

An `interrupt` that lands while a new turn is still opening loses none of the turn's messages, unless the turn has parked meanwhile. The model sees them first, then the interrupt, but for that case:

- **The turn is not on record yet.** It may still wait for the thread's lease (`23-durable-execution` § One writer per turn). The opening ends, nothing of the turn is emitted, and its messages join the turn the interrupt starts: one `turn_started` names them all, and its answer is theirs too. The interrupt starts that turn: it has the interrupt's options, as it would alone, and is stored as `startedBy` it. Should another harness have answered the interrupt meanwhile, the messages run without it, with options of their own. One of them delivered again meanwhile runs once. Messages the thread had kept (`23-durable-execution`) join it as well, ahead of the interrupt and in the order kept, whether or not one was sent again meanwhile, and with them those kept before them, which the turn that was opening would have had too. So do those that the thread came to keep only as the `interrupt` ended their opening, when the turn they were kept behind is off the record by then. They stay on record until that turn takes them, in the write that begins it: one that another harness took by then is not run here, and should the interrupt be refused, they still run. A steer that was kept before one of them goes ahead in its place, and so does one that was sent to this harness before a message of that opening. Any other that was kept after them all joins the turn as a steer. What was kept after them waits behind the interrupt, and so does what was kept for after a turn that is still on record. A turn that came on record only after the `interrupt` was sent, and that its host died in, changes none of this: nothing was kept for after it. A turn being resumed, by a wake or an empty re-delivery, is replaced instead, as one at rest is, and what storage still holds of its messages runs with the interrupt or after it. An interrupt that is among the messages of the turn on record was delivered again: it replaces nothing. It brings that turn back, as it would alone, and the messages that waited run after it. But when one of those is another interrupt, that one replaces the turn, and all of them run in the next.
- **The turn is on record, cut or failed, and one of its messages was sent again to resume it.** All its messages are kept in the same way, also those that did not come again themselves. The interrupt's turn has their input, then the items that the turn's finished steps and rounds had added to the conversation, then the interrupt. Nothing that had finished runs again, and the turn's held calls and the decisions about them go with it. The model is told of each tool call without a result only what the record can tell. A call known not to have started, one held for approval, decided or not, that no host has begun to run since, is left out, as it is when the turn was parked, or said not to have run when the rest of its group stays (§ Valid history): the message runs again, so the model can ask for the call again, and it is then a new call, to be approved anew. Any other gets `"Interrupted while it was running. It may have taken effect."`. That goes for a `durable: true` call too. It is not held for a person, as it is when its turn resumes (`23a-step-level-resume` § Tool calls in a round): the turn is given up, and there is none for the answer to go to. A steer in those items counts as answered; any other steer the turn had is kept or dropped as `keptSteers` says. What a spawned child, a parallel path or a named context had said is not in the thread's conversation, and goes with the turn. The finished tool calls of a child or a path do not: when the new turn runs the same `callModel` step there, it goes on from them (`23a-step-level-resume` § Children and paths of a replaced turn). The interrupt's options hold here too, and none of the turn's own.
- **The turn is parked by the time the interrupt replaces it.** Another harness can have resumed and parked it while this one waited for the lease. It goes with its messages and every copy of them that was sent before the interrupt, and the model is told nothing of it (the table in `23a-step-level-resume` § New or a copy). Only a turn that storage failed to mark leaves one behind. The message still waiting in this harness then runs in the interrupt's turn, in its place there. A turn that began after the interrupt was sent is not replaced (above). What a cut turn had finished goes with it as in the case above, and what a parked one had as `23a-step-level-resume` § New or a copy says.
- **The turn is on record and running here, or the thread has no storage.** It opens, is stopped before it asks the model anything, and leaves its messages in the history.

An `abort()` drops the messages of a turn that waits for the lease, also when an interrupt has just ended that wait; `turn_aborted` says so. Once the interrupt's turn has those messages, an `abort()` drops them with the interrupt.

### Valid history

Providers refuse a history that holds part of an answer. The model is therefore never sent:

- a tool call without a result, or a result without its call. A call id can come again in a later round, so each result belongs to the last call before it with its id, and never to one that an earlier round left without a result. Two calls of one round can have the same id, and a result each;
- a reasoning item that led to nothing. A run of reasoning items belongs to what the model said right after it: a tool call, a message of its own, a server tool's item. When a user's message, a tool result or nothing at all comes next, the whole run is left out. It goes too when everything it led to is left out. A run never reaches from one response into the next: reasoning that a response ended in, or was cut off after, is left out as its round is taken, on a live run and on a resumed one, since nothing need stand between it and the reasoning of the next round. A run that stays is sent whole and in its place, and what a provider had encrypted or signed in it is not changed.

Reasoning and all that the model said after it, up to other reasoning, a result or someone else's message, is a **group**, and a group is sent whole or not at all. What providers do with a group that has one of its calls missing is undocumented, and it was not tried with a live call. The whole group is the form that both known rules allow: reasoning is followed by what it led to, and each call has its reasoning. So a call without a result is left out only when nothing else of its group stays, or when no reasoning led to it. Otherwise it stays and gets a result that the model can read:

- `"Not run: the turn was cut off before it started. Ask for it again if it is still needed."` when it is known not to have started. This one is stored with the conversation. Its item has the id `not-run-<callId>` and the status `incomplete`. It is not what the call returned: nothing counts the call as finished for it or replays it, and `execute()` refuses a `function_call_output` for that call with `hold_refused`, as it does a decision. A later call with the same id, in the turn that runs too, is another call, and takes its own. One that was sent before the thread knew, by another host for example, is late. The model can ask again, which is a new call, held and approved anew.
- `"Interrupted while it was running. It may have taken effect."` when a cut turn may have started it.
- `"No result is on record. It may have taken effect."` when a history that is about to be sent does not say. It is added to what is sent, right after the group, and never stored.

A call has one result, on record and in each request: the one that is in the conversation first, whether a tool gave it or the model was told it in place of one (`"Not run: …"`, `"Skipped: …"`, `"Cancelled before it ran."`, `"Interrupted …"`). A caller's `function_call_output` that comes later goes into the conversation in its place as a user's message with the item's id, so the model knows what the caller did: `"A result for the call <name> (<callId>) came after it was recorded as not run: <output>"`, or `"… came after another was recorded: <output>"`. The sender is not told: `execute()` had returned. One whose call is not in the conversation at all, neither the thread's nor that of a named context, goes in as a message too: `"A result for a call that is not in this conversation (<callId>): <output>"`. When the work of a cut turn comes back behind such a result, and the model would be told of that call that it was not run or was interrupted, the result is that of the call, in its place, and there is no message. One that is in the conversation in a message already stays there, and the call's output says that its result came before: `"The result of this call came before it, in a message of the user."` That is judged by the conversation as recorded, so a call that a layer only leaves out of the request counts as there. A steer is judged by the conversation of the loop that takes it, so in a child it is the child's. Seeded history is taken as it is, and so is what earlier turns left: the end of a turn changes only what that turn added. A result that a history has without its call, or a second one for a call, stays on record and is not sent, so every request begins as the one before it did.

The rule holds where items are kept: when a stream is cut or steered, when a cut round goes on, and when an `interrupt` takes over what a turn had finished. It holds again each time a history is sent, so a thread that has such items on record goes on too. The record itself is not rewritten. `stripUnresolvedToolCalls(items)` applies it to a list of items, so what it returns can hold a result that `items` does not.

### Steers

A **steer** is a `between-rounds` or `next-item` message: one meant for the turn that is running. It is offered to the context layers at three **steer points** inside a model call:

| Point | When | `between-rounds` default | `next-item` default | Applying here |
|-------|------|------|------|------|
| `item_done` | The stream finished an output item | `defer` | `apply` | Stops the stream; the round ends with the finished items |
| `before_tool_call` | A client tool call is about to run | `defer` | `defer` | Skips this call and the rest of the round, but for the calls a person has decided; each skipped call is answered `"Skipped: a new message arrived before this tool call ran."`, or as below when its tool may have begun |
| `before_round` | A model call is about to start | `apply` | `apply` | Adds the steer to this call's input |
| `held` | The round's remaining tool calls are held for a person (§ Held tool calls) | `AgentHarnessOpts.steerWhileHeld` (`apply`) | `AgentHarnessOpts.steerWhileHeld` (`apply`) | Skips the held calls that nobody has decided, each answered as a skipped call is, which are held no more |

Layers change the outcome with the `onSteer` hook (see `11-context-layer-system`): `apply`, `defer` (offer again at the next point), or `drop`. A steer applied at any point is held until the next model call, then added to the conversation in the order the model sees it, after passing through the `onItemAppend` pipeline. Applied steers are part of the call's response items, so they reach the item log with the rest of the round.

A steer that the model has not heard when an `interrupt` stops its turn is not lost with it, whether a layer still looks at it or it waits for the next model call. It runs after the `interrupt`, in its place among the messages sent. A layer's verdict that comes after the turn was stopped counts for nothing.

A steer applied at `item_done` stops the stream, and the calls that the stream finished still run. When one of them is then held for a person, the steer is put to the layers once more, at `held`: it has no boundary to reach either, and it must not wait behind a question that a steer sent a moment later would skip. `apply` skips the held calls, any other action leaves them open, and the steer joins the conversation either way.

When an applied steer's layers ask for `recall`, the model call ends at the round boundary where the steer is applied, before the next model request. Its response carries `recall: true`. The `callModel` step records it, runs recall again with the steer's text as the query, assembles a new view, and continues the call on it, with the next round's number. Anchored layer output stays pinned, so the new render arrives as a supersede update after the steer.

A stream stopped by a steer reports no usage for that round, since the provider sends usage only with a finished response. When the response had come in whole before the stream was stopped, its usage counts, but the items after the steer are left out like any others the steer cut off (`23a-step-level-resume` § Model-loop rounds). When a steer is staged while the model writes its final answer, the call runs one more round so the model answers the steer itself. A `between-rounds` steer that arrives during the final answer stays queued and runs as the next turn.

An ACP step takes steers too: they go into the agent's running turn (`27-acp-agent-steps` § Messages for a running step). Steers reach model calls on the session's own context. A spawned child takes them only when spawned with `steers: 'forward'` (see `04-spawn`); `inParallel` paths and other spawns leave them queued until control returns.

With durability on, a steer sent into a running turn is kept in the thread's session record until the turn ends, so a turn resumed on a new harness still applies it (see `23a-step-level-resume` § Sessions).

A skipped call and the steer it was skipped for are stored together: the round that skipped it records both in one write (`23a-step-level-resume` § Model-loop rounds). So no host tells the model that a call was skipped for a message it cannot show, also when the steer never reached the session record, or was dropped from it with `keptSteers: 'drop'`. The harness waits for the steer's own write before it skips anything. A steer that waited in the host's queue since before the turn has no write of its own: the round's record is the first to hold it. A host that dies before the round records leaves the calls open: the next host asks about them again, and skips them if it has the steer.

**A steer whose attempt fails.** A step that runs again after it failed, by its `execution.retry` or the `onError` of a `loop` or `schedule` around it, starts without the failed attempt's rounds. The next attempt gets again the steers the failed one had applied, in their order, unless the conversation holds them already. They are queued ahead of those sent since and offered to the layers once more, and each time one is applied it emits `inbox_injected`. One that a layer dropped stays dropped. When no attempt is left, a steer shares the fate of its turn (`23a-step-level-resume` § Sessions): resuming the turn applies it.

A skipped call whose tool had begun is answered `"Skipped: a new message arrived while this tool call was open. It may have taken effect."`: it held the call itself (`hold()`, or an approval it asked for), or its outcome is unknown. So is a call that was not held in a round that a host died in, since nothing tells whether that host had begun it. A call that was held for an approval nobody gave is known never to have run, also when a steer skipped it on a host that died before the round recorded. Its record says so until the execution's records are cleared, as its turn ends: it is no held call any more, nobody can answer it, and the same call id asked about later is a new question. The next host then says that it was skipped before it ran, or, when an `interrupt` or another message replaces the turn, treats it as a call known not to have started (§ Delivery Modes). An older version kept nothing of it: such a call may have run, as far as the next host can tell.

### Graceful Stop

The `reason` of `abort()` and `cancel()` is any text. The harness tells its own stops (an `interrupt`, a park, a lost race) by reasons too: one that reads the same is kept as `aborted: <reason>`, and does not count as such a stop.

`cancel(ctx, { drainMs })` and `abort({ drainMs })` stop an execution gently, for a host that is shutting down:

1. **Nothing new starts.** Beneath the drained context, every step boundary, model round and tool call waits instead of starting. Calls already in flight carry on.
2. **In-flight model calls finish, up to `drainMs`.** A `callModel` round or `decide` call counts as in flight from dispatch until its caller next reaches a step boundary, round or tool call, or its step ends. So a finished call is charged to the context and, when it was a step's last, the step is recorded in the ledger before anything is cancelled.
3. **Then it cancels as without `drainMs`.** The drain ends as soon as nothing is in flight (`settled`), at the deadline (`deadline`), or when the tree is stopped another way (`stopped`). Held steps then throw `cancelled`. Calls still running are cut off through the same abort path a plain cancel uses: with durable storage, each keeps its dispatch record pending, with its generation id when its response headers arrived, and is priced in the background like any other cut-off call (`23-durable-execution` § Paid dispatches).

A second `cancel` or `abort` on the drained context during the drain stops it at once. The drained session reports `{ kind: 'draining', turnId, deadline }` from `getStatus()` until the cancel begins. A drained `run()` execution reports `{ kind: 'draining', deadline }` from `getStatus({ executionId })`, then `aborting` until its run returns; between runs it reads `idle`, and while a run is in flight, `generating`. Only a root context's outermost `run()` counts as an execution: a child context has no status of its own.

Both stops resolve with the drain's **report**, once the cancel that follows it is done: `{ executionId, reason, durationMs, finished, cutOff }`, the data of `drain_finished`. A second stop that cuts the drain short resolves with the same report. A stop with no drain, whether plain or on a context already cancelled, resolves `undefined`.

Each call in a report is a `DrainCall`: `{ kind: 'model_round' | 'decide', model, executionId, round?, dispatchId?, generationId?, cost?, usage? }`, where `executionId` is the id of the context that made it. A model round carries `dispatchId`, its dispatch record's id, when the harness keeps records, and `generationId` once its response headers arrived, so a host can match each `cutOff` call to its entry in `pendingSpend()`. A `finished` call the provider billed carries its `cost` (USD) and `usage` (`RoundUsage`), exactly as charged to its context, so a host can account a drained call the way it accounts a returned one, even when the drained step ended `cancelled` and never published `lastStepMeta`. That includes a round the loop rejected and asked again (a terminal status or no output), listed under the same `round` as its retry, and a call that failed after it was billed. A round is finished as soon as its response is counted, even if its event stream is still open when the deadline lands. A call the provider refused, or whose stream a steer cut before its response, has neither.

Two framework events report the drain on the context's broadcaster:

| Event | Data |
|-------|------|
| `{name}:drain_started` | `{ executionId, deadline, inFlight }` |
| `{name}:drain_finished` | `{ executionId, reason: 'settled' \| 'deadline' \| 'stopped', durationMs, finished, cutOff }` |

### Stream Idle Timeout

The harness runs a per-round watchdog over each provider call's SSE stream. The idle timeout is fixed at 120 seconds — long enough that slow models are never falsely aborted, short enough that a stalled SSE becomes a visible error rather than a silent hang. The watchdog re-arms on every stream event; if no event arrives within the window, the round is aborted, `{name}:model_call_stalled` is emitted, and the surrounding turn fails with `turn_aborted { reason: "model stream idle timeout after <N>ms" }`. This prevents silent hangs when a provider drops the connection without sending a terminal event.

### StreamEvent

Events have a `source` discriminant: `'sdk'` for raw OpenResponses SSE events, `'framework'` for Noetic lifecycle events. Framework events use the harness `config.name` as prefix (e.g., `myagent:step_started`).

```typescript
type StreamEvent = SdkStreamEvent | FrameworkStreamEvent;

interface SdkStreamEvent {
  readonly source: 'sdk';
  readonly type: string;  // OpenResponses event type, e.g. 'response.output_text.delta'
  readonly data: Record<string, unknown>;
  readonly outputIndex?: number;
  readonly contentIndex?: number;
  readonly scope?: AgentScope;  // a nested agent's event (§ Nested agents)
}

interface FrameworkStreamEvent {
  readonly source: 'framework';
  readonly type: `${string}:${string}`;  // e.g. 'myagent:step_started'
  readonly data: Record<string, unknown>;
  readonly scope?: AgentScope;
}

interface AgentScope {
  readonly id: string;        // unique in the execution, stable for the agent's life
  readonly parentId?: string; // the nested agent that started this one
  readonly title?: string;    // what the agent that started it calls it
}
```

### Nested agents

An agent step's agent may run **subagents** of its own (`27-acp-agent-steps`
§ Subagents). Each is a nested agent: its events carry a `scope` naming it,
and everything else about them is the ordinary event surface — its text,
reasoning and tool calls are the same `sdk` events a `callModel` step emits,
its items the same `item_appended`. A host needs nothing agent-specific to
show one.

- **The run's own output carries no scope.** `getTextStream()`,
  `getReasoningStream()` and `getItemStream()` — and the display output a
  session persists, which folds the same way — leave scoped events out:
  a nested agent's answer is never the run's. `getFullStream()` keeps them.
  Every flat transcript built from the full stream does the same: a chat
  reply (`29-chat-platform-integration`) and a served session's updates to its
  editor (`31-acp-server`) carry the run's own output only.
- **It shows when it works.** A nested agent appears with its first activity
  in a turn — an update, a request, a call — opened under its whole parent
  chain, ancestors first. Being announced alone shows nothing: a subagent that
  does no work in a turn is not one of its nested agents.
- **Everything a nested agent does is its own.** Its tool calls are the
  generic `tool_call_started` / `tool_call_completed` (scoped), once each; a
  call it makes through the step's tool bridge is reported by the bridge, on
  its scope, and never joins the step's items. The bridge places a call by the
  `tool_call` that announced it — the MCP request names no session. A call
  the step's own agent announced is the step's at once, whatever a subagent
  announces under the same id — even one a subagent announced first and that
  is already running, whose result then goes to the step. Any other call runs at once as the step's,
  provisionally. In a turn where no subagent has spoken yet, it is the step's
  for good the moment it finishes, and its result item joins the step's items
  and item stream at once. Once a subagent has spoken in the turn, the call
  first waits a moment for its announcement, and if it is still unannounced:
  it is never dropped, and its call item, `tool_call_started`,
  `tool_call_completed` and result item all wait for the turn's end — whether
  the turn finishes or fails — when, with every announcement in, a subagent
  that announced it by then takes all of it (onto that nested agent's stream)
  and otherwise all of it joins the step's items and item stream: one call is
  never split across two streams. A
  step result that finishes after a waiting one waits behind it, so the step's
  item stream keeps the order calls finished. A call the agent gives up on
  while its owner is being settled never runs. When the step's items are
  merged with the agent's own record of the turn, a bridged call replaces the
  agent's pair for it — matched first by the exact call id, then by the tool's
  exact title, each pair at most once — and a call the agent never recorded is
  added in the order it finished.
  A call that needs approval or leaves its result open is held as the run's,
  its held event unscoped, naming the subagent in `scope` — the subagent known
  when the hold opens, and a hold opened before its subagent was known is
  renamed once it is. When another host asks a still-unanswered hold again,
  the hold keeps its id and its answer and takes that host's `scope`. Opening,
  renaming, answering and dropping one call take turns in a process, so a
  renaming never writes back a hold already dropped; across processes opening
  and renaming are each a compare-and-set, so neither writes over an answer: an
  open that loses reads the call again and keeps the hold, and its answer, that
  it finds, and a renaming never touches a question that replaced the one it
  read. An answer
  that loses to a renaming is given again — to the question it was given for
  only: one whose call was replaced meanwhile by a new question (other
  arguments, another reason) is refused. A nested agent's place in the turn is
  learnt before its announcement renames anything, so a subagent's first word
  can be the announcement itself. Its file and terminal calls
  are reported on its scope.
- **Its questions are the run's to answer.** A permission request or a
  question a nested agent raises is held like any other (§ Held tool calls),
  its event unscoped so every host that answers held calls sees it; the
  `HeldCall` names the asker in `scope`.
- **Each nested agent brackets its own output** with `response.created` /
  `response.completed`, and its output indexes are its own, so a consumer
  folding one scope never collides with another.
- **Its life** is three framework events, each scoped: `agent_started`
  (`{ title?, description?, callId?, cancellable }`), `agent_status` (`{ status: 'running' | 'idle'
  | 'waiting' | 'unknown', stopReason? }`) as the agent reports it, and
  `agent_completed` (`{ status: 'completed' | 'failed' | 'cancelled' }`) when
  the turn that ran it ends — from its last stop reason; running again clears
  an earlier one. Once that turn has ended nothing more of it is shown: an
  update that arrives late opens no new nested agent.
- **What started it, and what it was asked.** `callId` is the call of the
  agent above it whose message opened it in this turn — one of the turn's
  calls, whose id that first message carries: the call that started it, or,
  for a subagent an earlier turn started, the call that spoke to it again.
  A message sent to it by another session — what the agent above asked of
  it — is its input: a user message on its `item_appended`, scoped, and like
  the rest of its events subject to the step's `emit`. It is shown whole,
  once, as it stands when the nested agent starts on it or when the turn
  ends; a later edit of it shows nothing.
- **Stopping one.** `cancellable` says its agent lets a client stop it alone.
  While its turn runs in this process, `harness.stopAgent(scope.id)` stops it
  and the turn goes on; the agent then reports how it ended with its
  `agent_status`. It answers false for any other id, for one whose last
  status was `idle` (it already stopped), for one the session can no longer
  stop (its connection forgot it, or is gone), and once the agent answered
  the turn. It reaches only turns running in this process: a host that
  drives a harness over IPC, or reads a stored event log, cannot stop one.
- **Ids.** `scope.id` is the nested agent's identity — scoped events carry no
  adapter id. It is the step's dispatch path, the turn, and the subagent's own
  id (`<path>/turn:<turn>/agent:<id>`), so a steering retry or a later prompt
  that reuses a child id is another nested agent; `parentId` names the nested
  agent that started it, absent when the step's own agent did.
- **Usage.** A nested agent's spend is the step's: the agent reports its turn's
  usage with its subagents' included, and nothing is charged twice.

`spawn` is not a nested agent. It is a context boundary — a fresh context
window for the same agent — and its child's output is the run's output, as a
`loop(spawn(callModel))` relies on; it carries no scope.

### Tool calls, plans and agent settings

A host shows what an agent is doing from the events alone, in one vocabulary
(`@noetic-tools/types`, `tool-activity`) for every agent: a `callModel` step's
model, an agent step's agent, a nested agent, and anything else that runs as an
agent — a workflow a tool starts, a sub-workflow run as one. Nothing in it
names a protocol or a step kind; who is acting is the event's `scope` (§ Nested
agents), and where the agent is, its `stepId`.

**A tool call** is an item and three framework events, the same for a model's
call, an agent's own call, and a step tool an agent calls through the tool
bridge. Every one of them names the call (`name`, its wire name, and
`callId`) and the tool it is to: `toolId`, the same for every call to that
tool, and `toolServer`, the MCP server it is on when it is an MCP tool
(`ToolIdentity`). Grouping calls by `(toolServer, toolId)` puts every call to
one tool in one group, whichever path made it. A Noetic tool's `toolId` is its
own `name` (not the sanitized wire name), unless it declares another
(`02-step-variants` § Presentation): a connection tool is its operation on its
connection (`toolServer` the connection), so a model's call to an MCP server's
tool through `mcp()` and an agent's call to the same server's tool group
together. An agent's own tool's is the name the agent gives it, as its adapter
reads it (`27-acp-agent-steps` § Output → harness events); one the adapter
cannot place goes by its `kind`, and with no kind but `other`, by its title. A
connection's `<name>_call` tool is the operation it runs, on that connection,
and a merged tool's server is the connection the call is routed to. A call an
agent announced to one of the step's tools that never ran is identified as the
bridge would have run it, and a call the agent reported only in its result as
its announcement would have been.

- `tool_call_started` — `{ name, callId, toolId, toolServer?, title?, kind?,
  locations?, status? }`.
  `title` is the human title, `kind` a `ToolKind` (`read`, `edit`, `delete`,
  `move`, `search`, `execute`, `think`, `fetch`, `switch_mode`, `other`),
  `locations` the files it works on (`{ path, line? }`), `status` what an
  agent reports of its own call (`pending` while it waits, `in_progress`).
  A Noetic tool's call carries none: one held for approval is announced by
  `tool_call_held` (§ Held tool calls).
- `tool_progress` — what a running call reports, each field only when the
  report carries it: `{ name, callId, toolId, toolServer?, status?, title?, kind?,
  locations?, progress?, content?, input? }`. `progress` is a fraction from 0 to 1; `content` replaces what an
  earlier report gave. `input` is the call's input, whole, when an agent
  wrote more of it after announcing the call. A generator tool's report also carries the yielded
  `event`.
- `tool_call_completed` — `{ name, callId, toolId, toolServer?, error,
  output?, content?, result? }`.
  `output` is the call's text; `content` everything it produced as structure,
  `ToolContent[]`. Text and media are the content parts a model is given
  (`InputContentPart`: `input_text`, `input_image` with its `imageUrl` a URL or
  a data URL, `input_file`, and any media part added there), so a call's image
  is the part a tool's `toModelOutput` would return; the rest is what only a
  call produces: `resource_link`, `resource`, `diff` (`path`, `oldText` — null
  for a new file — `newText`) and `terminal` (`terminalId`). `result` is an agent's raw
  record of what the call returned, when it gave one. A Noetic tool's failed
  call carries no structured content; an agent's own failed call carries
  what the agent reported for it.

A `callModel` step's call, and an `invokeTool` step's, presents as its tool declares (`02-step-variants`
§ Presentation): the declared title, kind and locations on its start, the
declared progress on each event its generator yields, the declared content on
its completion. An agent's own call presents as the agent reports it
(`27-acp-agent-steps` § Output → harness events). A step tool an agent calls
presents as the tool declares, exactly as in a `callModel` step — never by the
agent's own name for the call. A host that shows a call's diff or image reads it from `content`,
and the files a session changed from the `diff` entries of the completions.

**An image an agent answers with** is an `image_generation_call` output item
on the stream and in the step's items, as a model's generated image is — never
text. Its `result` is a data URL, so it carries its media type (a provider's
own image item carries raw base64). It was never the provider's, so a later
model call is given `[image: <media type>]` in its place, as before images
were items; a chat reply (`29-chat-platform-integration`) names it the same
way, and a served editor (`31-acp-server`) shows it as an image in the
answer.

**The agent's plan** is its whole task list, replaced on every update:

- `plan_updated` — `{ stepId, plan }`, `plan` an `AgentPlan`: `{ id?, entries }`
  (each `{ content, priority: 'high' | 'medium' | 'low', status: 'pending' |
  'in_progress' | 'completed' }`), or a plan written out, `{ id?, markdown }`,
  or kept in a file, `{ id?, uri }`. It replaces the plan with the same `id`
  (no id: the agent's only plan). An empty `entries` is a plan with nothing
  left in it.
- `plan_removed` — `{ stepId, id? }`: the agent dropped that plan.

An agent step's agent reports its plan as it goes. A context layer that keeps a
plan (`ContextLayer.plan`, `11-context-layer-system`) reports it live too, for
any step: the harness reads the layer's plan each time the layer's state is
written — by a layer tool a model or an agent calls (through the tool bridge as
well), a code step's layer function, a `store()` hook, or `init` restoring an
earlier plan — and tells each change as it lands, before the call that made it
completes, a plan under a new id as the old one removed. An execution's layers
are watched from their `init` — a `withContext` step's from its own, a spawned
or forked child's from its `onSpawn` — until their state is cleaned up, or the
execution's context is gone (the harness holds it weakly). Starting to watch
tells the plan already in the store (a restored execution's), so each turn's
execution tells the plan it starts with, and a host joining late sees it. These events are the
layer's, not a step's, so the layer's own `emit` option controls them
(`ContextLayer.emit`, `plan({ emit })`), as a step's `emit` controls a step's:
`false` silences them, a filter decides per event. The `plan()` layer's plan is its PRD, as markdown,
from the moment one is written until it is idle again (`12-builtin-context-layers`).
`stepId` is there when the context knows the step running; a write made while
none runs (`init`, between turns) carries none.

**The agent's settings** that a host shows while it works:

- `agent_config_updated` — `{ stepId, mode?, model?, effort? }`: what the
  session runs with as each turn starts — its mode, its model and how hard
  that model reasons, as far as the agent says — then, carrying only what
  changed, each change the agent reports. `effort: null` says the session no
  longer has an effort to set (a model without one). A step's last
  model is also its `lastStepMeta.model` (`02-step-variants` § `StepMeta`).

All three kinds are scoped to the nested agent they belong to, like the rest of
its events, and pass the step's `emit` filter.

### Framework Events

| Event | Description |
|-------|-------------|
| `{name}:turn_started` | Emitted when the session runner starts a turn. Data: `{ turnId, messageIds }`. A turn that goes on names all of its messages, those that were sent again to resume it first. A turn that fails or is aborted before it could begin has one too, right before its `turn_aborted`, and so do the messages of a parked or cut turn that is aborted, replaced by an `interrupt`, or failed on another harness, and those that were set aside and will have no turn here: it is what ties the end to a message |
| `{name}:item_appended` | Carries turn input messages, between-rounds inbox injections, tool results, and items added through `emitItems` to `getItemStream`. Named steps publish completed items on acceptance and repair missing display completions on replay. Set `emitItemsOnReplay` to re-emit every recorded completion. The event carries `{ item }` and bypasses the `step.emit` filter. |
| `{name}:custom_item_event` | One event of a declared custom item, as a step yields it (`34-custom-items`). Data: `{ id, type, event }`; `id` is the one its final item takes. Emitted unconditionally, like `item_appended`. |
| `{name}:turn_completed` | Emitted when a turn completes. Data: `{ turnId, durationMs, stopReason? }` — `stopReason` is the turn's last step's `lastStepMeta.stopReason` (`end_turn`, `max_tokens`, `max_turn_requests`), when it recorded one |
| `{name}:tool_call_held` | Emitted when a tool call is held for a person (§ Held tool calls). Never scoped. Data: the `HeldCall`: `{ callId, questionId?, name, args, argsHash, reason, dueAt?, onDue?, request?, question?, scope? }` — `scope` names the nested agent asking |
| `{name}:tool_call_settled` | Emitted when a call this process announced held stops being held (§ Held tool calls). Data: the `HeldCallSettled`: `{ callId, name, argsHash, reason, by }` |
| `{name}:turn_replayed` | Emitted when a message delivered again is answered from its finished turn's record (`23a-step-level-resume` § Sessions), or when another harness has answered a message that waited here, or ended a turn that parked or was cut here. Data: `{ messageIds, text }`, `text` being the recorded answer |
| `{name}:turn_parked` | Emitted in place of `turn_completed` when a turn parks (`23-durable-execution` § Parked turns). Data: `{ turnId, durationMs, wakeAt }` |
| `{name}:turn_aborted` | Emitted when a turn is aborted or errors. Data: `{ turnId, reason, errorKind? }`. Always follows a `turn_started` with the same `turnId` |
| `{name}:steer_accepted` | Emitted when a steer is queued while a turn runs. Always precedes the `inbox_injected` that applies it. Data: `{ messageId, turnId, deliveryMode }` |
| `{name}:steer_pending` | Emitted once per steer when it is deferred at `before_tool_call`, waiting for tool calls to finish. Data: `{ messageId, waitingOn: callId[] }` |
| `{name}:steer_dropped` | Emitted when a layer drops a steer, or a turn started with `keptSteers: 'drop'` drops an unapplied steer its stored record kept, or the thread had given the steer up as it was sent (`23a-step-level-resume` § New or a copy). The record event follows a successful write. Data: `{ messageId, point }` from a layer, `{ messageId, reason: 'kept_steers' \| 'given_up' }` from the record |
| `{name}:steer_not_taken` | Emitted when an ACP step's agent did not take a steer it was offered. The message stays queued: a later step of the turn may take it, and it runs as the next turn otherwise. Data: `{ stepId, messageId, error? }` |
| `{name}:flow_rebuild_failed` | Emitted when a stored turn begins on this harness's flow because the JSON workflow it began under could not be rebuilt (`23-durable-execution` § Stored flows). Data: `{ threadId, executionId, version, reason, message }`, `reason` one of `no_builder`, `unreadable`, `build_failed`, `hash_mismatch`. |
| `{name}:inbox_injected` | Emitted when applied steers are added before a model call, or taken by a running ACP agent (then without `round`). Data: `{ round, count, messageIds }` |
| `{name}:model_call_steered` | Emitted when a steer stops a round's stream at an item boundary. Data: `{ round, itemCount }` |
| `{name}:step_started` | Emitted before each step executes. Data: `{ stepId, kind }` |
| `{name}:step_completed` | Emitted after each step completes. Data: `{ stepId, kind }` |
| `{name}:step_diverged` | Emitted on the first non-strict cassette replay miss for a recorded lane (`39-cassette-replay`). Data: `{ threadId, path?, stepId?, reason, diff? }` |
| `{name}:tool_round_started` | Emitted before a tool execution round. Data: `{ round, toolCount }` |
| `{name}:tool_call_started` | Emitted before each tool call. Data: `{ name, callId, toolId, toolServer?, title?, kind?, locations?, status? }` (§ Tool calls, plans and agent settings) |
| `{name}:tool_progress` | A running tool call reported progress (§ Tool calls, plans and agent settings). Data: `{ name, callId, toolId, toolServer?, status?, title?, kind?, locations?, progress?, content?, input?, event? }`; an `invokeTool` step's also carries `{ stepId, toolName }`, its `callId` the step id |
| `{name}:tool_call_completed` | Emitted after each tool call. Data: `{ name, callId, toolId, toolServer?, error, output?, content?, result? }` |
| `{name}:tool_model_output_failed` | Emitted when a tool's `toModelOutput` throws; the model is given the call's output text instead (`02-step-variants` § What the model is given). Data: `{ name, callId, error }` |
| `{name}:tool_round_completed` | Emitted after all tool calls in a round. Data: `{ round, toolCount }` |
| `{name}:model_call_started` | Emitted before each provider call in the tool-round loop. Data: `{ round, messageCount, toolCount }` |
| `{name}:model_call_first_event` | Emitted when the first SDK event for the call arrives. Useful for measuring time-to-first-token. Only emitted when a broadcaster is attached to the context. Data: `{ round }` |
| `{name}:model_call_completed` | Emitted after the provider's response is fully received. Data: `{ round, itemCount }` |
| `{name}:model_round_recorded` | Emitted when a round's record lands in the step ledger: once per finished output item while the round streams (`done: false`), then once for a round the loop goes on from (`done: true`). A resume will not make an item listed here again unless the record is later dropped (`23a-step-level-resume` § Model-loop rounds). Data: `{ round, itemIds, done }` |
| `{name}:model_round_replayed` | Emitted when a resumed loop replays a recorded round instead of asking the model. Data: `{ round }` |
| `{name}:model_call_stalled` | Emitted when the stream-idle watchdog fires (fixed 120s idle window). The turn then aborts. Data: `{ round, idleTimeoutMs }` |
| `{name}:stream_pipe_error` | Emitted when SDK stream piping fails. Data: `{ error }` |
| `{name}:spend_pending` | Emitted when a paid call is left with no settled bill, or `restore()` finds one (`23-durable-execution` § Paid dispatches). Data: `{ id, kind, model, generationId?, ceiling?, unbounded? }`, or `{ id, unreadable: true, unbounded: true }` for a record that no longer reads |
| `{name}:spend_settled` | Emitted when a pending paid call is settled or written off. Data: `{ id, cost, writtenOff? }` |
| `{name}:agent_started` | A nested agent started (§ Nested agents). Scoped. Data: `{ stepId, title?, description?, callId?, cancellable }` |
| `{name}:agent_status` | A nested agent reported its status. Scoped. Data: `{ stepId, status, stopReason? }` |
| `{name}:agent_completed` | The turn that ran a nested agent ended. Scoped. Data: `{ stepId, status }` |
| `{name}:plan_updated` | An agent reported its plan, whole (§ Tool calls, plans and agent settings). Data: `{ stepId, plan }` |
| `{name}:plan_removed` | An agent dropped a plan. Data: `{ stepId, id? }` |
| `{name}:agent_config_updated` | What an agent's session runs with as a turn starts, then each change. Data: `{ stepId, mode?, model?, effort? }` |
| `{name}:workspace_access` | A step read or wrote a file or ran a command through the host's fs or shell adapters on an agent's behalf — served or refused (spec 27 § Observing client-side activity). Data: `{ stepId, operation: 'read_file' \| 'write_file' \| 'run_command' \| 'read_output' \| 'wait' \| 'kill' \| 'release', path?, command?, terminalId?, allowed, reason? }` |
| `{name}:drain_started` | Emitted when a graceful stop begins (see Graceful Stop). Data: `{ executionId, deadline, inFlight }` |
| `{name}:drain_finished` | Emitted when a graceful stop ends, just before the cancel. Data: `{ executionId, reason, durationMs, finished, cutOff }` |

### Streaming Scope

Events from the entire step composition tree flow through `HarnessResult`. All callModel steps encountered during execution (including within loops, conditionals, inParallel paths, and spawns) emit SDK stream events, as do agent steps; an agent step's subagents emit them scoped (§ Nested agents). Every other step emits framework lifecycle events only.

### Event Emission Control

callModel steps support an optional `emit` field to control framework event emission:

```typescript
callModel({ id: 'quiet', model: '...', emit: false });           // suppress all
callModel({ id: 'selective', model: '...', emit: (type) => type === 'step_started' }); // filter
```

- **`true`** (default): all framework events emitted.
- **`false`**: no framework events (`step_started`, `step_completed`, `tool_round_*`, `tool_call_*`) for this step.
- **Filter function**: `(eventType: string, data: Record<string, unknown>, ctx?: Context) => boolean` — called per event with the context of the step it filters for, return `true` to emit.

The `emit` option propagates through `CallModelRequest` to `callModel()`, controlling tool round/call events as well.

### Bounded Buffer

The internal `EventBroadcaster` buffer is capped at 10,000 events. When the buffer exceeds this limit, oldest events are trimmed and active iterator cursors are adjusted. Once all consumers have departed, new events are discarded to prevent unbounded memory growth. Late subscribers receive only the retained window.

### Error Handling

When `execute()` is called on a harness without an `agentGraph`, it rejects with `NoeticConfigError` code `NO_STEP_CONFIGURED`. When a turn fails mid-stream, `getAgentResponse()` surfaces the error and the session remains usable for subsequent turns.

### ExecuteOptions

```typescript
interface ExecuteOptions {
  threadId?: string;
  resourceId?: string;
  state?: unknown;
  context?: ContextLayer[];
  /**
   * Connections for this turn only, keyed by name or listed by name. They
   * connect at the turn start and are released when it ends; a name the
   * harness already holds must carry the same provider and options
   * (`CONNECTION_NAME_TAKEN`).
   */
  connections?: ConnectionEntries;
  /** Per-call override of the harness default. */
  deliveryMode?: DeliveryMode;
  /**
   * What the turn this message starts does with the steers its thread's stored
   * record kept (23a § Sessions). `'apply'` (default) puts them back in the
   * queue. `'drop'` removes them from the record in the turn's own fenced write
   * and emits `steer_dropped` with `reason: 'kept_steers'` for each: the host's
   * steers belonged to a connection that is gone.
   */
  keptSteers?: 'apply' | 'drop';
}

interface StoredThread {
  readonly threadId: string;
  /** The record holds history from a finished turn or `seedSessionHistory`. */
  readonly hasHistory: boolean;
  /** The turn in flight, cut off or parked, as `turnOptions` sees it. */
  readonly turn?: StoredTurn;
  /** The paths of the turn's open graphs (`03-control-flow` § Open Graphs), when it has any. */
  readonly paths?: ReadonlyArray<ParallelPath>;
  /** How each message the record knows stands, once per message (spec 23a § Sessions). Not for a client as it is. */
  readonly messages?: ReadonlyArray<StoredMessage>;
}

type StoredMessage =
  | { readonly id: string; readonly status: 'waiting' | 'dropped' | 'retry' }
  | { readonly id: string; readonly status: 'answered'; readonly text: string };

interface StoredTurn {
  readonly threadId: string;
  readonly executionId: string;
  /** The ids of the messages the turn delivers, in order. */
  readonly messageIds: ReadonlyArray<string>;
  /** The message that started it. A message kept from before goes ahead of it in `messageIds`. */
  readonly startedBy: string;
  /** Whom the turn runs for, when it has a `resourceId`. */
  readonly resourceId?: string;
  readonly version?: string;
  /** Set while the turn is parked (`23-durable-execution` § Parked turns). */
  readonly parked?: { readonly until?: number };
  /**
   * A decision about the turn is on record that no run has acted on yet. `wake()` has the turn act
   * on it, also when the host that took the decision is gone. Never set while the turn is stuck:
   * an answer to one of its calls counts once the host has settled it.
   */
  readonly decided?: true;
  /**
   * The turn failed, or was aborted and stays on record until its message is sent again or
   * another turn replaces it.
   */
  readonly stopped?: true;
  /** Set when the turn was cut off. */
  readonly cut?: { readonly reason: string; readonly count: number; readonly at: number };
}

interface SessionScope {
  threadId?: string;
}

type HarnessStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'generating'; readonly startedAt: number; readonly turnId: string }
  | { readonly kind: 'draining'; readonly turnId: string; readonly deadline: number }
  | { readonly kind: 'aborting'; readonly turnId: string };

interface ExecutionScope {
  executionId: string;   // a root context's id
}

type ExecutionStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'generating'; readonly startedAt: number }
  | { readonly kind: 'draining'; readonly deadline: number }
  | { readonly kind: 'aborting' };

interface CancelOptions {
  readonly reason?: string;
  /** Drain for up to this many ms before cancelling (see Graceful Stop). */
  readonly drainMs?: number;
}

interface DrainCall {
  readonly kind: 'model_round' | 'decide';
  readonly model: string;
  readonly executionId: string;
  readonly round?: number;
  readonly dispatchId?: string;
  readonly generationId?: string;
  readonly cost?: number;       // finished calls with a bill, as charged
  readonly usage?: RoundUsage;  // set exactly when `cost` is
}

interface DrainReport {
  readonly executionId: string;
  readonly reason: 'settled' | 'deadline' | 'stopped';
  readonly durationMs: number;
  readonly finished: ReadonlyArray<DrainCall>;
  readonly cutOff: ReadonlyArray<DrainCall>;
}

type DeliveryMode = 'next-turn' | 'between-rounds' | 'next-item' | 'interrupt';
```

---

## Key Design Points

- **`send`/`recv`/`tryRecv` on the agent harness** means the agent harness controls channel storage. `AgentHarness` keeps channel state in an in-process store keyed by channel name. The `Context` methods are thin wrappers: `ctx.send(ch, v)` calls `harness.send(ch, v, ctx)`. `ctx.tryRecv(ch)` calls `harness.tryRecv(ch, ctx)`.
- **`getChannelHandle`** returns a `ChannelHandle<T>` for external code to write into a running execution. The handle is typed, lifecycle-aware, and scoped to the root execution. External handles route to the correct execution via `executionId`. `AgentHarness` issues in-process handles.
- **`getChannelStream`** is the read-side counterpart: an `AsyncIterable<T>` over values the agent sends on an external channel. Delivery is channel-scoped; `executionId` bounds only the subscription's lifetime (it ends when that root execution completes, and a never-run id yields a harness-lifetime stream). Per-mode delivery and lifecycle semantics are specified in `06-channels` (External Subscriptions).
- **Context layer methods** manage the full lifecycle defined in `11-context-layer-system`. `initLayers` runs `init()` sequentially. `recallLayers` runs `recall()` in slot order and returns `Item[]`. `storeLayers` runs `store()` concurrently via `Promise.allSettled` and receives `LLMResponse` (with items + usage). `disposeLayers` runs `dispose()` in reverse order. Error handling follows the per-hook policy.
- **`getCurrentContext()`** returns the most recent observed context window for the thread, including a partial window while context is being built. Pass `true` to render a fresh preview from the active turn's layer state or the available stored thread state. A preview uses read-only adapters and scratch state. It leaves the stream, recall cache, and durable state untouched. The preview resolves the available layers and history without running a workflow step to resolve its next query or instructions.
- **`previewRequestItems(scope?)`** returns the projected items from that same preview.
- **`getContextStream(scope?)`** yields the latest window on subscribe, then layer recall, re-render, freshness, and request events for the thread. Each event carries a full snapshot with a sequence number and an assembly ID. A slow reader can receive a snapshot marked `gap` if its queue overflows. The stream is in memory and closes on thread removal or harness shutdown. The harness keeps a bounded set of recent windows for standalone threads with no readers. Layer snapshots show recalled contributions. Native request events show the prepared context handed to the provider client, with the surviving layer contributions indexed into that input. ACP request events show the prompt blocks handed to the ACP session.
- **`beforeToolCall(layers, toolName, toolArgs, ctx)`** runs each layer's `beforeToolCall` hook sequentially in slot order before a tool is executed. Returns a `SteeringDecision` — `Allow` proceeds normally, `Deny` short-circuits and blocks the tool call, `Guide` returns guidance text to the model. Short-circuits on the first `Deny`. When multiple layers return `Guide`, their guidance is concatenated.
- **`afterModelCall(layers, response, ctx)`** runs each layer's `afterModelCall` hook sequentially in slot order immediately after the LLM responds. Returns a `SteeringDecision` — `Allow` proceeds normally, `Deny` throws `steering_denied`, `Guide` injects guidance as a developer message and retries the model call (up to 3 times). Short-circuits on the first `Deny`.
- **`fs`** exposes the `FsAdapter` that the harness was constructed with via `environment.fs` (or the default in-memory adapter). All filesystem operations — CLI tools (read, write, edit, ls, grep, find), skill discovery, and context layers — use `ctx.harness.fs` rather than importing `fs/promises` directly. This enables sandboxed or virtualized filesystems (e.g., in-memory FS for testing, remote FS for cloud execution). `Context` exposes a `readonly fs: FsAdapter` getter that delegates to the harness. `ToolExecutionContext` and memory `ExecutionContext` also expose `readonly fs: FsAdapter`. When the environment names several filesystems, `fs` is the default one, and all four expose every adapter by name as `adapters` (§ Named Adapters).
- **`config`** exposes the `AgentConfig<TParams>` that the harness was constructed with. Steps and tools access harness params via `ctx.harness.config.params`.
- **`contextLayers` on `AgentHarnessOpts`** are default context layers applied to every context created via `createContext()`. When `createContext` is called with its own `contextLayers` option, the per-call layers take precedence (full override, not merge). When neither is specified, the context has no default layers. This provides a convenient way to set up context for the entire agent without passing layers to every call.
- **`detachedSpawn`** launches a child step concurrently without blocking the caller. Creates a child `Context` with `parent: parentCtx`, starts execution, and returns a `DetachedHandle` immediately. The handle tracks status (`running` / `completed` / `failed`), exposes the result, and supports `await(timeout?)` for blocking on completion. Pairs with the loop inbox channel (see `05-loop-and-until`) for async sub-agent notification patterns. Optional `overrides.threadId` / `overrides.resourceId` decouple the child's session-scoped item log from the parent's — useful for background sub-agents whose accumulated items should NOT replay in the parent's next turn.
- **`checkpoint`/`restore`** are the first-class durable-execution surface. `AgentHarness` implements them against an injected `CheckpointStore` (which wraps the harness's `StorageAdapter`). When no store is configured both calls are no-ops, preserving zero-config ergonomics. A distributed backend plugs in by implementing `CheckpointStore`, not by subclassing the harness. The full lifecycle (snapshot boundaries, schema versioning, idempotency expectations, restart flow) is specified in `23-durable-execution`.
- **`cancel`** with propagation. The agent harness knows the execution tree (via parent/child context references) and walks it to cancel children. Cancelled executions still run `onComplete` and `dispose` on their context layers.
- **`createSpan`** lets the agent harness control the tracing backend.

### Shared cwd

`AgentHarness` holds a long-lived `rootCwdState: CwdState`. Every root context (those created without a `parent`) shares the same `CwdState` reference, so successive `run()` calls observe each other's `cd`s. `spawn` and `inParallel` children get a snapshot (POSIX-fork semantics) — child mutations do not leak to the parent. Worktree-isolated children are seeded via `createContext({ cwdInit: worktreePath })` or `detachedSpawn(..., { cwdInit })`.

The TUI calls `setRootCwd(nextCwd)` when the user issues a `!cd`, so the next agent turn's tools see the new cwd. The agent's Bash tool intercepts plain `cd` and mutates `cwdState` directly via `setToolCwd` — for the root context, this is the same object as `rootCwdState`, so `cd` round-trips into the TUI's prompt display on the next turn settle.

`AgentHarnessOpts` accepts an optional `initialCwd?: string`; when omitted, `rootCwdState` is seeded with `process.cwd()`.

### Harness-wide tools

`AgentHarnessOpts.tools?: Tool[]` seeds a tool pool that is merged with tools collected from `agentGraph` to form every context's `ctx.unifiedTools`. This is the supported way to supply tools when the workflow graph is fully static — i.e. when `callModel.tools` is a `(ctx) => ctx.unifiedTools.filter(...)` getter rather than an eager array. Function-form `step.tools` are invisible to `collectAllTools`, so anything needed at the harness level must come in through `tools`.

Dedupe is **name-based, first-wins**. The merge order is `[...stepCollectedTools, ...harnessTools]`, so when a tool name appears in both sets, the step-collected instance wins and the harness-level instance is dropped. This matches the precedence a user would expect when a specific step hard-codes a tool while the harness supplies a default pool.

Ordering at resolve time: an eager `step.tools` array still wins for its own call (used as the per-call allowed set); `unifiedTools` (populated from the merge above) is the superset sent to every LLM call.

### Tool approval

`AgentHarnessOpts.approveToolCall?: ToolApprover` is the harness approver for tools that declare `needsApproval`; the harness stores it as `config.approveToolCall`. Both tool-executing paths — the model-driven tool loop and `invokeTool` — ask it after the `beforeToolCall` layers allow a call and before `execute` runs. `allow` runs the call; any other action refuses it, and an approver that throws refuses it too. It may also answer `hold`. Without an approver, such calls are held (§ Held tool calls). The contract, gate order, and refusal shapes are specified in `02-step-variants` ("Approval").

```typescript
const harness = new AgentHarness({
  name: 'ops',
  params: {},
  approveToolCall: async ({ toolName, toolArgs, ctx }) => {
    await ctx.harness.send(approvalRequests, { toolName, toolArgs }, ctx);
    const approved = await ctx.harness.recv(approvalAnswers, ctx);
    return approved ? { action: 'allow' } : { action: 'deny', guidance: 'refused by operator' };
  },
});
```

### Flow versions and the trail

`AgentHarnessOpts.version` names the flow the harness runs. `harness.listStuckRuns()` lists the turns that stopped with `turn_stuck` rather than redo a recorded effect under another version, a decision item (`continue`, `restart` or `abandon`) passed to `execute()` settles one, and `harness.getAuditTrail(scope)` reads what a thread or an execution did, step by step. A harness whose `agentGraph` is a JSON workflow stores the workflow with each turn, and a turn resumed under another version finishes on the workflow it began under; when that workflow cannot be rebuilt the turn moves forward and `StuckTurn.rebuild` says why. The rules are in `23-durable-execution` § Versions, § Stored flows and § The trail.

### Held tool calls

A tool call can be left open for a person. Nothing is written to the conversation for it; the turn goes no further than its round until it is answered.

**What holds a call.**

- The approver answers `{ action: 'hold' }`. It has usually sent the request somewhere first: where it goes is business logic, and core has no opinion. `dueAt` (epoch ms) ends the hold, and `onDue` says how: `deny` (the default) or `keep`.
- A call needs approval and the harness has no approver. This is the one rule for `needsApproval` tools and for a model's call to a connection operation that needs approval (`35-connections` § Gates).
- A tool returns `hold({ request?, dueAt?, onDue? })` in place of a result. The tool has done its part; the answer becomes its result.
- A `durable: true` tool was running when the host died (`23a-step-level-resume` § Tool calls in a round). Its reason is `outcome`: nobody knows whether its effect landed.
- Something asks a person a question: a long task's `input_required` (`35-connections`), or a coding agent's `elicitation/create` (`27-acp-agent-steps` § Questions the agent asks). Its reason is `question`, and the call carries `question: { message, schema?, url? }` — `schema` a JSON Schema object the answer must match, `url` a page the person is sent to.
- A path of an `inParallel` with `onFailure: 'hold'` failed (`03-control-flow` § Open Graphs). Its reason is `path`, its `name` is the path's id, its `args` are `null`, and it carries `path: ParallelPath`.

`hold` is the approver's answer only. From a `beforeToolCall` layer it is a denial.

**The record.** A held call is one record under `execution:<root id>:held:<callId>`: the tool name, the validated arguments, a hash of both, why it is held (`approval`, `result` or `outcome`), the deadline, and once it has one, its answer. The harness always has storage, so this is the same in memory and on disk. A path of an open graph has its record from the moment its graph starts, under `execution:<root id>:path:<callId>`. A graph that takes additions has its own under `execution:<root id>:graph:<its place>`, with a small one per addition (`…:addition:`) and per dropped path (`…:gone:`, and `…:dropped:` for hosts on a release that knows no other).

**In the round.** The round's other calls run and record as usual (`23a-step-level-resume` § Tool calls in a round). The held call gets no output item. The harness emits `{name}:tool_call_held` with the fields `pending()` returns, then waits. When something changes it walks the held calls again: an answered one is settled, and the round goes back to the model once none is held.

**Answering.**

```typescript
harness.pending(scope?): Promise<HeldCall[]>;

// a person's answer is an item passed to execute() on the call's thread
type DecisionItem =
  | { type: 'noetic:decision'; callId: string; questionId?: string; argsHash?: string; executionId?: string;
      action: 'allow' | 'deny' | 'guide'; guidance?: string }      // for an approval
  | { type: 'noetic:decision'; callId: string; questionId?: string; argsHash?: string; executionId?: string;
      output: unknown }                                           // for a held result
  | { type: 'noetic:decision';
      action: 'continue' | 'restart' | 'abandon' };               // for a stuck turn

harness.execute(decision, { threadId });
```

There is no separate method to answer with: `execute()` is the one way in. It acts on the decisions in its input first and delivers what is left as a message; input that is only decisions starts no turn. A decision is never written to the conversation. A held call's result is given with the decision's `output` form and no other: a `function_call_output` item that names a held call is refused with `hold_refused`, since it would join the conversation and leave the call waiting. So is one that names a call the model was told did not run (§ Valid history). The `options` passed with a decision reach the turn it resumes, until that turn next comes to rest (`23-durable-execution` § Which options a turn runs with).

A call is looked for in the turn of the thread `execute()` was called on. A decision that names the thread's turn by `executionId` is one about that turn, with or without the `threadId`: it brings the turn back, with the options passed. A run the host started itself, outside a thread (`parseAndRunWorkflow`, or a step run on a context the host built), has no thread: the decision names it with `executionId`, as `pending({ executionId })` does. That run is waiting in the host's process and goes on when told; resuming it after a restart is the host's to do.

The decisions in one list are all read before any is acted on, so a list with a malformed decision changes nothing. They are then taken in order. One the thread's state refuses throws: those before it stay taken, those after it are not acted on, and a message in the same input is not sent. `pending()` then lists what is still to be answered.

`execute()` also takes a `PathsItem`, which adds paths to an open graph of the thread's turn, closes it, drops paths, or compacts history (`03-control-flow` § Adding Paths). It is read and acted on in the same way, counts as a decision about the turn for its options and for a message sent with it, is never written to the conversation, and starts no turn. Passed on its own to an `AgentHarness`, it is answered with a `PathsReceipt` once the change is stored; every other input resolves to nothing.

- `allow` runs the tool. `deny` and `guide` give the refusal an approver's would. An `output` becomes the call's result; the tool body does not run again.
- A `question` takes an `output` — the person's answer — or `deny`, which declines it. An `output` that does not match the question's `schema` is refused (`hold_refused`), and the question stays held. `allow` and `guide` are the wrong kind. Settled any other way (a deadline, a skip, a cancelled turn), it was not answered.
- A call held as `outcome` takes either kind: an `output` says it landed, `allow` runs it again with the same idempotency key, and `deny` or `guide` refuses it.
- A path held as `path` takes an `output`, which completes it, `allow`, which runs it again, or `deny`, which leaves it failed. `guide` is the wrong kind. A path of an open graph also takes decisions while it is not held (`03-control-flow` § Open Graphs).
- The first answer wins, by `swap` where storage has it. The same answer again is a no-op; a different one is refused.
- `questionId` names the question. A `callId` can be asked about more than once: a step is tried again after its tool failed, a body asks twice, a model reuses an id, a turn starts over. Each question has a `questionId` of its own, which `pending()`, `tool_call_held`, `onHeld` and the approver show, and a decision that names one answers no other (`hold_refused`). So a host may deliver a decision any number of times. The answer that `onHeld` returns names its question by itself.
- A decision without a `questionId` cannot be told from a copy of one made before. It is refused (`hold_refused`, with a reason that asks for the `questionId`) when an earlier question under its `callId` was given the same answer, unless it carries the `argsHash` of a call with other arguments than that one. The harness keeps what was answered under each id, up to 32 different answers, until the turn ends and its records go. An id with that many takes only decisions that name their question. A later turn knows nothing of it. An `invokeTool` step has the same `callId` in every turn, so there only a `questionId` keeps a late copy from answering the new question, or an `argsHash` when the arguments differ. The first question under an id takes a decision with no `questionId`.
- `argsHash` is the hash the call was shown with. An answer for other arguments is refused, so an approval never applies to an action other than the one a person saw. A record whose arguments no longer match its call is void, and the call is asked about again.
- Each refusal of an answer is `NoeticError` `hold_refused` with `callId` and `reason`: the turn was aborted, the call is not held, only the call's own id was given where others can have it (`23a-step-level-resume` § What a held call is named by), the arguments differ, the answer is for another question under this id or may be a copy of the answer to one, the answer is the wrong kind for the hold, it was already answered differently, its deadline passed unanswered, or its `output` is not a JSON value (`undefined`, a function, a cycle), which no record could hold.
- A decision that does not fit at all is `decision_refused` with `threadId`, `action` and `reason`: a stuck-turn action given a `callId`, a held-call action or an `output` given none, an `action` and an `output` together, or a stuck-turn decision on a thread with no stuck turn, unless it is the one that settled it, sent again (`23-durable-execution` § Versions). A `callId` that is present but `undefined` counts as absent.
- A deadline that passes with `onDue: 'deny'` settles the call as a denial that says so. The run that finds it passed puts that on the call's record before it acts on it, by the same `swap` as an answer. So an answer that lands first settles the call, however late it was sent, and one that comes after is refused (`hold_refused`): it is never accepted and then not acted on.

**Where the turn is.** A turn running in this process is told, and goes on at once. On storage with parking on (`23-durable-execution` § Parked turns), a turn whose every step in flight is a held call or a resumable wait parks; the decision then wakes it. A parked turn waiting only on a held call has no time to wake at, so `parked.wakeAt` is absent and a routine `wake()` leaves it alone. Any harness over the same storage can list, answer and finish it.

**One question at a time.** A call is held for one thing at a time. A tool that needs approval and then returns `hold()` is held for approval, runs once, and is then held for its result: the second hold replaces the first, and the approval's answer never passes for the result's. A `durable: true` tool that was approved and then cut off is held as `outcome`; it is not asked for approval again.

**The answer stands.** A call held for approval waits for its answer and applies it, even if what asked for one stopped asking while it was held: a tool redeployed without `needsApproval`, or a connection `policy` that now allows the operation. A call a person denied never runs: the denial is kept until the execution's records are cleared, so a run that comes back after the rule was relaxed still refuses it. While the rule still asks, making the call again asks a person again. A call whose arguments read differently when it comes back (its tool's schema changed) is asked about again, whether or not anything asks for approval now. A model's call is recognised by its id and arguments together, as the model sent them, never by its id alone. Two calls that one `runCode` body makes of one step share an id, so a run gives a kept denial to the first of them it makes; the next is a call of its own. A step that is equal to one that was refused or failed before it counts as its retry, and is given the no that was kept.

**An answer is used once, and stays until what it led to is on record.** A call that a person approved is not asked about again because its turn was cut off or parked: a run that comes back finds the answer and goes on with it. That holds for whatever asks: a model's call, an `invokeTool` step, `step.call`, `harness.approve()` in the body of a tool or of a `runCode` step, an ACP agent's permission request, and a question that an agent or a long operation of a connection asks. An `invokeTool` step or a `step.call` that makes the same call finds the answer too when it, or a step above it, came back with other input. The answer is dropped once the call's result, or the step's, is on record; from then on that is what replays. So a tool whose result is on record does not run again, and one that may have started runs again with the same idempotency key (`23a-step-level-resume`), unless it is `durable: true`. The same holds for the value a person gives for a result that a tool left open and for an unknown outcome. `needsApproval` allows one run of the tool: a run that failed used it up, so a retry asks again. A no (`deny` or `guide`) stands until the failure of its step is on record: a run that comes back before that refuses the call with it again and asks nobody. Once the turn failed and its message is sent again, that no is over for a call that needs approval, whichever host goes on, and it still refuses one that needs none by then. The no to the new question stands as the first one did. `harness.approve()` is a question that the step's own code asks: the answer holds for that question until the step is over, a retry included, as long as the call id and the arguments are the same, and other arguments ask again. Like a retry, another call in the same `runCode` body, a path that a person lets run again, and a message sent again ask a person again about a tool with `needsApproval`. One answer approves one call. A second question under the same id, in the same run or at another place in the execution, needs its own, also when both ask at once: while one call asks under an id, another is held under that id and a hash, so `pending()` shows both, each with its own `questionId`. An approver may pass a question on by calling `harness.approve()` itself with the `ctx` it is given, under any id. That is a question of its own, on record beneath the call it is asked about, as one that a step's code asks is: an answer to it does not stand for the call, which the approver decides on each time it is asked. Asked for twice in one run of the approver, it is two questions, so two people can have to agree. When the approver is asked again because the turn parked or its host died, it is given each decision that was made, a denial and a deadline that passed too. Once the approver is done, every question of its own that has no answer is withdrawn, one that only an earlier run asked too, and it can ask no more. What was answered goes with the approval of the call. The same holds for a layer's `beforeToolCall` hook and a step's `onPermissionRequest` handler that ask a person, through the `ctx` they are given, and for each call that is decided on: each round of a model, and each permission request of an ACP agent, also those that are open at once and those that are alike or have one id. So an approver that is done withdraws nothing that the one beside it asked, and what a person said about one call is not taken for the next. When an agent that outlived its host asks again in the same session under a `toolCallId` with the same arguments, that is the call it asked about before, since the protocol gives each tool call of a session an id of its own: the answer to it still counts. Two sessions, such as those of two subagents, can give calls one id. A yes to one of them is none to the other, whatever order they ask in on the next host. An approver that is cut off, because the turn parks or its host closes, has decided nothing and is asked again. One that an `interrupt` or `abort()` stops is not: its call is refused, whatever it says after that, and the round keeps what the other calls gave. Nor is a yes that a layer gives after that, in whatever way it asked for it. A tool that was approved and had not started when its turn was aborted does not start; one that was approved before an `interrupt` does (`23a-step-level-resume`). An answer that comes a second time is a no-op while its question is the one on record and refused after that (`hold_refused`). It starts nothing, and it never answers a later question under the same id (see `questionId` above). An approval that the code of a tool or a `runCode` step asks for itself is on record beneath that code until it is done (`23a-step-level-resume` § Steps that a tool runs): when the code runs again from its start, it is given the decision that was made. Asked for twice in one run of the code, it is two questions.

**Ids.** A model's call is held under its call id. One made where work can run side by side (in a parallel path, or in a step or model call that the code of a tool or a `runCode` step starts) is held under its call id and a hash of its step's path (`23a-step-level-resume` § Steps that a tool runs). So is an ACP agent's permission request. One from another session than the step's own, a subagent's, is held under its `toolCallId` and a hash of its session's id as well. `pending()`, `onHeld` and `readHeldCallEvent()` give that id. An `invokeTool` step's call is held under its dispatch path, or, on a run with no ledger, an id made from the step and the call's order in the run, so two calls of one step are two questions. The approver is still shown the step's id as `callId`. Every hold is announced with `{name}:tool_call_held`, whichever path made it.

A harness with no approver warns once per tool when it first holds a call, saying where held calls are listed and how they are answered: nothing else would tell a host that expected a prompt why the call never finishes.

**A step's own tool.** An `invokeTool` step whose tool left its result open (`hold()`) and whose turn then parked, or was cut off, does not run the tool's body again when it comes back: it finds the hold and waits on it, so the question is asked once. A `durable: true` tool run by a step keeps its intent after it returns, until the run's records are cleared, because its result is on record only when the step's own ledger entry is written; a host that dies in between resumes to a call held as `outcome`.

**No approver and nowhere to hold.** A call that needs approval, with no approver and no id to hold it under, is refused. It is never run with a warning.

**A cancelled turn leaves no question behind.** When the host aborts or interrupts a turn, its held calls are settled `by: 'cancelled'` at once in the process that ran it, and cleared when the turn leaves the record. Until then nobody is offered them: `pending()` and `getStoredThread()` do not list what a turn asked that an `abort()` gave up, and an answer is refused (`hold_refused`), whether it comes from `execute()`, from an `onHeld` handler or through another host, and whether it names the thread or the turn's `executionId`. A question that an earlier release put does not say whose it is: a host that is not running the turn then looks for the abort on the thread the decision is sent to, so name that thread as well as the `executionId`. A turn that failed, and was not aborted, still takes answers. Where an aborted turn goes on with its message sent again (`23a-step-level-resume` § After a turn has ended), it goes on with what it had asked and been told, and a `durable: true` tool that had begun is held as `outcome`, as after a crash. An interrupted turn restarts as a new execution, so no answer could reach them; a model's held call is answered in the history it restarts from, by whether its tool had begun (§ Delivery Modes).

An `invokeTool` step whose call is held waits the same way. Its approval, a held result (`hold()`) and an unknown outcome (`durable: true`) are kept under its dispatch path, which does not repeat across loop iterations. So is the approval of a `step.call`. A run that comes back finds each question by the call it is about, also when its code starts equal steps in another order.

A parked response lists the calls its turn holds as `held`, the same list `pending()` gives.

**One seam.** Everything that needs a person's go-ahead asks the same place, `harness.approve({ toolName, toolArgs, callId, ctx, park? })`: the approver decides, and with none, or when it answers `hold`, the action is held and `approve` resolves once it is answered. It is on `ContextHarness`, and on a layer's `ExecutionContext` as `approve`, so packages that do not import core reach it. What asks it:

| Asker | When |
|---|---|
| A `needsApproval` tool; a model's or a step's call to a connection operation that needs approval | Always |
| A long task's question (MCP Tasks `input_required`) | Always; held as `question`, and the answer goes back to the task |
| A coding agent's question (`elicitation/create`, `27-acp-agent-steps`) | Unless the step withdrew `clientCapabilities.elicitation`; held as `question`, live (`park: false`) |
| A coding agent's permission request (`27-acp-agent-steps`) | When no policy rule, steering decision or handler settled it and the policy names no `default` |
| The served-agent gate (`31-acp-server`) | When `askTimeoutMs` is set and the editor did not answer within it |
| Chat tools that need approval (`29-chat-platform-integration`) | Always, unless built with `approval: 'channel'`. `chatApprover()` is the approver that asks in chat |
| The plan layer (`12-builtin-context-layers`) | With `requireApproval` and no `onExit` |

`park: false` keeps the turn live while the action is held. The two agent paths pass it, and keep the turn live too while an approver, a layer or the step's `onPermissionRequest` decides about the agent's request, whoever that asks: something outside the run is waiting on the answer and would not survive the turn stopping.

**A message while calls are held.** It is a steer like any other, and the context layers decide. A round stuck on held calls has no boundary to reach, so the round offers queued steers at the `held` steer point, with the held calls that nobody has decided as `pendingCalls`. With every call decided there is nothing to skip: the calls are settled first, and the steer is offered at the next round boundary. The default there is `AgentHarnessOpts.steerWhileHeld`: `apply` (the default) or `defer`. Applied, those calls get the output a skipped call gets, they are held no more (settled `by: 'skipped'`), and the next round sees the message. A call that was decided is settled as it was decided, also when the answer lands just as the steer is applied: the record says which came first. If such a call is held again, for its result after its approval, that new question is skipped. Deferred, the steer waits behind the calls and is applied at the next round boundary, once they are answered: the host that shows a person a question keeps it open. A layer's `onSteer` still has the last word at the point, either way. A `next-turn` message is not a steer: it waits for the turn to end (`23-durable-execution` § A message for a parked thread).

**Another process.** On storage with `swap`, any harness can answer a call. A turn waiting in a different process re-reads its held calls every two seconds, since an answer written elsewhere cannot signal it.

**Showing a person.** `AgentHarnessOpts.onHeld` is where a host puts a held call in front of a person. The approver stays the one place that decides; `onHeld` is what a host does with the calls the approver (or the absence of one, or a tool's `hold()`, or an unknown outcome) left to a person.

```typescript
type HeldCallHandler = (
  call: HeldCall,
  held: HeldCallContext,
) => HeldResolution | undefined | Promise<HeldResolution | undefined>;

interface HeldCallContext {
  /** Aborts once the call is settled any other way. `signal.reason` is the `HeldCallSettled`. */
  readonly signal: AbortSignal;
  /** The execution the call is held under, and the thread, when it is a thread's turn. */
  readonly executionId: string;
  readonly threadId?: string;
}

interface HeldCallSettled {
  readonly callId: string;
  readonly name: string;
  readonly argsHash: string;
  readonly reason: 'approval' | 'result' | 'outcome' | 'question' | 'path';
  /**
   * `answer`: a decision settled it. `due`: its deadline passed with `onDue: 'deny'`.
   * `skipped`: a steer was applied before anyone answered, and skipped it. `cancelled`: its turn was
   * aborted, interrupted or abandoned, the agent that asked gave up, or the harness closed.
   */
  readonly by: 'answer' | 'due' | 'skipped' | 'cancelled';
}

const harness = new AgentHarness({
  name: 'ops',
  params: {},
  approveToolCall: ({ toolName }) => (safe(toolName) ? { action: 'allow' } : { action: 'hold' }),
  onHeld: async (call, { signal }) => {
    const answer = await showCard(call, signal); // closes the card when `signal` aborts
    return answer === 'yes' ? { action: 'allow' } : { action: 'deny', guidance: 'The user said no.' };
  },
});
```

- **When it is called.** Once per question per process: when a call is first announced held here (`tool_call_held`), whichever path held it — a model's round, an `invokeTool` step, `harness.approve()`, or a coding agent's tool. A call announced again (a turn that parked and woke in this process, a round that walks its calls again) is not asked again while its first handler is still waiting. A call held for a new question (approved, then left its result open with `hold()`) is a new question.
- **Answering.** Return a `HeldResolution`. It is taken exactly as a `DecisionItem` passed to `execute()` is: by the record, under the `questionId` and `argsHash` the call was shown with, and the turn goes on, woken when it parked. It goes to the execution that held the call, never to a later turn on the same thread. Return `undefined` to leave the call held for an answer that comes another way. A resolution returned after `signal` aborted is dropped: the call was settled first, and nothing is refused or thrown. A resolution that fails to record is tried twice more, after 250 ms and 1 s; one still not recorded (storage down, or `hold_refused`, say, an `output` for an approval) leaves the call held and goes to `onHeldFailed`.
- **The reason sets the question.** `call.reason` is `approval` for a call that has not run, `result` for a tool that left its result open (answer with `{ output }`), `outcome` for a `durable` tool cut off with its effect unknown (`{ output }` says it landed, `allow` runs it again, `deny` refuses it), and `question` for a question put to a person (`{ output }` matching `call.question.schema` answers it, `deny` declines it; a field's listed choices are suggestions, so an answer the person typed themselves matches too), and `path` for a path of an open graph that failed, with the error in `call.path` (`{ output }` completes it, `allow` runs it again, `deny` leaves it failed). One handler covers all five.
- **It never blocks the turn.** The harness does not wait on the handler: the call waits on its record, as it would for any answer, and a turn may park meanwhile. A handler that throws is not asked again by itself: the call stays held, and the failure goes to `onHeldFailed`.
- **When it fails.** `AgentHarnessOpts.onHeldFailed(call, failure, held)` is told when a held call could not be answered: `failure.stage` is `handler` (the handler threw) or `answer` (its answer was still not recorded after the tries above), with the `error`. The call stays held with no deadline of its own, so a host can say so to the person and offer to try again: `failure.retry()` runs the failed stage again — asks the handler again, or records the same answer again. A retry that fails is reported again; one that lands settles the call as any answer does. `held` is the handler's context, its `signal` aborting once the call settles any way, and nothing is reported after it aborts. Without `onHeldFailed`, the failure is logged.
- **The signal.** It aborts when the call is settled any way: a decision passed to `execute()`, a deadline, a steer applied at the `held` point, a cancelled or interrupted turn, an agent that stopped waiting, or `harness.close()`. On storage with `swap`, another harness may settle the call and finish its turn: while any call is watched, the harness reads their records again every two seconds, and settles as `answer` each one that is gone, answered, or held now for another question: another harness settled it, and this one cannot tell how, so a turn the other harness cancelled reads as answered too. Each emits `{name}:tool_call_settled` on the stream the call was announced on, except `close()`, which only aborts. An answer the handler itself returns settles the call the same way.
- **After a restart.** A handler lives in the process that saw the call held. A turn parked on a held call in a process that died has no handler waiting on it; a host lists such calls with `pending()` on start and answers them with `execute()`.

A held call raised by a nested agent carries `scope` (`AgentScope`, § Nested agents): the run still holds it and any host answers it, and the scope says who is waiting.

`HeldCall`, `HeldCallSettled`, `HeldCallHandler`, `HeldCallContext`, `HeldCallFailure`, `HeldFailureHandler`, `HeldQuestion` and `ParallelPath` are exported from `@noetic-tools/core` and `@noetic-tools/types`. `readHeldCallEvent(event)` reads a stream event as `{ type: 'held', call: HeldCall }` or `{ type: 'settled', settled: HeldCallSettled }`, validated — every reason, a question's `question` included — and `undefined` for any other event, so a host that follows the stream rather than `onHeld` never parses the data by hand.

### Item schema registry (extension-item validation)

The harness validates items at trust boundaries (model output parsing, session restore, tool-result decoration) through an `ItemSchemaRegistry` seeded from harness-level `itemSchemas`. Harness-level schemas are global by design. Tool and context-layer extension schemas are **additive and owner-scoped**:

- **Model output parsing** uses the harness registry extended with the round's context-layer and tool schemas. Items matching a known base type always pass even when extension schemas are registered.
- **Tool result items** are validated against the harness registry extended with **only the called tool's** `itemSchemas.toolResults` — one tool's schemas never reject a sibling tool's result items, and tools without schemas fall back to the base structural parse.
- Extension schemas are **gates, not normalizers**: on match the original item is returned unchanged, including fields the schema does not declare. Zod transforms and defaults in extension schemas are unsupported.
- Validation failures raise `NoeticError` kind `item_schema_mismatch` (see `09-error-model`).

### Step hooks

`AgentConfig.hooks` (`AgentHooks`) takes two callbacks the interpreter runs around every step it executes in this process, in `execute()` — the root step and every nested one (sequence members, loop bodies, branches, fork and in-process spawn children, steps a tool or code step runs on its context). A child a subprocess adapter runs in another process executes under that process's harness and its hooks; this harness's hooks see only the parent-side dispatch.

```typescript
interface AgentHooks {
  beforeStep?: (step: Step, ctx: Context) => Promise<void>;
  afterStep?: (step: Step, result: unknown, ctx: Context) => Promise<void>;
}
```

- **`beforeStep`** runs after the depth and abort checks and after the ledger lookup, immediately before the step's own work begins (its `emitItems` start, its dispatch). `ctx` is the context the step runs on.
- **`afterStep`** runs once the step succeeded and its items were emitted, with its output, before the step is recorded in the ledger and before `step_completed`. The step completes only when `afterStep` returns.
- Hooks nest: a parent's `beforeStep` runs before its children's and its `afterStep` after theirs. A step retried by its `RetryPolicy` is one execution: each hook runs once.
- **Failure and cancellation.** `afterStep` does not run for a step that threw or was cancelled; `beforeStep` has already run for it.
- **Replay.** A step replayed from the ledger (`23a-step-level-resume`) does not execute, so neither hook runs for it; `step_replayed` marks it.
- **Errors.** A hook that throws fails the step it ran for, as an error the step threw would. A `NoeticError` or `NoeticConfigError` passes through unchanged; anything else becomes `step_failed` with the hook's error as `cause` (`09-error-model`). A throwing `beforeStep` means the step never ran; a throwing `afterStep` means the step is not recorded, so a resume runs it again. `afterStep` runs after the step's items were emitted, so a step whose `afterStep` threw has already appended and streamed its final custom items, and a resume that runs it again emits them again.

- **Refusing model calls.** `beforeStep` runs before every `callModel` and `decide` step: the root step of an `execute()` turn, a loop's decider, and the steps of each queued turn the harness starts after an abort. A `beforeStep` that throws for those two kinds fails the step with the hook's error and no request is sent. It runs once per step, not once per tool round. It does not see model calls made outside a step: an `aiCondition`, a steering rule's `llmEval`, a context layer that calls the model itself, or the model an ACP agent runs on.

The hooks are on `ctx.harness.config.hooks`, which is how the interpreter reaches them on any context of the harness.

### What's NOT on the AgentHarness

- **`assembleView`** — view assembly (the Projector) is a standalone function in `context/projector.ts`. It calls `recallLayers`, allocates token budgets, and assembles system prompt item + layer output items + conversation history items into the View as `Item[]`. This is what `executeLLM` calls internally before sending items to the model.
- **`executeFork`** — inParallel execution is handled by the core `run` switch. The `inParallel` variant calls `run` on each path internally.
- **`summarize`** — summarization is just an LLM call. The `spawn` executor calls `run(callModel({ id: 'summarize', ... }), ...)` internally.

---

## Durable Execution

The harness exposes four surfaces that together enable crash-recovery: `subprocess.listLive()` / `subprocess.reattach()` (rediscover running children), `checkpoint()` / `restore()` (save and replay parent execution state), and the `StorageAdapter` + `CheckpointStore` wiring that persists them.

### Checkpoint Lifecycle

Snapshots fire automatically at run start, after every completed step (an `inParallel` path or `spawn` child checkpoints its root), after `runAppendPipeline`, and at the end of a run that finished; captures for one execution are serialised. Any caller may also invoke `harness.checkpoint(ctx)` explicitly. Snapshots are keyed by `ctx.id` under `execution:<id>:snapshot` and overwrite one another.

Snapshot content (Zod-validated by `CheckpointSnapshotSchema`):

- `schemaVersion` — literal `3`; bumped on backward-incompatible change (v3 rejects v2 snapshots, whose item log is not a run baseline).
- `executionId`, `threadId`, `resourceId` — identity.
- `frontier` — `FrontierFrame { stepId, input, state? }` entries for the steps in flight.
- `layers` — `Record<layerId, state>` captured via `layerStateStore.get(executionId, layerId)`.
- `cwd` — `{ current, previous }`.
- `askUser` — pending ask-user requests (populated when the code-agent's `AskUserService` integrates with the store).
- `itemLog`, `occurrences` — the run baseline: the item log and dispatch counts when the run in flight began.
- `state`, `usage` — `ctx.state` (when JSON-encodable) and tokens/cost at capture.
- `channels` — stored channel state.
- `capturedAt` — ISO-8601 timestamp.

### Restore Contract

`harness.restore(executionId, opts?)` reads the snapshot and the step ledger and rebuilds a `Context` standing where the interrupted run began:

1. Replays layer state into `layerStateStore` and channel state into the channel store under the same executionId.
2. Re-parses `itemLog.items` via the harness's `ItemSchemaRegistry` (the same gate production traffic passes through).
3. Seeds a new context with the baseline item log, `threadId`, `resourceId`, `cwdInit`, `state` (unless `opts.state` is given), dispatch counts, and usage.
4. Holds the execution's pending paid calls on the context (`heldCost`) and starts reconciling them in the background (`23-durable-execution` § Paid dispatches).
5. Returns a `Context` whose `.id` is the original `executionId`, carrying the recovered step ledger. Running the same step on the same input replays every recorded step and continues live (`23a-step-level-resume`).

Returns `null` when neither a snapshot nor a ledger entry is recorded. Throws `NoeticConfigError` with `code: 'CHECKPOINT_SCHEMA_MISMATCH'` when the persisted schemaVersion is not the one the running runtime understands — callers discard via `harness.clearCheckpoint(executionId)` and restart the execution.

### Durability Guarantees

- **With a durable `StorageAdapter`** (e.g. `createFileStorage({root})`): full snapshot/restore and step-level resume across host restarts and harness instances — the checkpoint store defaults to one over the adapter. `harness.execute()` sessions keep their thread history and resume a re-delivered cut-off turn.
- **Without** (the default zero-config harness, or `durability: false`): `checkpoint()` is a no-op, `restore()` returns null, `listLive()` returns the empty set, `reattach()` returns null. All existing in-memory semantics are preserved bit-identically.
- **Schema versioning**: `CheckpointSnapshot.schemaVersion` is validated on load. Incompatible versions surface a typed error rather than a silently-corrupt restored context.
- **Checkpoint failures never abort a step.** A failing `store.save` is logged via `console.warn` and swallowed; the step's return value is unaffected.

### Limitations

- **LLM mid-stream**: a round cut off mid-stream is asked again on resume; finished rounds replay. Its bill is settled from its dispatch record, or held at its ceiling when it has no generation id.
- **Non-idempotent `runCode` bodies** may run twice if a crash lands between the body's side effect and its ledger append. Write bodies that are safe to re-execute, or gate with an external idempotency key.

See `23-durable-execution` for the full durable-execution model, including `SubprocessAdapter.reattach`/`listLive` semantics, the durable IPC outbound queue, protocol v2 frames, and the host-restart recovery flow.

## AgentHarness Backends

| Backend                    | When to Use                                                     | Durability | Channel Handles |
|----------------------------|-----------------------------------------------------------------|------------|-----------------|
| `AgentHarness<TParams>`     | Testing, simple scripts, CLI tools. Resolves the LLM provider from `callModelDefaults` (default `'noetic'`, keyed by `NOETIC_API_KEY`; `'openrouter'` reads `OPENROUTER_API_KEY`) — see `02-step-variants` § LLM Provider Configuration. | Ephemeral by default; full durable execution when constructed with a durable `StorageAdapter`. | In-process handles |

```typescript
import { AgentHarness, scratchpad } from '@noetic-tools/core';

const harness = new AgentHarness({
  name: 'my-agent',
  agentGraph: agent,
  params: { model: 'anthropic/claude-sonnet-4-20250514' },
  contextLayers: [scratchpad()],
});

await harness.execute('Summarise the open issues'); // a session turn through `agentGraph`
const report = await harness.run(reportStep, input, harness.createContext()); // one step tree
```

---

## Harness Ownership

There is no process-wide harness and no registration step. Code constructs an `AgentHarness` and calls its methods — `execute()` for session turns, `run()` for a step tree in a context it created. Everything a run depends on belongs to that instance: the provider defaults, context layers and their state, storage, the checkpoint store, adapters, and the `traceExporter` (see `10-observability`, which likewise takes its exporter per harness rather than from a global).

1. **Several harnesses per process.** Two harnesses in one process are independent: each has its own config, layer state, sessions, and trace backend. Nothing one does is visible to the other.
2. **Steps reach their harness through the context.** Every `Context` carries the harness that created it (`ctx.harness`, see `07-context-and-event-log`), and child contexts inherit it. Steps, tools, and layers never look a harness up globally, so module load order does not matter.
3. **No registration errors.** With no global to set, there is nothing to register twice and nothing to forget. A step that needs a harness and runs in a context without one — a `workflow` step outside a harness-created context — fails with `NoeticConfigError` `MISSING_HARNESS_CONTEXT` (see `02-step-variants`).

### Test Isolation

Construct a harness where the test needs it — per test, in `beforeEach`, or once per file. There is no global to reset between tests, and tests that build their own harnesses can run concurrently.

```ts
import { AgentHarness } from '@noetic-tools/core';

const makeHarness = () => new AgentHarness({ name: 'test', params: {} });

it('answers', async () => {
  const harness = makeHarness();
  const output = await harness.run(step, 'hi', harness.createContext());
  // ...
});
```

### Serverless / Stateless Environments

In serverless functions (AWS Lambda, Cloudflare Workers, etc.), construct the harness at module scope so it is built once per cold start, not once per invocation:

```ts
// Runs once per cold start
const harness = new AgentHarness({
  name: 'lambda-agent',
  params: {},
  callModelDefaults: { provider: 'openrouter' },
});

export const handler = async (event) => {
  return harness.run(agentStep, event, harness.createContext());
};
```

In-memory channel storage and a harness without a `CheckpointStore` do not persist across invocations. Construct `AgentHarness` with a durable `StorageAdapter` (`environment: { storage: { adapter } }` — the checkpoint store defaults to one over it) if cross-invocation state is required — see `23-durable-execution`.

---

## `AgentConfig`

The top-level configuration for an agent harness. `AgentConfig` is generic over `TParams`, an arbitrary key-value record that steps and tools access via `ctx.harness.config.params`. Domain-specific settings (model, instructions, tools, context layers) live in `params` rather than as top-level fields, keeping the harness config minimal and the params bag extensible without schema changes.

```typescript
interface AgentConfig<TParams extends Record<string, unknown> = Record<string, unknown>> {
  name: string;

  /** Storage backend for context persistence. See 11-context-layer-system. */
  storage?: StorageAdapter;

  /** Agent-level lifecycle hooks (separate from layer hooks). */
  hooks?: AgentHooks;

  /** Arbitrary key-value parameters accessible via ctx.harness.config.params. */
  params: TParams;

  /** Item schema extensions and validation strictness for emitted and returned items. */
  itemSchemas?: ItemSchemaConfig;

  /** Default projection policy for all LLM steps. Individual steps override via `step.projection`. */
  projection?: ProjectionPolicy;

  /** When true, every layer is recalled atomically regardless of its `recallMode`. */
  forceAtomicRecall?: boolean;

  /** Tuning for prompt-cache anchoring. */
  contextCache?: ContextCacheConfig;

  /** Default model for `callModel` steps that name none. Read as `ctx.harness.config.model`. */
  model?: string;

  /**
   * Re-emit recorded completed items as `item_appended` on replay. Default `false`.
   * Named replay repairs missing display completions even with the default.
   * See `01-step-type` § Emitting items.
   */
  emitItemsOnReplay?: boolean;

  /** Approves or refuses calls to tools that declare `needsApproval`. See "Tool approval". */
  approveToolCall?: ToolApprover;

  /** Puts a held call in front of a person and returns their answer. See "Held tool calls". */
  onHeld?: HeldCallHandler;

  /** Told when a held call could not be answered; the call stays held. See "Held tool calls". */
  onHeldFailed?: HeldFailureHandler;

  /** What a steer does at the `held` steer point before any layer has a say. Default `apply`. */
  steerWhileHeld?: 'apply' | 'defer';
}
```

The harness's own execution surfaces (filesystem, shell, subprocess, storage stores) are configured separately through `AgentHarnessOpts.environment` (`AgentEnvironmentConfig`), and default context layers through `AgentHarnessOpts.contextLayers`:

```typescript
interface AgentEnvironmentConfig {
  /** Storage configuration: adapter, durability stores, ledger retention. */
  storage?: {
    /** Key-value adapter backing context-layer persistence and the step ledger. Defaults to in-memory. */
    adapter?: StorageAdapter;
    /** Checkpoint store used by checkpoint()/restore(). Defaults to one over `adapter`. With neither, durability hooks are no-ops. */
    checkpointStore?: CheckpointStore;
    /** Layer-state store override. Defaults to an in-memory store. */
    layerStateStore?: LayerStateStore;
    /** Bounds on the step-completion ledger backing step-level resume. */
    stepLedgerRetention?: StepLedgerRetention;
  };
  /** One filesystem adapter, or several by name. Defaults to an in-memory adapter. */
  fs?: AdapterConfig<FsAdapter>;
  /** One shell adapter, or several by name. Defaults to an in-memory adapter. */
  shell?: AdapterConfig<ShellAdapter>;
  /** One subprocess adapter, or several by name. Defaults to an in-memory, same-process adapter. */
  subprocess?: AdapterConfig<SubprocessAdapter>;
}
```

A malformed `fs`, `shell` or `subprocess` fails the constructor with a `NoeticConfigError` (§ Named Adapters).

---

## Per-Task IPC for Live Chat

A runner subprocess (planner, implementer, validator) exposes its harness over a unix-domain socket so external clients — primarily the TUI — can chat with the agent live, on the same `execute()` channel the in-process chat uses.

### Socket placement

```
<projectRoot>/.noetic/tasks/<taskId>/sockets/<role>-<runnerId>.sock
```

`role` is `planner` | `implementer` | `validator`. `runnerId` distinguishes concurrent runners of the same role (the implementer is per-feature, so `runnerId` is the feature id; for singletons it's the role itself). The runner records the bound path in its sidecar JSON (`_planner.json` / `_implementer.json`) under `socketPath` so clients discover the socket without scanning.

### Wire format

Newline-delimited JSON. One frame per line. Both ends validate the frame envelope with Zod; the inner `item` / `event` payloads pass through as `unknown` because the `Item` / `StreamEvent` unions are open-ended tagged unions whose extension shapes the protocol layer doesn't own.

Client → server frames: `subscribe`, `getHistory`, `send { messageId, text }`, `getStatus`, `abort`.

Server → client frames: `hello { protocolVersion, taskId, role, runnerId, threadId }`, `history { items }`, `item { item }`, `event { event }`, `status { status }`, `ack { messageId }`, `error { error }`, `bye`.

### Bridging

On `send`, the server calls `harness.execute(text, { threadId, messageId })` — exactly the same call shape the in-process chat uses. On every `harness.getItemStream()` emission whose `isComplete` flag is `true`, the server appends the underlying `Item` (with the framework-only `isComplete` field stripped) to `<taskDir>/chat.jsonl` and fans out the streaming snapshot to subscribed clients. Streaming partials are fanned out only — they're not persisted, since `seedSessionHistory` replays final items and resuming a partial isn't meaningful. Framework events from `harness.getFullStream()` fan out to subscribed clients but are never persisted. Persistence happens before fan-out so a crash between the two doesn't lose state the client never received.

### Resume

On runner startup, the IPC server reads `<taskDir>/chat.jsonl` and calls `harness.seedSessionHistory(threadId, items)` before any `execute()` is issued. Conversations therefore survive subprocess restarts: the next runner spawn replays prior items into the fresh session and the user's chat continues from where it left off.

## Future Considerations

- **Named adapters for `callModel` steps.** A `callModel` step's tools and
  layers get the default `fs` and `shell`, and reach a named adapter only by
  asking `adapters` for it. A step-level `fs` / `shell` name, as an ACP step
  has, would move a whole model step to another filesystem or shell.
- **Workflows as agents.** A `callModel` tool that starts a workflow, or a
  sub-workflow, run as an agent would show as a nested agent with a `scope` of
  its own, reporting its tool calls, plan and settings in the same vocabulary
  (§ Tool calls, plans and agent settings). A host needs nothing new for it.
