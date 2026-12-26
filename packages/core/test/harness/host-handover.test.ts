/**
 * A thread that two hosts share, as one takes its turn over from the other
 * (spec 23 § One writer per turn, § A message for a parked thread).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { SessionRecord } from '../../src/runtime/durable/session-store';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import {
  allow,
  durable,
  park,
  sentTexts,
  stopServers,
  THREAD,
  twoHolds,
  userText,
  within,
} from './_two-holds';

//#region Fixtures

const RECORD = 'session:t';
const LEASE = 'turn-lease:t';

/** One host's own way to storage: its writes can be held up, and it can lose its connection. */
function connection(
  storage: StorageAdapter,
  {
    beforeSwap = async () => {},
  }: {
    beforeSwap?: (key: string, next: unknown) => Promise<void>;
  } = {},
) {
  let isDown = false;
  const reach = async (): Promise<void> => {
    if (isDown) {
      await new Promise<never>(() => {});
    }
  };
  const adapter: StorageAdapter = {
    async get(key) {
      await reach();
      return storage.get(key);
    },
    async set(key, value) {
      await reach();
      await storage.set(key, value);
    },
    async delete(key) {
      await reach();
      await storage.delete(key);
    },
    async list(prefix) {
      await reach();
      return storage.list(prefix);
    },
    async swap(key, prev, next) {
      await reach();
      await beforeSwap(key, next);
      return (await storage.swap?.(key, prev, next)) ?? false;
    },
    async swapGuarded(write) {
      await reach();
      await beforeSwap(write.key, write.next);
      return (await storage.swapGuarded?.(write)) ?? false;
    },
  };
  return {
    adapter,
    cut: () => {
      isDown = true;
    },
  };
}

async function recordOf(storage: StorageAdapter): Promise<SessionRecord | null> {
  return storage.get<SessionRecord>(RECORD);
}

/** What a host on another flow version leaves of a turn it could not go on with. */
async function stick(storage: StorageAdapter): Promise<void> {
  const record = await recordOf(storage);
  await storage.set(RECORD, {
    ...record,
    turn: {
      ...record?.turn,
      parked: undefined,
      stuck: {
        path: '/x',
        from: 'v1',
        to: 'v2',
      },
    },
  });
}

/** Resolves once `check` holds. */
async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const giveUpAt = Date.now() + 5e3;
  while (!(await check())) {
    if (Date.now() > giveUpAt) {
      expect.unreachable(`${what} did not happen`);
    }
    await Bun.sleep(5);
  }
}

const LEASE_CONFIG = {
  ttlMs: 400,
  waitMs: 1e4,
};

afterEach(stopServers);

//#endregion

describe('a message sent with a decision', () => {
  for (const deliveryMode of [
    'next-turn',
    'between-rounds',
    'interrupt',
  ] as const) {
    it(`waits for the decided turn (${deliveryMode}) though the host that resumed it died`, async () => {
      const { server, runs, open } = twoHolds(async () => {
        if (runs.length === 1) {
          // The host that resumed the turn dies in the tool.
          dying.cut();
          await new Promise<never>(() => {});
        }
      });
      const storage = durable();
      const dying = connection(storage);
      const second = open(dying.adapter, 300, {
        lease: {
          ...LEASE_CONFIG,
          holder: 'second',
        },
      });
      const first = open(storage, 300, {
        lease: {
          ...LEASE_CONFIG,
          holder: 'first',
        },
      });
      await second.execute('start', THREAD);
      await until(async () => (await first.pending(THREAD)).length === 2, 'the hold');
      await first.execute(
        [
          allow('a'),
          allow('b'),
          userText('hurry'),
        ],
        {
          ...THREAD,
          deliveryMode,
        },
      );
      await until(() => runs.length === 1, 'the resume');
      await within(first.waitForIdle(), 'the thread', 8e3);
      expect(runs).toEqual([
        'a',
        'a',
        'b',
      ]);
      expect(sentTexts(server)).toEqual([
        'start',
        'hurry',
      ]);
    });
  }
});

describe('a message kept for a parked turn', () => {
  it('runs though it was kept just as another host resumed the turn', async () => {
    const { server, open } = twoHolds();
    const storage = durable();
    let isResuming = false;
    const resuming = connection(storage, {
      beforeSwap: async (key, next) => {
        const turn = key === RECORD ? frameworkCast<SessionRecord>(next).turn : undefined;
        if (!isResuming || !turn || turn.parked) {
          return;
        }
        // The resume has read what is kept, and has not claimed the turn yet.
        isResuming = false;
        await first.execute('hurry', THREAD);
      },
    });
    const first = open(storage);
    const second = open(resuming.adapter);
    await park(first);
    await second.execute(allow('a'), THREAD);
    await second.waitForIdle();
    isResuming = true;
    await second.execute(allow('b'), THREAD);
    await within(second.waitForIdle(), 'the thread');
    expect(sentTexts(server)).toEqual([
      'start',
      'hurry',
    ]);
    expect((await recordOf(storage))?.steers ?? []).toEqual([]);
  });

  it('runs before one sent once the host that resumed the turn died', async () => {
    const { server, runs, open } = twoHolds(async () => {
      dying.cut();
      await new Promise<never>(() => {});
    });
    const storage = durable();
    const dying = connection(storage);
    const first = open(storage, 0, {
      lease: LEASE_CONFIG,
    });
    const second = open(dying.adapter, 0, {
      lease: LEASE_CONFIG,
    });
    await park(first);
    await first.execute('older', THREAD);
    void second.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    );
    await until(() => runs.length === 1, 'the resume');
    await first.execute('newer', THREAD);
    await within(first.waitForIdle(), 'the thread', 8e3);
    expect(sentTexts(server)).toEqual([
      'older',
      'newer',
    ]);
  });

  it('runs before one that was opening its turn as the kept turn was abandoned', async () => {
    const { server, open } = twoHolds();
    const storage = durable();
    let isOpening = false;
    const slow = connection(storage, {
      beforeSwap: async (key) => {
        if (key !== LEASE || !isOpening) {
          return;
        }
        isOpening = false;
        await harness.execute(
          {
            type: 'noetic:decision',
            action: 'abandon',
          },
          THREAD,
        );
      },
    });
    const harness = open(slow.adapter);
    await park(harness);
    await harness.execute('older', THREAD);
    await stick(storage);
    isOpening = true;
    await harness.execute('newer', THREAD);
    await within(harness.waitForIdle(), 'the thread');
    expect(sentTexts(server)).toEqual([
      'older',
      'newer',
    ]);
    expect((await recordOf(storage))?.steers ?? []).toEqual([]);
  });
});

describe('a message for a thread another host has', () => {
  it('waits for its turn when both hosts found the thread free', async () => {
    const { server, open } = twoHolds();
    const storage = durable();
    let isRacing = true;
    const slow = connection(storage, {
      beforeSwap: async (key) => {
        if (key === LEASE && isRacing) {
          isRacing = false;
          await fast.execute('from the winner', THREAD);
          await until(async () => (await recordOf(storage))?.turn !== undefined, 'the other turn');
        }
      },
    });
    const fast = open(storage, 6e4);
    const loser = open(slow.adapter, 6e4);
    await loser.execute('from the loser', THREAD);
    await until(async () => (await fast.pending(THREAD)).length === 2, 'the hold');
    await fast.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    );
    await within(loser.waitForIdle(), 'the thread');
    expect(sentTexts(server)).toEqual([
      'from the winner',
      'from the loser',
    ]);
  });

  it('is not taken by the turn there as well when it is a steer', async () => {
    const { server, open } = twoHolds();
    const storage = durable();
    const busy = open(storage, 6e4);
    const waiting = open(storage, 6e4);
    await busy.execute('start', THREAD);
    await until(async () => (await busy.pending(THREAD)).length === 2, 'the hold');
    await waiting.execute('behind', THREAD);
    await waiting.execute('steer', {
      ...THREAD,
      deliveryMode: 'between-rounds',
    });
    await busy.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    );
    await within(waiting.waitForIdle(), 'the thread');
    expect(sentTexts(server)).toEqual([
      'start',
      'behind',
      'steer',
    ]);
  });
});

describe('storage without `swap`', () => {
  it('keeps both a message and the decision that settles its turn, whichever lands first', async () => {
    for (let gap = 0; gap < 30; gap += 1) {
      const { server, open } = twoHolds();
      const storage = createInMemoryStorage();
      let isSlow = false;
      const pause = (): Promise<void> => (isSlow ? Bun.sleep(0) : Promise.resolve());
      const adapter: StorageAdapter = {
        ...storage,
        getMany: undefined,
        async get(key) {
          await pause();
          return storage.get(key);
        },
        async set(key, value) {
          await pause();
          await storage.set(key, value);
        },
      };
      const before = open(adapter);
      void before.execute('start', THREAD);
      await until(async () => (await before.pending(THREAD)).length === 2, 'the hold');
      await stick(storage);
      const harness = open(adapter);
      isSlow = true;
      const sent = harness.execute('message', THREAD);
      for (let i = 0; i < gap; i += 1) {
        await Bun.sleep(0);
      }
      await harness.execute(
        {
          type: 'noetic:decision',
          action: 'continue',
        },
        THREAD,
      );
      await sent;
      await until(async () => (await recordOf(storage))?.turn?.stuck === undefined, 'the decision');
      await until(() => harness.getStatus(THREAD).kind === 'generating', 'the resume');
      await harness.execute(
        [
          allow('a'),
          allow('b'),
        ],
        THREAD,
      );
      await within(harness.waitForIdle(), `the thread (${gap})`);
      expect(sentTexts(server)).toEqual([
        'start',
        'message',
      ]);
    }
  }, 2e4);
});
