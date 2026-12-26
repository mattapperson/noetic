/**
 * Plays a random script over one thread that two or three people share, each with a Workflow
 * instance of their own, and checks how every instance ended.
 *
 * The clock, the timers and the order in which storage operations land are virtual, so a
 * seed plays the same way each time. Workflows itself is played by `Flow`: a step that throws
 * is run again, 10 s later and doubling, five times; one that takes ten minutes has failed.
 */

import { Database } from 'bun:sqlite';
import assert from 'node:assert';
import type {
  AgentHarness,
  DeliveryMode,
  StorageAdapter,
  StoredMessage,
  StoredTurn,
} from '@noetic-tools/core';
import { isNoeticError } from '@noetic-tools/core';
import type { TurnOutcome, WorkflowStepLike } from '../src/workflow-turn';
import { runTurn } from '../src/workflow-turn';
import type { Person, World } from './_people';
import { environmentOf, optionsOf, storages, THREAD, worker, world } from './_people';

//#region Script

const MINUTE = 6e4;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PEOPLE = [
  'alice',
  'bob',
  'carol',
] as const satisfies ReadonlyArray<Person>;

/** What can happen, and how often it comes up. */
const WEIGHTS = {
  wait: 6,
  approve: 6,
  /** An event for the person's instance. */
  wake: 3,
  /** The person's model call fails, once or until the script is over. */
  fail: 6,
  /** The person's model calls take until `ms` from now. */
  slow: 3,
  crash: 5,
  close: 2,
  loseLease: 3,
  abort: 3,
  /** The host stops the turn, and sends the person's message again before it has ended. */
  retry: 3,
  killInstance: 3,
  /** The message comes again, to a new instance. */
  redeliver: 3,
  /** The host finds the turn stuck, or abandons it. */
  stick: 1,
  abandon: 1,
  /** Twenty other turns finish. */
  prune: 1,
  /** The host forgets the thread, or wakes its turn and drops the steers kept for it. */
  forget: 1,
  dropSteers: 1,
  /** What is stored so far turns out to be an older version's. */
  downgrade: 1,
  /** Put in once for each person. */
  send: 0,
} as const;

type Kind = keyof typeof WEIGHTS;

function isKind(name: string): name is Kind {
  return name in WEIGHTS;
}

const KINDS = Object.entries(WEIGHTS).flatMap(([kind, weight]) =>
  isKind(kind) ? new Array<Kind>(weight).fill(kind) : [],
);

/** What happens next. A kind uses the fields it needs. */
export interface Step {
  kind: Kind;
  person: Person;
  host: number;
  mode: DeliveryMode;
  /** The turn needs no approval. */
  isQuick: boolean;
  isForGood: boolean;
  ms: number;
  /** Storage operations that land before it. */
  after: number;
}

export interface Script {
  seed: number;
  storage: keyof typeof storages;
  /** How many Workers the instances are spread over. */
  hosts: number;
  leaseWaitMs: number;
  steps: ReadonlyArray<Step>;
}

type Random = () => number;

/** mulberry32: https://gist.github.com/tommyettinger/46a874533244883189143505d203312c */
function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: Random, values: ReadonlyArray<T>): T {
  const value = values[Math.floor(random() * values.length)];
  assert(value !== undefined);
  return value;
}

/** Weighted lists, in seconds and in storage operations. */
const listOf = (numbers: string): number[] => numbers.split(' ').map(Number);
const DELAYS = listOf('5 40 180 1200 10800 86400');
const SLOWNESS = listOf('2 50 300 1800');
const OPERATIONS = listOf('0 1 3 8 20 60 1000 1000');
const LEASE_WAITS = listOf('0 31');
const MODES = [
  'next-turn',
  'next-turn',
  'next-turn',
  'between-rounds',
  'next-item',
  'interrupt',
] as const satisfies ReadonlyArray<DeliveryMode>;

const plain = (kind: Kind, person: Person, over: Partial<Step> = {}): Step => ({
  kind,
  person,
  host: 0,
  mode: 'next-turn',
  isQuick: true,
  isForGood: true,
  ms: 0,
  after: 60,
  ...over,
});

const waits = (kind: Kind, person: Person, ms: number): Step =>
  plain(kind, person, {
    ms,
  });

/** Alice's instance wakes Bob's turn, which another Worker is slow to run, and Carol interrupts the wake. */
const interruptedElsewhere = (random: Random): Step[] => [
  plain('send', 'bob', {
    isQuick: false,
  }),
  waits('wait', 'bob', DAY - MINUTE),
  waits('slow', 'bob', 30 * MINUTE),
  plain('send', 'alice'),
  waits('wait', 'alice', (16 + random()) * MINUTE),
  plain('send', 'carol', {
    mode: 'interrupt',
    after: 1e3,
  }),
];

/** Bob's and Carol's messages wait for Alice's turn, and share one that fails until Bob's instance is out of retries. */
const sharedFailure = (random: Random): Step[] => [
  waits('slow', 'alice', 40e3),
  plain('send', 'alice'),
  plain('send', 'bob'),
  plain('send', 'carol', {
    after: Math.floor(random() * 60),
  }),
  plain('fail', 'carol'),
  waits('wait', 'alice', (5 + random() * 10) * MINUTE),
];

export function scriptOf(seed: number, storage: Script['storage']): Script {
  const random = randomFrom(seed);
  const people = PEOPLE.slice(0, random() < 0.5 ? 2 : 3);
  const hosts = random() < 0.4 ? 1 : 2;
  const stepOf = (kind: Kind, person: Person): Step => ({
    kind,
    person,
    host: Math.floor(random() * hosts),
    mode: pick(random, MODES),
    isQuick: random() < 0.5,
    isForGood: random() < 0.4,
    ms: 1e3 * pick(random, kind === 'slow' ? SLOWNESS : DELAYS),
    after: pick(random, OPERATIONS),
  });
  const steps: Step[] = [];
  for (let left = 2 + Math.floor(random() * 7); left > 0; left -= 1) {
    steps.push(stepOf(pick(random, KINDS), pick(random, people)));
  }
  for (const person of people) {
    steps.splice(Math.floor(random() * (steps.length + 1)), 0, stepOf('send', person));
  }
  if (people.length === 3 && random() < 0.1) {
    // Random steps alone hardly ever come to these.
    steps.unshift(...(random() < 0.5 ? sharedFailure(random) : interruptedElsewhere(random)));
  }
  return {
    seed,
    storage,
    hosts,
    leaseWaitMs: 1e3 * pick(random, LEASE_WAITS),
    steps,
  };
}

//#endregion

//#region Virtual time

class Clock {
  t = 1e12;
  private readonly timers = new Map<
    number,
    {
      at: number;
      every?: number;
      run: () => void;
    }
  >();
  private nextId = 1;

  /** Replaces the global clock and timers until the returned function is called. */
  install(): () => void {
    const { setTimeout, setInterval, clearTimeout, clearInterval } = globalThis;
    const now = Date.now;
    const add =
      (repeats: boolean) =>
      (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
        const id = this.nextId++;
        const every = Math.max(1, ms);
        this.timers.set(id, {
          at: this.t + every,
          every: repeats ? every : undefined,
          run: () => run(...args),
        });
        const handle = {
          ref: () => handle,
          unref: () => handle,
          hasRef: () => true,
          [Symbol.toPrimitive]: () => id,
        };
        return handle;
      };
    const clear = (handle: unknown): boolean => this.timers.delete(Number(handle));
    Object.assign(globalThis, {
      setTimeout: add(false),
      setInterval: add(true),
      clearTimeout: clear,
      clearInterval: clear,
    });
    Date.now = () => this.t;
    return () => {
      Object.assign(globalThis, {
        setTimeout,
        setInterval,
        clearTimeout,
        clearInterval,
      });
      Date.now = now;
    };
  }

  /** Lets `ms` go by, then runs what is due, each timer once. */
  pass(ms: number): void {
    this.t += ms;
    for (const [id, timer] of [
      ...this.timers,
    ]) {
      if (timer.at > this.t || !this.timers.has(id)) {
        continue;
      }
      if (timer.every === undefined) {
        this.timers.delete(id);
      } else {
        timer.at = this.t + timer.every;
      }
      timer.run();
    }
  }
}

const immediate = setImmediate;
const macrotask = (): Promise<void> => new Promise((resolve) => immediate(resolve));
const sleep = (ms: number): Promise<undefined> =>
  new Promise((resolve) => setTimeout(resolve, ms, undefined));
const never = new Promise<never>(() => undefined);

//#endregion

//#region Workers and instances

interface Host {
  harness: AgentHarness;
  isDead: boolean;
}

/** One person's Workflow instance, and what Workflows stores of it. */
interface Flow {
  person: Person;
  mode: DeliveryMode;
  /** Counts its Workers: an older one's callbacks no longer matter. */
  epoch: number;
  /** The Worker the step in flight runs in. */
  host: Host;
  done: Map<string, unknown>;
  attempts: Map<string, number>;
  wakeAt: Map<string, number>;
  events: number;
  /** Set while it sleeps: ends the wait. */
  wake?: () => void;
  end?: End | 'killed';
}

type End =
  | TurnOutcome
  | {
      error: string;
    };

/** What is known of a message, by when it happened: storage operations are counted. */
interface Known {
  sent?: number;
  onRecord?: number;
  /** When it was last sent again after an abort was recorded: that one does not count. */
  retried?: number;
  isGone?: boolean;
  /** The thread no longer knows it was sent. */
  isForgotten?: boolean;
}

/** What is known of an execution. */
interface Turn {
  messageIds: ReadonlyArray<string>;
  /** The message that started it, whose options it has. */
  startedBy: string;
  /** Set once it has finished: every message it answered, and what it said. */
  answer?: {
    ids: ReadonlyArray<string>;
    text: string;
  };
}

/** What the simulation reads of a thread's record. */
interface Recorded {
  turn?: Pick<StoredTurn, 'executionId' | 'messageIds'> &
    Partial<Pick<StoredTurn, 'startedBy' | 'parked'>> & {
      stuck?: object;
    };
  steers?: ReadonlyArray<Pick<StoredMessage, 'id'>>;
  unanswered?: ReadonlyArray<Pick<StoredMessage, 'id' | 'status'>>;
  done?: Array<{
    executionId?: string;
    messageIds: string[];
    steers?: string[];
    text: string;
  }>;
}

const STEP_TRIES = 6;
const STEP_TIMEOUT_MS = 10 * MINUTE;

class Simulation {
  readonly problems: string[] = [];
  readonly trace: string[] = [];
  private readonly clock = new Clock();
  private readonly db = new Database(':memory:');
  private readonly w: World;
  private readonly random: Random;
  private readonly hosts: Host[] = [];
  /** Those, and the ones they replaced. */
  private readonly everyHost: Host[] = [];
  private readonly flows = new Map<Person, Flow>();
  private readonly pending: Array<{
    host: Host;
    land: () => void;
  }> = [];
  private readonly turns = new Map<string, Turn>();
  private readonly known = new Map<string, Known>();
  /** When something last began to give up whatever was there, and when it last did. */
  private givesUpAt = -1;
  private gaveUpAt = -1;
  /** The Workers that are at it: a message may still come before they are done. */
  private readonly givingUp = new Set<Host>();
  private isDropping = false;
  private clearedAt = -1;
  private now = 0;
  /** The steers on record after the last storage operation, and the messages it says are dropped. */
  private kept: string[] = [];
  private dropped: string[] = [];
  private readonly slowUntil = new Map<string, number>();
  private readonly failOnce = new Set<string>();
  private readonly raw: StorageAdapter;
  private logged = 0;

  constructor(private readonly script: Script) {
    this.random = randomFrom(script.seed ^ 0x5bd1e995);
    this.w = {
      ...world(storages[script.storage]),
      storage: () => storages[script.storage](this.db),
      clock: this.clock,
    };
    this.raw = this.w.storage();
  }

  async play(): Promise<void> {
    const restore = this.clock.install();
    this.applyModel();
    try {
      for (let i = 0; i < this.script.hosts; i += 1) {
        this.hosts.push(this.newHost());
      }
      for (const step of this.script.steps) {
        await this.settle(step.after);
        this.log(JSON.stringify(step));
        await this.acts[step.kind](step);
      }
      await this.windDown();
      await this.check();
    } finally {
      for (const host of this.everyHost) {
        host.isDead = true;
      }
      restore();
    }
  }

  private log(line: string): void {
    this.trace.push(`${((this.clock.t - 1e12) / 1e3).toFixed(0)}s ${line}`);
  }

  private newHost(): Host {
    const host: Host = {
      isDead: false,
      harness: worker(this.w, {
        turnOptions: (turn) => this.optionsFor(turn),
        environment: environmentOf(
          this.storageOf(() => host),
          this.script.leaseWaitMs,
        ),
      }),
    };
    this.everyHost.push(host);
    return host;
  }

  private optionsFor({ startedBy }: Pick<Turn, 'startedBy'>) {
    return optionsOf(PEOPLE.find((person) => `m-${person}` === startedBy) ?? 'alice');
  }

  /** The storage, each operation landing when `settle` picks it. A dead Worker's never do. */
  private storageOf(hostOf: () => Host): StorageAdapter {
    return new Proxy(this.w.storage(), {
      get: (target, name) => {
        const value = Reflect.get(target, name);
        if (typeof value !== 'function') {
          return value;
        }
        return async (...args: unknown[]) => {
          const host = hostOf();
          await (host.isDead
            ? never
            : new Promise<void>((land) =>
                this.pending.push({
                  host,
                  land,
                }),
              ));
          return Reflect.apply(value, target, args);
        };
      },
    });
  }

  /** Lands up to `ops` storage operations, in random order, until nothing moves. */
  private async settle(ops = Number.POSITIVE_INFINITY): Promise<void> {
    await macrotask();
    for (let n = 0; n < ops && this.pending.length > 0; n += 1) {
      const [op] = this.pending.splice(Math.floor(this.random() * this.pending.length), 1);
      op?.land();
      await macrotask();
      await this.observe();
      assert(n < 2e4, 'the hosts never came to rest');
    }
  }

  private isBusy(): boolean {
    return this.everyHost.some(
      ({ harness, isDead }) => !isDead && harness.getStatus(THREAD).kind !== 'idle',
    );
  }

  private get instances(): Flow[] {
    return [
      ...this.flows.values(),
    ];
  }

  private knownOf(id: string): Known {
    const known = this.known.get(id) ?? {};
    this.known.set(id, known);
    return known;
  }

  private answersTo(id: string): string[] {
    return [
      ...this.turns.values(),
    ].flatMap(({ answer }) => (answer?.ids.includes(id) ? answer.text : []));
  }

  /** Lets time go by, in steps short enough for a running turn to keep its lease. */
  private async pass(ms: number, isDone = () => false): Promise<void> {
    const until = this.clock.t + ms;
    while (this.clock.t < until && !isDone()) {
      // Something is under way unless every instance has ended or sleeps.
      const isAsleep = this.instances.every(({ end, wake }) => end ?? wake);
      const slice = isAsleep && !this.isBusy() ? 10 * MINUTE : 5e3;
      const next = Math.min(until, this.nextEvent());
      this.clock.pass(Math.max(1, Math.min(slice, next - this.clock.t)));
      await this.settle();
    }
  }

  /** When an instance next wakes, so that no slice of time runs past it. */
  private nextEvent(): number {
    const times = this.instances
      .filter(({ end }) => !end)
      .flatMap(({ wakeAt, done }) =>
        [
          ...wakeAt,
        ].map(([name, at]) => (done.has(name) ? 0 : at)),
      );
    return Math.min(...times.filter((at) => at > this.clock.t));
  }

  /** Notes what the record says after each storage operation: it forgets. */
  private async observe(): Promise<void> {
    this.now += 1;
    const record = await this.raw.get<Recorded>('session:t');
    const { turn, steers = [], done = [], unanswered = [] } = record ?? {};
    const kept = steers.map(({ id }) => id);
    if (this.isDropping) {
      // `keptSteers: 'drop'` took it off, whether the record says so or not.
      const named = JSON.stringify([
        turn,
        kept,
        done,
      ]);
      for (const id of this.kept.filter((id) => !named.includes(id))) {
        this.knownOf(id).isGone = true;
      }
    }
    this.kept = kept;
    if (turn) {
      this.turns.set(turn.executionId, startedOf(turn));
    }
    for (const id of [
      ...(turn?.messageIds ?? []),
      ...kept,
    ]) {
      this.knownOf(id).onRecord ??= this.now;
    }
    this.observeRuns();
    for (const { executionId, messageIds, steers: taken = [], text } of done) {
      if (executionId) {
        this.turns.set(executionId, {
          ...(this.turns.get(executionId) ??
            startedOf({
              messageIds,
            })),
          answer: {
            ids: messageIds.concat(taken),
            text,
          },
        });
      }
    }
    const dropped = unanswered.filter(({ status }) => status === 'dropped').map(({ id }) => id);
    const before = this.dropped;
    this.dropped = dropped;
    if (this.givingUp.size > 0) {
      // Its instance delivered it just as it was given up.
      for (const id of before.filter((id) => !dropped.includes(id))) {
        this.knownOf(id).isGone = false;
      }
    }
    for (const id of dropped) {
      const known = this.knownOf(id);
      if (known.isGone || before.includes(id)) {
        continue;
      }
      known.isGone = true;
      known.isForgotten = false;
      this.log(`${id} is given up`);
      if (!this.isCaused(id)) {
        this.problems.push(`${id} was given up, and nothing sent since asked for it`);
      }
    }
  }

  private observeRuns(): void {
    for (const { executionId, resourceId, state } of this.w.runs.slice(this.logged)) {
      const messages = this.turns.get(executionId)?.messageIds ?? [];
      const owner = ownerOf(state);
      this.log(`runs ${executionId.slice(0, 4)} of ${messages}, as ${owner} (${resourceId})`);
      for (const id of messages) {
        if (this.knownOf(id).isGone) {
          this.problems.push(`${id} ran after it was given up`);
        } else if (this.isAnswered(id)) {
          this.problems.push(`${id} ran after it was answered`);
        }
      }
    }
    this.logged = this.w.runs.length;
  }

  private isAnswered(id: string): boolean {
    return this.clearedAt < 0 && this.answersTo(id).length > 0;
  }

  /** Whether the host gave up what was there, or somebody sent an `interrupt` that is not older than the message. */
  private isCaused(id: string): boolean {
    const { sent = 0, onRecord = Number.POSITIVE_INFINITY, retried } = this.knownOf(id);
    const isGivenUp =
      retried === undefined
        ? this.givingUp.size > 0 || this.gaveUpAt >= sent
        : this.givesUpAt >= retried;
    return (
      isGivenUp ||
      this.instances.some(({ person, mode }) => {
        const other = this.knownOf(`m-${person}`);
        return (
          mode === 'interrupt' &&
          `m-${person}` !== id &&
          ((other.sent ?? 0) > sent || (other.onRecord ?? Number.POSITIVE_INFINITY) >= onRecord)
        );
      })
    );
  }

  //#region Instances

  private hostOf(person: Person): Host {
    const host = this.hosts[PEOPLE.indexOf(person) % this.hosts.length];
    assert(host);
    return host;
  }

  private launch(flow: Flow): void {
    flow.epoch += 1;
    flow.wake = undefined;
    const { epoch, person } = flow;
    const isOver = (): boolean => flow.epoch !== epoch || flow.end !== undefined;
    const step: WorkflowStepLike = {
      do: async <T>(name: string, callback: () => Promise<T>): Promise<T> => {
        while (!flow.done.has(name)) {
          flow.host = this.hostOf(person);
          const result = await Promise.race([
            callback().then(
              (value) => ({
                value,
              }),
              (error: unknown) => ({
                error,
              }),
            ),
            sleep(STEP_TIMEOUT_MS),
          ]);
          if (isOver()) {
            return never;
          }
          if (result && 'value' in result) {
            flow.done.set(name, structuredClone(result.value));
            break;
          }
          if (!result && flow.host.harness.getStatus(THREAD).kind === 'idle') {
            this.problems.push(`${person}'s ${name} hung until its timeout`);
          }
          const error = result ? result.error : new Error('the step timed out');
          this.log(`${person} ${name} failed: ${String(error)}`);
          const tries = (flow.attempts.get(name) ?? 0) + 1;
          flow.attempts.set(name, tries);
          if (tries >= STEP_TRIES) {
            throw error;
          }
          await sleep(1e4 * 2 ** (tries - 1));
          if (isOver()) {
            return never;
          }
        }
        // @ts-expect-error — a recorded step result is what the callback returned
        const result: T = flow.done.get(name);
        return structuredClone(result);
      },
      waitForEvent: async (name, { timeout }) => {
        if (!flow.done.has(name)) {
          const at = flow.wakeAt.get(name) ?? this.clock.t + Number(timeout);
          flow.wakeAt.set(name, at);
          if (flow.events > 0) {
            flow.events -= 1;
          } else {
            await Promise.race([
              sleep(at - this.clock.t),
              new Promise<void>((resolve) => {
                flow.wake = resolve;
              }),
            ]);
          }
          if (isOver()) {
            return never;
          }
          flow.wake = undefined;
          flow.done.set(name, true);
        }
        return {};
      },
    };
    runTurn({
      harness: {
        execute: (input, options) => flow.host.harness.execute(input, options),
        wake: (scope) => flow.host.harness.wake(scope),
        getAgentResponse: (scope) => flow.host.harness.getAgentResponse(scope),
        getStoredThread: (threadId) => flow.host.harness.getStoredThread(threadId),
        getStatus: () => flow.host.harness.getStatus(THREAD),
      },
      step,
      turn: {
        ...THREAD,
        messageId: `m-${person}`,
        input: person,
      },
      options: {
        ...optionsOf(person),
        deliveryMode: flow.mode,
      },
      now: () => this.clock.t,
    }).then(
      (end) => this.finish(flow, epoch, end),
      (error: unknown) =>
        this.finish(flow, epoch, {
          error: String(error),
        }),
    );
  }

  private finish(flow: Flow, epoch: number, end: End): void {
    if (flow.epoch === epoch && !flow.end) {
      flow.end = end;
      this.log(`${flow.person} ends: ${JSON.stringify(end)}`);
    }
  }

  private newFlow(person: Person, mode: DeliveryMode): void {
    const flow: Flow = {
      person,
      mode,
      epoch: 0,
      host: this.hostOf(person),
      done: new Map(),
      attempts: new Map(),
      wakeAt: new Map(),
      events: 0,
    };
    this.flows.set(person, flow);
    const id = `m-${person}`;
    if (this.knownOf(id).isForgotten) {
      this.known.delete(id);
    }
    this.knownOf(id).sent ??= this.now;
    this.launch(flow);
  }

  //#endregion

  //#region Actions

  private replaceHost(index: number, isDead: boolean): void {
    const old = this.hosts[index];
    assert(old);
    old.isDead = isDead;
    this.hosts[index] = this.newHost();
    if (!isDead) {
      void old.harness.close().catch(() => undefined);
      return;
    }
    this.endGivingUp(old);
    for (let i = this.pending.length - 1; i >= 0; i -= 1) {
      if (this.pending[i]?.host === old) {
        this.pending.splice(i, 1);
      }
    }
    // Workflows runs an instance whose Worker died again, from its last recorded step.
    for (const flow of this.flows.values()) {
      if (flow.host === old && !flow.end) {
        this.launch(flow);
      }
    }
  }

  private applyModel(): void {
    const { failOnce, slowUntil, clock } = this;
    this.w.held.get = (asked) => {
      const wait = (slowUntil.get(asked) ?? 0) - clock.t;
      const reply = wait > 0 ? sleep(wait) : Promise.resolve();
      return reply.then(() => {
        if (failOnce.delete(asked)) {
          throw new Error(`503 for ${asked}`);
        }
      });
    };
  }

  private readonly acts: Record<Kind, (step: Step) => void | Promise<void>> = {
    send: ({ person, isQuick, mode }) => {
      if (this.flows.has(person)) {
        return;
      }
      if (isQuick) {
        this.w.approvedAhead.add(person);
      }
      this.newFlow(person, mode);
    },
    wait: ({ ms }) => this.pass(ms),
    approve: ({ person }) => {
      this.w.approvals.add(person);
      this.wake(person);
    },
    wake: ({ person }) => this.wake(person),
    fail: ({ person, isForGood }) => {
      (isForGood ? this.w.failing : this.failOnce).add(person);
    },
    slow: ({ person, ms }) => {
      this.slowUntil.set(person, this.clock.t + ms);
    },
    killInstance: ({ person }) => {
      const flow = this.flows.get(person);
      if (flow && !flow.end) {
        flow.end = 'killed';
      }
    },
    redeliver: ({ person }) => {
      const flow = this.flows.get(person);
      if (flow?.end) {
        this.newFlow(person, flow.mode);
      }
    },
    crash: ({ host }) => this.replaceHost(host, true),
    close: ({ host }) => this.replaceHost(host, false),
    loseLease: () => this.loseLease(),
    abort: ({ host }) => this.abort(host),
    retry: (step) => this.retry(step),
    stick: () => this.stick(),
    abandon: () => this.abandon(),
    prune: () => this.prune(),
    forget: () => this.forget(),
    dropSteers: () => this.dropSteers(),
    downgrade: () => this.downgrade(),
  };

  private wake(person: Person): void {
    const flow = this.flows.get(person);
    if (flow?.wake) {
      flow.wake();
    } else if (flow) {
      flow.events += 1;
    }
  }

  private async loseLease(): Promise<void> {
    const lease = await this.raw.get<{
      term?: number;
    }>('turn-lease:t');
    await this.raw.set('turn-lease:t', {
      term: (lease?.term ?? 0) + 1,
      holder: 'another-worker',
      heldUntil: this.clock.t + 3e4,
    });
  }

  private async patch(change: (record: Recorded) => object): Promise<void> {
    await this.settle();
    const record = await this.raw.get<Recorded>('session:t');
    if (record && !this.isBusy()) {
      await this.raw.set('session:t', {
        ...record,
        ...change(record),
      });
    }
  }

  private stick(): Promise<void> {
    return this.patch(({ turn }) => ({
      turn: turn && {
        ...turn,
        parked: undefined,
        stuck: {
          path: 'flow/plan',
          from: '1',
          to: '2',
        },
      },
    }));
  }

  private async abandon(): Promise<void> {
    const [host] = this.hosts;
    this.givesUpAt = this.now;
    this.gaveUpAt = this.now;
    void host?.harness
      .execute(
        {
          type: 'noetic:decision',
          action: 'abandon',
        },
        THREAD,
      )
      .catch(() => undefined);
    await this.settle();
  }

  /** Twenty turns of other messages finish. */
  private async prune(): Promise<void> {
    await this.settle();
    this.clearedAt = this.now;
    for (const id of this.known.keys()) {
      this.knownOf(id).isForgotten ||= this.answersTo(id).length > 0;
    }
    const other = {
      messageIds: [
        `x-${this.clock.t}`,
      ],
      text: '',
    };
    await this.patch(() => ({
      done: new Array(20).fill(other),
    }));
  }

  /** Whether every instance is past its first step, where it cannot tell a message that was never delivered, and nothing runs. */
  private isAtRest(): boolean {
    return (
      !this.isBusy() &&
      this.instances.every(({ end, wake, done }) => end ?? (wake && done.has('turn-0')))
    );
  }

  private async forget(): Promise<void> {
    await this.settle();
    if (!this.isAtRest()) {
      return;
    }
    const known = [
      ...this.known.values(),
    ].filter(({ onRecord, isGone }) => onRecord !== undefined || isGone);
    const isDone = this.hosts[0]?.harness.forget(THREAD).then(
      () => true,
      () => false,
    );
    await this.settle();
    if (await isDone) {
      this.clearedAt = this.now;
      for (const message of known) {
        message.isGone = true;
        message.isForgotten = true;
      }
    }
  }

  private async dropSteers(): Promise<void> {
    await this.settle();
    const turn = (await this.raw.get<Recorded>('session:t'))?.turn;
    if (turn?.parked) {
      this.isDropping = true;
      this.giveUp(0, ({ harness }) =>
        harness.wake({
          ...THREAD,
          executionId: turn.executionId,
          options: {
            ...this.optionsFor(startedOf(turn)),
            keptSteers: 'drop',
          },
        }),
      );
    }
  }

  private abort(host: number): void {
    this.giveUp(host, ({ harness }) => harness.abort(THREAD));
  }

  private async retry({ host, person, mode }: Step): Promise<void> {
    const id = `m-${person}`;
    const flow = this.flows.get(person);
    if (!flow || this.givingUp.size > 0) {
      return;
    }
    const wasDropped = this.dropped.includes(id);
    this.abort(host);
    // To the Worker that aborts it needs no wait: what is called first counts.
    const isAtOnce = this.hosts[host] === this.hostOf(person);
    while (
      !isAtOnce &&
      this.givingUp.size > 0 &&
      this.pending.length > 0 &&
      (wasDropped || !this.dropped.includes(id))
    ) {
      await this.settle(1);
    }
    // Sent before the abort is on record, it is the abort that comes last.
    const isEarly = !this.dropped.includes(id) || (wasDropped && this.givingUp.size > 0);
    if (!isAtOnce && isEarly) {
      return;
    }
    flow.end = 'killed';
    this.now += isAtOnce ? 0 : 1;
    const runs = this.w.runs.length;
    this.known.set(id, {
      retried: this.now,
    });
    void this.hostOf(person)
      .harness.execute(person, {
        ...optionsOf(person),
        ...THREAD,
        messageId: id,
        deliveryMode: mode,
      })
      .catch(() => undefined);
    // An instance takes a message that was dropped for one it is not to run.
    do {
      await this.settle(1);
    } while (this.dropped.includes(id) && this.pending.length > 0);
    if (isAtOnce) {
      await this.checkSentAgain(person, runs);
    }
    this.newFlow(person, mode);
  }

  /**
   * A message sent after an abort was called is new: it runs or waits, before any instance
   * delivers it too. Its instance would cover for one that was let go of. There were `runs`
   * runs when it was sent.
   */
  private async checkSentAgain(sender: Person, runs: number): Promise<void> {
    const id = `m-${sender}`;
    const { retried: since = this.now } = this.knownOf(id);
    await this.settle();
    const isGivenUpSince = this.instances.some(
      ({ person, mode }) =>
        mode === 'interrupt' &&
        `m-${person}` !== id &&
        (this.knownOf(`m-${person}`).sent ?? 0) >= since,
    );
    const record = await this.raw.get<Recorded>('session:t');
    const isThere = JSON.stringify([
      record?.turn?.messageIds,
      record?.steers,
      record?.done,
      this.w.runs.slice(runs).map(({ executionId }) => this.turns.get(executionId)?.messageIds),
    ]).includes(id);
    if (isThere || this.isBusy() || isGivenUpSince) {
      return;
    }
    // Refused while another had the thread's lease, its sender is told to send it again.
    const answer = await Promise.race([
      this.hostOf(sender)
        .harness.getAgentResponse(THREAD)
        .catch((error: unknown) => error),
      this.settle(),
    ]);
    if (!isNoeticError(answer) || answer.noeticError.kind !== 'lease_lost') {
      this.problems.push(`${id} was sent again after the abort, and was let go of`);
    }
  }

  /** Has a Worker give up what is there, and notes from when until when it does. */
  private giveUp(index: number, act: (host: Host) => Promise<unknown>): void {
    const host = this.hosts[index];
    assert(host);
    this.givesUpAt = this.now;
    this.gaveUpAt = this.now;
    this.givingUp.add(host);
    void act(host)
      .then(() => host.harness.waitForIdle())
      .catch(() => undefined)
      .finally(() => {
        this.gaveUpAt = this.now;
        this.endGivingUp(host);
      });
  }

  private endGivingUp(host: Host): void {
    this.givingUp.delete(host);
    this.isDropping &&= this.givingUp.size > 0;
  }

  /** The record and the step results lose what the version before `gone` did not write. */
  private async downgrade(): Promise<void> {
    await this.settle();
    if (!this.isAtRest()) {
      return;
    }
    this.clearedAt = this.now;
    for (const known of this.known.values()) {
      known.isForgotten ||= known.isGone;
    }
    // A turn that was aborted and stays on record is only a stopped one then: it runs again.
    for (const id of (await this.raw.get<Recorded>('session:t'))?.turn?.messageIds ?? []) {
      this.knownOf(id).isGone = false;
    }
    await this.patch(({ done }) => ({
      unanswered: undefined,
      ...without('steers', {
        done,
      }),
    }));
    this.dropped = [];
    for (const { done } of this.instances) {
      for (const [name, result] of done) {
        // A message not delivered yet had no result.
        if (!JSON.stringify(result).includes('"undelivered"')) {
          done.set(name, without('waiting', result));
        }
      }
    }
  }

  //#endregion

  /** Nothing goes wrong any more, and everybody approves. */
  private async windDown(): Promise<void> {
    await this.settle();
    this.log('winding down');
    this.w.failing.clear();
    this.failOnce.clear();
    for (const person of PEOPLE) {
      this.w.approvals.add(person);
    }
    const isDone = (): boolean => this.instances.every(({ end }) => end !== undefined);
    for (let day = 0; day < 8 && !isDone(); day += 1) {
      await this.pass(DAY, isDone);
      if ((await this.raw.get<Recorded>('session:t'))?.turn?.stuck) {
        await this.abandon();
      }
    }
    await this.settle();
  }

  //#region Checks

  private async check(): Promise<void> {
    for (const flow of this.flows.values()) {
      this.checkEnd(flow);
    }
    this.checkRuns();
    for (const person of PEOPLE) {
      const answers = this.answersTo(`m-${person}`);
      // A message sent again after its answer was pruned runs again.
      if (answers.length > 1 && this.clearedAt < 0) {
        this.problems.push(`${person}'s message was answered by ${answers.length} turns`);
      }
    }
  }

  private checkEnd({ person, end }: Flow): void {
    const id = `m-${person}`;
    if (end === 'killed') {
      return;
    }
    if (!end) {
      this.problems.push(`${id}'s instance never ended`);
      return;
    }
    if ('error' in end) {
      if (!this.mayFail(id) || end.error.includes('lost its lease')) {
        this.problems.push(`${id}'s instance failed: ${end.error}`);
      }
      return;
    }
    if (end.gone) {
      const { isGone, onRecord = Number.POSITIVE_INFINITY } = this.knownOf(id);
      if ((!isGone && this.clearedAt < onRecord && !this.has('stick')) || this.isAnswered(id)) {
        this.problems.push(`${id} is gone, and nobody gave it up`);
      }
      return;
    }
    if (end.text !== `for ${person}` && !this.answersTo(id).includes(end.text)) {
      this.problems.push(`${id} got another's answer: ${end.text}`);
    }
  }

  private has(kind: Kind): boolean {
    return this.script.steps.some((step) => step.kind === kind);
  }

  /** Its turn, or one it shares, can outlast the retries of a step. */
  private mayFail(id: string): boolean {
    const isShared = [
      ...this.turns.values(),
    ].some(({ messageIds }) => messageIds.length > 1 && messageIds.includes(id));
    return this.script.steps.some(
      ({ kind, person, isForGood, ms }) =>
        (kind === 'fail' && isForGood && (isShared || `m-${person}` === id)) ||
        (kind === 'slow' && ms > 5 * MINUTE),
    );
  }

  /** A turn runs with the options of the message that started it, and no other's. */
  private checkRuns(): void {
    for (const { executionId, state, resourceId, tools } of this.w.runs) {
      const starter = this.turns.get(executionId)?.startedBy;
      // Another Worker can start a kept message. It knows only whom that is for.
      const owner = ownerOf(state) ?? resourceId;
      if (`m-${owner}` !== starter || resourceId !== owner) {
        this.problems.push(`${starter}'s turn ran as ${owner} for ${resourceId}`);
      }
      if (tools.some((name) => name !== `tool_of_${owner}`)) {
        this.problems.push(`a turn of ${owner} had ${tools.join()}`);
      }
    }
  }

  //#endregion
}

/** The record names the message that started a turn only when it is not the first. */
function startedOf({
  messageIds,
  startedBy = messageIds[0] ?? '',
}: Pick<Turn, 'messageIds'> & Partial<Turn>): Turn {
  return {
    messageIds,
    startedBy,
  };
}

/** A copy of `value` in which nothing has the field `key`. */
function without<T>(key: string, value: T): T {
  return JSON.parse(JSON.stringify(value, (name, field) => (name === key ? undefined : field)));
}

function ownerOf(state: unknown): Person | undefined {
  return typeof state === 'object' && state !== null && 'owner' in state
    ? PEOPLE.find((person) => person === state.owner)
    : undefined;
}

//#endregion

//#region Public API

export async function play(script: Script): Promise<{
  problems: string[];
  trace: string[];
}> {
  const simulation = new Simulation(script);
  await simulation.play().catch((error: unknown) => {
    simulation.problems.push(`the simulation failed: ${String(error)}`);
  });
  return {
    problems: [
      ...new Set(simulation.problems),
    ],
    trace: simulation.trace,
  };
}

/** The shortest script that still fails. */
export async function shrink(script: Script): Promise<Script> {
  let smallest = script;
  for (let i = script.steps.length - 1; i >= 0; i -= 1) {
    const candidate = {
      ...smallest,
      steps: smallest.steps.filter((_, at) => at !== i),
    };
    if ((await play(candidate)).problems.length > 0) {
      smallest = candidate;
    }
  }
  return smallest;
}

//#endregion
