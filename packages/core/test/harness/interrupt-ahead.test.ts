/**
 * Which turn an interrupt stops, and what goes behind it: it stops one that begins as it is sent,
 * goes ahead of a wake and of what waits, and never stops its own.
 * See specs/08-runtime § Delivery Modes and specs/23a-step-level-resume § New or a copy.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import type { FakeOpenRouter } from '../_helpers';
import type { Harness } from './_delivery';
import { count, holding, runToEnd, SHARED } from './_delivery';
import {
  allow,
  as,
  askAgainAfter,
  holdElsewhere,
  LEASE,
  park,
  RECORD,
  STORAGES,
  sentTexts,
  settle,
  stopServers,
  THREAD,
  twoHolds,
  untilOpen,
  userText,
  within,
} from './_two-holds';
import { gated } from './_worker';

afterEach(stopServers);

/** What a host writes as it lets go of a thread. */
const ReleaseSchema = z.object({
  heldUntil: z.literal(0),
});

const StartedSchema = z.object({
  messageIds: z.array(z.string()),
});

const TurnSchema = z.object({
  turn: z.object({
    messageIds: z.array(z.string()),
  }),
});

/** Whether `record` is one of the thread whose turn has the message. */
function isTurnOf(record: unknown, id: string): boolean {
  return TurnSchema.safeParse(record).data?.turn.messageIds.includes(id) === true;
}

/** Adds the messages of each turn that `harness` says had no answer to `told`, as long as it runs. */
async function collectAborted(harness: Harness, told: string[]): Promise<void> {
  let starting: string[] = [];
  for await (const { type, data } of harness.getFullStream(THREAD)) {
    if (type.endsWith(':turn_started')) {
      starting = StartedSchema.parse(data).messageIds;
    }
    if (type.endsWith(':turn_aborted')) {
      told.push(...starting);
    }
  }
}

/** Another host kept the message. */
async function keep(storage: StorageAdapter, id: string): Promise<void> {
  await storage.set(RECORD, {
    ...(await storage.get<object>(RECORD)),
    steers: [
      {
        id,
        input: id,
        deliveryMode: 'next-turn',
        enqueuedAt: 1,
      },
    ],
  });
}

/** `storage` whose reads take a while, so that a turn can begin during one. */
function slowOver(storage: StorageAdapter): StorageAdapter {
  return {
    ...storage,
    get: async (key) => {
      await Bun.sleep(2);
      return storage.get(key);
    },
  };
}

for (const { kind, make } of STORAGES) {
  for (const [how, isAborted] of [
    [
      'another interrupt stops the one before',
      false,
    ],
    [
      'an abort ends the one before, and a kept message is next',
      true,
    ],
  ] as const) {
    it(`an interrupt stops the turn that begins as ${how} (${kind})`, async () => {
      const tryAt = async (gap: number): Promise<void> => {
        const { server, open } = twoHolds();
        const storage = make();
        const harness = open(slowOver(storage), 1e4);
        await harness.execute('start', as('start'));
        await holding(harness);
        if (isAborted) {
          await keep(storage, 'kept');
        }
        const stopped = isAborted
          ? harness.abort(THREAD)
          : harness.execute('first', as('first', 'interrupt'));
        await Bun.sleep(gap);
        const sent = harness.execute('second', as('second', 'interrupt'));
        const heard = async (): Promise<void> => {
          while (!server.rounds.some(({ input }) => JSON.stringify(input).includes('"second"'))) {
            await Bun.sleep(1);
          }
        };
        await within(heard(), `the interrupt, sent after ${gap} ms`);
        await sent;
        // The abort settles once what is queued behind it has come to rest: nothing here waits for that.
        void harness.abort(THREAD);
        void stopped;
      };
      await Promise.all(
        Array.from(
          {
            length: 40,
          },
          (_, gap) => tryAt(gap),
        ),
      );
    });
  }
}

/** `storage` for a host that is slow to let go of the thread, and says when it starts to. */
function slowToLetGo(storage: StorageAdapter): {
  slow: StorageAdapter;
  isLettingGo: Promise<void>;
} {
  const { swap } = storage;
  assert(swap);
  const isLettingGo = Promise.withResolvers<void>();
  return {
    slow: {
      ...storage,
      swap: async (key, prev, next) => {
        if (ReleaseSchema.safeParse(next).success) {
          isLettingGo.resolve();
          await Bun.sleep(100);
        }
        return swap(key, prev, next);
      },
    },
    isLettingGo: isLettingGo.promise,
  };
}

/** Sends two interrupts at once, and waits until the model hears the second. */
async function interruptTwice(harness: Harness, server: FakeOpenRouter): Promise<void> {
  const sent = [
    harness.execute('first', as('first', 'interrupt')),
    harness.execute('second', as('second', 'interrupt')),
  ];
  const heard = async (): Promise<void> => {
    while (!sentTexts(server).includes('second')) {
      await Bun.sleep(1);
    }
  };
  await within(heard(), 'the second interrupt');
  await Promise.all(sent);
}

/** Storage whose turn was decided on another host, and waits to be resumed. */
async function decidedTurn(
  open: ReturnType<typeof twoHolds>['open'],
  storage: StorageAdapter,
): Promise<StorageAdapter> {
  await park(open(storage));
  const record = await storage.get<{
    turn: object;
  }>(RECORD);
  await storage.set(RECORD, {
    ...record,
    turn: {
      ...record?.turn,
      parked: undefined,
      answerReady: true,
    },
  });
  return storage;
}

for (const { kind, make } of SHARED) {
  describe(`a message kept behind a turn that an interrupt replaces (${kind})`, () => {
    for (const [how, order] of [
      [
        'before',
        [
          'later',
          'now',
        ],
      ],
      [
        'after',
        [
          'now',
          'later',
        ],
      ],
    ] as const) {
      it(`runs ahead of one that was sent after it, right ${how} the interrupt, as the turn parks`, async () => {
        const storage = make();
        const { server, open } = twoHolds();
        const parked = Promise.withResolvers<void>();
        const noteParked = (key: string, next: unknown): void => {
          if (key === RECORD && JSON.stringify(next).includes('"parked"')) {
            parked.resolve();
          }
        };
        const harness: Harness = open({
          ...storage,
          swap: async (key, prev, next) => {
            const isWritten = (await storage.swap?.(key, prev, next)) ?? false;
            noteParked(key, next);
            return isWritten;
          },
          swapGuarded:
            storage.swapGuarded &&
            (async (write) => {
              const isWritten = (await storage.swapGuarded?.(write)) ?? false;
              noteParked(write.key, write.next);
              return isWritten;
            }),
        });
        const sent = parked.promise.then(() =>
          Promise.all(
            order.map((id) =>
              harness.execute(id, as(id, id === 'now' ? 'interrupt' : 'next-turn')),
            ),
          ),
        );
        await harness.execute('start', as('start'));
        await harness.execute('kept', as('kept'));
        await sent;
        await runToEnd(harness);
        expect(sentTexts(server).slice(-3)).toEqual([
          'now',
          'kept',
          'later',
        ]);
      });
    }
  });

  describe(`a kept message that is sent again (${kind})`, () => {
    for (const [how, order] of [
      [
        'before',
        [
          'kept',
          'now',
        ],
      ],
      [
        'after',
        [
          'now',
          'kept',
        ],
      ],
    ] as const) {
      it(`runs ahead of one sent with a decision when it comes ${how} an interrupt`, async () => {
        const sent: Promise<unknown>[] = [];
        // The decided turn runs `a` as these come.
        const { server, open } = twoHolds(async (harness) => {
          sent.push(
            ...order.map((id) =>
              harness.execute(id, as(id, id === 'now' ? 'interrupt' : 'next-turn')),
            ),
          );
          await settle();
        });
        const harness = open(make());
        await park(harness);
        await harness.execute('kept', as('kept'));
        await harness.execute(
          [
            allow('a'),
            userText('later'),
          ],
          as('later'),
        );
        await runToEnd(harness);
        expect(sent).toHaveLength(2);
        await Promise.all(sent);
        expect(sentTexts(server).slice(-3)).toEqual([
          'now',
          'kept',
          'later',
        ]);
      });
    }
  });

  describe(`a message whose turn waits for the lease (${kind})`, () => {
    /** What the model hears when `first` comes again, so many `ticks` before its start has ended. */
    const heardAfter = async (ticks: number): Promise<string[]> => {
      const storage = make();
      const { server, open } = twoHolds();
      let replies: Promise<void> | undefined;
      // A start that asks for the lease goes on until it has its reply, also once it is to end.
      const harness = open(gated(storage, (key) => (key === LEASE ? replies : undefined)));
      const letGo = await holdElsewhere(storage);
      const held = Promise.withResolvers<void>();
      const sent = [
        harness.execute('first', as('first')),
      ];
      await settle();
      replies = held.promise;
      // Long enough for the start to ask once more.
      await Bun.sleep(120);
      sent.push(
        harness.execute('second', as('second')),
        harness.execute('now', as('now', 'interrupt')),
      );
      await settle();
      sent.push(harness.execute('first', as('first')));
      for (let at = 0; at < ticks; at += 1) {
        await Promise.resolve();
      }
      replies = undefined;
      held.resolve();
      await settle();
      // What the other host leaves: a turn that rests and was given up, and a message kept behind it.
      await storage.set(RECORD, {
        items: [],
        turn: {
          executionId: 'theirs',
          messageIds: [
            'theirs',
          ],
          inputItems: [
            userText('theirs'),
          ],
          parked: {
            at: 1,
          },
          sentAgain: [],
        },
        steers: [
          {
            id: 'kept',
            input: 'kept',
            deliveryMode: 'next-turn',
            enqueuedAt: 1,
          },
        ],
      });
      await letGo();
      await Promise.all(sent);
      await runToEnd(harness);
      return sentTexts(server);
    };

    it('keeps its place when it is sent again behind an interrupt, at whatever moment', async () => {
      const heard = await Promise.all(
        Array.from(
          {
            length: 25,
          },
          (_, ticks) => heardAfter(ticks),
        ),
      );
      const late = heard.flatMap((texts, ticks) =>
        count(texts, 'first') === 1 && texts.indexOf('first') < texts.indexOf('second')
          ? []
          : ticks,
      );
      expect(late).toEqual([]);
    });
  });

  describe(`an interrupt sent with others (${kind})`, () => {
    for (const between of [
      'next-turn',
      'between-rounds',
    ] as const) {
      it(`an interrupt behind a ${between} message goes ahead of a wake that is queued after it`, async () => {
        const { server, open } = twoHolds(undefined, askAgainAfter('first'));
        const storage = await decidedTurn(open, make());
        const isSettingAside = Promise.withResolvers<void>();
        const harness = open(storage, 1e4, {
          // The host asks which options the wake gets, and the messages come meanwhile.
          turnOptions: async () => {
            isSettingAside.resolve();
            await Bun.sleep(100);
            return {};
          },
        });
        const sent = [
          harness.execute('aside', as('aside')),
        ];
        await isSettingAside.promise;
        sent.push(
          harness.execute('first', as('first', 'interrupt')),
          harness.execute('between', as('between', between)),
          harness.execute('second', as('second', 'interrupt')),
        );
        const heard = async (): Promise<void> => {
          while (!sentTexts(server).includes('second')) {
            await Bun.sleep(1);
          }
        };
        await within(heard(), 'the second interrupt');
        await Promise.all(sent);
        await runToEnd(harness);
      });
    }

    it('interrupts sent as a host sets a message aside for a decided turn go ahead of its wake', async () => {
      const { server, open } = twoHolds();
      const storage = await decidedTurn(open, make());
      const { slow, isLettingGo } = slowToLetGo(storage);
      const harness = open(slow, 1e4);
      const aside = harness.execute('aside', as('aside'));
      await isLettingGo;
      await interruptTwice(harness, server);
      await aside;
      await runToEnd(harness);
    });

    it('interrupts sent as an abort ends a turn go together, ahead of a kept message', async () => {
      const { server, open } = twoHolds();
      const storage = make();
      const { slow, isLettingGo } = slowToLetGo(storage);
      const harness = open(slow, 1e4);
      await harness.execute('start', as('start'));
      await holding(harness);
      await keep(storage, 'kept');
      const stopped = harness.abort(THREAD);
      await isLettingGo;
      await interruptTwice(harness, server);
      expect(sentTexts(server)).not.toContain('kept');
      await runToEnd(harness);
      await stopped;
      expect(sentTexts(server).slice(-3)).toEqual([
        'first',
        'second',
        'kept',
      ]);
    });
  });
  describe(`an interrupt that comes with others to a new host (${kind})`, () => {
    it.each([
      'start,kept,now',
      'kept,start,now',
      'start,now,kept',
      // The second one is a copy.
      'start,now,start',
    ])('leaves what the cut turn had finished in front of it, from %s', async (order) => {
      const { server, open, runs } = twoHolds();
      const storage = make();
      const dead = open(storage, 1e4);
      await dead.execute('start', as('start'));
      await holding(dead);
      await dead.execute(allow('a'), THREAD);
      await untilOpen(dead, [
        'b',
      ]);
      await settle();
      await keep(storage, 'kept');
      const letGo = await holdElsewhere(storage);
      await letGo();
      const harness = open(storage, 1e4);
      await Promise.all(
        order
          .split(',')
          .map((id) => harness.execute(id, as(id, id === 'now' ? 'interrupt' : 'next-turn'))),
      );
      await runToEnd(harness);
      expect(sentTexts(server)).toEqual([
        'start',
        'now',
        'kept',
      ]);
      expect(runs).toEqual([
        'a',
      ]);
    });

    it('fails with what came with it when its turn cannot begin, and nothing of that runs', async () => {
      const storage = make();
      const { server, open } = twoHolds();
      const dead = open(storage, 1e4);
      await dead.execute('start', as('start'));
      await holding(dead);
      await keep(storage, 'kept');
      const letGo = await holdElsewhere(storage);
      await letGo();
      let isBroken = true;
      const check = (key: string, next: unknown): void => {
        if (isBroken && key === RECORD && isTurnOf(next, 'now')) {
          throw new Error('storage is down');
        }
      };
      const harness = open({
        ...storage,
        swap: async (key, prev, next) => {
          check(key, next);
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
        swapGuarded:
          storage.swapGuarded &&
          (async (write) => {
            check(write.key, write.next);
            return (await storage.swapGuarded?.(write)) ?? false;
          }),
      });
      const told: string[] = [];
      void collectAborted(harness, told);
      await Promise.all([
        harness.execute('later', as('later')),
        harness.execute('now', as('now', 'interrupt')),
      ]);
      await harness.waitForIdle();
      isBroken = false;
      await harness.execute('last', as('last'));
      await runToEnd(harness);
      expect(told.toSorted()).toEqual([
        'later',
        'now',
      ]);
      expect(sentTexts(server).slice(-2)).toEqual([
        'kept',
        'last',
      ]);
    });
  });
}
