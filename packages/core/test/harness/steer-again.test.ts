/**
 * A message that a turn had heard as a steer is sent again. While that turn waits it is a copy,
 * however it is sent, and once the turn failed it is new (spec 23a § New or a copy). A turn whose
 * begin the record refuses looks again, but not for ever.
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf, until } from './_counted';
import { gated, THREAD } from './_worker';

const RECORD = 'session:t';
const KINDS = [
  'plain',
  'swap',
  'guarded',
] as const;
const LEASED = [
  'swap',
  'guarded',
] as const;
const MODES = [
  'next-turn',
  'next-item',
  'between-rounds',
] as const;
const RecordSchema = z.looseObject({
  turn: z
    .looseObject({
      executionId: z.string(),
      messageIds: z.array(z.string()),
      takenSteers: z.array(z.string()).optional(),
      parked: z.unknown().optional(),
    })
    .optional(),
});

const recordOf = async ({ storage }: CountedThread) =>
  RecordSchema.parse(await storage.get(RECORD));

/** Whether `next` begins a turn with the message `id`. */
const begins = (key: string, next: unknown, id: string): boolean =>
  key === RECORD && RecordSchema.safeParse(next).data?.turn?.messageIds.includes(id) === true;

const isIdle = (host: AgentHarness): Promise<boolean> =>
  Promise.race([
    host.waitForIdle().then(() => true),
    Bun.sleep(3e3).then(() => false),
  ]);

/** Leaves the thread with a turn that waits for an approval, and heard `two` as a steer. */
async function parkedAfterSteer(kind: (typeof LEASED)[number]): Promise<{
  thread: CountedThread;
  host: AgentHarness;
}> {
  const thread = new CountedThread(kind);
  const host = thread.open();
  thread.hold('one');
  await send(host, 'one');
  await until(() => thread.countOf('one') > 0, 2e3);
  for (const steer of [
    'two',
    'hold x',
  ]) {
    await send(host, steer, {
      deliveryMode: 'between-rounds',
    });
  }
  thread.letGo();
  expect(await hear(host)).toBe('parked');
  expect((await recordOf(thread)).turn?.takenSteers).toContain('two');
  expect(thread.countOf('two')).toBe(1);
  return {
    thread,
    host,
  };
}

describe('a steer that a parked turn heard, sent again', () => {
  it.each(
    LEASED.flatMap((kind) =>
      MODES.flatMap((mode) =>
        [
          'here',
          'elsewhere',
        ].map((where) => ({
          kind,
          mode,
          where,
        })),
      ),
    ),
  )('runs nothing again, $kind, $mode, $where', async ({ kind, mode, where }) => {
    const { thread, host } = await parkedAfterSteer(kind);
    const to = where === 'here' ? host : thread.open();
    await send(to, 'two', {
      deliveryMode: mode,
    });
    await to.waitForIdle();
    await approve(to);
    await thread.finish([
      to,
    ]);
    expect(thread.countOf('hold x')).toBe(1);
    expect(thread.countOf('two')).toBe(1);
    // The model would not call its tool again, for it sees the result: no turn had it.
    expect(thread.lastTurnOf('two')).toBeUndefined();
    expect(await statusOf(to, 'two')).toBe('answered');
    thread.stop();
  });
});

describe('a message that waits on one host, and that a turn on another hears as a steer', () => {
  it.each(
    LEASED.flatMap((kind) =>
      MODES.flatMap((mode) =>
        [
          'the host of the turn',
          'the host it waits on',
        ].map((by) => ({
          kind,
          mode,
          by,
        })),
      ),
    ),
  )('runs once, $kind, $mode, decided at $by', async ({ kind, mode, by }) => {
    const thread = new CountedThread(kind);
    const [first, second] = [
      thread.open(),
      thread.open(),
    ];
    thread.hold('one');
    await send(first, 'one');
    await until(() => thread.countOf('one') > 0, 2e3);
    await send(second, 'two', {
      deliveryMode: mode,
    });
    for (const steer of [
      'two',
      'hold x',
    ]) {
      await send(first, steer, {
        deliveryMode: 'between-rounds',
      });
    }
    thread.letGo();
    await until(async () => (await first.pending(THREAD)).length > 0, 2e3);
    await Bun.sleep(1e2);
    await approve(by === 'the host of the turn' ? first : second);
    await thread.finish([
      first,
      second,
    ]);
    expect(thread.countOf('hold x')).toBe(1);
    expect(thread.countOf('two')).toBe(1);
    // The model would not call its tool again, for it sees the result: no turn had it.
    expect(thread.lastTurnOf('two')).toBeUndefined();
    expect(await statusOf(first, 'two')).toBe('answered');
    thread.stop();
  });
});

describe('a steer that a failed turn had taken, sent again', () => {
  it.each(
    KINDS.flatMap((kind) =>
      MODES.map((mode) => ({
        kind,
        mode,
      })),
    ),
  )('runs once in a turn of its own, $kind, $mode', async ({ kind, mode }) => {
    const thread = new CountedThread(kind);
    const first = thread.open();
    thread.hold('one');
    await send(first, 'one');
    await until(() => thread.countOf('one') > 0, 2e3);
    const { turn, ...record } = await recordOf(thread);
    assert(turn);
    // It failed with the steer that it had taken, which the record keeps until the turn is gone.
    await thread.storage.set(RECORD, {
      ...record,
      steers: [
        {
          id: 'two',
          input: 'two',
          deliveryMode: 'between-rounds',
          enqueuedAt: 1,
        },
      ],
      turn: {
        ...turn,
        takenSteers: [
          'two',
        ],
        stopped: {
          at: 1,
          reason: 'the model is down',
        },
      },
    });
    await thread.expire();
    const next = thread.open();
    await send(next, 'two', {
      deliveryMode: mode,
    });
    expect(await isIdle(next)).toBe(true);
    expect(thread.countOf('two')).toBe(1);
    expect(await statusOf(next, 'two')).toBe('answered');
    expect(await statusOf(next, 'one')).toBe('retry');
    thread.stop();
  });
});

describe('a turn whose begin the record refuses each time', () => {
  it.each(KINDS)('ends, and tells the sender, on %s', async (kind) => {
    const thread = new CountedThread(kind);
    const first = thread.open();
    await send(first, 'zero');
    await first.waitForIdle();
    let begun = 0;
    // Another host's turn is there by then, each time another one.
    const refusing: StorageAdapter = gated(thread.storage, async (key, next) => {
      if (!begins(key, next, 'one')) {
        return;
      }
      begun += 1;
      const record = await thread.storage.get<object>(RECORD);
      await thread.storage.set(RECORD, {
        ...record,
        turn: {
          executionId: `other-${begun}`,
          messageIds: [
            `other-${begun}`,
          ],
        },
      });
    });
    // Without `swap` the write does not see that: the look before it does.
    const reading: StorageAdapter = {
      ...thread.storage,
      get: async <T>(key: string): Promise<T | null> => {
        const value = await thread.storage.get<T>(key);
        if (key === RECORD) {
          begun += 1;
          await thread.storage.set(RECORD, {
            ...value,
            turn: {
              executionId: `other-${begun}`,
              messageIds: [
                `other-${begun}`,
              ],
            },
          });
        }
        return value;
      },
    };
    const host = thread.open(kind === 'plain' ? reading : refusing);
    await send(host, 'one');
    const heard = hear(host);
    expect(await isIdle(host)).toBe(true);
    expect(await heard).toContain('changed as another was to replace it');
    expect(begun).toBeGreaterThan(2);
    expect(thread.countOf('one')).toBe(0);
    thread.stop();
  });
});

describe('a turn whose begin finds the record changed or storage failing, in turn', () => {
  it.each(LEASED)('ends, and tells the sender, on %s', async (kind) => {
    const thread = new CountedThread(kind);
    const first = thread.open();
    await send(first, 'zero');
    await first.waitForIdle();
    let begun = 0;
    const host = thread.open(
      gated(thread.storage, async (key, next) => {
        if (!begins(key, next, 'one')) {
          return;
        }
        begun += 1;
        const record = await thread.storage.get<object>(RECORD);
        await thread.storage.set(RECORD, {
          ...record,
          // It keeps the message, so a harness that storage failed goes on with it.
          steers: [
            {
              id: 'one',
              input: 'one',
              deliveryMode: 'next-turn',
              enqueuedAt: begun,
            },
          ],
        });
        if (begun % 2 === 0) {
          throw new Error('disk');
        }
        await thread.storage.set(RECORD, {
          ...record,
          turn: {
            executionId: `other-${begun}`,
            messageIds: [
              `other-${begun}`,
            ],
          },
        });
      }),
    );
    await send(host, 'one');
    const heard = hear(host);
    expect(await isIdle(host)).toBe(true);
    expect(await heard).toContain('Error');
    expect(begun).toBeGreaterThan(1);
    expect(thread.countOf('one')).toBe(0);
    thread.stop();
  });
});

describe('a turn that replaces another, and storage loses the reply of its begin', () => {
  it.each(KINDS)('runs, and leaves nothing of the other, on %s', async (kind) => {
    const thread = new CountedThread(kind);
    const first = thread.open();
    thread.hold('one');
    await send(first, 'one');
    await until(() => thread.countOf('one') > 0, 2e3);
    const old = thread.lastTurnOf('one');
    await thread.expire();
    let isLost = false;
    const lose = (key: string, next: unknown): void => {
      if (!isLost && begins(key, next, 'two')) {
        isLost = true;
        throw new Error('disk');
      }
    };
    const { swap, swapGuarded } = thread.storage;
    const next = thread.open({
      ...thread.storage,
      set: async (key, value) => {
        await thread.storage.set(key, value);
        lose(key, value);
      },
      ...(swap && {
        swap: async (key, prev, value) => {
          const isSaved = await swap(key, prev, value);
          lose(key, value);
          return isSaved;
        },
      }),
      ...(swapGuarded && {
        swapGuarded: async (change) => {
          const isSaved = await swapGuarded(change);
          lose(change.key, change.next);
          return isSaved;
        },
      }),
    });
    await send(next, 'two');
    expect(await hear(next)).toBe('re: two');
    expect(isLost).toBe(true);
    expect(thread.countOf('two')).toBe(1);
    expect(await thread.storage.list(`execution:${old}:`)).toEqual([]);
    thread.stop();
  });
});
