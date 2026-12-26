/**
 * What an `abort()` gives up, and what it leaves alone: the turn it stops, the messages and the
 * heard steers that go with it, and the messages behind it (spec 23a § Sessions).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import {
  ALLOW_AGAIN,
  allow,
  as,
  askAgainAfter,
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

const ALL = [
  {
    kind: 'storage without swap',
    make: () => createInMemoryStorage(),
  },
  ...LEASED,
];

const ALLOW_BOTH = [
  allow('a'),
  allow('b'),
];

const ParkedSchema = z.object({
  turn: z.object({
    parked: z.object({}),
  }),
});

const SteeredSchema = z.looseObject({
  turn: z.looseObject({}),
});

const BegunSchema = z.object({
  turn: z.object({
    messageIds: z.array(z.string()),
  }),
});

/** Whether `record` is a thread's, with its turn parked. */
const isParked = (record: unknown): boolean => ParkedSchema.safeParse(record).success;

/** Whether `record` is a thread's, with a turn that has the message `id`. */
const isTurnOf = (record: unknown, id: string): boolean =>
  BegunSchema.safeParse(record).data?.turn.messageIds.includes(id) === true;

/** `before` runs ahead of every read and write, and `after` once a write has landed. */
function watched(
  storage: StorageAdapter,
  before: (key: string, next?: unknown) => Promise<void> | void,
  after: (key: string, next: unknown) => void = () => {},
): StorageAdapter {
  const { swap, swapGuarded } = storage;
  const write = async <T>(key: string, next: unknown, run: () => Promise<T>): Promise<T> => {
    await before(key, next);
    const done = await run();
    after(key, next);
    return done;
  };
  return {
    ...storage,
    get: async <T>(key: string): Promise<T | null> => {
      await before(key);
      return storage.get<T>(key);
    },
    set: (key, value) => write(key, value, () => storage.set(key, value)),
    swap: swap && ((key, prev, next) => write(key, next, () => swap(key, prev, next))),
    swapGuarded:
      swapGuarded && ((change) => write(change.key, change.next, () => swapGuarded(change))),
  };
}

const outcomeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'resolved',
    (error: unknown) => String(error),
  );

async function untilHeld(harness: AgentHarness, callIds: string[]): Promise<void> {
  const held = async (): Promise<string> =>
    (await harness.pending(THREAD))
      .map(({ callId }) => callId)
      .sort()
      .join();
  const poll = async (): Promise<void> => {
    while ((await held()) !== callIds.join()) {
      await Bun.sleep(1);
    }
  };
  await within(poll(), `the hold of ${callIds.join()}`);
}

/** What another process left, without its lease. */
async function leftBy(
  storage: StorageAdapter,
  make: () => StorageAdapter,
): Promise<StorageAdapter> {
  const left = make();
  for (const key of (await storage.list?.('')) ?? []) {
    if (key !== LEASE) {
      await left.set(key, structuredClone(await storage.get(key)));
    }
  }
  return left;
}

/** A turn cut off while it held its calls. */
async function leftCutOff(make: () => StorageAdapter): Promise<StorageAdapter> {
  const storage = make();
  const died = twoHolds().open(storage, 1e8);
  await died.execute('start', as('start'));
  await untilHeld(died, [
    'call_a',
    'call_b',
  ]);
  return leftBy(storage, make);
}

/** A turn at rest that has heard a steer: parked, or stopped where a turn never parks. */
async function leftSteered(make: () => StorageAdapter): Promise<StorageAdapter> {
  const storage = make();
  const harness = twoHolds(undefined, askAgainAfter('steer')).open(storage);
  void ignore(harness.execute('start', as('start')));
  await untilHeld(harness, [
    'call_a',
    'call_b',
  ]);
  await harness.execute('steer', as('steer', 'between-rounds'));
  await untilHeld(harness, [
    'call_again',
  ]);
  if (storage.swap) {
    await within(harness.waitForIdle(), 'the steered turn');
    return leftBy(storage, make);
  }
  // Without `swap` it does not park: this is what it leaves when it fails. An abort would give it
  // up, and the steer sent again after that would be new (spec 23a § New or a copy).
  const left = await leftBy(storage, make);
  const record = SteeredSchema.parse(await left.get(RECORD));
  await left.set(RECORD, {
    ...record,
    turn: {
      ...record.turn,
      takenSteers: [
        'steer',
      ],
      stopped: {
        at: 1,
        reason: 'failed',
      },
    },
  });
  return left;
}

for (const { kind, make } of ALL) {
  describe(`abort() on ${kind}`, () => {
    it('settles while the turn behind the one it stopped holds a call', async () => {
      const { open, runs, server } = twoHolds();
      const harness = open(make(), 1e8);
      const held = [
        'call_a',
        'call_b',
      ];
      const sent = [
        ignore(harness.execute('start', as('start'))),
      ];
      await untilHeld(harness, held);
      sent.push(ignore(harness.execute('other', as('other'))));
      await settle();
      await within(harness.abort(THREAD), 'abort()');
      // Nobody has answered: these are the calls of the turn behind it.
      await untilHeld(harness, held);
      expect(runs).toEqual([]);
      await harness.execute(ALLOW_BOTH, THREAD);
      await within(harness.waitForIdle(), 'the thread');
      await Promise.all(sent);
      expect(runs.toSorted()).toEqual([
        'a',
        'b',
      ]);
      expect(sentTexts(server).at(-1)).toBe('other');
    });

    it('takes a copy of a heard steer with a turn it stops at any point of its opening', async () => {
      let stops = 0;
      for (let at = 0; at < 12; at += 1) {
        const left = await leftSteered(make);
        const { open, runs, server } = twoHolds(undefined, askAgainAfter('steer'));
        let reads = 0;
        let isSentAgain = false;
        let asked: Promise<unknown> | undefined;
        let aborted: Promise<unknown> | undefined;
        const harness: AgentHarness = open(
          watched(left, async () => {
            if (harness.getStatus(THREAD).kind !== 'generating') {
              // The turn is being ended, and only the copy keeps the thread from being done.
              if (aborted && harness.getQueueSize(THREAD) === 1) {
                asked ??= ignore(harness.getAgentResponse(THREAD));
              }
              return;
            }
            if (!isSentAgain) {
              isSentAgain = true;
              void ignore(harness.execute('steer', as('steer')));
            }
            if (harness.getQueueSize(THREAD) === 0) {
              await Bun.sleep(1);
              return;
            }
            reads += 1;
            if (reads === at + 1) {
              aborted = harness.abort(THREAD);
            }
          }),
        );
        // What brings the turn back.
        const sent = ignore(
          left.swap
            ? harness.execute(
                [
                  ALLOW_AGAIN,
                ],
                THREAD,
              )
            : harness.execute('start', as('start')),
        );
        await settle();
        if (!aborted || runs.length > 0) {
          // The turn had opened by then.
          continue;
        }
        stops += 1;
        await within(aborted, `abort() at ${at}`);
        await within(asked ?? aborted, `getAgentResponse() at ${at}`);
        await within(harness.waitForIdle(), 'the thread');
        expect(`${at}: ${server.rounds.length} rounds`).toBe(`${at}: 0 rounds`);
        expect(harness.getQueueSize(THREAD)).toBe(0);
        await sent;
      }
      expect(stops).toBeGreaterThan(2);
    });

    it('that could not end its turn is remembered when the next start is aborted too', async () => {
      const left = await leftCutOff(make);
      const { open, runs, server } = twoHolds();
      const outcomes: Promise<string>[] = [];
      const turnIds: string[] = [];
      let isBroken = false;
      const behind = [
        'one',
        'two',
      ];
      const harness: AgentHarness = open(
        watched(left, (_key, next) => {
          const status = harness.getStatus(THREAD);
          if (status.kind === 'generating' && !turnIds.includes(status.turnId)) {
            turnIds.push(status.turnId);
            const message = behind.shift();
            if (message) {
              isBroken = turnIds.length === 1;
              void ignore(harness.execute(message, as(message)));
              outcomes.push(
                outcomeOf(harness.abort(THREAD)).finally(() => {
                  isBroken = false;
                }),
              );
            }
          }
          if (isBroken && next !== undefined) {
            throw new Error('storage is out');
          }
        }),
      );
      const sent = ignore(harness.execute(ALLOW_BOTH, THREAD));
      const isHeard = async (): Promise<void> => {
        while (server.rounds.length === 0) {
          await Bun.sleep(1);
        }
      };
      await within(isHeard(), 'the last message');
      await settle();
      expect(runs).toEqual([]);
      expect(await within(outcomes[0] ?? expect.unreachable(), 'abort()')).toContain(
        'storage is out',
      );
      expect(sentTexts(server).at(-1)).toBe('two');
      await within(harness.abort(THREAD), 'the last abort()');
      await sent;
    });
  });
}

for (const { kind, make } of LEASED) {
  describe(`abort() on ${kind}, with other hosts`, () => {
    it('settles before the other host lets the lease go', async () => {
      const storage = make();
      const { open, runs, server } = twoHolds();
      const harness = open(storage);
      const free = await holdElsewhere(storage);
      const sent = [
        ignore(harness.execute('start', as('start'))),
        ignore(harness.execute('other', as('other'))),
      ];
      await settle();
      await within(harness.abort(THREAD), 'abort()');
      expect(server.rounds).toHaveLength(0);
      await free();
      await Promise.all(sent);
      await within(harness.waitForIdle(), 'the thread');
      expect(runs).toEqual([]);
      expect(sentTexts(server)).toEqual([
        'other',
      ]);
    });

    it('settles who asks for the answer while it ends the turn, with a copy of a heard steer queued', async () => {
      const storage = make();
      const { open, runs } = twoHolds(undefined, askAgainAfter('steer'));
      let isAborting = false;
      let asked: Promise<string> | undefined;
      const harness: AgentHarness = open(
        watched(storage, () => {
          const isEnding = isAborting && harness.getStatus(THREAD).kind === 'idle';
          if (isEnding && harness.getQueueSize(THREAD) === 1) {
            asked ??= outcomeOf(harness.getAgentResponse(THREAD));
          }
        }),
      );
      await park(harness, as('start'));
      await harness.execute('steer', as('steer', 'between-rounds'));
      await within(harness.waitForIdle(), 'the steer');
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
      sent.push(ignore(harness.execute('steer', as('steer'))));
      await settle();
      isAborting = true;
      await within(harness.abort(THREAD), 'abort()');
      expect(await within(asked ?? expect.unreachable(), 'getAgentResponse()')).toContain(
        'Cancelled',
      );
      await free();
      await Promise.all(sent);
      await within(harness.waitForIdle(), 'the thread');
      expect(runs).toEqual([]);
    });

    it('that could not drop a turn waiting for the lease keeps it from the message after the next abort', async () => {
      const storage = make();
      let isBroken = false;
      const { open, runs, server } = twoHolds();
      const harness = open(
        watched(storage, (key, next) => {
          if (isBroken && next !== undefined && (key === RECORD || key === LEASE)) {
            throw new Error('storage is out');
          }
        }),
      );
      await park(harness, as('start'));
      const free = await holdElsewhere(storage);
      const sent = [
        ignore(harness.execute(ALLOW_BOTH, THREAD)),
      ];
      await settle();
      sent.push(ignore(harness.execute('one', as('one'))));
      await settle();
      isBroken = true;
      expect(await within(outcomeOf(harness.abort(THREAD)), 'abort()')).toContain('storage is out');
      isBroken = false;
      sent.push(ignore(harness.execute('two', as('two'))));
      await settle();
      await within(harness.abort(THREAD), 'the second abort()');
      await free();
      await Promise.all(sent);
      await within(harness.waitForIdle(), 'the thread');
      expect(runs).toEqual([]);
      expect(sentTexts(server)).toEqual([
        'two',
      ]);
    });

    // Only there does a wake start what is kept behind no turn.
    it.if(kind === 'swapGuarded')(
      'that failed says nothing of the turn that a message kept here begins later',
      async () => {
        const storage = make();
        const { open } = twoHolds();
        let isBroken = true;
        let aborted: Promise<string> | undefined;
        let late: Promise<unknown> | undefined;
        const harness: AgentHarness = open(
          watched(storage, async (key) => {
            if (isBroken && key === LEASE && !aborted) {
              aborted = outcomeOf(harness.abort(THREAD));
            }
            if (isBroken && aborted) {
              throw new Error('storage is out');
            }
            if (key !== RECORD && !late && isParked(await storage.get(RECORD))) {
              // Its turn has parked, and is still being closed out here.
              late = ignore(harness.execute('late', as('late')));
              await settle();
            }
          }),
        );
        await storage.set(RECORD, {
          items: [],
          steers: [
            {
              id: 'start',
              input: 'start',
              deliveryMode: 'next-turn',
              enqueuedAt: 1,
            },
          ],
        });
        await ignore(harness.wake(THREAD));
        await within(harness.waitForIdle(), 'the first start');
        expect(await within(aborted ?? expect.unreachable(), 'abort()')).toContain(
          'storage is out',
        );
        isBroken = false;
        await ignore(harness.wake(THREAD));
        await within(harness.waitForIdle(), 'the thread');
        await (late ?? expect.unreachable());
        await within(harness.waitForIdle(), 'the late message');
        expect(await savedTurn(storage)).toMatchObject({
          messageIds: [
            'start',
          ],
          parked: {},
        });
        expect(await harness.pending(THREAD)).toHaveLength(2);
      },
    );

    for (const mode of [
      'between-rounds',
      'next-item',
    ] as const) {
      it(`leaves a steer (${mode}) that is sent to the host which still runs the turn`, async () => {
        const storage = make();
        const { open, server } = twoHolds();
        // It holds its calls this long before it goes to park, and hears of the abort.
        const harness = open(storage, 3e2);
        void ignore(harness.execute('start', as('start')));
        await untilHeld(harness, [
          'call_a',
          'call_b',
        ]);
        await within(open(storage).abort(THREAD), 'abort()');
        expect(harness.getStatus(THREAD).kind).toBe('generating');
        await harness.execute('steer', as('steer', mode));
        const isHeard = async (): Promise<void> => {
          while (server.rounds.length < 2) {
            await Bun.sleep(1);
          }
        };
        await within(isHeard(), 'the steer');
        expect(sentTexts(server)).toEqual([
          'steer',
        ]);
        await within(harness.abort(THREAD), 'the last abort()');
      });
    }

    it('that failed says nothing of its turn once another host has gone on with it', async () => {
      const storage = await leftCutOff(make);
      const { open } = twoHolds();
      let isBroken = false;
      const harness = open(
        watched(storage, () => {
          if (isBroken) {
            throw new Error('storage is out');
          }
        }),
      );
      const free = await holdElsewhere(storage);
      const sent = [
        ignore(harness.execute('start', as('start'))),
      ];
      await settle();
      isBroken = true;
      expect(await within(outcomeOf(harness.abort(THREAD)), 'abort()')).toMatch(
        /storage is out|could not be read/,
      );
      isBroken = false;
      await free();
      const parks = Promise.withResolvers<void>();
      const other = open(
        watched(storage, async (_key, next) => {
          if (isParked(next)) {
            await parks.promise;
          }
        }),
      );
      const woken = ignore(other.wake(THREAD));
      await untilHeld(other, [
        'call_a',
        'call_b',
      ]);
      await settle();
      // It waits for the other host's lease, and finds the turn parked.
      sent.push(ignore(harness.execute('late', as('late'))));
      await settle();
      parks.resolve();
      await woken;
      await Promise.all(sent);
      await within(other.waitForIdle(), 'the other host');
      await within(harness.waitForIdle(), 'the thread');
      expect(await savedTurn(storage)).toMatchObject({
        messageIds: [
          'start',
        ],
        parked: {},
      });
      expect(await other.pending(THREAD)).toHaveLength(2);
    });

    it('leaves alone the new turn of a message sent again after it', async () => {
      const storage = make();
      const { open, server } = twoHolds(undefined, (input) =>
        askAgainAfter('again')(input).filter(() => JSON.stringify(input).includes('"again"')),
      );
      let late: Promise<unknown> | undefined;
      const harness: AgentHarness = open(
        watched(storage, async (key, next) => {
          if (key === RECORD && !late && isParked(next)) {
            // Comes as the turn parks, so it is the next thing the queue opens.
            late = ignore(harness.execute('late', as('late')));
            await settle();
          }
        }),
      );
      const free = await holdElsewhere(storage);
      const sent = [
        ignore(harness.execute('first', as('start'))),
        ignore(harness.execute('other', as('other'))),
      ];
      await settle();
      await within(harness.abort(THREAD), 'abort()');
      sent.push(ignore(harness.execute('again', as('start'))));
      await free();
      await Promise.all(sent);
      await settle();
      await within(harness.waitForIdle(), 'the thread');
      await late;
      const turn = await savedTurn(storage);
      expect(turn?.messageIds).toEqual([
        'start',
      ]);
      expect(turn?.parked).toBeDefined();
      expect(await harness.pending(THREAD)).toHaveLength(1);
      expect(sentTexts(server)).not.toContain('late');
    });

    for (const when of [
      'before',
      'after',
    ] as const) {
      it(`drops a turn that parks as it is called, ${when} the park is written`, async () => {
        const storage = make();
        const { open, runs } = twoHolds();
        let aborted: Promise<unknown> | undefined;
        const abortAt =
          (at: typeof when) =>
          (key: string, next?: unknown): void => {
            if (at === when && key === RECORD && isParked(next)) {
              aborted ??= harness.abort(THREAD);
            }
          };
        const harness: AgentHarness = open(watched(storage, abortAt('before'), abortAt('after')));
        await ignore(harness.execute('start', as('start')));
        await ignore(harness.getAgentResponse(THREAD));
        await within(aborted ?? expect.unreachable(), 'abort()');
        expect((await savedTurn(storage))?.parked).toBeUndefined();
        expect(await harness.pending(THREAD)).toEqual([]);
        expect(await outcomeOf(harness.execute(ALLOW_BOTH, THREAD))).toContain('refused');
        await within(harness.waitForIdle(), 'the thread');
        expect(runs).toEqual([]);
      });
    }
  });
}

describe('an abort of an interrupt whose turn is just replacing the parked one', () => {
  // Without `swap` a turn with held calls does not park.
  for (const { kind, make, when } of LEASED.flatMap((storage) =>
    [
      'before',
      'after',
    ].map((when) => ({
      ...storage,
      when,
    })),
  )) {
    it(`lets what the thread kept run, ${when} that lands (${kind})`, async () => {
      const storage = make();
      const { open, server } = twoHolds();
      let aborted: Promise<unknown> | undefined;
      let isSent = false;
      // One write takes the parked turn off the record and puts that of the interrupt on it.
      const abortAt =
        (at: string) =>
        (key: string, next?: unknown): void => {
          if (at === when && isSent && key === RECORD && isTurnOf(next, 'now')) {
            aborted ??= harness.abort(THREAD);
          }
        };
      const harness: AgentHarness = open(watched(storage, abortAt('before'), abortAt('after')));
      await park(harness, as('start'));
      await harness.execute('kept', as('kept'));
      isSent = true;
      await ignore(harness.execute('now', as('now', 'interrupt')));
      await ignore(harness.getAgentResponse(THREAD));
      await within(aborted ?? expect.unreachable(), 'abort()');
      // Nobody wakes the thread or sends it anything.
      const hears = async (): Promise<void> => {
        while (!sentTexts(server).includes('kept')) {
          await Bun.sleep(1);
        }
      };
      await within(hears(), 'the kept message');
      expect(sentTexts(server)).not.toContain('now');
    });
  }
});
