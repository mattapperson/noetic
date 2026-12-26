/**
 * Auto-wake: a live harness watching over the turns it parked
 * (spec 23 § Parked turns).
 *
 * Parking closes a turn's own listener, so without this a parked turn in a
 * long-lived process would sit until something outside called `wake()`. A
 * watcher stands in for the turn: a timer for its deadline, and a listener on
 * each event it waits for, from the cursor the wait recorded. Either one wakes
 * the turn.
 *
 * A watcher knows the event's type, not the wait's `filter`, which is code in
 * the flow. So it wakes on any event of that type, and a turn the filter turns
 * down parks again. The turn says what it heard and turned down (`newsOf`), so
 * that does not wake it again, and a burst of events wakes it once. Until the turn
 * has heard what it was woken for, it does not park: a slow connection would
 * otherwise never get to tell it.
 *
 * A wait may have no deadline, so nothing else may ever wake its turn: a stream that
 * ends, or a read that fails, is taken up again until the watcher is stopped.
 */

import type { ConnectionEventInit, EventStream, ExecuteOptions } from '@noetic-tools/types';
import type { News, ParkedNews } from '../runtime/durable/parking';
import { backoffMs } from '../util/backoff';
import { MAX_TIMER_MS } from '../util/long-timer';

//#region Types

/** An event a parked turn waits for. */
export interface ParkedWait {
  /** Tells the wait from every other of the execution. */
  readonly key: string;
  readonly connection: string;
  readonly event: string;
  readonly cursor: string | null;
}

/** A long operation a parked turn's call waits on. */
export interface ParkedTask {
  readonly connection: string;
  readonly taskId: string;
}

/** What the watchers need of their harness. */
export interface ParkWatcherHost {
  /** Listen on a harness connection. */
  listen(
    connection: string,
    request: {
      event: string;
      cursor: string | null;
      signal: AbortSignal;
    },
  ): Promise<EventStream<ConnectionEventInit>>;
  /** The events the parked execution waits for. */
  waits(executionId: string): Promise<ParkedWait[]>;
  /** The long operations the parked execution's calls wait on. */
  tasks(executionId: string): Promise<ParkedTask[]>;
  /** The state of one of them now, or undefined when it cannot be read. */
  taskState(task: ParkedTask, signal: AbortSignal): Promise<string | undefined>;
  /**
   * Resume `turn`, and no other the thread may have by then. Resolves false when it could not
   * be resumed just now. With no `options` the harness finds them (`turnOptions`).
   */
  wake(threadId: string, turn: Pick<ParkedTurn, 'executionId' | 'options'>): Promise<boolean>;
  /** The execution of the turn the thread has parked now, or undefined when it has none. */
  parked(threadId: string): Promise<string | undefined>;
  now(): number;
}

/** What is known about one parked turn. */
export interface ParkedTurn {
  readonly executionId: string;
  /** When its earliest wait runs out, or undefined when none has a deadline. */
  readonly until: number | undefined;
  /** The `execute()` options the turn ran with, to resume it with. */
  readonly options?: ExecuteOptions;
}

/** How a turn came to be watched. */
interface WatchOptions {
  /**
   * The turn has just run here and parked, so it is not woken again for what it was woken for.
   * Of any other turn nobody knows that: the wake may have failed before the turn began.
   */
  readonly hasRun?: true;
  /** How long to leave it be first. */
  readonly delayMs?: number;
}

interface Watcher {
  readonly executionId: string;
  readonly controller: AbortController;
  timer: ReturnType<typeof setTimeout> | undefined;
  debounce: ReturnType<typeof setTimeout> | undefined;
  /** What to wake the turn for, by what waits for it. */
  readonly news: Map<string, News>;
}

/** @public How long auto-wake waits after an event before waking a turn, so a burst wakes it once. */
export const DEFAULT_WAKE_DEBOUNCE_MS = 250;
/** @public How often auto-wake reads the state of a long operation a parked turn waits on. */
export const DEFAULT_TASK_POLL_MS = 5e3;
/** How many times a wake is tried while the runner is still closing the parked turn out. */
const WAKE_ATTEMPTS = 100;
const WAKE_RETRY_MS = 20;

//#endregion

//#region Helpers

/** Resolves after `ms`, or as soon as `signal` aborts. Leaves no listener behind. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, {
      once: true,
    });
  });
}

/** An attempt that lasted this long worked: the next failure is a new one. */
const STEADY_MS = 6e4;

/**
 * Runs `attempt` until it resolves `true` or `signal` aborts, further apart each time it
 * ends or fails soon after it began.
 */
async function persist(attempt: () => Promise<boolean>, signal: AbortSignal): Promise<void> {
  let failures = 0;
  while (!signal.aborted) {
    const began = Date.now();
    if (await attempt().catch(() => false)) {
      return;
    }
    if (Date.now() - began >= STEADY_MS) {
      failures = 0;
    }
    await pause(backoffMs(failures), signal);
    failures += 1;
  }
}

function newsKey(executionId: string, key: string): string {
  return `${executionId}\u0000${key}`;
}

//#endregion

//#region ParkWatchers

/** One harness's watchers, by thread. */
export class ParkWatchers {
  private readonly watchers = new Map<string, Watcher>();
  /** The last thing the turn heard of what it waits for, so it is not woken for it again. */
  private readonly heard = new Map<string, News>();
  /**
   * What a turn was woken for and has not heard yet. It may never: the step that waits for
   * it may be in a held path, which no run comes to. So it is not woken for that again, nor
   * for what came before it.
   */
  private readonly expected = new Map<string, News>();
  /** The harness closed: a wake still being tried is given up. */
  private closed = false;

  // It listens around the gates, so nothing holding `ctx.harness` may read it (spec 35 § Gates).
  readonly #host: ParkWatcherHost;
  /** Private as well: a turn's options hold its connections. */
  readonly #turns = new WeakMap<Watcher, ParkedTurn>();

  constructor(
    host: ParkWatcherHost,
    private readonly debounceMs: number,
    readonly taskPollMs: number,
  ) {
    this.#host = host;
  }

  /** True when the thread's parked turn is being watched. */
  has(threadId: string): boolean {
    return this.watchers.has(threadId);
  }

  /** Watch over a turn that just parked, or that storage says is parked. */
  watch(threadId: string, turn: ParkedTurn, { hasRun, delayMs }: WatchOptions = {}): void {
    this.closed = false;
    this.stop(threadId);
    if (!hasRun) {
      this.drop(this.expected, turn.executionId);
    }
    const watcher: Watcher = {
      executionId: turn.executionId,
      controller: new AbortController(),
      timer: undefined,
      debounce: undefined,
      news: new Map(),
    };
    this.watchers.set(threadId, watcher);
    this.#turns.set(watcher, turn);
    if (delayMs === undefined) {
      this.begin(threadId, watcher, turn);
      return;
    }
    watcher.timer = setTimeout(() => this.begin(threadId, watcher, turn), delayMs);
  }

  private begin(threadId: string, watcher: Watcher, turn: ParkedTurn): void {
    this.armDeadline(threadId, watcher, turn);
    const { signal } = watcher.controller;
    void persist(() => this.listenForWaits(threadId, watcher, turn), signal);
    void persist(() => this.pollTasks(threadId, watcher, turn), signal);
  }

  /** Stop watching a thread: its turn was woken, or is being. */
  stop(threadId: string, executionId?: string): void {
    const watcher = this.watchers.get(threadId);
    if (!watcher || (executionId !== undefined && watcher.executionId !== executionId)) {
      return;
    }
    this.watchers.delete(threadId);
    watcher.controller.abort();
    clearTimeout(watcher.timer);
    clearTimeout(watcher.debounce);
  }

  /**
   * Stop while a turn opens. Calling what this returns watches the parked turn again, for
   * when none began: that one is still there, and nothing else would wake it.
   */
  pause(threadId: string): () => void {
    const watcher = this.watchers.get(threadId);
    const turn = watcher && this.#turns.get(watcher);
    this.stop(threadId);
    return () => {
      if (turn && !this.closed && !this.watchers.has(threadId)) {
        this.watch(threadId, turn);
      }
    };
  }

  /** The turn ended: drop what was remembered about its waits. */
  forget(threadId: string, executionId: string): void {
    this.stop(threadId);
    this.drop(this.heard, executionId);
    this.drop(this.expected, executionId);
  }

  private drop(known: Map<string, News>, executionId: string): void {
    for (const key of [
      ...known.keys(),
    ]) {
      if (key.startsWith(newsKey(executionId, ''))) {
        known.delete(key);
      }
    }
  }

  /** What the execution was woken for, and where it says what it heard. */
  newsOf(executionId: string): ParkedNews {
    return {
      expected: (key) => this.expected.get(newsKey(executionId, key))?.id,
      heard: (key, news) => {
        const at = newsKey(executionId, key);
        this.heard.set(at, news);
        if (this.expected.get(at)?.id === news.id) {
          this.expected.delete(at);
        }
      },
      missed: (key) => {
        this.expected.delete(newsKey(executionId, key));
      },
    };
  }

  stopAll(): void {
    this.closed = true;
    for (const threadId of [
      ...this.watchers.keys(),
    ]) {
      this.stop(threadId);
    }
  }

  private armDeadline(threadId: string, watcher: Watcher, turn: ParkedTurn): void {
    if (turn.until === undefined) {
      return;
    }
    const until = turn.until;
    const tick = (): void => {
      const left = until - this.#host.now();
      if (left <= 0) {
        void this.fire(threadId, watcher, turn);
        return;
      }
      watcher.timer = setTimeout(tick, Math.min(left, MAX_TIMER_MS));
    };
    tick();
  }

  private async listenForWaits(
    threadId: string,
    watcher: Watcher,
    turn: ParkedTurn,
  ): Promise<true> {
    for (const wait of await this.#host.waits(turn.executionId)) {
      void persist(() => this.listenFor(threadId, watcher, turn, wait), watcher.controller.signal);
    }
    return true;
  }

  /**
   * Listen for one awaited event; the first one seen wakes the turn, after the debounce.
   * Resolves `false` when the stream ended.
   */
  private async listenFor(
    threadId: string,
    watcher: Watcher,
    turn: ParkedTurn,
    wait: ParkedWait,
  ): Promise<boolean> {
    const signal = watcher.controller.signal;
    const key = newsKey(turn.executionId, wait.key);
    const cursor = this.expected.get(key)?.cursor ?? this.heard.get(key)?.cursor;
    const stream = await this.#host.listen(wait.connection, {
      event: wait.event,
      cursor: cursor ?? wait.cursor,
      signal,
    });
    await stream.ready;
    for await (const message of stream) {
      if (signal.aborted) {
        return true;
      }
      if (message.type !== 'event' || message.event.type !== wait.event) {
        continue;
      }
      if (this.isKnown(key, message.event.id)) {
        // It comes again when it has no cursor, or was not heard, and so do those before it.
        this.dropNews(watcher, wait.key);
        continue;
      }
      watcher.news.set(wait.key, message.event);
      // Keep reading during the debounce: the turn is to hear the whole burst.
      watcher.debounce ??= setTimeout(() => {
        void this.fire(threadId, watcher, turn);
      }, this.debounceMs);
    }
    return false;
  }

  /**
   * A long operation has no event to listen for, so its state is read every so
   * often. The turn is woken when the state is no longer the one it parked on:
   * finished, failed, or asking a question. A state the turn knows of does not
   * wake it again, or a turn waiting on a person's answer would never rest.
   */
  private async pollTasks(threadId: string, watcher: Watcher, turn: ParkedTurn): Promise<true> {
    const signal = watcher.controller.signal;
    const tasks = await this.#host.tasks(turn.executionId);
    while (tasks.length > 0 && !signal.aborted) {
      for (const task of tasks) {
        const state = await this.#host.taskState(task, signal);
        if (signal.aborted) {
          return true;
        }
        const key = newsKey(turn.executionId, task.taskId);
        if (state === 'working') {
          // Back at work: the state it left is news again the next time it comes,
          // as when a task asks a second question.
          this.heard.delete(key);
          this.expected.delete(key);
          continue;
        }
        if (state === undefined || this.isKnown(key, state)) {
          continue;
        }
        watcher.news.set(task.taskId, {
          id: state,
        });
        void this.fire(threadId, watcher, turn);
        return true;
      }
      await pause(this.taskPollMs, signal);
    }
    return true;
  }

  /** Whether the turn has heard `id` last, or was woken for it last. */
  private isKnown(key: string, id: string): boolean {
    return this.heard.get(key)?.id === id || this.expected.get(key)?.id === id;
  }

  private dropNews(watcher: Watcher, key: string): void {
    watcher.news.delete(key);
    if (watcher.news.size === 0) {
      clearTimeout(watcher.debounce);
      watcher.debounce = undefined;
    }
  }

  /**
   * Tries once to wake the turn. Resolves `true` when there is nothing left to try: it was
   * woken, or the turn this watcher stood in for is gone. Another harness woke it, and what
   * the thread holds now, if anything, is a different turn or the same one stopped. The wake
   * names the turn as well: it waits for a runner that is busy, and another turn may have
   * parked by the time it is done.
   */
  private async tryWake(threadId: string, turn: ParkedTurn): Promise<boolean> {
    try {
      return (
        (await this.#host.parked(threadId)) !== turn.executionId ||
        (await this.#host.wake(threadId, turn))
      );
    } catch {
      return false;
    }
  }

  /** Wake the turn. The runner may still be closing the parked turn out, so try for a while. */
  private async fire(threadId: string, watcher: Watcher, turn: ParkedTurn): Promise<void> {
    if (this.watchers.get(threadId) !== watcher) {
      return;
    }
    this.stop(threadId);
    for (const [key, { id, cursor }] of watcher.news) {
      this.expected.set(newsKey(turn.executionId, key), {
        id,
        cursor,
      });
    }
    for (let attempt = 0; attempt < WAKE_ATTEMPTS; attempt += 1) {
      // Watched over, replaced by a newer watch, or the harness closed: not ours to wake.
      if (this.closed || this.watchers.has(threadId)) {
        return;
      }
      if (await this.tryWake(threadId, turn)) {
        return;
      }
      await pause(WAKE_RETRY_MS);
    }
    // Every try failed and the turn is still parked: go on watching it, or nothing would.
    if (!this.closed && !this.watchers.has(threadId)) {
      this.watch(threadId, turn, {
        delayMs: this.taskPollMs,
      });
    }
  }
}

//#endregion
