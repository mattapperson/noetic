// A message sent again is either new, or a copy of what the thread has in hand: it is new once
// the thread gave the message up. The table of specs/23a-step-level-resume § New or a copy, for
// every storage, delivery mode and Worker.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { ContextData, DeliveryMode } from '@noetic-tools/types';
import { NoeticErrorImpl } from '@noetic-tools/types';
import { callModel } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { makeMessage, sleep, startFakeOpenRouter, told } from '../_helpers';
import type { Storage } from './_worker';
import { gated, STORAGES, storageOf, THREAD, tick, Worker } from './_worker';

//#region Fixtures

const MODES = [
  'next-turn',
  'next-item',
  'between-rounds',
  'interrupt',
] as const satisfies ReadonlyArray<DeliveryMode>;
const WORKERS = [
  'the same',
  'another',
] as const;
const ENDS = [
  'abort',
  'interrupt',
  'failure',
  'crash',
] as const;
/** When `m-1` is sent again: `as` is after its turn is given up, but before that has ended. */
const TIMES = [
  'before',
  'as',
  'once',
] as const;

type End = (typeof ENDS)[number];
type Time = (typeof TIMES)[number];

interface Cell {
  storage: Storage;
  end: End;
  time: Time;
  worker: (typeof WORKERS)[number];
  mode: DeliveryMode;
}

/** `storage`, whose writes of `key` wait from the first one until `release()`. `isHeld` resolves then. */
function holding(
  storage: StorageAdapter,
  key: string,
): {
  storage: StorageAdapter;
  isHeld: Promise<void>;
  release(): void;
} {
  const held = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  return {
    storage: gated(storage, async (at, next) => {
      if (at === key && next !== undefined) {
        held.resolve();
        await gate.promise;
      }
    }),
    isHeld: held.promise,
    release: gate.resolve,
  };
}

/** `storage` that calls `act` with the number of each operation, as that is asked for. */
function counting(storage: StorageAdapter, act: (now: number) => void): StorageAdapter {
  let count = 0;
  return gated(storage, () => {
    count += 1;
    act(count);
  });
}

/**
 * `kind` of storage where each read waits for `act`, once it has its value. `act` gets the number
 * of the read since `watch`.
 */
function watched(kind: Storage): {
  storage: StorageAdapter;
  watch(act?: (read: number) => Promise<void>): void;
} {
  const disk = storageOf(kind);
  assert(disk);
  let reads = 0;
  let onRead = async (_read: number): Promise<void> => undefined;
  return {
    storage: {
      ...disk,
      get: async <T>(key: string) => {
        const value = await disk.get<T>(key);
        reads += 1;
        await onRead(reads);
        return value;
      },
    },
    watch: (act = async () => undefined) => {
      reads = 0;
      onRead = act;
    },
  };
}

/** What a turn of `m-1` left on record, by how it came to rest. */
const RESTS = {
  cut: {},
  failed: {
    stopped: {
      at: 1,
      reason: 'the model is down',
    },
  },
  parked: {
    parked: {},
  },
  // With its input, so that a wake can go on with it.
  waiting: {
    parked: {},
    inputItems: [
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: 'm-1',
          },
        ],
      },
    ],
  },
} as const;
type Rest = keyof typeof RESTS;
const RESTED = [
  'cut',
  'failed',
  'parked',
] as const satisfies ReadonlyArray<Rest>;

const GIVEN_UP_BY = [
  'abort',
  'interrupt',
] as const;

type GiveUp = (typeof GIVEN_UP_BY)[number];

interface SweepCase {
  kind: Storage;
  rest: Rest;
  end: GiveUp;
  mode: DeliveryMode;
  /** What opens a turn: `m-1` brings the stored one back, `m-2` is an interrupt. */
  starter: 'm-1' | 'm-2';
}

const saveTurn = (storage: StorageAdapter, rest: Rest): Promise<void> =>
  storage.set('session:t', {
    items: [],
    turn: {
      executionId: 'run-1',
      messageIds: Array(1).fill('m-1'),
      ...RESTS[rest],
    },
  });

const product = <A, B, C>(
  as: ReadonlyArray<A>,
  bs: ReadonlyArray<B>,
  cs: ReadonlyArray<C>,
): Array<
  [
    A,
    B,
    C,
  ]
> =>
  as.flatMap((a) =>
    bs.flatMap((b) =>
      cs.map(
        (
          c,
        ): [
          A,
          B,
          C,
        ] => [
          a,
          b,
          c,
        ],
      ),
    ),
  );

/** A thread with `m-1` running on one Worker. `end()` begins to end its turn, `ended()` waits for it. */
class World {
  readonly storage: StorageAdapter | undefined;
  first: Worker;
  readonly #workers: Worker[] = [];
  #ending: Promise<unknown> = Promise.resolve();
  readonly #kind: End;

  constructor(storage: Storage | StorageAdapter, kind: End = 'abort') {
    this.storage = typeof storage === 'string' ? storageOf(storage) : storage;
    this.#kind = kind;
    this.first = this.worker();
  }

  worker(): Worker {
    const worker = new Worker(this.storage);
    this.#workers.push(worker);
    return worker;
  }

  end(): void {
    const { first } = this;
    for (const { calls } of this.#workers) {
      calls.length = 0;
    }
    const ways: Record<End, () => unknown> = {
      abort: () => {
        this.#ending = first.harness.abort(THREAD);
      },
      interrupt: () => {
        this.#ending = first.send('m-2', 'interrupt');
      },
      failure: () => first.reply(new Error('the model is down')),
      crash: () => {
        first.isDead = true;
      },
    };
    ways[this.#kind]();
  }

  async ended(): Promise<void> {
    if (!this.first.isDead) {
      this.first.reply();
      await this.#ending;
      await this.first.harness.waitForIdle();
      return;
    }
    const lease = await this.storage?.get<object>('turn-lease:t');
    await this.storage?.set('turn-lease:t', {
      ...lease,
      heldUntil: 0,
    });
    this.first = this.worker();
  }

  async status(): Promise<string> {
    const stored = await this.first.harness.getStoredThread('t').catch(() => undefined);
    return stored?.messages?.find(({ id }) => id === 'm-1')?.status ?? 'no status';
  }

  /** The turn of `m-1` waits: whoever has its answer brings it back. */
  async wakeUp(): Promise<void> {
    await this.first.harness.waitForIdle();
    await this.first.harness.wake(THREAD);
  }

  /** `once` when `m-1` was answered, in one turn; the status it has when it was not. */
  async outcome(): Promise<string> {
    for (const worker of this.#workers.filter(({ isDead }) => !isDead)) {
      worker.reply();
      await worker.harness.waitForIdle();
    }
    const runs = this.#workers.flatMap((worker) => worker.calls).filter(Boolean).length;
    const status = await this.status();
    const isAsExpected = !this.storage || runs > 0 === (status === 'answered');
    const ran = runs === 0 ? 'not run' : `run ${runs === 1 ? 'once' : `${runs} times`}`;
    return isAsExpected && (runs > 0 || !this.storage) ? ran : `${ran}, ${status}`;
  }
}

/** What becomes of `m-1`, by the rule. */
function expected({ storage, end, time, worker }: Cell): string {
  const isGivenUp = end === 'abort' || end === 'interrupt';
  if (time !== 'before') {
    return 'run once';
  }
  if (isGivenUp) {
    return storage === 'none' ? 'not run' : 'not run, dropped';
  }
  if (worker === 'another') {
    return 'run once';
  }
  // The copy went with the turn, which the next delivery brings back.
  return storage === 'none' ? 'not run' : 'not run, no status';
}

/** Which cells there are: Workers that share nothing, or no lease, do not run a thread together. */
function isCell({ storage, end, time, worker }: Cell): boolean {
  const isGivenUp = end === 'abort' || end === 'interrupt';
  if (time === 'as' && !isGivenUp) {
    return false;
  }
  if (worker === 'the same') {
    return true;
  }
  return storage === 'swap' || storage === 'guarded' || (storage === 'plain' && time === 'once');
}

const CELLS: Cell[] = STORAGES.flatMap((storage) =>
  ENDS.flatMap((end) =>
    TIMES.flatMap((time) =>
      WORKERS.flatMap((worker) =>
        MODES.map((mode) => ({
          storage,
          end,
          time,
          worker,
          mode,
        })),
      ),
    ),
  ),
).filter(isCell);

//#endregion

describe('a message sent again', () => {
  it.each(CELLS)('$storage: $time $end, to $worker Worker, $mode', async (cell) => {
    const world = new World(cell.storage, cell.end);
    await world.first.running();
    const other = cell.worker === 'another' ? world.worker() : undefined;
    other?.reply();
    const sendAgain = async (): Promise<void> => {
      await (other ?? world.first).send('m-1', cell.mode);
      await tick();
    };
    if (cell.time === 'before') {
      await sendAgain();
    }
    world.end();
    if (cell.time === 'as') {
      // Not a moment later when it is the same Worker: what was called first counts.
      if (other) {
        await tick();
      }
      await sendAgain();
    }
    await world.ended();
    if (cell.time === 'once') {
      await sendAgain();
    }
    expect(await world.outcome()).toBe(expected(cell));
  });

  /** `m-1` is cut on record, and its turn waits for the lease to resume on the `first` Worker. */
  async function aboutToResume(storage: Storage): Promise<{
    world: World;
    disk: StorageAdapter;
  }> {
    const world = new World(storage, 'crash');
    await world.first.running();
    world.end();
    await world.ended();
    const disk = world.storage;
    assert(disk);
    await disk.set('turn-lease:t', {
      term: 9,
      holder: 'another-worker',
      heldUntil: Date.now() + 200,
    });
    await world.first.send('m-1');
    await tick();
    return {
      world,
      disk,
    };
  }

  const RESUMING = (
    [
      'swap',
      'guarded',
    ] as const
  ).flatMap((storage) =>
    MODES.map((mode) => ({
      storage,
      mode,
    })),
  );

  it.each(RESUMING)('$storage: as its turn is about to resume, $mode', async ({
    storage,
    mode,
  }) => {
    const { world } = await aboutToResume(storage);
    await world.first.send('m-1', mode);
    expect(await world.outcome()).toBe('run once');
  });

  it.each(RESUMING)('$storage: ... which was aborted by then, $mode', async ({ storage, mode }) => {
    const { world } = await aboutToResume(storage);
    const aborted = world.first.harness.abort(THREAD);
    await world.first.send('m-1', mode);
    expect(await world.outcome()).toBe('run once');
    // It may wait for what was queued behind the turn, too.
    await aborted;
  });

  it.each(RESUMING)('$storage: ... and another Worker gives it up, $mode', async ({
    storage,
    mode,
  }) => {
    const { world, disk } = await aboutToResume(storage);
    await disk.set('session:t', {
      items: [],
      unanswered: Array(1).fill({
        id: 'm-1',
        status: 'dropped',
      }),
    });
    await world.first.send('m-1', mode);
    expect(await world.outcome()).toBe('run once');
  });

  it.each(RESUMING)('$storage: ... which is then aborted, $mode', async ({ storage, mode }) => {
    const { world } = await aboutToResume(storage);
    await world.first.send('m-1', mode);
    await world.first.harness.abort(THREAD);
    expect(await world.outcome()).toBe('not run, dropped');
  });

  it.each(RESUMING)('$storage: ... which is then interrupted, $mode', async ({ storage, mode }) => {
    const { world } = await aboutToResume(storage);
    await world.first.send('m-1', mode);
    await world.first.send('m-2', 'interrupt');
    // It is kept, and goes ahead of the interrupt: the model is asked about that, and answers both.
    expect(await world.outcome()).toBe('not run, answered');
  });

  it.each(MODES)('to the Worker that runs a turn another has aborted, %s', async (mode) => {
    const world = new World('guarded');
    await world.first.running();
    await world.worker().harness.abort(THREAD);
    world.first.calls.length = 0;
    await world.first.send('m-1', mode);
    // It learns of the abort by a write that storage refuses.
    world.first.reply(
      new NoeticErrorImpl({
        kind: 'cancelled',
        reason: 'The turn was cancelled.',
      }),
    );
    expect(await world.outcome()).toBe('run once');
  });

  it.each(
    STORAGES.slice(1).flatMap((storage) =>
      MODES.map((mode) => ({
        storage,
        mode,
      })),
    ),
  )('$storage: is not given up while it waits for the turn to end, $mode', async (cell) => {
    const world = new World(cell.storage);
    await world.first.running();
    world.end();
    await world.first.send('m-1', cell.mode);
    await world.first.send('m-2', 'interrupt');
    world.end();
    await world.ended();
    await world.outcome();
    // It can share the turn of `m-2`.
    expect(await world.status()).toBe('answered');
  });

  const STORED = STORAGES.slice(1);
  it.each(
    product(STORED, GIVEN_UP_BY, MODES),
  )('%s: after an %s, as its turn is still opening, %s', async (kind, end, mode) => {
    const disk = storageOf(kind);
    assert(disk);
    const { storage, isHeld, release } = holding(
      disk,
      kind === 'plain' ? 'session:t' : 'turn-lease:t',
    );
    const world = new World(storage, end);
    const sent = world.first.send('m-1');
    await isHeld;
    world.end();
    const again = world.first.send('m-1', mode);
    await tick();
    world.first.reply();
    release();
    await Promise.all([
      sent,
      again,
    ]);
    await world.ended();
    await world.outcome();
    expect(await world.status()).toBe('answered');
    // Two copies of one message would be asked in one call, or in two.
    expect(world.first.calls.length).toBeLessThanOrEqual(end === 'abort' ? 1 : 2);
  });

  it.each(
    product(STORED, RESTED, MODES),
  )('%s: after an interrupt that is to replace its %s turn, %s', async (kind, rest, mode) => {
    const world = new World(kind);
    assert(world.storage);
    await saveTurn(world.storage, rest);
    await world.first.send('m-2', 'interrupt');
    await world.first.send('m-1', mode);
    await tick();
    await world.outcome();
    expect(await world.status()).toBe('answered');
  });

  it.each(
    product(STORED, WORKERS, MODES),
  )('%s: at once after an abort of its parked turn, to %s Worker, %s', async (kind, to, mode) => {
    const world = new World(kind);
    assert(world.storage);
    await saveTurn(world.storage, 'parked');
    const other = to === 'another' ? world.worker() : world.first;
    const aborted = world.first.harness.abort(THREAD);
    if (to === 'another') {
      await aborted;
    }
    await other.send('m-1', mode);
    await aborted;
    expect(await world.outcome()).toBe('run once');
  });

  it.each(
    product(
      [
        'swap',
        'guarded',
      ] as const,
      GIVEN_UP_BY,
      [
        'a second interrupt',
        'the interrupt again',
        'an interrupt sent to a third Worker',
        'a second abort',
      ] as const,
    ),
  )('%s: waits elsewhere after an %s, and %s does not give it up', async (kind, end, second) => {
    const world = new World(kind, end);
    await world.first.running();
    world.end();
    const other = world.worker();
    await other.send('m-1');
    await tick();
    const third = world.worker();
    const seconds: Record<typeof second, () => Promise<unknown>> = {
      'a second interrupt': () => world.first.send('m-3', 'interrupt'),
      'the interrupt again': () => world.first.send('m-2', 'interrupt'),
      'an interrupt sent to a third Worker': () => third.send('m-3', 'interrupt'),
      'a second abort': () => world.first.harness.abort(THREAD),
    };
    const done = seconds[second]();
    await tick();
    world.first.reply();
    await done;
    await world.ended();
    await world.outcome();
    expect(await world.status()).toBe('answered');
  });

  it('is one message, however often it comes while the turn given up is ending', async () => {
    for (const storage of STORAGES) {
      const world = new World(storage);
      await world.first.running();
      world.end();
      for (const mode of MODES) {
        await world.first.send('m-1', mode);
      }
      await world.ended();
      expect(await world.outcome()).toBe('run once');
      expect(world.first.calls).toHaveLength(1);
    }
  });

  it('runs when it comes as its turn has failed, before that Worker is done with it', async () => {
    const storage = storageOf('swap');
    assert(storage?.swap);
    const { swap } = storage;
    const sent: Promise<void>[] = [];
    const world: World = new World({
      ...storage,
      swap: async (key, from, to) => {
        const hasSwapped = await swap(key, from, to);
        if (hasSwapped && sent.length === 0 && JSON.stringify(to).includes('"stopped"')) {
          sent.push(world.first.send('m-1'));
          await tick();
        }
        return hasSwapped;
      },
    });
    await world.first.running();
    world.first.calls.length = 0;
    world.first.reply(new Error('the model is down'));
    await world.first.harness.waitForIdle();
    await Promise.all(sent);
    expect(sent).toHaveLength(1);
    expect(await world.outcome()).toBe('run once');
  });
});

describe('a message sent again as its turn is brought back', () => {
  /** What is called, and at which storage operation after the first of them. */
  type Plan = ReadonlyArray<
    [
      number,
      GiveUp | 'again',
    ]
  >;

  /** All that is tried for one that is given up with `end`, `gap` operations apart. */
  const plansOf = (end: GiveUp, gap: number): Plan[] => {
    const other: GiveUp = end === 'abort' ? 'interrupt' : 'abort';
    const once: Plan = [
      [
        0,
        end,
      ],
      [
        gap,
        'again',
      ],
    ];
    return [
      once,
      // The opening turn may be of another that gave it up already.
      [
        [
          0,
          'again',
        ],
        [
          gap,
          end,
        ],
        [
          gap,
          'again',
        ],
      ],
      ...[
        end,
        other,
      ].flatMap((second) =>
        [
          gap,
          2 * gap,
        ].map(
          (last): Plan => [
            ...once,
            [
              gap,
              second,
            ],
            [
              last,
              'again',
            ],
          ],
        ),
      ),
    ];
  };

  /**
   * Has `starter` open a turn over the stored one, and does what `plan` says from storage
   * operation `at` on. Resolves how `m-1` stands then, unless there were not so many.
   */
  async function follow(
    { kind, rest, mode, starter }: SweepCase,
    plan: Plan,
    at: number,
  ): Promise<string | undefined> {
    const disk = storageOf(kind);
    assert(disk);
    await saveTurn(disk, rest);
    const sent: Promise<unknown>[] = [];
    const storage = counting(disk, (now) => {
      for (const [offset, what] of plan) {
        if (now === at + offset) {
          sent.push(calls[what]());
        }
      }
    });
    const { first } = new World(storage);
    const calls: Record<Plan[number][1], () => Promise<unknown>> = {
      abort: () => first.harness.abort(THREAD),
      interrupt: () => first.send(`m-${sent.length + 3}`, 'interrupt'),
      again: () => first.send('m-1', mode),
    };
    first.reply();
    await first.send(starter, starter === 'm-1' ? 'next-turn' : 'interrupt');
    await first.harness.waitForIdle();
    if (sent.length < plan.length) {
      return undefined;
    }
    await Promise.all(sent);
    await first.harness.waitForIdle();
    const stored = await first.harness.getStoredThread('t');
    return stored?.messages?.find(({ id }) => id === 'm-1')?.status ?? 'gone';
  }

  const swept = product(STORAGES.slice(1), RESTED, GIVEN_UP_BY).flatMap(([kind, rest, end]) =>
    product(
      [
        'next-turn',
        'next-item',
        'interrupt',
      ] as const,
      [
        'm-1',
        'm-2',
      ] as const,
      [
        end,
      ],
    ).map(
      ([mode, starter]): [
        SweepCase,
      ] => [
        {
          kind,
          rest,
          end,
          mode,
          starter,
        },
      ],
    ),
  );

  it.each(swept)('%j: runs, whenever it is given up', async (one) => {
    const lost: string[] = [];
    for (const gap of [
      0,
      4,
      8,
      16,
    ]) {
      for (const plan of plansOf(one.end, gap)) {
        for (let at = 1; at <= 40; at += 1) {
          const status = await follow(one, plan, at);
          if (status !== undefined && status !== 'answered') {
            lost.push(`given up at ${at}: ${JSON.stringify(plan)}: ${status}`);
          }
        }
      }
    }
    expect(lost).toEqual([]);
  });

  it.each(
    product(STORAGES.slice(1), RESTED, GIVEN_UP_BY),
  )('%s: runs, whichever read of a delivery that brings its %s turn back waits for the %s', async (kind, rest, end) => {
    /** Read `at` waits until the turn is given up on record. `m-1` is sent again after that. */
    const outcomeAt = async (at: number): Promise<string> => {
      const disk = storageOf(kind);
      assert(disk);
      await saveTurn(disk, rest);
      let reads = 0;
      const marked = Promise.withResolvers<void>();
      const world = new World(
        {
          ...gated(disk, (key, next) => {
            if (key === 'session:t' && /"sentAgain"|"dropped"/.test(JSON.stringify(next) ?? '')) {
              // It has landed by then.
              setTimeout(marked.resolve, 2);
            }
          }),
          get: async <T>(key: string) => {
            reads += 1;
            if (reads === at) {
              world.end();
              await Promise.race([
                marked.promise,
                tick(),
              ]);
            }
            return disk.get<T>(key);
          },
        },
        end,
      );
      world.first.reply();
      await world.first.send('m-1');
      const heard = await told(world.first.harness.getAgentResponse(THREAD));
      await world.first.harness.waitForIdle();
      if (reads < at) {
        return 'answered';
      }
      if (heard.includes('recovered')) {
        return heard;
      }
      await world.first.send('m-1');
      await world.ended();
      return world.status();
    };
    const all = Array.from(
      {
        length: 25,
      },
      (_, at) => at + 1,
    );
    const outcomes = await Promise.all(
      all.map((at) => outcomeAt(at).catch((error: unknown) => String(error))),
    );
    expect(outcomes.map((outcome, at) => `${at + 1}: ${outcome}`)).toEqual(
      all.map((at) => `${at}: answered`),
    );
  });
});

describe('a message sent again to the Worker that has it', () => {
  const LEASED = [
    'swap',
    'guarded',
  ] as const;
  const COPIED = [
    'next-turn',
    'next-item',
    'between-rounds',
  ] as const;

  /** A Worker's thread that keeps `m-1` for a next turn. */
  async function keeping(kind: Storage): Promise<StorageAdapter> {
    const disk = storageOf(kind);
    assert(disk);
    await disk.set('session:t', {
      items: [],
      steers: Array(1).fill({
        id: 'm-1',
        input: 'm-1',
        deliveryMode: 'next-turn',
        enqueuedAt: 1,
      }),
    });
    return disk;
  }

  /** Has the Worker start on what is kept. On D1 that takes a message, here the kept one itself. */
  const start = ({ first }: World, kind: Storage): Promise<unknown> =>
    kind === 'swap' ? first.send('m-1') : first.harness.wake(THREAD);

  it.each(
    product(STORAGES.slice(1), GIVEN_UP_BY, COPIED),
  )('%s: goes with its turn, whichever read about it that ends within, %s, %s', async (kind, end, mode) => {
    const others: string[] = [];
    let isReached = true;
    for (let at = 1; isReached; at += 1) {
      const { storage, watch } = watched(kind);
      const world = new World(storage, end);
      isReached = false;
      await world.first.running();
      watch(async (read) => {
        if (read !== at) {
          return;
        }
        isReached = true;
        world.end();
        // What ends the turn can itself wait for this read.
        await Promise.race([
          world.ended(),
          tick(),
        ]);
      });
      await world.first.send('m-1', mode);
      watch();
      const outcome = await world.outcome();
      // Unless it had so few reads.
      if (isReached && outcome !== 'not run, dropped') {
        others.push(`${at}: ${outcome}`);
      }
      expect(at).toBeLessThan(50);
    }
    expect(others).toEqual([]);
  });

  it.each(
    product(
      STORAGES.slice(1),
      [
        ...GIVEN_UP_BY,
        'abort and an interrupt',
      ] as const,
      MODES,
    ),
  )('%s: runs, whichever read about a copy sent before the %s ends after it, %s', async (kind, end, mode) => {
    /** `m-1` is sent, given up and sent again, with read `at` since the first of these held. */
    const outcomeAt = async (at: number): Promise<string> => {
      const { storage, watch } = watched(kind);
      const world = new World(storage, end === 'interrupt' ? end : 'abort');
      const gate = Promise.withResolvers<void>();
      await world.first.running();
      watch(async (read) => {
        if (read === at) {
          await gate.promise;
        }
      });
      const copy = world.first.send('m-1');
      await tick();
      world.end();
      const interrupt =
        end === 'abort and an interrupt' ? world.first.send('m-3', 'interrupt') : undefined;
      const again = world.first.send('m-1', mode);
      await tick();
      gate.resolve();
      await tick();
      await Promise.all([
        world.ended(),
        copy,
        interrupt,
        again,
      ]);
      return world.outcome();
    };
    const reads = Array.from(
      {
        length: 20,
      },
      (_, at) => at + 1,
    );
    expect(await Promise.all(reads.map(outcomeAt))).toEqual(reads.map(() => 'run once'));
  });

  it.each(
    product(
      LEASED,
      [
        'nothing',
        ...GIVEN_UP_BY,
      ] as const,
      COPIED,
    ),
  )('%s: is the kept one whose turn is being recorded, then %s, %s', async (kind, end, mode) => {
    const { storage, isHeld, release } = holding(await keeping(kind), 'session:t');
    const world = new World(storage, end === 'nothing' ? 'abort' : end);
    await start(world, kind);
    await isHeld;
    const again = world.first.send('m-1', mode);
    await tick();
    if (end !== 'nothing') {
      world.end();
    }
    await tick();
    release();
    await again;
    if (end !== 'nothing') {
      await world.ended();
    }
    expect(await world.outcome()).toBe(end === 'nothing' ? 'run once' : 'not run, dropped');
  });

  it('runs after an abort whose mark reached the lease last', async () => {
    const disk = storageOf('guarded');
    assert(disk);
    const { swap, swapGuarded } = disk;
    assert(swap && swapGuarded);
    const beSlow = async (key: string, value: unknown): Promise<void> => {
      if (key === 'turn-lease:t' && JSON.stringify(value).includes('"cancelled"')) {
        await sleep(50);
      }
    };
    const world = new World({
      ...disk,
      swap: async (key, from, to) => {
        await beSlow(key, to);
        return swap(key, from, to);
      },
      swapGuarded: async (write) => {
        await beSlow(write.key, write.next);
        return swapGuarded(write);
      },
    });
    await world.first.running();
    world.end();
    await world.ended();
    await world.first.send('m-1');
    expect(await world.outcome()).toBe('run once');
  });

  it.each(
    LEASED,
  )('%s: does not come back when it was kept and its start is aborted', async (kind) => {
    const disk = await keeping(kind);
    await disk.set('turn-lease:t', {
      term: 9,
      holder: 'another-worker',
      heldUntil: Date.now() + 1e6,
    });
    const world = new World(disk);
    world.first.reply();
    await start(world, kind);
    await tick();
    expect(world.first.harness.getStatus(THREAD).kind).toBe('generating');
    await world.first.harness.abort(THREAD);
    await disk.set('turn-lease:t', {
      term: 9,
      holder: 'another-worker',
      heldUntil: 0,
    });
    await world.first.harness.wake(THREAD);
    await world.first.harness.waitForIdle();
    await world.first.send('m-3');
    await world.first.harness.waitForIdle();
    expect(world.first.input).toContain('"m-3"');
    expect(world.first.input).not.toContain('"m-1"');
    expect(await world.outcome()).toBe('not run, dropped');
  });
});

describe('an interrupt', () => {
  it.each([
    ...STORAGES,
  ])('%s: that was queued to wait its turn stops the running one, and runs once', async (kind) => {
    const world = new World(kind);
    await world.first.running();
    await world.first.send('m-3');
    await world.first.send('m-3', 'interrupt');
    expect(world.first.harness.getStatus(THREAD).kind).toBe('aborting');
    world.first.reply();
    await world.first.harness.waitForIdle();
    expect(world.first.calls).toHaveLength(2);
    expect(world.first.input.split('"m-3"')).toHaveLength(2);
    if (world.storage) {
      const stored = await world.first.harness.getStoredThread('t');
      expect(stored?.messages).toEqual([
        expect.objectContaining({
          id: 'm-3',
          status: 'answered',
        }),
        expect.objectContaining({
          id: 'm-1',
          status: 'dropped',
        }),
      ]);
    }
  });

  it.each(
    product(
      [
        'swap',
        'guarded',
      ] as const,
      [
        'before its turn opens',
        'as its turn opens',
      ] as const,
      MODES.slice(0, 3),
    ),
  )('%s: leaves what is sent after it %s, though that began elsewhere before it could, %s', async (kind, how, mode) => {
    const world = new World(kind);
    const { first, storage } = world;
    assert(storage);
    const lease = {
      term: 9,
      holder: 'another-worker',
      heldUntil: Date.now() + 1e6,
    };
    await storage.set('turn-lease:t', lease);
    first.reply();
    // The other Worker starts on `m-1`, which the thread had kept.
    const begin = (): Promise<void> => saveTurn(storage, 'waiting');
    if (how === 'as its turn opens') {
      await first.send('m-0');
      const interrupt = first.send('m-2', 'interrupt');
      await first.send('m-1', mode);
      await interrupt;
      await begin();
    } else {
      await first.send('m-2', 'interrupt');
      await tick();
      await begin();
      await first.send('m-1', mode);
    }
    await storage.set('turn-lease:t', {
      ...lease,
      heldUntil: 0,
    });
    await world.wakeUp();
    expect(await world.outcome()).toBe('run once');
    expect(await world.status()).toBe('answered');
  });

  it.each(
    product(
      [
        'swap',
        'guarded',
      ] as const,
      [
        'm-2',
      ] as const,
      MODES.slice(0, 3),
    ),
  )('%s: leaves what opens a turn with it, though that began elsewhere before %s could, %s', async (kind, interrupt, mode) => {
    const disk = storageOf(kind);
    assert(disk);
    const { storage, isHeld, release } = holding(disk, 'turn-lease:t');
    const world = new World(storage);
    const { first } = world;
    first.reply();
    const sent = [
      first.send('m-0'),
    ];
    await isHeld;
    // Both wait for the turn of `m-0` to end, and the next takes both.
    sent.push(first.send(interrupt, 'interrupt'), first.send('m-1', mode));
    await tick();
    await saveTurn(disk, 'waiting');
    release();
    await Promise.all(sent);
    await world.wakeUp();
    expect(await world.outcome()).toBe('run once');
    expect(await world.status()).toBe('answered');
  });

  it.each(
    product(
      [
        'swap',
        'guarded',
      ] as const,
      [
        'for the first time',
        'and has an older copy here',
      ] as const,
      MODES,
    ),
  )(
    '%s: leaves what is sent as it opens behind a turn that began elsewhere since, %s, %s',
    async (kind, how, mode) => {
      const outcomes: string[] = [];
      let isSent = true;
      // `m-1` is sent at each storage operation of the turn that `m-2` opens, until that is over.
      for (let at = 1; isSent; at += 1) {
        const disk = storageOf(kind);
        assert(disk);
        const lease = holding(disk, 'turn-lease:t');
        let isOpening = false;
        let sending: Promise<unknown> | undefined;
        let count = 0;
        const world = new World(
          gated(lease.storage, () => {
            count += isOpening ? 1 : 0;
            if (count === at && isOpening) {
              isOpening = false;
              sending = first.send('m-1', mode);
            }
          }),
        );
        const { first } = world;
        first.reply();
        const sent = [
          first.send('m-0'),
        ];
        await lease.isHeld;
        if (how === 'and has an older copy here') {
          sent.push(first.send('m-1'));
        }
        sent.push(first.send('m-2', 'interrupt'));
        await tick();
        // The other Worker ran `m-1`, which the thread had kept.
        await saveTurn(disk, 'waiting');
        isOpening = true;
        lease.release();
        await Promise.all(sent);
        await first.harness.waitForIdle();
        isOpening = false;
        await world.wakeUp();
        const outcome = await world.outcome();
        isSent = sending !== undefined;
        // Rejects when its sender was refused.
        await sending;
        if (isSent) {
          const times = first.input.split('"m-1"').length - 1;
          outcomes.push(`${at}: ${outcome}, said ${times}`);
        }
      }
      expect(outcomes.length).toBeGreaterThan(5);
      // One `answered` without a run of its own was in a turn with others.
      expect(
        outcomes.filter((outcome) => !/(run once|not run, answered), said 1$/.test(outcome)),
      ).toEqual([]);
    },
    2e4,
  );

  // It was not sent for that turn (spec 08 § Delivery Modes).
  it.each(
    product(
      [
        'swap',
        'guarded',
      ] as const,
      [
        'before the interrupt opens',
        'after that',
      ] as const,
      MODES,
    ),
  )('%s: leaves a turn that began elsewhere since, when its message is sent again to a third Worker %s, %s', async (kind, when, mode) => {
    const disk = storageOf(kind);
    assert(disk);
    const lease = holding(disk, 'turn-lease:t');
    const world = new World(lease.storage);
    const { first } = world;
    first.reply();
    // It waits for the lease, and there is no turn yet that it could mark.
    await first.send('m-2', 'interrupt');
    await lease.isHeld;
    await saveTurn(disk, 'parked');
    const third = world.worker();
    third.reply();
    if (when === 'before the interrupt opens') {
      // The parked turn has `m-1`: a copy, which leaves nothing in storage.
      await third.send('m-1', mode);
      expect(await disk.get('session:t')).toHaveProperty('turn.messageIds', [
        'm-1',
      ]);
    }
    lease.release();
    if (when === 'after that') {
      await first.harness.waitForIdle();
      expect(await disk.get('session:t')).toHaveProperty('turn.executionId', 'run-1');
      await third.send('m-1', mode);
    }
    await world.wakeUp();
    expect(await world.outcome()).toBe('run once');
    // The interrupt waited for it, and had its own turn then.
    expect(first.input + third.input).toContain('"m-2"');
  });

  it.each([
    'swap',
    'guarded',
  ] as const)('%s: spares nothing that storage refused, which runs when it is sent again', async (kind) => {
    const disk = storageOf(kind);
    assert(disk);
    const lease = holding(disk, 'turn-lease:t');
    let isDown = false;
    const world = new World(
      gated(lease.storage, () => {
        if (isDown) {
          throw new Error('storage is down');
        }
      }),
    );
    const { first } = world;
    first.reply();
    await saveTurn(disk, 'parked');
    await first.send('m-2', 'interrupt');
    await lease.isHeld;
    isDown = true;
    await expect(first.send('m-1')).rejects.toThrow('storage is down');
    isDown = false;
    lease.release();
    expect(await world.outcome()).toBe('not run, dropped');
    await first.send('m-1');
    expect(await world.outcome()).toBe('run once');
  });

  it('that comes again as its turn waits for the lease leaves those that share the turn', async () => {
    const world = new World('swap');
    assert(world.storage);
    const { first } = world;
    await first.send('m-0');
    await tick();
    await world.storage.set('turn-lease:t', {
      term: 9,
      holder: 'another-worker',
      heldUntil: Date.now() + 200,
    });
    await first.send('m-2', 'interrupt');
    await first.send('m-1');
    first.reply();
    await tick();
    expect(first.harness.getStatus(THREAD).kind).toBe('generating');
    await first.send('m-2', 'interrupt');
    expect(await world.outcome()).not.toContain('dropped');
    expect(await world.status()).toBe('answered');
  });
});

describe('a message sent again as its Worker closes a turn that was aborted elsewhere', () => {
  // Only `swapGuarded` can tell the Worker that runs a turn that another one aborted it.
  it('runs, at whatever storage operation it comes', async () => {
    const outcomes: string[] = [];
    let isSent = true;
    for (let at = 1; isSent; at += 1) {
      let isEnding = false;
      let sending: Promise<unknown> | undefined;
      let count = 0;
      const world = new World(
        gated(storageOf('guarded'), () => {
          count += isEnding ? 1 : 0;
          if (isEnding && count === at) {
            isEnding = false;
            sending = first.send('m-1');
          }
        }),
      );
      const { first } = world;
      await first.running();
      await world.worker().harness.abort(THREAD);
      first.calls.length = 0;
      isEnding = true;
      // It learns of the abort by a write that storage refuses.
      first.reply(
        new NoeticErrorImpl({
          kind: 'cancelled',
          reason: 'The turn was cancelled.',
        }),
      );
      await first.harness.waitForIdle();
      isEnding = false;
      isSent = sending !== undefined;
      await sending;
      const outcome = await world.outcome();
      if (isSent) {
        outcomes.push(`${at}: ${outcome}`);
      }
    }
    expect(outcomes.length).toBeGreaterThan(5);
    expect(outcomes.filter((outcome) => !outcome.endsWith(': run once'))).toEqual([]);
  }, 2e4);
});

describe('a copy that waits here while another Worker runs its turn', () => {
  const send = (harness: AgentHarness, messageId: string, deliveryMode: DeliveryMode) =>
    harness.execute(messageId, {
      ...THREAD,
      messageId,
      deliveryMode,
    });

  /**
   * Has `harness` open a turn of `m-0`, and wait for the lease of another Worker, which runs a
   * turn of `m-1` and `m-2`. Does `act`, and then the other leaves the thread as `after` says.
   */
  async function whileWaiting({
    harness,
    storage,
    act,
    after,
  }: {
    harness: AgentHarness;
    storage: StorageAdapter;
    act: () => Promise<void>;
    after: object;
  }): Promise<void> {
    const lease = {
      term: 9,
      holder: 'another-worker',
    };
    await storage.set('turn-lease:t', {
      ...lease,
      heldUntil: Date.now() + 5e3,
    });
    await storage.set('session:t', {
      items: [],
      turn: {
        executionId: 'run-1',
        messageIds: 'm-1 m-2'.split(' '),
      },
    });
    await send(harness, 'm-0', 'next-turn');
    await tick();
    await act();
    await storage.set('session:t', {
      items: [],
      ...after,
    });
    await storage.set('turn-lease:t', {
      ...lease,
      heldUntil: 0,
    });
    await harness.waitForIdle();
  }

  it('is not taken as a steer once that turn has answered it', async () => {
    const storage = storageOf('guarded');
    assert(storage);
    const server = startFakeOpenRouter(() => [
      makeMessage('assistant', 'done'),
    ]);
    // Steers are taken by the model loop itself.
    const harness = new AgentHarness({
      name: 'worker',
      params: {},
      agentGraph: callModel<ContextData, string, string>({
        id: 'agent',
        model: 'test/model',
      }),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: server.baseUrl,
      },
      environment: {
        storage: {
          adapter: storage,
        },
      },
    });
    await whileWaiting({
      harness,
      storage,
      act: () => send(harness, 'm-1', 'between-rounds'),
      after: {
        done: Array(1).fill({
          messageIds: 'm-1 m-2'.split(' '),
          text: 'done',
          executionId: 'run-1',
        }),
      },
    });
    server.stop();
    const asked = JSON.stringify(server.rounds.map(({ input }) => input));
    expect(asked).toContain('"m-0"');
    expect(asked).not.toContain('"m-1"');
  });

  it('does not replace that turn, as the interrupt it was, for the messages it waits with', async () => {
    const { first, storage } = new World('guarded');
    assert(storage);
    first.reply();
    await whileWaiting({
      harness: first.harness,
      storage,
      act: async () => {
        await first.send('m-3');
        await first.send('m-1', 'interrupt');
      },
      after: {
        turn: {
          executionId: 'run-1',
          messageIds: 'm-1 m-2'.split(' '),
          parked: {},
        },
      },
    });
    const stored = await first.harness.getStoredThread('t');
    expect(JSON.stringify(stored?.messages ?? [])).not.toContain('"m-1"');
    expect(stored?.messages?.find(({ id }) => id === 'm-3')?.status).not.toBe('dropped');
  });
});

describe('whoever waits for the answer to a message that is given up', () => {
  it('is told, when it was kept and its delivery is aborted as it opens', async () => {
    const disk = storageOf('guarded');
    assert(disk);
    await disk.set('session:t', {
      items: [],
      steers: Array(1).fill({
        id: 'm-1',
        input: 'm-1',
        deliveryMode: 'next-turn',
        enqueuedAt: 1,
      }),
    });
    const { storage, isHeld, release } = holding(disk, 'turn-lease:t');
    const { first } = new World(storage);
    await first.harness.wake(THREAD);
    const answer = told(first.harness.getAgentResponse(THREAD));
    await isHeld;
    const aborted = first.harness.abort(THREAD);
    await tick();
    release();
    await aborted;
    expect(await answer).toContain('Cancelled');
    // Also who asks only then.
    expect(await told(first.harness.getAgentResponse(THREAD))).toContain('Cancelled');
  });

  it.each([
    'cut',
    'parked',
  ] as const)('is told by the wake of a %s turn that another Worker aborted', async (rest) => {
    const storage = storageOf('guarded');
    assert(storage);
    const { first } = new World(storage);
    first.reply();
    // What the Worker answered before is no answer to this.
    await first.send('m-0');
    await first.harness.waitForIdle();
    await saveTurn(storage, rest);
    await storage.set('turn-lease:t', {
      term: 9,
      holder: 'another-worker',
      heldUntil: Date.now() + 100,
    });
    await first.harness.wake({
      ...THREAD,
      executionId: 'run-1',
    });
    const answer = told(first.harness.getAgentResponse(THREAD));
    await tick();
    await storage.set('turn-lease:t', {
      term: 9,
      holder: 'another-worker',
      heldUntil: 0,
      cancelled: {
        executionId: 'run-1',
      },
    });
    expect(await answer).toContain('Cancelled');
  });

  it('can read at once that an abort dropped the turn an earlier Worker left', async () => {
    const world = new World('guarded');
    assert(world.storage);
    await saveTurn(world.storage, 'cut');
    await world.first.harness.abort(THREAD);
    expect(await world.status()).toBe('dropped');
  });
});
