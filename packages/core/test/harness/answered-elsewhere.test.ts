/**
 * Another host answers a message as a wake of its turn waits for the lease here. Whoever sent it here
 * is told that answer, whatever they were told before, and nothing of it is left for a later wake
 * (spec 23a § New or a copy).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { ContextData, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { loop } from '../../src/builders/loop-builder';
import { runCode } from '../../src/builders/step-builders';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { until } from '../../src/until/predicates';
import { runToEnd } from './_delivery';
import {
  ANSWER,
  allow,
  as,
  holdElsewhere,
  ignore,
  LEASED,
  park,
  RECORD,
  sentTexts,
  settle,
  stopServers,
  THREAD,
  twoHolds,
  userText,
} from './_two-holds';

afterEach(stopServers);

/** What `host` tells of `id`, from now on: `replayed` or `aborted`. */
function follow(host: AgentHarness, id: string): string[] {
  const told: string[] = [];
  const listen = async (): Promise<void> => {
    let running: unknown;
    for await (const { type, data } of host.getFullStream(THREAD)) {
      if (type.endsWith(':turn_started')) {
        running = data.messageIds;
      }
      const ids = type.endsWith(':turn_replayed') ? data.messageIds : running;
      const [, what] = /:turn_(replayed|aborted)$/.exec(type) ?? [];
      if (what && Array.isArray(ids) && ids.includes(id)) {
        told.push(what);
      }
    }
  };
  void listen();
  return told;
}

/** The turn of `messageIds` finished on another host. */
const finishElsewhere = (
  storage: StorageAdapter,
  messageIds: ReadonlyArray<string>,
  steers: ReadonlyArray<string> = [],
): Promise<void> =>
  storage.set(RECORD, {
    items: [],
    done: [
      {
        executionId: 'theirs',
        messageIds,
        steers,
        text: 'their answer',
      },
    ],
  });

/** What a host leaves that died in its turn, with a steer kept for that. */
const CUT_WITH_STEER = {
  items: [],
  turn: {
    executionId: 'theirs',
    messageIds: [
      'start',
    ],
    inputItems: [
      userText('start'),
    ],
  },
  steers: [
    {
      id: 'steer',
      input: 'steer',
      deliveryMode: 'next-item',
      enqueuedAt: 1,
    },
  ],
};

for (const { kind, make } of LEASED) {
  describe(`a message that another host answers as a wake waits (${kind})`, () => {
    it.each([
      'retry',
      'dropped',
    ])('is told of, though it was told to be %s before', async (status) => {
      const storage = make();
      const harness = twoHolds().open(storage);
      const told = follow(harness, 'start');
      await park(harness, as('start'));
      const before = await storage.get(RECORD);
      await storage.set(RECORD, {
        items: [],
        unanswered: [
          {
            id: 'start',
            status,
          },
        ],
      });
      await ignore(harness.getAgentResponse(THREAD));
      expect(told).toEqual([
        'aborted',
      ]);
      // A decision there brought it back, say, and a wake finds it.
      await storage.set(RECORD, before);
      const free = await holdElsewhere(storage);
      const woken = ignore(harness.wake(THREAD));
      await settle();
      await finishElsewhere(storage, [
        'start',
      ]);
      await free();
      await woken;
      await harness.waitForIdle();
      expect(await harness.getAgentResponse(THREAD)).toMatchObject({
        text: 'their answer',
      });
      expect(told).toEqual([
        'aborted',
        'replayed',
      ]);
    });

    it('is told of when a steer waits here too', async () => {
      const storage = make();
      const harness = twoHolds().open(storage);
      const told = follow(harness, 'start');
      await park(harness, as('start'));
      const free = await holdElsewhere(storage);
      const woken = ignore(harness.wake(THREAD));
      await settle();
      await harness.execute('steer', as('steer', 'between-rounds'));
      await finishElsewhere(
        storage,
        [
          'start',
        ],
        [
          'steer',
        ],
      );
      await free();
      await woken;
      await harness.waitForIdle();
      expect(await harness.getAgentResponse(THREAD)).toMatchObject({
        text: 'their answer',
      });
      expect(told).toEqual([
        'replayed',
      ]);
    });

    it('is told of when it was a steer for that turn', async () => {
      const storage = make();
      const harness = twoHolds().open(storage);
      await park(harness, as('start'));
      const free = await holdElsewhere(storage);
      const woken = ignore(harness.wake(THREAD));
      await settle();
      const told = follow(harness, 'steer');
      await harness.execute('steer', as('steer', 'between-rounds'));
      // A later turn there had it.
      await finishElsewhere(storage, [
        'steer',
      ]);
      await free();
      await woken;
      await harness.waitForIdle();
      await ignore(harness.getAgentResponse(THREAD));
      expect(told).toEqual([
        'replayed',
      ]);
    });

    it('is told of again when it was given up, sent again as a steer, and given up again', async () => {
      const storage = make();
      const harness = twoHolds().open(storage);
      const told = follow(harness, 'steer');
      const dropped = {
        id: 'steer',
        status: 'dropped',
      };
      await park(harness, as('steer'));
      await storage.set(RECORD, {
        items: [],
        unanswered: [
          dropped,
        ],
      });
      await ignore(harness.getAgentResponse(THREAD));
      expect(told).toEqual([
        'aborted',
      ]);
      await park(harness, as('start'));
      const free = await holdElsewhere(storage);
      const woken = ignore(harness.wake(THREAD));
      await settle();
      await harness.execute('steer', as('steer', 'between-rounds'));
      await storage.set(RECORD, {
        items: [],
        unanswered: [
          dropped,
        ],
      });
      await free();
      await woken;
      await harness.waitForIdle();
      await ignore(harness.getAgentResponse(THREAD));
      expect(told).toEqual([
        'aborted',
        'aborted',
      ]);
    });

    it('is not taken by the turn of an interrupt that it waits behind', async () => {
      const storage = make();
      const { open, server } = twoHolds();
      const harness = open(storage);
      const told = follow(harness, 'steer');
      const free = await holdElsewhere(storage);
      // The steer comes as the interrupt ends the start of the message before it: no turn takes it yet.
      const sent = Promise.all([
        ignore(harness.execute('m', as('m'))),
        harness.execute('now', as('now', 'interrupt')),
        harness.execute('steer', as('steer', 'between-rounds')),
      ]);
      await settle();
      await finishElsewhere(storage, [
        'm',
        'steer',
      ]);
      await free();
      await sent;
      await runToEnd(harness);
      await ignore(harness.getAgentResponse(THREAD));
      expect(JSON.stringify(server.rounds.map(({ input }) => input))).toContain('"now"');
      expect(JSON.stringify(server.rounds.map(({ input }) => input))).not.toContain('"steer"');
      expect(told).toEqual([
        'replayed',
      ]);
    });

    it('is told of when it came again in one delivery with a message that waits for its turn', async () => {
      const storage = make();
      const harness = twoHolds().open(storage);
      const told = follow(harness, 'm');
      const free = await holdElsewhere(storage);
      const sent = Promise.all([
        ignore(harness.execute('first', as('first'))),
        ignore(harness.execute('late', as('late'))),
        ignore(harness.execute('m', as('m'))),
      ]);
      await settle();
      // The turn of `m` rests on another host: the others wait behind it.
      await storage.set(RECORD, {
        items: [],
        turn: {
          executionId: 'theirs',
          messageIds: [
            'm',
          ],
          inputItems: [
            userText('m'),
          ],
          parked: {
            at: 1,
          },
        },
      });
      await free();
      await sent;
      await harness.waitForIdle();
      expect(told).toEqual([]);
      await finishElsewhere(storage, [
        'm',
        'first',
        'late',
      ]);
      await ignore(harness.getAgentResponse(THREAD));
      expect(told).toEqual([
        'replayed',
      ]);
    });

    it.each([
      true,
      false,
    ])('is over with that wake, with a steer that waits: %j', async (hasSteer) => {
      const storage = make();
      const cut = (id: string) => ({
        items: [],
        turn: {
          executionId: `cut-${id}`,
          messageIds: [
            id,
          ],
          inputItems: [
            userText(id),
          ],
        },
      });
      const { open, server } = twoHolds();
      const harness = open(storage);
      const told = follow(harness, 'm');
      const free = await holdElsewhere(storage);
      await storage.set(RECORD, cut('m'));
      const first = ignore(harness.wake(THREAD));
      await settle();
      await harness.execute('m', as('m'));
      if (hasSteer) {
        await harness.execute('steer', as('steer', 'between-rounds'));
      }
      await finishElsewhere(
        storage,
        [
          'm',
        ],
        [
          'steer',
        ],
      );
      await free();
      await first;
      await harness.waitForIdle();
      expect(told).toEqual([
        'replayed',
      ]);

      // Its answer is off the record as an interrupt ends a wake of another turn.
      const freeAgain = await holdElsewhere(storage);
      await storage.set(RECORD, cut('other'));
      const second = ignore(harness.wake(THREAD));
      await settle();
      await harness.execute('now', as('now', 'interrupt'));
      await freeAgain();
      await second;
      await runToEnd(harness);
      expect(sentTexts(server)).not.toContain('m');
      expect(told).toEqual([
        'replayed',
      ]);
    });
  });

  describe(`a message sent here that nothing here has any more (${kind})`, () => {
    it('is told of when it came again and its turn got stuck on another host', async () => {
      const storage = make();
      const harness = twoHolds().open(storage);
      const told = follow(harness, 'm');
      const free = await holdElsewhere(storage);
      const sent = Promise.all([
        ignore(harness.execute('first', as('first'))),
        ignore(harness.execute('late', as('late'))),
        ignore(harness.execute('m', as('m'))),
      ]);
      await settle();
      await storage.set(RECORD, {
        items: [],
        turn: {
          executionId: 'theirs',
          messageIds: [
            'm',
          ],
          inputItems: [
            userText('m'),
          ],
          stuck: {
            path: 'agent',
            from: '1',
            to: '2',
          },
        },
      });
      await free();
      await sent;
      await harness.waitForIdle();
      // The others still wait behind that turn, and so does whoever asks for a response.
      void ignore(harness.getAgentResponse(THREAD));
      await settle();
      expect(told).toEqual([
        'aborted',
      ]);
    });

    it('is told of when a turn that had taken it failed here, and only once it is answered', async () => {
      const storage = make();
      const { open } = twoHolds((harness) =>
        harness.execute('steer', as('steer', 'between-rounds')),
      );
      const harness = open(storage, 0, {
        // The model has heard the steer by then.
        wrap: (agent) =>
          loop<ContextData, string, string>({
            id: 'agent-then-fail',
            steps: [
              agent,
              runCode<ContextData, string, string>({
                id: 'fail',
                execute: async () => {
                  throw new Error('no luck');
                },
              }),
            ],
            until: until.maxSteps(1),
          }),
      });
      const told = follow(harness, 'steer');
      await park(harness, as('start'));
      await ignore(
        harness.execute(
          [
            allow('a'),
            allow('b'),
          ],
          THREAD,
        ),
      );
      await harness.waitForIdle();
      await ignore(harness.getAgentResponse(THREAD));
      expect(told).toEqual([]);
      await finishElsewhere(
        storage,
        [
          'start',
        ],
        [
          'steer',
        ],
      );
      await ignore(harness.getAgentResponse(THREAD));
      expect(told).toEqual([
        'replayed',
      ]);
    });

    it('is told of when it came again to a turn that had it from the thread and then failed here', async () => {
      const storage = make();
      await storage.set(RECORD, CUT_WITH_STEER);
      const { open, server } = twoHolds(undefined, () => ANSWER);
      const harness: AgentHarness = open(storage, 0, {
        // The model has heard the steer by then.
        wrap: (agent) =>
          loop<ContextData, string, string>({
            id: 'agent-then-fail',
            steps: [
              agent,
              runCode<ContextData, string, string>({
                id: 'fail',
                execute: async () => {
                  await harness.execute('steer', as('steer', 'next-item'));
                  throw new Error('no luck');
                },
              }),
            ],
            until: until.maxSteps(1),
          }),
      });
      const told = follow(harness, 'steer');
      await ignore(harness.wake(THREAD));
      await harness.waitForIdle();
      expect(sentTexts(server)).toEqual([
        'start',
        'steer',
      ]);
      expect(told).toEqual([]);
      await finishElsewhere(
        storage,
        [
          'start',
        ],
        [
          'steer',
        ],
      );
      await ignore(harness.getAgentResponse(THREAD));
      expect(told).toEqual([
        'replayed',
      ]);
    });
  });

  describe(`a steer sent here as a turn that takes it from the thread begins (${kind})`, () => {
    /** What is told of the steer when it comes at read `at` of the record. Undefined when none is that late. */
    async function toldAt(at: number): Promise<string[] | undefined> {
      const storage = make();
      await storage.set(RECORD, CUT_WITH_STEER);
      let reads = 0;
      let sent: Promise<unknown> | undefined;
      const { open } = twoHolds(undefined, () => ANSWER);
      const harness: AgentHarness = open(
        {
          ...storage,
          get: async <T>(key: string): Promise<T | null> => {
            reads += key === RECORD ? 1 : 0;
            if (reads === at) {
              sent ??= ignore(harness.execute('steer', as('steer', 'next-item')));
            }
            const value = await storage.get<T>(key);
            await Bun.sleep(key === RECORD ? 3 : 0);
            return value;
          },
        },
        0,
        {
          wrap: (agent) =>
            loop<ContextData, string, string>({
              id: 'agent-then-fail',
              steps: [
                agent,
                runCode<ContextData, string, string>({
                  id: 'fail',
                  execute: async () => {
                    await sent;
                    throw new Error('no luck');
                  },
                }),
              ],
              until: until.maxSteps(1),
            }),
        },
      );
      const told = follow(harness, 'steer');
      await ignore(harness.wake(THREAD));
      await harness.waitForIdle();
      if (!sent) {
        return undefined;
      }
      await sent;
      await harness.waitForIdle();
      await finishElsewhere(
        storage,
        [
          'start',
        ],
        [
          'steer',
        ],
      );
      await ignore(harness.getAgentResponse(THREAD));
      await settle();
      return told;
    }

    it('is told of whenever it comes', async () => {
      const all = await Promise.all(
        Array.from(
          {
            length: 24,
          },
          (_, at) => toldAt(at + 1),
        ),
      );
      const late = all.filter((told) => told !== undefined);
      expect(late.length).toBeGreaterThan(5);
      for (const told of late) {
        // One that is in the turn from its start is told that it failed.
        expect(told).not.toEqual([]);
      }
    });
  });

  describe(`a message whose turn goes on here (${kind})`, () => {
    /** What the thread keeps once another host has it that `start` was given up. */
    const givenUp = async (storage: StorageAdapter): Promise<void> =>
      storage.set(RECORD, {
        ...z.looseObject({}).parse(await storage.get(RECORD)),
        unanswered: [
          {
            id: 'start',
            status: 'dropped',
          },
        ],
      });

    /** `storage` that calls `written` after each write of the record. */
    const watched = (storage: StorageAdapter, written: () => Promise<void>): StorageAdapter => {
      const { swap, swapGuarded } = storage;
      const around = async (key: string, write: () => Promise<boolean>): Promise<boolean> => {
        const isWritten = await write();
        if (isWritten && key === RECORD) {
          await written();
        }
        return isWritten;
      };
      return {
        ...storage,
        ...(swap && {
          swap: (key, prev, next) => around(key, () => swap(key, prev, next)),
        }),
        ...(swapGuarded && {
          swapGuarded: (change) => around(change.key, () => swapGuarded(change)),
        }),
      };
    };

    it('is not told of as that turn opens', async () => {
      const storage = make();
      let isWoken = false;
      // An interrupt elsewhere gives it up as the turn has just begun again: it is to run after that.
      const harness = twoHolds().open(
        watched(storage, async () => {
          const { turn } =
            (await storage.get<{
              turn?: {
                parked?: unknown;
              };
            }>(RECORD)) ?? {};
          if (isWoken && turn && !turn.parked) {
            isWoken = false;
            await givenUp(storage);
          }
        }),
      );
      const told = follow(harness, 'start');
      await park(harness, as('start'));
      isWoken = true;
      await ignore(harness.wake(THREAD));
      await harness.waitForIdle();
      await ignore(harness.getAgentResponse(THREAD));
      expect(isWoken).toBe(false);
      expect(told).toEqual([
        'aborted',
      ]);
    });

    it('is not told of again when that turn rests once more and is given up', async () => {
      const storage = make();
      const harness = twoHolds().open(storage);
      const told = follow(harness, 'start');
      await park(harness, as('start'));
      const before = await storage.get(RECORD);
      await givenUp(storage);
      await ignore(harness.getAgentResponse(THREAD));
      expect(told).toEqual([
        'aborted',
      ]);
      await storage.set(RECORD, before);
      await ignore(harness.wake(THREAD));
      await harness.waitForIdle();
      await givenUp(storage);
      await ignore(harness.getAgentResponse(THREAD));
      expect(told).toEqual([
        'aborted',
      ]);
    });

    it('is named by it, after the message that resumed it', async () => {
      const storage = make();
      await storage.set(RECORD, {
        items: [],
        turn: {
          executionId: 'cut',
          messageIds: [
            'm',
            'n',
          ],
          inputItems: [
            userText('m'),
            userText('n'),
          ],
        },
      });
      const harness = twoHolds().open(storage);
      const started: unknown[] = [];
      const listen = async (): Promise<void> => {
        for await (const { type, data } of harness.getFullStream(THREAD)) {
          if (type.endsWith(':turn_started')) {
            started.push(data.messageIds);
          }
        }
      };
      void listen();
      await harness.execute('n', as('n'));
      await ignore(harness.getAgentResponse(THREAD));
      expect(started).toEqual([
        [
          'n',
          'm',
        ],
      ]);
    });
  });
}
