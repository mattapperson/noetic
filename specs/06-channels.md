# Channels: Typed Data Flow

> **Depends On:** `07-context-and-event-log` (Context — for `ctx.send`/`ctx.recv`/`ctx.tryRecv`)
> **Exports:** `channel()`, `Channel<T>`, `ExternalChannel<T>`, `ChannelHandle<T>`, `tryRecv` semantics, `getChannelStream` external subscriptions

---

## The `Channel<T>` Type

Channels are typed, named conduits for data between steps. They are standalone objects that TypeScript can type-check — no string IDs connecting things.

```typescript
interface Channel<T> {
  readonly name: string;
  readonly schema: ZodType<T>;
  readonly mode: 'value' | 'queue' | 'topic';
  readonly capacity?: number;  // queue mode only, default 1000
}
```

| Mode    | Behavior                                       | Analogue                                |
|---------|-------------------------------------------------|-----------------------------------------|
| `value` | Last-write-wins                                | LangGraph `LastValue`, mutable variable |
| `queue` | FIFO buffer, readers block                     | CSP channel, Go `chan`                  |
| `topic` | Pub/sub, all current readers get every message | LangGraph `Topic`, event bus            |

## The `channel()` Factory

```typescript
function channel<T>(name: string, opts: {
  schema: ZodType<T>;
  mode: 'value' | 'queue' | 'topic';
  capacity?: number;     // queue mode only, default 1000
  external?: boolean;    // marks channel as externally writable
}): Channel<T> | ExternalChannel<T>;
```

Overloads narrow the return type: a literal `external: true` returns an `ExternalChannel<T>` (see below), an omitted or literal `false` flag returns a `Channel<T>`, and a flag only known at run time (`boolean`) returns the union.

## Usage

```typescript
// Create typed channels
const findings = channel('findings', {
  schema: z.array(z.string()),
  mode: 'topic',
});
const status = channel('status', {
  schema: z.enum(['running', 'done', 'error']),
  mode: 'value',
});

// In a step: write to a channel
runCode({
  id: 'research',
  execute: async (query, ctx) => {
    const results = await search(query);
    await ctx.send(findings, results);  // type-checked: must be string[]
    await ctx.send(status, 'done');     // type-checked: must be 'running' | 'done' | 'error'
  },
});

// In another step: read from a channel
runCode({
  id: 'synthesize',
  execute: async (_, ctx) => {
    const allFindings = await ctx.recv(findings);  // typed as string[]
    return summarize(allFindings);
  },
});
```

The channel object IS the connection. If you pass the same `Channel<string[]>` to both a writer and a reader, TypeScript guarantees type compatibility at compile time. Every `send` signature takes the value as `NoInfer<T>`, so the channel alone fixes `T`: a wider value (a plain `string` sent to a `Channel<'running' | 'done' | 'error'>`) is a compile error instead of widening `T`.

---

## `tryRecv` — Non-Blocking Read

`tryRecv` reads from a channel without blocking. It returns the value if available, or `null` if not. It never throws.

```typescript
ctx.tryRecv(channel): T | null
```

### Behavior by Mode

| Mode    | `tryRecv` behavior                                        |
|---------|-----------------------------------------------------------|
| `queue` | Dequeues head item or returns `null` if queue is empty    |
| `value` | Returns current value or `null` if never written          |
| `topic` | Returns `null` always (topic is push-based, use `recv`)   |

`tryRecv` is useful for polling patterns — checking whether new data has arrived without suspending the step. This is Go's `select/default` analogue.

```typescript
runCode({
  id: 'check-updates',
  execute: async (_, ctx) => {
    const update = ctx.tryRecv(planUpdates);
    if (update) {
      // New plan received — adjust behavior
      return applyUpdate(update);
    }
    // No update — continue with current plan
    return continueWork();
  },
});
```

---

## External Channels

External channels allow code outside the execution tree (HTTP handlers, WebSocket listeners, CLI prompts) to send data into a running execution.

### `ExternalChannel<T>`

```typescript
interface ExternalChannel<T> extends Channel<T> {
  readonly external: true;
}
```

Created via the `channel()` factory with `external: true`:

```typescript
const userMessages = channel('user-messages', {
  schema: z.string(),
  mode: 'queue',
  external: true,
});
```

### `ChannelHandle<T>`

A typed, lifecycle-aware write surface for external callers. External code uses handles instead of `ctx.send` because it doesn't hold a `Context` reference.

```typescript
interface ChannelHandle<T> {
  send(value: T): void;
  readonly closed: boolean;
  readonly channel: Channel<T>;
}
```

Obtained via the agent harness:

```typescript
const handle = harness.getChannelHandle(userMessages, executionId);
```

### Scope Rule

External channels are unaffected by `spawn` boundaries. A spawned child starts with an empty ItemLog and, when `context` is set, a replaced layer stack (see `04-spawn`) — but it shares its parent's channel store by reference, so channel state is never re-namespaced at a boundary. Handles and subscriptions are scoped to the **root execution** instead: only a root `run()` opens and closes an execution id, so a `spawn` never opens a new channel scope nor closes an existing one. This is analogous to `scope: 'resource'` context layers — they represent user-level communication, not execution-level state.

### Lifecycle

- **Open**: External channels are eagerly initialized when `run()` is called on the root step. The channel is ready to receive before any step runs.
- **Closed**: When the root execution completes (success, failure, or cancellation), all external channel handles are closed.
- **After close**: `handle.send()` throws `channel_closed` (see `09-error-model`). Callers can check `handle.closed` before sending.

### External Subscriptions (`getChannelStream`)

The read-side counterpart to `getChannelHandle`: code outside the execution tree subscribes to values the agent sends on an external channel.

```typescript
harness.getChannelStream(channel: ExternalChannel<T>, executionId: string): AsyncIterable<T>
```

**Delivery is channel-scoped, not execution-scoped.** Channel state is keyed by channel name within a harness; every subscriber to a name sees that channel's traffic regardless of which execution sent it. The `executionId` bounds only the subscription's *lifetime* — it ends when that root execution completes. The channel's *state* is not bound to it (see Channel Semantics, Lifecycle). Two consequences:

- To receive values from exactly one execution, use a channel that only that execution writes.
- An id that no execution ever runs under is never closed, so it names a **harness-lifetime scope**: subscribe with it for a stream that spans turns and end it yourself with `iterator.return()`. This is how long-lived observers (e.g. an approval-card poster) attach to a session harness, whose per-turn root ids each close at turn end.

The canonical consumer is an approval gate: a tool sends an approval request on an external channel, one integration subscriber (per harness) posts a card to a chat platform, and the button click routes back in through `handle.send()` on a reply channel.

Delivery by mode:

| Mode | External subscriber behavior |
|---|---|
| `topic` | **Non-lossy tap.** Each subscriber has a private bounded buffer (1000, oldest dropped with a `subscriber_drop` warning). Every send after subscribe is retained until consumed; no replay of pre-subscribe values. Subscribers are persistent and do not count as internal receivers. |
| `queue` | **Competing consumer.** External `next()` waits in the same FIFO as internal `recv` waiters; consuming an item frees parked internal senders exactly as `recv` does. Multiple subscribers — or a step `recv`ing the same channel — split deliveries first-waiter-wins: subscribe ONCE per harness and point subscriptions at channels only the agent writes. |
| `value` | **Current value, then updates, conflated.** The first `next()` yields the current value if one exists; a slow consumer sees only the newest update. Non-consuming. |

Lifecycle:

- The iterable ends (`done`, not an error) when the root execution identified by `executionId` completes — success, failure, or cancellation. Queue values present at close are snapshotted and drain first; after the snapshot the iterator never touches live channel state, so values sent later are never delivered to (or consumed by) a closed subscriber. External iterators carry no context, so the `cancelled` rejection rule (see `09-error-model`) does not apply to them.
- External waiters never reject with `channel_timeout`; close is their only exit.
- A root run (re)starting on an id — a sequential `run()` on the same context, or a checkpoint-restored execution — clears its previous closure: handles work again and the next completion closes again. Completion is durably recorded only for ids a handle was issued for; subscribe and take handles *before* running, since a stream-only id's completion is observable only by subscribers attached at the time.
- `iterator.return()` (a `break` from `for await`) unregisters the subscriber and drops its buffer.
- The returned iterable owns a single iterator (generator semantics): iterating it twice splits values. Subscribe again for a second consumer, subject to the queue-mode caveat above.

### External Sender Back-Pressure

External senders are NOT back-pressured. If a queue channel's buffer is full when an external sender calls `handle.send()`:
- The **oldest** item in the queue is dropped.
- A warning is emitted via the agent harness's tracing system: a `channel.warning` span event with `kind: 'overflow_drop'` (see `10-observability`, Channel Warnings).

This design prevents external callers (e.g., HTTP handlers) from blocking on a full queue, which would cause upstream timeouts. Internal senders (`ctx.send`) are still subject to normal back-pressure semantics.

### Thread Safety

Node.js is single-threaded, so `AgentHarness` handles are inherently thread-safe. Durability comes from the same `AgentHarness` constructed with a `CheckpointStore` (see `23-durable-execution`), not from a separate harness class; `handle.send()` stays an in-process call either way.

---

## Channel Semantics

### Scope

Channels are scoped to the harness, not to a boundary within it. Channel state lives in one store per `AgentHarness` and is keyed by channel **name**, so a channel a parent created is accessible to every descendant. There is no per-boundary channel namespace to opt out of or into: a `spawn` boundary (see `04-spawn`) resets the child's ItemLog, and `context` replaces its layer stack, but neither touches channels.

`inParallel` paths and `spawn` children therefore receive the parent's channel store by reference — sibling parallel paths can communicate via `send`/`recv`/`tryRecv` on the same channels, and a `spawn` child can interact with channels its parent created. Because keying is by name within the harness, two executions that use the same channel name share one channel; isolate traffic with distinct channel names rather than by relying on execution boundaries.

### Wake-only subscription

`schedule({ inbox })` (see `05-loop-and-until`) subscribes to a channel for wake notification *without* consuming any value. After a `send`, all wake subscribers fire once and are removed; queue/value-mode messages stay in their channel state for the body's next iteration to drain. This lets a body that uses `tryRecv` to drain a queue still see the wake message that woke it.

### Lifecycle

Channels are created on first reference and live for the lifetime of the harness. Completing a root execution closes its handles and subscriptions (see External Channels, Lifecycle) but never discards channel state: a value written in one `run()` — or one session turn — is still there for the next, on the same root context or another.

Channel state is part of durable execution. Each root execution that sends, receives, takes a handle on, or subscribes to a channel is recorded as a user of it (a `spawn` child or `inParallel` path counts as its root). When the harness has a `CheckpointStore` (see `23-durable-execution`), every checkpoint carries the stored state of each channel the execution used — the current value of a `value` channel and the queued items of a `queue` channel — and `restore()` refills it, so channel state survives a process restart for as long as the execution's checkpoints do. Restore only fills channels that have no live state in the harness; live state is never older than a snapshot. Parked receivers, parked senders, and subscribers are live promises and are not checkpointed; `topic` channels store nothing and are skipped. Without a `CheckpointStore`, channel state lives only in memory and ends with the harness.

A restored queue holds the items sent before the checkpoint. A step marked `durable: false` (see `23a-step-level-resume`, Identity) re-runs on resume, so a send it made before the checkpoint lands again on top of the restored queue and the item is duplicated. Durable steps replay from the ledger and do not send again. Make a non-durable step's sends idempotent for its readers (a value channel, or items a reader can recognise), or keep the send in a durable step.

Queue channels buffer indefinitely within an execution (bounded by `capacity`, default 1000 items). When the buffer is full, internal senders block (back-pressure); external senders drop oldest (see above). Topic channels are ephemeral — items are delivered to currently-waiting receivers and dropped if no one is listening.

### Default Timeout and Deadlock Prevention

All `recv` calls have a **default timeout of 30 seconds**. If no data arrives within the timeout, the agent harness throws `channel_timeout` (see `09-error-model`). Callers may override the default:

```typescript
ctx.recv(findings, { timeout: 60_000 }); // 60s
ctx.recv(status, { timeout: 0 });         // no timeout (use with caution)
```

Setting `timeout: 0` disables the timeout in every mode (`value`, `queue`, and `topic`) — this is an explicit opt-in to potential deadlock. Whenever a `recv` (or a parked `send`, see below) actually waits with `timeout: 0`, the agent harness records an `unbounded_wait` channel warning (see `10-observability`, Channel Warnings). A negative timeout is a caller bug, not a shorter wait: `recv` and `send` reject with `NoeticConfigError` code `INVALID_CHANNEL_TIMEOUT` (see `09-error-model`).

A pending `recv` never outlives its context: when the context is aborted, the blocked `recv` immediately rejects with `{ kind: 'cancelled' }` — even with `timeout: 0` (see `09-error-model`, Cancellation item 2). Abort only rejects waiters belonging to the aborted context; siblings sharing the channel store keep waiting.

### Back-Pressure (Internal Senders)

`ctx.send` returns a `Promise<void>`. For value and topic channels, and for queue channels below `capacity`, the promise resolves immediately (delivery is synchronous). When a queue channel's buffer is at `capacity`, the sender is **parked** until space frees up:

- Parked senders form a FIFO queue. When a consumer dequeues an item (`recv` or `tryRecv`), the oldest parked sender's value moves into the freed slot and that sender's promise resolves.
- Like `recv`, a parked `send` is subject to the default 30-second timeout. If the timeout fires, the promise rejects with `channel_timeout` (the value never enters the queue). This prevents silent deadlocks where a producer and consumer are both blocked. Internal callers of the channel store can pass `timeout: 0` to park with no timeout, which records an `unbounded_wait` warning.
- If the sending context is aborted while parked, the promise rejects with `{ kind: 'cancelled' }` (see `09-error-model`, Cancellation item 2).

External senders are never back-pressured — see External Sender Back-Pressure above.

### Blocking Model

`recv` returns a `Promise` that resolves when data is available. This works because `recv` is only called inside `step.execute`, which is already async. The agent harness manages a waiter queue:

```typescript
// Inside the agent harness (simplified)
const channelState = new Map<string, {
  mode: 'value' | 'queue' | 'topic';
  buffer: unknown[];
  capacity: number;
  waiters: Array<{ resolve: (value: unknown) => void }>;
  pendingSenders: Array<{ value: unknown; resolve: () => void }>;
}>();

async function send<T>(ch: Channel<T>, value: T): Promise<void> {
  const state = channelState.get(ch.name);
  if (state.mode === 'value') {
    state.buffer = [value];                       // last-write-wins
    for (const w of state.waiters.splice(0)) {
      w.resolve(value);                            // drain ALL parked waiters
    }
    return;
  }
  if (state.mode === 'queue') {
    if (state.waiters.length > 0) {
      state.waiters.shift()!.resolve(value);       // direct handoff
      return;
    }
    if (state.buffer.length < state.capacity) {
      state.buffer.push(value);
      return;
    }
    // At capacity: park until a recv frees a slot (30s default timeout ->
    // channel_timeout; context abort -> cancelled).
    return new Promise(resolve =>
      state.pendingSenders.push({ value, resolve }));
  }
  // topic: deliver to ALL current subscribers, drop if none
}

async function recv<T>(ch: Channel<T>): Promise<T> {
  const state = channelState.get(ch.name);
  if (state.buffer.length > 0) {
    const head = state.buffer.shift() as T;
    const sender = state.pendingSenders.shift();   // promote oldest parked sender
    if (sender) {
      state.buffer.push(sender.value);
      sender.resolve();
    }
    return head;
  }
  return new Promise(resolve => state.waiters.push({ resolve }));
}

function tryRecv<T>(ch: Channel<T>): T | null {
  const state = channelState.get(ch.name);
  if (state.mode === 'topic') return null;
  if (state.buffer.length > 0) {
    if (state.mode === 'value') return state.buffer[0] as T;
    const head = state.buffer.shift() as T;        // queue: also promotes
    const sender = state.pendingSenders.shift();   // a parked sender, as recv
    if (sender) {
      state.buffer.push(sender.value);
      sender.resolve();
    }
    return head;
  }
  return null;
}
```

Within a `inParallel` (see `03-control-flow`), the agent harness runs paths as concurrent promises (not sequential), so `send` in one path can wake `recv` in another.

### Topic Mode is Lossy

Items are not buffered if no receiver is waiting. This is intentional — topic channels are for real-time coordination, not reliable delivery. Use `queue` mode for reliable delivery. Lossiness applies to *internal* receivers (`recv`); external subscriptions (`getChannelStream`) buffer per subscriber.

---

## Durable queue and native requests

A host can attach a `DurableChannel` to a queue returned by `channel()`. Use a single durable owner for the caller lease, mailbox and destination intake. Compare-and-set commits each envelope, its order, admission receipt, and dispatch intent together. Pass the workflow's context to `send(entry, ctx)` so admission checks its lease and cancellation in the same write. An admitted envelope stays with the mailbox if the caller stops. Configure capacity, receipt and payload bounds, and register a persistent sweep before taking work. Full queues return a typed error. The host authenticates the sender and publication, intake, and reply grants. A route pins its compiled entry and flow revision with one identifier.

Dispatch leases the oldest pending envelope for a destination. Recipient intake takes the stable invocation ID and persists its Items before the mailbox records acceptance. A replacement claim recovers the same receipt. Uncertain intake that exhausts its retry lease blocks the destination until it has a definitive receipt or the host withdraws it. The host can revoke a route and fence outstanding intake. Durable receipt pruning advances a cutoff for the original trusted issue times. Reading a channel's state leaves dispatch to the sweep.

Native asks reserve a slot and record a deadline and caller identity. The caller installs a private held call before dispatch becomes eligible. The owner checks the wait graph on admission. Hosts use one mailbox for routes that can wait for each other and prove the recipient can run independently of the caller's held resources. The recipient execution, expiry, cancellation and handler failure compete for one terminal result. A reply arriving at the deadline loses to expiry.

The caller owner resolves the hold and makes the turn runnable, or confirms irrevocable closure. The hold keeps an acknowledgment token. Pruning waits until the caller has irreversibly closed and the recipient stop has finished. On wake the caller checks grants before reading any reply value. The caller owner needs a persistent sweep and replay repairs a missing wake write after a resolved hold. The host gates native request entries and their reply schema. One sweep settles a request that expired, failed or lost its caller, and delivers that outcome.

A caller that keeps its own call open elsewhere polls instead: a tool call served to a coding agent, whose connection waits for the answer. `ask(ctx, input, { mode: 'poll' })` admits the request the first time and then reads how it stands, `{ status: 'pending' }` until it has a terminal result. Its call identity is how the caller comes back, so no hold is installed, the recipient may see the request at once, and the turn does not park. The admission checks the caller's lease and cancellation like a held ask, and a reply's access is checked at each read. A poll at or after the deadline settles the request as `expired`. `{ mode: 'cancel' }` ends an open request and reads the outcome, which is the reply when that came first. Cancelling a request that was never admitted records it as cancelled even when the queue or the outstanding requests are at their limit, so a poll that arrives later cannot start it. The record is a receipt, so a mailbox at `maxReceipts` refuses the cancel as `full`, and only a cancel that succeeded binds. The recipient of a cancelled request is stopped by the reply sweep. A call identity either polls or holds, never both. No signal is sent to a polling caller: its outcome counts as delivered once its execution has closed.

Pruning keeps every message an execution sent with its context, requests and plain sends, until that execution has closed, because until then a replay can send it again. A message from a producer outside any execution goes at the cutoff. A plain send needs `requests.callerClosed` for this; without `requests` it goes at the cutoff too. Receipts of open executions count towards `maxReceipts`, so a host sizes it for all they can send. `hasWork()` is true while a message awaits intake or a request's outcome is undelivered (a polled one until its caller's execution has closed), so a host knows when its sweep can stop.

## Future Considerations

- **Per-run channel pruning.** Channel state lives for the harness lifetime, so a long-lived harness keeps every channel name it ever used (and, per channel, the ids of the executions that used it). A harness without a `CheckpointStore` could drop a channel's state once the last root execution using it completes and nothing is parked on it. This changes semantics — a sequential `run()` on the same root context, or the next session turn, would start with empty channels — so it would need an explicit opt-in.
