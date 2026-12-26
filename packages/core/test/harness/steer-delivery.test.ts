/**
 * What becomes of an accepted steer when an interrupt stops its turn, when it is delivered again,
 * or when another host gives its turn up: it runs once, in the order it was sent.
 * See specs/08-runtime § Delivery Modes and specs/23a-step-level-resume § New or a copy.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/types';
import { SteerAction, SteerPoint } from '@noetic-tools/types';
import { z } from 'zod';
import type { Harness } from './_delivery';
import { count, holding, runToEnd, SHARED } from './_delivery';
import {
  ALLOW_AGAIN,
  ANSWER,
  allow,
  as,
  askAgainAfter,
  holdElsewhere,
  ignore,
  LEASE,
  park,
  RECORD,
  STORAGES,
  sentTexts,
  settle,
  steerLayer,
  stopServers,
  THREAD,
  twoHolds,
  untilOpen,
  within,
  writing,
} from './_two-holds';
import { gated } from './_worker';

afterEach(stopServers);

const TurnEventSchema = z.object({
  type: z.string(),
  data: z.object({
    turnId: z.string(),
    messageIds: z.array(z.string()).optional(),
  }),
});

/** `storage`, which tells `onCall` of each call before it makes it. */
function counting(storage: StorageAdapter, onCall: () => void): StorageAdapter {
  return new Proxy(storage, {
    get(target, name) {
      const member = Reflect.get(target, name);
      return typeof member === 'function'
        ? (...input: unknown[]) => {
            onCall();
            return Reflect.apply(member, target, input);
          }
        : member;
    },
  });
}

/** What the harness says of its turns, from now on. */
function eventsOf(harness: Harness): Array<z.infer<typeof TurnEventSchema>> {
  const events: Array<z.infer<typeof TurnEventSchema>> = [];
  const watch = async (): Promise<void> => {
    for await (const event of harness.getFullStream(THREAD)) {
      const { data } = TurnEventSchema.safeParse(event);
      if (data) {
        events.push(data);
      }
    }
  };
  void watch();
  return events;
}

for (const { kind, make } of STORAGES) {
  describe(`a steer (${kind})`, () => {
    for (const [isKept, how] of [
      [
        true,
        'and is on record',
      ],
      [
        false,
        'and storage did not keep it',
      ],
    ] as const) {
      it(`is not run again when it comes again while the turn that applied it runs, ${how}`, async () => {
        const { server, open } = twoHolds(undefined, askAgainAfter('steer'));
        const storage = make();
        const harness = open(storage, 1e4);
        await harness.execute('start', as('start'));
        await holding(harness);
        await harness.execute('steer', as('steer', 'between-rounds'));
        // The model has heard it, and asked for one more call.
        while (server.rounds.length < 2) {
          await Bun.sleep(1);
        }
        if (!isKept) {
          await storage.set(RECORD, {
            ...(await storage.get<object>(RECORD)),
            steers: [],
          });
        }
        await harness.execute('steer', as('steer', 'between-rounds'));
        expect(harness.getQueueSize(THREAD)).toBe(0);
        await runToEnd(harness);
        expect(count(sentTexts(server), 'steer')).toBe(1);
        expect(server.rounds).toHaveLength(3);
      });
    }

    it('is not run again when it comes again, with an interrupt, after its host died', async () => {
      const { server, open } = twoHolds(undefined, askAgainAfter('steer'));
      const storage = make();
      const dead = open(storage, 1e4);
      await dead.execute('start', as('start'));
      await holding(dead);
      await dead.execute('steer', as('steer', 'between-rounds'));
      // The model has heard it, and what it asked for is on record.
      await untilOpen(dead, [
        'again',
      ]);
      // It dies, and its lease runs out.
      const free = await holdElsewhere(storage);
      await free();
      const harness = open(storage, 1e4);
      await Promise.all([
        harness.execute('start', as('start')),
        harness.execute('steer', as('steer', 'between-rounds')),
        harness.execute('now', as('now', 'interrupt')),
      ]);
      await runToEnd(harness);
      expect(sentTexts(server)).toEqual([
        'start',
        'steer',
        'now',
      ]);
    });

    it('runs after a turn that was given up, when it comes just as a host has taken that up', async () => {
      const { server, open } = twoHolds();
      const storage = make();
      const dead = open(storage, 1e4);
      await dead.execute('start', as('start'));
      await holding(dead);
      // An interrupt was sent to it, and it died before that had a turn.
      const record = await storage.get<{
        turn: object;
      }>(RECORD);
      await storage.set(RECORD, {
        ...record,
        turn: {
          ...record?.turn,
          sentAgain: [],
        },
      });
      const free = await holdElsewhere(storage);
      await free();
      let pathLists = 0;
      let sending: Promise<void> | undefined;
      const harness = open(
        {
          ...storage,
          list: async (prefix) => {
            pathLists += prefix.endsWith(':path:') ? 1 : 0;
            // The first is as it loads the turn. By the second one the turn is on record as begun, and
            // the host looks at the answers it goes on with.
            if (!sending && pathLists === 2) {
              sending = harness.execute('steer', as('steer', 'between-rounds'));
              await sending;
            }
            return storage.list(prefix);
          },
        },
        1e4,
      );
      await harness.wake(THREAD);
      while (!sending) {
        await Bun.sleep(1);
      }
      await runToEnd(harness);
      expect(sentTexts(server)).toEqual([
        'start',
        'steer',
      ]);
      expect(server.rounds).toHaveLength(3);
    });

    for (const isSentAgain of [
      false,
      true,
    ]) {
      const how = isSentAgain ? ', also when it is sent again' : '';
      it(`runs behind a message sent before it when its turn leaves it${how}`, async () => {
        const { server, open } = twoHolds();
        const harness = open(make(), 1e4, {
          contextLayers: [
            steerLayer([]),
          ],
        });
        await harness.execute('start', as('start'));
        await holding(harness);
        await harness.execute('before', as('before'));
        await harness.execute('steer', as('steer', 'between-rounds'));
        await harness.execute('after', as('after'));
        if (isSentAgain) {
          await harness.execute('steer', as('steer', 'between-rounds'));
        }
        await runToEnd(harness);
        expect(sentTexts(server)).toEqual([
          'start',
          'before',
          'steer',
          'after',
        ]);
      });
    }

    it('runs after an interrupt that comes while a layer looks at it', async () => {
      const { server, open } = twoHolds();
      const harness = open(make(), 1e4);
      const judged = Promise.withResolvers<void>();
      let isAsked = false;
      await harness.execute('start', {
        ...as('start'),
        extraContextLayers: [
          {
            id: 'judge',
            slot: 900,
            scope: 'thread',
            hooks: {
              onSteer: async () => {
                isAsked = true;
                await judged.promise;
                return {
                  action: 'drop',
                };
              },
            },
          },
        ],
      });
      await holding(harness);
      await harness.execute('before', as('before'));
      await harness.execute('steer', as('steer', 'between-rounds'));
      await harness.execute('after', as('after'));
      while (!isAsked) {
        await Bun.sleep(1);
      }
      await harness.execute('now', as('now', 'interrupt'));
      judged.resolve();
      await runToEnd(harness);
      expect(sentTexts(server)).toEqual([
        'start',
        'now',
        'before',
        'steer',
        'after',
      ]);
    });
  });
}

for (const { kind, make } of SHARED) {
  describe(`a steer that a parked turn has heard (${kind})`, () => {
    /** A turn that heard `steer` and then parked on one more call. */
    async function parkedAfterSteer(harness: Harness): Promise<void> {
      await park(harness, as('start'));
      await harness.execute('steer', as('steer', 'between-rounds'));
      await harness.waitForIdle();
      expect((await harness.pending(THREAD)).map(({ callId }) => callId)).toEqual([
        'call_again',
      ]);
    }

    it('is not run again when an interrupt stops the turn as another host resumes it', async () => {
      const storage = make();
      const { server, open } = twoHolds(undefined, askAgainAfter('steer'));
      const harness = open(storage);
      await parkedAfterSteer(harness);
      // The record still has it: another host kept a copy.
      const record = await storage.get<object>(RECORD);
      await storage.set(RECORD, {
        ...record,
        steers: [
          {
            id: 'steer',
            input: 'steer',
            deliveryMode: 'between-rounds',
            enqueuedAt: 1,
          },
        ],
      });
      let sent: Promise<unknown> | undefined;
      // The turn is on record again, and has put back nothing of what it had heard.
      const interruptAsBegins = async (value: unknown): Promise<void> => {
        const next = JSON.stringify(value);
        if (!sent && next.includes('"turn"') && !next.includes('"parked"')) {
          sent = other.execute('now', as('now', 'interrupt'));
          await Bun.sleep(5);
        }
      };
      const other: Harness = open({
        ...storage,
        swap: async (key, prev, next) => {
          if (key === RECORD) {
            await interruptAsBegins(next);
          }
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
        swapGuarded:
          storage.swapGuarded &&
          (async (write) => {
            if (write.key === RECORD) {
              await interruptAsBegins(write.next);
            }
            return (await storage.swapGuarded?.(write)) ?? false;
          }),
      });
      await other.execute(ALLOW_AGAIN, THREAD);
      await runToEnd(other);
      assert(sent);
      await sent;
      await runToEnd(other);
      expect(count(sentTexts(server), 'steer')).toBe(1);
      expect(sentTexts(server).at(-1)).toBe('now');
    });
  });

  describe(`a steer that another host has had (${kind})`, () => {
    it('runs with the interrupt when the turn that this replaces has heard it', async () => {
      const storage = make();
      const { server, open } = twoHolds();
      const free = await holdElsewhere(storage);
      const written: unknown[] = [];
      const harness = open({
        ...storage,
        swap: async (key, prev, next) => {
          if (key === RECORD) {
            written.push(next);
          }
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
        swapGuarded:
          storage.swapGuarded &&
          (async (write) => {
            if (write.key === RECORD) {
              written.push(write.next);
            }
            return (await storage.swapGuarded?.(write)) ?? false;
          }),
      });
      const theirs = {
        executionId: 'theirs',
        messageIds: [
          'other',
        ],
        parked: {},
      };
      await storage.set(RECORD, {
        items: [],
        turn: theirs,
      });
      await harness.execute('now', as('now', 'interrupt'));
      await harness.execute('steer', as('steer', 'between-rounds'));
      const record = await storage.get<{
        turn: object;
      }>(RECORD);
      // The host with the lease applies the steer in that turn, which parks again.
      await storage.set(RECORD, {
        ...record,
        turn: {
          ...record?.turn,
          takenSteers: [
            'steer',
          ],
        },
      });
      written.splice(0);
      await free();
      await runToEnd(harness);
      // A host that dies at any moment leaves it for the next one.
      expect(written.length).toBeGreaterThan(1);
      expect(written.filter((each) => !JSON.stringify(each).includes('"steer"'))).toEqual([]);
      expect(sentTexts(server)).toEqual([
        'now',
        'steer',
      ]);
    });

    it('stays with a turn that began after the interrupt was sent, and heard it, and the interrupt waits', async () => {
      const storage = make();
      const { server, open } = twoHolds();
      const free = await holdElsewhere(storage);
      const harness = open(storage);
      await harness.execute('now', as('now', 'interrupt'));
      await harness.execute('steer', as('steer', 'between-rounds'));
      const record = await storage.get<object>(RECORD);
      await storage.set(RECORD, {
        ...record,
        turn: {
          executionId: 'theirs',
          messageIds: [
            'other',
          ],
          takenSteers: [
            'steer',
          ],
          parked: {},
        },
      });
      await free();
      await harness.waitForIdle();
      expect(await storage.get(RECORD)).toMatchObject({
        turn: {
          executionId: 'theirs',
          takenSteers: [
            'steer',
          ],
        },
        steers: [
          {
            id: 'now',
            deliveryMode: 'next-turn',
            missed: true,
          },
          // It leaves the record as that turn goes on.
          {
            id: 'steer',
          },
        ],
      });
      expect(server.rounds).toEqual([]);
    });

    it('goes into the turn of an interrupt once when it was sent again', async () => {
      const storage = make();
      const { server, open } = twoHolds();
      const free = await holdElsewhere(storage);
      const harness = open(storage);
      await harness.execute('now', as('now', 'interrupt'));
      // Another host has given its turn up: the steer is kept for after that one.
      await storage.set(RECORD, {
        items: [],
        steers: [],
        turn: {
          executionId: 'theirs',
          messageIds: [
            'other',
          ],
          sentAgain: [],
        },
      });
      await harness.execute('steer', as('steer', 'next-item'));
      // The next turn there takes it, and has yet to answer.
      await storage.set(RECORD, {
        items: [],
        steers: [],
        turn: {
          executionId: 'next',
          messageIds: [
            'steer',
          ],
        },
      });
      await harness.execute('steer', as('steer', 'next-item'));
      await free();
      await runToEnd(harness);
      expect(sentTexts(server)).toEqual([
        'now',
        'steer',
      ]);
    });

    it('goes with a cut turn that another message replaces, and whoever sent it is told', async () => {
      const storage = make();
      const { server, open } = twoHolds();
      const free = await holdElsewhere(storage);
      await storage.set(RECORD, {
        items: [],
        steers: [
          {
            id: 'steer',
            input: 'steer',
            deliveryMode: 'between-rounds',
            enqueuedAt: 1,
          },
        ],
        turn: {
          executionId: 'theirs',
          messageIds: [
            'other',
          ],
          takenSteers: [
            'steer',
          ],
        },
      });
      const harness = open(storage);
      const events = eventsOf(harness);
      await harness.execute('message', as('message'));
      await harness.execute('steer', as('steer', 'between-rounds'));
      await free();
      await runToEnd(harness);
      expect(sentTexts(server)).toEqual([
        'message',
      ]);
      const begun = events.find(
        ({ type, data }) => type.endsWith(':turn_started') && data.messageIds?.includes('steer'),
      );
      assert(begun);
      expect(
        events.filter(({ data }) => data.turnId === begun.data.turnId).map(({ type }) => type),
      ).toEqual([
        'decisions:turn_started',
        'decisions:turn_aborted',
      ]);
      expect((await harness.getStoredThread('t'))?.messages).toContainEqual({
        id: 'steer',
        status: 'retry',
      });
    });

    it('is left on record by a host that gave it up, when another host keeps it again', async () => {
      const storage = make();
      const { open } = twoHolds();
      const free = await holdElsewhere(storage);
      const harness = open(storage, 1e4);
      await harness.execute('start', as('start'));
      await harness.execute('steer', as('steer', 'between-rounds'));
      const record = await storage.get<{
        steers: unknown[];
      }>(RECORD);
      assert(record?.steers.length === 1);
      // Another host's turn takes it, and is given up.
      await storage.set(RECORD, {
        items: [],
      });
      await free();
      await holding(harness);
      expect(harness.getQueueSize(THREAD)).toBe(0);
      // Sent once more, to that host.
      await storage.set(RECORD, {
        ...(await storage.get<object>(RECORD)),
        steers: record.steers,
      });
      await runToEnd(harness);
      expect(await storage.get(RECORD)).toMatchObject({
        steers: record.steers,
      });
    });
  });
}

for (const { kind, make } of STORAGES) {
  describe(`a steer that comes as its turn begins (${kind})`, () => {
    /**
     * Sends the steer at storage call number `at` of the turn's start. An interrupt that drops
     * kept steers cuts that turn once it has taken the steer, and before the model hears it.
     */
    async function cutWithSteer(at: number): Promise<string[]> {
      const { server, open } = twoHolds();
      const cut = Promise.withResolvers<void>();
      let sent: Promise<void> | undefined;
      let isTaken = false;
      let calls = 0;
      const send = (): void => {
        sent ??= harness.execute('steer', as('steer', 'next-item'));
      };
      const harness: Harness = open(
        counting(make(), () => {
          calls += 1;
          if (calls === at) {
            send();
          }
        }),
        1e4,
      );
      await harness.execute('start', {
        ...as('start'),
        extraContextLayers: [
          {
            id: 'wait',
            slot: 900,
            scope: 'thread',
            hooks: {
              recall: async () => {
                send();
                await sent;
                return null;
              },
              // Taken in a round that is not over, so that the model has not heard it.
              onSteer: async ({ point }) => ({
                action: point === SteerPoint.Held ? SteerAction.Apply : SteerAction.Defer,
              }),
              onItemAppend: async ({ items }) => {
                if (JSON.stringify(items).includes('"steer"')) {
                  isTaken = true;
                  await cut.promise;
                }
                return {
                  items,
                };
              },
            },
          },
        ],
      });
      while (!isTaken) {
        await Bun.sleep(1);
      }
      await harness.execute('now', {
        ...as('now', 'interrupt'),
        keptSteers: 'drop',
      });
      cut.resolve();
      await runToEnd(harness);
      return sentTexts(server).toSorted();
    }

    it('runs when an interrupt that drops kept steers cuts the turn', async () => {
      for (let at = 1; at <= 30; at += 1) {
        expect([
          at,
          ...(await cutWithSteer(at)),
        ]).toEqual([
          at,
          'now',
          'start',
          'steer',
        ]);
      }
    });
  });
}

/** What a turn on record began with, and whose it is. */
const BegunSchema = z.object({
  turn: z.object({
    messageIds: z.array(z.string()),
    resourceId: z.string().optional(),
  }),
});

for (const { kind, make } of SHARED) {
  describe(`a steer that its turn left behind a message sent before it (${kind})`, () => {
    /**
     * An interrupt whose host died keeps `first`, `plain` and `second`, each from someone else, out of the
     * turn that runs. `first` has a turn, and that leaves the others. Resolves the turns that began,
     * and what the model heard, with an interrupt that comes as the next one opens or without.
     */
    async function leftBehind(isInterrupted: boolean): Promise<{
      begun: string[];
      heard: string[];
    }> {
      const storage = make();
      const slow = Promise.withResolvers<void>();
      const lease = Promise.withResolvers<void>();
      const opening = Promise.withResolvers<void>();
      const { server, open } = twoHolds(() => slow.promise);
      const begun: string[] = [];
      let answered = 0;
      const harness = open(
        gated(storage, async (key, next) => {
          const { data } = BegunSchema.safeParse(next);
          const turn = data && `${data.turn.messageIds.join()} for ${data.turn.resourceId}`;
          if (key === RECORD && turn && begun.at(-1) !== turn) {
            begun.push(turn);
          }
          if (key === LEASE && next !== undefined && answered === 2) {
            opening.resolve();
            await lease.promise;
          }
        }),
        1e4,
      );
      const countAnswers = async (): Promise<void> => {
        for await (const { type } of harness.getFullStream(THREAD)) {
          answered += type.endsWith(':turn_completed') ? 1 : 0;
        }
      };
      void countAnswers();
      await harness.execute('start', as('start'));
      await holding(harness);
      await harness.execute(
        [
          allow('a'),
          allow('b'),
        ],
        THREAD,
      );
      await settle();
      let isDead = false;
      const dead = open(
        gated(storage, () => (isDead ? new Promise(() => undefined) : undefined)),
        1e4,
      );
      await dead.execute('gone', as('gone', 'interrupt'));
      isDead = true;
      for (const [id, mode] of [
        [
          'first',
          'next-item',
        ],
        [
          'plain',
          'next-turn',
        ],
        [
          'second',
          'next-item',
        ],
      ] as const) {
        void ignore(
          harness.execute(id, {
            ...as(id, mode),
            resourceId: `of-${id}`,
          }),
        );
        await Bun.sleep(5);
      }
      slow.resolve();
      await within(opening.promise, 'the opening');
      await settle();
      const sent = isInterrupted
        ? harness.execute('now', {
            ...as('now', 'interrupt'),
            resourceId: 'of-now',
          })
        : undefined;
      await settle();
      lease.resolve();
      await sent;
      await within(harness.waitForIdle(), 'the thread');
      return {
        begun: begun.slice(1),
        heard: sentTexts(server),
      };
    }

    it('does not have the message run for the person who sent the steer, with their options', async () => {
      expect(await leftBehind(false)).toEqual({
        begun: [
          'first for of-first',
          'plain,second for of-plain',
        ],
        heard: [
          'start',
          'first',
          'plain',
          'second',
        ],
      });
    });

    it('is heard in the order sent when an interrupt ends the opening of both', async () => {
      expect(await leftBehind(true)).toEqual({
        begun: [
          'first for of-first',
          'plain,second,now for of-now',
        ],
        heard: [
          'start',
          'first',
          'plain',
          'second',
          'now',
        ],
      });
    });
  });

  describe(`a steer that another host drops from the record (${kind})`, () => {
    it.each([
      true,
      false,
    ])('runs nowhere, and its sender is told (storage said that it had the steer: %p)', async (isAnswered) => {
      const storage = make();
      const { server, open } = twoHolds(undefined, () => ANSWER);
      const free = await holdElsewhere(storage);
      const late = Promise.withResolvers<void>();
      let losesReply = !isAnswered;
      const harness = open(
        writing(
          gated(storage, (key, next) =>
            key === LEASE && next !== undefined ? late.promise : undefined,
          ),
          async (key) => {
            const isKept = JSON.stringify(await storage.get(RECORD))?.includes('"steer"');
            if (losesReply && key === RECORD && isKept) {
              losesReply = false;
              throw new Error('the reply was lost');
            }
          },
        ),
      );
      const other = open(storage);
      await harness.execute('mine', as('mine', 'interrupt'));
      await settle();
      await harness.execute('steer', as('steer', 'next-item'));
      expect(losesReply).toBe(false);
      void ignore(
        other.execute('theirs', {
          ...as('theirs', 'interrupt'),
          keptSteers: 'drop',
        }),
      );
      await settle();
      await free();
      await runToEnd(other);
      const events = eventsOf(harness);
      late.resolve();
      await runToEnd(harness);
      await settle();
      expect(sentTexts(server)).toEqual([
        'theirs',
        'mine',
      ]);
      const began = events.find(({ data }) => data.messageIds?.join() === 'steer');
      assert(began);
      expect(
        events.filter(({ data }) => data.turnId === began.data.turnId).map(({ type }) => type),
      ).toEqual([
        'decisions:turn_started',
        'decisions:turn_aborted',
      ]);
    });
  });
}

for (const { kind, make } of SHARED) {
  describe(`a steer that comes again as an interrupt ends the turn that heard it (${kind})`, () => {
    it.each([
      'this host',
      'another host',
    ] as const)('is heard once more when it came after the interrupt, to %s', async (where) => {
      const { server, open } = twoHolds();
      // The turn hears the steer, and gets no answer.
      server.hangAt.add(2);
      const storage = make();
      const harness = open(storage, 1e4);
      const other = open(storage, 1e4);
      await harness.execute('start', as('start'));
      await holding(harness);
      await harness.execute('steer', as('steer', 'next-item'));
      while (server.rounds.length < 2) {
        await Bun.sleep(1);
      }
      expect(sentTexts(server)).toEqual([
        'start',
        'steer',
      ]);
      await harness.execute('now', as('now', 'interrupt'));
      const asked = where === 'this host' ? harness : other;
      await asked.execute('steer', as('steer', 'next-item'));
      await runToEnd(harness);
      await runToEnd(asked);
      expect(sentTexts(server)).toEqual([
        'start',
        'steer',
        'now',
        'steer',
      ]);
      expect((await asked.getAgentResponse(THREAD)).text).toBe('done');
    });
  });
}

for (const { kind, make } of SHARED) {
  describe(`a steer that a turn had heard before it runs from the top (${kind})`, () => {
    /** Has the turn hear the steer and park, and get stuck. Then `settling` restarts it, and drops kept steers. */
    async function restarted(isSentHere: boolean): Promise<string[]> {
      const storage = make();
      const { server, open } = twoHolds(undefined, askAgainAfter('steer'));
      const harness = open(storage);
      await park(harness, as('start'));
      await harness.execute('steer', as('steer', 'between-rounds'));
      await harness.waitForIdle();
      const record = await storage.get<{
        turn: object;
      }>(RECORD);
      await storage.set(RECORD, {
        ...record,
        turn: {
          ...record?.turn,
          parked: undefined,
          stuck: {
            path: 'agent',
            from: '1',
            to: '2',
          },
        },
      });
      const settling = isSentHere ? harness : open(storage);
      await settling.execute(
        {
          type: 'noetic:decision',
          action: 'restart',
        },
        {
          ...THREAD,
          keptSteers: 'drop',
        },
      );
      await runToEnd(settling);
      return sentTexts(server);
    }

    it('is heard again on the host that it was sent to, which drops kept steers', async () => {
      expect(await restarted(true)).toEqual([
        'start',
        'steer',
      ]);
    });

    it('is dropped on a host that nobody sent it to', async () => {
      expect(await restarted(false)).toEqual([
        'start',
      ]);
    });

    it('is heard again though storage refused it as it was sent', async () => {
      const storage = make();
      const { server, open } = twoHolds(undefined, askAgainAfter('steer'));
      const { swap } = storage;
      assert(swap);
      let refuses = false;
      const harness = open(
        {
          ...storage,
          // A steer is kept with a plain write of the record.
          swap: async (key, ...change) => {
            if (refuses && key === RECORD) {
              refuses = false;
              throw new Error('storage is full');
            }
            return swap(key, ...change);
          },
        },
        1e2,
      );
      await harness.execute('start', as('start'));
      await holding(harness);
      refuses = true;
      await harness.execute('steer', as('steer', 'next-item'));
      expect(refuses).toBe(false);
      await harness.waitForIdle();
      expect(sentTexts(server)).toEqual([
        'start',
        'steer',
      ]);
      const record = await storage.get<{
        turn: object;
      }>(RECORD);
      await storage.set(RECORD, {
        ...record,
        turn: {
          ...record?.turn,
          parked: undefined,
          stuck: {
            path: 'agent',
            from: '1',
            to: '2',
          },
        },
      });
      const next = open(storage);
      await next.execute(
        {
          type: 'noetic:decision',
          action: 'restart',
        },
        THREAD,
      );
      await runToEnd(next);
      expect(sentTexts(server)).toEqual([
        'start',
        'steer',
      ]);
    });
  });
}
