/**
 * `waitForIdle()` waits for every message sent so far: one still being prepared, one on its
 * way to the queue, and one queued behind a turn (spec 08 § Sessions and the Message Queue).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { ContextData, StorageAdapter } from '@noetic-tools/types';
import { isNoeticConfigError } from '@noetic-tools/types';
import { runCode } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { makeMessage } from '../_helpers';
import { textOf } from './_items';
import {
  allow,
  durable,
  park,
  sentTexts,
  stopServers,
  THREAD,
  twoHolds,
  within,
} from './_two-holds';

//#region Helpers

const STORAGES: Record<string, () => StorageAdapter | undefined> = {
  'without storage': () => undefined,
  'without leases': () => createInMemoryStorage(),
  'with leases': durable,
};

type Turn = (harness: AgentHarness) => Promise<void>;

/** A harness that notes the last words sent to each turn that ended, once `turn` has run in it. */
function recording(storage: StorageAdapter | undefined, turn: Turn = async () => {}) {
  const ended: string[] = [];
  const harness: AgentHarness = new AgentHarness({
    name: 'idle',
    params: {},
    ...(storage
      ? {
          environment: {
            storage: {
              adapter: storage,
            },
          },
        }
      : {}),
    agentGraph: runCode<ContextData, string, string>({
      id: 'turn',
      execute: async (_input, ctx) => {
        const last = ctx.itemLog.items.at(-1);
        try {
          await turn(harness);
        } finally {
          ended.push(last ? textOf(last) : '');
        }
        return 'done';
      },
    }),
  });
  return {
    harness,
    ended,
  };
}

/** A turn that waits for `release()`. */
function gate() {
  const started = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  return {
    started: started.promise,
    release: open.resolve,
    turn: async (): Promise<void> => {
      started.resolve();
      await open.promise;
    },
  };
}

/** `memory`, with every read taking real time. */
function slow(memory: StorageAdapter): StorageAdapter {
  return {
    ...memory,
    get: async (key) => {
      await Bun.sleep(1);
      return memory.get(key);
    },
  };
}

//#endregion

afterEach(stopServers);

describe.each(Object.entries(STORAGES))('waitForIdle(), %s', (_name, storage) => {
  for (const fails of [
    false,
    true,
  ]) {
    it(`does not resolve between two turns, the first ${fails ? 'failed' : 'finished'}`, async () => {
      const first = gate();
      const { harness, ended } = recording(storage(), async () => {
        await first.turn();
        if (fails && ended.length === 0) {
          throw new Error('no');
        }
      });
      await harness.execute('one', THREAD);
      await first.started;
      await harness.execute('two', THREAD);
      first.release();
      // Asked at each step of the first turn's end and the second's start.
      const seen: Array<Promise<number>> = [];
      for (let step = 0; step < 200 && ended.length < 2; step += 1) {
        seen.push(harness.waitForIdle().then(() => ended.length));
        await Promise.resolve();
      }
      expect(new Set(await Promise.all(seen))).toEqual(
        new Set([
          2,
        ]),
      );
    });
  }

  it('waits for messages sent just before it', async () => {
    const { harness, ended } = recording(storage());
    const sent = [
      harness.execute(makeMessage('user', 'one'), THREAD),
      harness.execute('two', THREAD),
      harness.execute('three', {
        threadId: 'other',
      }),
    ];
    await harness.waitForIdle();
    expect(ended).toContain('two');
    expect(ended).toContain('three');
    await Promise.all(sent);
  });

  it('resolves when a message is refused before it is queued, and waits for the next', async () => {
    const { harness, ended } = recording(storage());
    const refused = harness.execute('', THREAD).catch((error: unknown) => error);
    const sent = harness.execute('next', THREAD);
    await within(harness.waitForIdle(), 'waitForIdle()');
    expect(ended).toEqual([
      'next',
    ]);
    expect(isNoeticConfigError(await refused)).toBe(true);
    await sent;
  });

  it('runs what is queued behind an aborted turn, then resolves', async () => {
    const first = gate();
    const { harness, ended } = recording(storage(), first.turn);
    await harness.execute('one', THREAD);
    await first.started;
    await harness.execute('two', THREAD);
    const aborted = harness.abort(THREAD);
    const idle = harness.waitForIdle();
    first.release();
    await within(idle, 'waitForIdle()');
    expect(ended.at(-1)).toBe('two');
    await aborted;
    await within(harness.waitForIdle(), 'waitForIdle() on a harness at rest');
  });

  it('resolves during and after close()', async () => {
    const first = gate();
    const { harness, ended } = recording(storage(), first.turn);
    await harness.execute('one', THREAD);
    await first.started;
    await harness.execute('two', THREAD);
    const closed = harness.close();
    const idle = harness.waitForIdle();
    first.release();
    await within(closed, 'close()');
    await within(idle, 'waitForIdle()');
    expect(ended).toEqual([
      'one',
      'two',
    ]);
    await within(harness.waitForIdle(), 'waitForIdle() on a closed harness');
  });
});

describe('waitForIdle() on durable storage', () => {
  it('waits for a message that storage holds up', async () => {
    const { harness, ended } = recording(slow(durable()));
    const sent = harness.execute('one', THREAD);
    await harness.waitForIdle();
    expect(ended).toEqual([
      'one',
    ]);
    await sent;
  });

  it('resolves when a queued message fails before its turn starts', async () => {
    const memory = durable();
    let isDown = false;
    const first = gate();
    const { harness, ended } = recording(
      {
        ...memory,
        get: async (key) => {
          if (isDown) {
            throw new Error('storage is down');
          }
          return memory.get(key);
        },
      },
      first.turn,
    );
    await harness.execute('one', THREAD);
    await first.started;
    await harness.execute('two', THREAD);
    isDown = true;
    first.release();
    await within(harness.waitForIdle(), 'waitForIdle()');
    expect(ended).toEqual([
      'one',
    ]);
    expect(harness.getQueueSize(THREAD)).toBe(0);
  });

  it('resolves while a turn is parked with messages kept behind it', async () => {
    const { server, open } = twoHolds();
    const harness = open(durable());
    await park(harness);
    const sent = harness.execute('kept', THREAD);
    await within(harness.waitForIdle(), 'waitForIdle()');
    await sent;
    expect(await harness.pending(THREAD)).toHaveLength(2);
    expect(server.rounds).toHaveLength(1);
    await harness.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    );
    await within(harness.waitForIdle(), 'waitForIdle()');
    expect(sentTexts(server)).toEqual([
      'start',
      'kept',
    ]);
  });

  for (const [when, before] of [
    [
      'before the message is sent',
      true,
    ],
    [
      'while the message is prepared',
      false,
    ],
  ] as const) {
    it(`waits for a message held up by a forget that began ${when}`, async () => {
      const { harness, ended } = recording(slow(durable()));
      await harness.execute('old', THREAD);
      await harness.waitForIdle();
      const work: Array<Promise<unknown>> = [];
      if (before) {
        work.push(harness.forget(THREAD));
      }
      work.push(harness.execute(makeMessage('user', 'new'), THREAD));
      if (!before) {
        await Promise.resolve();
        work.push(harness.forget(THREAD));
      }
      await within(harness.waitForIdle(), 'waitForIdle()');
      expect(ended).toEqual([
        'old',
        'new',
      ]);
      await Promise.all(work);
    });
  }

  it('waits for a steer that wakes a parked turn', async () => {
    const { server, open } = twoHolds();
    const harness = open(slow(durable()), 0, {
      steerWhileHeld: 'apply',
    });
    await park(harness);
    const sent = harness.execute('steer', {
      ...THREAD,
      deliveryMode: 'between-rounds',
    });
    await within(harness.waitForIdle(), 'waitForIdle()');
    expect(sentTexts(server)).toEqual([
      'start',
      'steer',
    ]);
    await sent;
  });

  for (const text of [
    undefined,
    'next',
  ]) {
    it(`waits for the turn a decision ${text ? 'with a message ' : ''}wakes`, async () => {
      const { runs, open } = twoHolds();
      const harness = open(slow(durable()));
      await park(harness);
      const sent = harness.execute(
        [
          allow('a'),
          allow('b'),
          ...(text
            ? [
                makeMessage('user', text),
              ]
            : []),
        ],
        THREAD,
      );
      await within(harness.waitForIdle(), 'waitForIdle()');
      expect(runs).toEqual([
        'a',
        'b',
      ]);
      await sent;
    });
  }

  /**
   * Has `send` called as the harness makes its storage operation number `at` from the
   * write that parks its first turn on. Resolves false once there is no such operation.
   */
  async function sentWhileParking(
    at: number,
    {
      memory,
      open,
      send,
    }: {
      memory: StorageAdapter;
      open: ReturnType<typeof twoHolds>['open'];
      send: (harness: AgentHarness) => Promise<void>;
    },
  ): Promise<boolean> {
    let operations = 0;
    let sent: Promise<void> | undefined;
    const reached = Promise.withResolvers<void>();
    const count = (key: string, next?: unknown): void => {
      const isParking = key === 'session:t' && JSON.stringify(next)?.includes('"parked"');
      operations += operations > 0 || isParking ? 1 : 0;
      if (operations === at && !sent) {
        sent = send(harness);
        reached.resolve();
      }
    };
    const harness: AgentHarness = open(
      {
        ...memory,
        getMany: undefined,
        get: async (key) => {
          count(key);
          return memory.get(key);
        },
        swap: async (key, prev, next) => {
          count(key, next);
          return (await memory.swap?.(key, prev, next)) ?? false;
        },
        swapGuarded: async (write) => {
          count(write.key, write.next);
          return (await memory.swapGuarded?.(write)) ?? false;
        },
      },
      0,
      {
        steerWhileHeld: 'apply',
      },
    );
    await harness.execute('start', THREAD);
    await within(
      Promise.race([
        reached.promise,
        harness.waitForIdle(),
      ]),
      `the park (${at})`,
    );
    if (!sent) {
      return false;
    }
    await sent;
    await within(harness.waitForIdle(), `waitForIdle() (${at})`);
    return true;
  }

  it('waits for the turn when a steer came as it was being parked', async () => {
    let at = 1;
    for (; at < 50; at += 1) {
      const { server, open } = twoHolds();
      const wasSent = await sentWhileParking(at, {
        memory: slow(durable()),
        open,
        send: (harness) =>
          harness.execute('steer', {
            ...THREAD,
            deliveryMode: 'between-rounds',
          }),
      });
      if (!wasSent) {
        break;
      }
      expect([
        at,
        ...sentTexts(server),
      ]).toEqual([
        at,
        'start',
        'steer',
      ]);
    }
    expect(at).toBeGreaterThan(5);
  }, 2e4);

  it('waits for the turn when a host that died took its decisions as it was being parked', async () => {
    let at = 1;
    let resumed = 0;
    for (; at < 50; at += 1) {
      const { runs, open } = twoHolds();
      const memory = durable();
      const answered = Promise.withResolvers<void>();
      // It dies before it can go on with the turn itself.
      const other = open({
        ...memory,
        swap: async (key, prev, next) => {
          if (key === 'turn-lease:t') {
            answered.resolve();
            return new Promise<never>(() => {});
          }
          return (await memory.swap?.(key, prev, next)) ?? false;
        },
      });
      const wasSent = await sentWhileParking(at, {
        memory: slow(memory),
        open,
        send: async () => {
          const taken = other.execute(
            [
              allow('a'),
              allow('b'),
            ],
            THREAD,
          );
          await Promise.race([
            taken,
            answered.promise,
          ]);
        },
      });
      if (!wasSent) {
        break;
      }
      const atIdle = runs.length;
      await Bun.sleep(30);
      expect([
        at,
        runs.length,
      ]).toEqual([
        at,
        atIdle,
      ]);
      resumed += atIdle > 0 ? 1 : 0;
    }
    expect(at).toBeGreaterThan(5);
    expect(resumed).toBeGreaterThan(0);
  }, 2e4);

  it('waits for a decided turn while a wake time listener is still being told', async () => {
    const { runs, open } = twoHolds();
    const harness = open(durable());
    await park(harness);
    const told = Promise.withResolvers<void>();
    harness.onWakeTimeChange(async () => {
      told.resolve();
      await Bun.sleep(20);
    });
    const sent = harness.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    );
    await told.promise;
    await within(harness.waitForIdle(), 'waitForIdle()');
    expect(runs).toEqual([
      'a',
      'b',
    ]);
    await sent;
  });
});

it('can be awaited in a run() the host started, while threads have messages', async () => {
  const { harness, ended } = recording(durable());
  const sent = harness.execute('one', THREAD);
  const seen = await within(
    harness.run(
      runCode<ContextData, string, number>({
        id: 'host-run',
        execute: async () => {
          await harness.waitForIdle();
          return ended.length;
        },
      }),
      '',
      harness.createContext(),
    ),
    'the run',
  );
  expect(seen).toBe(1);
  await sent;
});
