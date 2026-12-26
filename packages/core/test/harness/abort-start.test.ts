/**
 * `abort()` while the thread's turn waits to start, with more messages queued behind it: the
 * turn is ended on record before any of them can find it there (spec 23a § Sessions).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { ContextData, DeliveryMode, StorageAdapter } from '@noetic-tools/types';
import { runCode } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import type { Lease, Saved } from './_two-holds';
import {
  ALLOW_AGAIN,
  allow,
  as,
  askAgainAfter,
  durable,
  holdElsewhere,
  ignore,
  LEASE,
  LEASED,
  park,
  RECORD,
  savedTurn,
  sentTexts,
  settle,
  stopServers,
  THREAD,
  twoHolds,
  within,
} from './_two-holds';

afterEach(stopServers);

for (const { kind, make } of LEASED) {
  describe(`abort() of a decided turn that waits for the lease, on ${kind}`, () => {
    /** The turn is parked and decided, and its wake waits for the lease. */
    const decidedTurn = async (
      storage = make(),
      options?: Parameters<ReturnType<typeof twoHolds>['open']>[2],
    ) => {
      const holds = twoHolds();
      const harness = holds.open(storage, 0, options);
      await park(harness, as('start'));
      const free = await holdElsewhere(storage);
      const sent = [
        ignore(
          harness.execute(
            [
              allow('a'),
              allow('b'),
            ],
            THREAD,
          ),
        ),
      ];
      await settle();
      const send = (id: string, mode?: DeliveryMode): void => {
        sent.push(ignore(harness.execute(id, as(id, mode))));
      };
      const rest = async (): Promise<void> => {
        await Promise.all(sent);
        await within(harness.waitForIdle(), 'the thread');
      };
      return {
        ...holds,
        harness,
        storage,
        free,
        send,
        rest,
      };
    };

    it('runs none of its tools for the messages behind it, which run once and in order', async () => {
      const { harness, storage, free, send, rest, runs, server } = await decidedTurn();
      send('other');
      send('last');
      await settle();
      const aborted = harness.abort(THREAD);
      await settle();
      // Before anybody has the lease: another host must not resume it either.
      expect((await savedTurn(storage))?.messageIds).toBeUndefined();
      await free();
      await within(aborted, 'abort()');
      await rest();
      expect(runs).toEqual([]);
      expect(server.rounds).toHaveLength(2);
      expect(sentTexts(server)).toEqual([
        'other',
        'last',
      ]);
      expect(harness.getQueueSize(THREAD)).toBe(0);
    });

    it('takes the copies of its messages with it', async () => {
      const { harness, free, send, rest, runs, server } = await decidedTurn();
      send('start');
      send('other');
      await settle();
      const aborted = harness.abort(THREAD);
      await free();
      await within(aborted, 'abort()');
      await rest();
      expect(runs).toEqual([]);
      expect(server.rounds).toHaveLength(2);
      expect(sentTexts(server)).toEqual([
        'other',
      ]);
    });

    for (const mode of [
      'next-turn',
      'between-rounds',
      'next-item',
    ] as const) {
      it(`takes a copy of a steer it had heard with it (${mode})`, async () => {
        const storage = make();
        const { server, runs, open } = twoHolds(undefined, askAgainAfter('steer'));
        const harness = open(storage);
        await park(harness, as('start'));
        await harness.execute('steer', as('steer', 'between-rounds'));
        await within(harness.waitForIdle(), 'the steer');
        expect((await harness.pending(THREAD)).map(({ callId }) => callId)).toEqual([
          'call_again',
        ]);
        const rounds = server.rounds.length;
        const free = await holdElsewhere(storage);
        const sent = [
          ignore(
            harness.execute(
              [
                ALLOW_AGAIN,
              ],
              THREAD,
            ),
          ),
        ];
        await settle();
        sent.push(ignore(harness.execute('steer', as('steer', mode))));
        await settle();
        const aborted = harness.abort(THREAD);
        await free();
        await within(aborted, 'abort()');
        await Promise.all(sent);
        await within(harness.waitForIdle(), 'the thread');
        expect(runs).toEqual([]);
        expect(server.rounds).toHaveLength(rounds);
        expect(await savedTurn(storage)).toBeUndefined();
      });
    }

    it('ends it once when called twice, and with a drain', async () => {
      const { harness, free, send, rest, runs, server } = await decidedTurn();
      send('other');
      await settle();
      const aborts = [
        harness.abort(THREAD),
        harness.abort({
          ...THREAD,
          drainMs: 50,
        }),
      ];
      await settle();
      // The turn has ended: this one is for 'other', which waits for the lease now.
      expect(runs).toEqual([]);
      await free();
      await within(Promise.all(aborts), 'abort()');
      await rest();
      expect(runs).toEqual([]);
      expect(server.rounds).toHaveLength(2);
      expect(sentTexts(server)).toEqual([
        'other',
      ]);
    });

    it('runs none of its tools when the harness closes meanwhile', async () => {
      const { harness, storage, free, send, rest, runs } = await decidedTurn();
      send('other');
      await settle();
      const aborted = harness.abort(THREAD);
      const closed = harness.close();
      await free();
      await within(aborted, 'abort()');
      await within(closed, 'close()');
      await rest();
      expect(runs).toEqual([]);
      expect((await savedTurn(storage))?.messageIds).not.toEqual([
        'start',
      ]);
    });

    it('is no interrupt: that replaces the turn, and runs none of its tools either', async () => {
      const { harness, free, send, rest, runs, server } = await decidedTurn();
      send('other');
      await settle();
      send('now', 'interrupt');
      await settle();
      await free();
      await rest();
      expect(runs).toEqual([]);
      expect(sentTexts(server)).toContain('now');
      expect(harness.getQueueSize(THREAD)).toBe(0);
    });

    it('throws what storage throws as the turn is ended, and still does not resume it', async () => {
      const storage = make();
      let isBroken = false;
      const refuse = (next: unknown): void => {
        // The write that drops the turn, or the mark that comes before it.
        const text = JSON.stringify(next);
        if (isBroken && (text.includes('"cancelled"') || !text.includes('"turn":'))) {
          isBroken = false;
          throw new Error('storage is out');
        }
      };
      const flaky: StorageAdapter = {
        ...storage,
        swap: async (key, prev, next) => {
          refuse(next);
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
        swapGuarded:
          storage.swapGuarded &&
          (async (write) => {
            refuse(write.next);
            return (await storage.swapGuarded?.(write)) ?? false;
          }),
      };
      const { harness, free, send, rest, runs, server } = await decidedTurn(flaky);
      send('start');
      send('other');
      await settle();
      isBroken = true;
      const aborted = harness.abort(THREAD).then(
        () => 'resolved',
        (error: unknown) => String(error),
      );
      await settle();
      expect(isBroken).toBe(false);
      await free();
      expect(await within(aborted, 'abort()')).toContain('storage is out');
      await rest();
      expect(runs).toEqual([]);
      expect(sentTexts(server)).toEqual([
        'other',
      ]);
    });

    it('leaves the record of the turn to a host that runs it meanwhile', async () => {
      const { harness, storage, free, send, rest, runs, server } = await decidedTurn();
      const saved = await storage.get<Saved>(RECORD);
      const { parked: _parked, answerReady: _answerReady, ...running } = saved?.turn ?? {};
      await storage.set(RECORD, {
        ...saved,
        turn: running,
      });
      send('other');
      await settle();
      const aborted = harness.abort(THREAD);
      await settle();
      expect((await savedTurn(storage))?.executionId).toBe(saved?.turn?.executionId ?? '');
      expect((await storage.get<Lease>(LEASE))?.cancelled?.executionId).toBe(
        kind === 'swapGuarded' ? saved?.turn?.executionId : undefined,
      );
      await free();
      await within(aborted, 'abort()');
      await rest();
      expect(runs).toEqual([]);
      expect(sentTexts(server)).toEqual([
        'other',
      ]);
    });

    it('stops one that its host died in, decided since', async () => {
      const { harness, storage, free, send, rest, runs, server } = await decidedTurn();
      const saved = await storage.get<Saved>(RECORD);
      await storage.set(RECORD, {
        ...saved,
        turn: {
          ...saved?.turn,
          parked: undefined,
          answerReady: true,
        },
      });
      send('start');
      send('other');
      await settle();
      const aborted = harness.abort(THREAD);
      await free();
      await within(aborted, 'abort()');
      await rest();
      expect(runs).toEqual([]);
      expect(sentTexts(server)).toEqual([
        'other',
      ]);
    });

    it('stops one that its host died in, decided since, with nothing queued behind it', async () => {
      const { harness, storage, free, send, rest, runs, server } = await decidedTurn();
      const saved = await storage.get<Saved>(RECORD);
      await storage.set(RECORD, {
        ...saved,
        turn: {
          ...saved?.turn,
          parked: undefined,
          answerReady: true,
        },
      });
      await within(harness.abort(THREAD), 'abort()');
      await free();
      await harness.wake();
      await rest();
      send('other');
      await rest();
      expect(runs).toEqual([]);
      expect(sentTexts(server)).toEqual([
        'other',
      ]);
    });

    it('does not stop the turn that took its place', async () => {
      const { harness, storage, free, rest, runs } = await decidedTurn();
      const saved = await storage.get<Saved>(RECORD);
      await storage.set(RECORD, {
        ...saved,
        turn: {
          executionId: 'exec-new',
          messageIds: [
            'new',
          ],
          parked: {},
        },
      });
      await within(harness.abort(THREAD), 'abort()');
      await free();
      await rest();
      expect(runs).toEqual([]);
      expect((await savedTurn(storage))?.executionId).toBe('exec-new');
      expect((await storage.get<Lease>(LEASE))?.cancelled).toBeUndefined();
    });

    it('may be called by a wake time listener', async () => {
      const { harness, free, send, rest, runs, server } = await decidedTurn();
      let calls = 0;
      const nested: Promise<unknown>[] = [];
      harness.onWakeTimeChange(() => {
        calls += 1;
        if (calls === 1) {
          nested.push(harness.abort(THREAD));
        }
      });
      send('other');
      await settle();
      const aborted = harness.abort(THREAD);
      await free();
      await within(aborted, 'abort()');
      await within(Promise.all(nested), 'the abort() of the listener');
      await rest();
      expect(calls).toBeGreaterThan(0);
      expect(runs).toEqual([]);
      expect(server.rounds.length).toBeLessThanOrEqual(2);
    });
  });
}

for (const { kind, make } of [
  {
    kind: 'storage without swap',
    make: () => createInMemoryStorage(),
  },
  ...LEASED,
]) {
  describe(`abort() of a decided turn as it opens, on ${kind}`, () => {
    /** The host of the turn died in it. `onOpen` runs once, as another host's decision brings it back. */
    const opening = async (onOpen: (harness: AgentHarness) => Promise<void>) => {
      const before = make();
      const died = twoHolds().open(before, 1e4);
      await died.execute('start', as('start'));
      while ((await died.pending(THREAD)).length < 2) {
        await Bun.sleep(1);
      }
      const storage = make();
      for (const key of (await before.list?.('')) ?? []) {
        if (key !== LEASE) {
          await storage.set(key, structuredClone(await before.get(key)));
        }
      }
      const holds = twoHolds();
      let opens = 0;
      const gated: StorageAdapter = {
        ...storage,
        get: async <T>(key: string): Promise<T | null> => {
          const isOpening = harness.getStatus(THREAD).kind === 'generating';
          if (opens === 0 && isOpening && key.startsWith('execution:')) {
            opens += 1;
            await onOpen(harness);
          }
          return storage.get<T>(key);
        },
      };
      const harness: AgentHarness = holds.open(gated);
      return {
        ...holds,
        harness,
        opens: () => opens,
      };
    };

    for (const fails of [
      false,
      true,
    ]) {
      it(`runs none of its tools for the message behind it${fails ? ', when the start fails too' : ''}`, async () => {
        let aborted: Promise<unknown> | undefined;
        const { harness, runs, server, opens } = await opening(async (own) => {
          void ignore(own.execute('other', as('other')));
          aborted = ignore(own.abort(THREAD));
          await settle();
          if (fails) {
            throw new Error('storage is out');
          }
        });
        await ignore(
          harness.execute(
            [
              allow('a'),
              allow('b'),
            ],
            THREAD,
          ),
        );
        const isHeard = async (): Promise<void> => {
          while (server.rounds.length === 0) {
            await Bun.sleep(1);
          }
        };
        await within(isHeard(), 'the message behind it');
        await settle();
        expect(opens()).toBe(1);
        expect(runs).toEqual([]);
        expect(server.rounds).toHaveLength(1);
        expect(sentTexts(server)).toEqual([
          'other',
        ]);
        // Without a lease a turn never parks: this one waits for its own calls until it is stopped.
        await within(harness.abort(THREAD), 'abort()');
        await within(aborted ?? Promise.resolve(), 'the first abort()');
      });
    }
  });
}

for (const isFollowed of [
  false,
  true,
]) {
  const what = isFollowed
    ? 'does not let the message behind the turn resume it'
    : 'leaves the turn, which it stopped on record, for a later wake to drop';
  it(`an abort() that fails because the start of the turn did ${what}`, async () => {
    const storage = durable();
    const { open, runs, server } = twoHolds();
    await park(open(storage), as('start'));
    const free = await holdElsewhere(storage);
    let aborted: Promise<unknown> | undefined;
    const harness = open({
      ...storage,
      // The turn has the lease, and reads its record.
      get: async <T>(key: string): Promise<T | null> => {
        const lease = await storage.get<{
          holder?: string;
          heldUntil?: number;
        }>(LEASE);
        const isOpening = lease?.holder !== 'other' && lease?.heldUntil !== 0;
        if (!aborted && isOpening && key === RECORD) {
          aborted = harness.abort(THREAD).catch((error: unknown) => String(error));
          throw new Error('storage is out');
        }
        return storage.get<T>(key);
      },
    });
    const sent = [
      ignore(
        harness.execute(
          [
            allow('a'),
            allow('b'),
          ],
          THREAD,
        ),
      ),
    ];
    await settle();
    if (isFollowed) {
      sent.push(ignore(harness.execute('other', as('other'))));
      await settle();
    }
    await free();
    await Promise.all(sent);
    await within(harness.waitForIdle(), 'the thread');
    expect(await aborted).toContain('storage is out');
    const left = await savedTurn(storage);
    expect(left?.messageIds).toEqual([
      isFollowed ? 'other' : 'start',
    ]);
    expect(left?.stopped !== undefined).toBe(!isFollowed);
    await ignore(harness.wake(THREAD));
    await within(harness.waitForIdle(), 'the thread');
    // The record says that the turn was stopped: its approved calls never run.
    expect(runs).toEqual([]);
    expect((await savedTurn(storage))?.messageIds).toEqual(
      isFollowed
        ? [
            'other',
          ]
        : undefined,
    );
    expect(sentTexts(server)).toEqual([
      isFollowed ? 'other' : 'start',
    ]);
  });
}

it('may be called without waiting for it by turnOptions, as the turn it stops is brought back', async () => {
  const storage = durable();
  const first = twoHolds();
  await park(first.open(storage), as('start'));
  let aborted: Promise<unknown> | undefined;
  const { open, runs, server } = twoHolds();
  const harness: AgentHarness = open(storage, 0, {
    turnOptions: () => {
      aborted ??= harness.abort(THREAD);
      return {};
    },
  });
  await ignore(
    harness.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    ),
  );
  await ignore(harness.execute('other', as('other')));
  await within(harness.waitForIdle(), 'the thread');
  await within(aborted ?? expect.unreachable('it was not asked'), 'abort()');
  expect(runs).toEqual([]);
  expect(sentTexts(server)).toEqual([
    'other',
  ]);
});

it('stops the start of a turn with no storage at all, and runs the message behind it', async () => {
  const run: string[] = [];
  const harness = new AgentHarness({
    name: 'bare',
    params: {},
    agentGraph: runCode<ContextData, string, string>({
      id: 'flow',
      execute: async (_input, ctx) => {
        run.push(JSON.stringify(ctx.itemLog.items.at(-1)));
        return 'done';
      },
    }),
  });
  const sent = [
    harness.execute('given up', as('given up')),
  ];
  while (harness.getStatus(THREAD).kind !== 'generating') {
    await Promise.resolve();
  }
  const aborted = harness.abort(THREAD);
  sent.push(harness.execute('other', as('other')));
  await within(aborted, 'abort()');
  await Promise.all(sent);
  await within(harness.waitForIdle(), 'the thread');
  expect(run).toHaveLength(1);
  expect(run[0]).toContain('other');
});

it('ends the start of a turn that has nothing stored anywhere', async () => {
  const storage = durable();
  const { open, runs, server } = twoHolds();
  const free = await holdElsewhere(storage);
  const harness = open(storage);
  const sent = [
    ignore(harness.execute('given up', as('given up'))),
  ];
  await settle();
  sent.push(ignore(harness.execute('other', as('other'))));
  await settle();
  const aborted = harness.abort(THREAD);
  await free();
  await within(aborted, 'abort()');
  await Promise.all(sent);
  await within(harness.waitForIdle(), 'the thread');
  expect(runs).toEqual([]);
  expect(server.rounds).toHaveLength(1);
  expect(sentTexts(server)).toEqual([
    'other',
  ]);
});
