/**
 * An `abort()` of a turn at rest, or as it comes to rest: what was kept behind it goes on, and
 * nothing that was sent before brings it back (spec 23a § Sessions).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/types';
import { isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import {
  allow,
  as,
  ignore,
  LEASE,
  LEASED,
  park,
  RECORD,
  sentTexts,
  settle,
  stopServers,
  THREAD,
  twoHolds,
  userText,
  within,
} from './_two-holds';

afterEach(stopServers);

const ALLOW_BOTH = [
  allow('a'),
  allow('b'),
];

const ALL = [
  {
    kind: 'storage without swap',
    make: (): StorageAdapter => createInMemoryStorage(),
  },
  ...LEASED,
];

const ParkedSchema = z.object({
  turn: z.object({
    parked: z.object({}),
  }),
});

interface Watch {
  before?(key: string, next?: unknown): void;
  after?(key: string, next: unknown): void;
}

/** `storage`, with what is told of each operation as it begins, and of each write once it landed. */
function watched(storage: StorageAdapter, { before, after }: Watch): StorageAdapter {
  const { list, swap, swapGuarded } = storage;
  const write = async <T>(key: string, next: unknown, run: () => Promise<T>): Promise<T> => {
    before?.(key, next);
    const done = await run();
    after?.(key, next);
    return done;
  };
  return {
    ...storage,
    get: async <T>(key: string): Promise<T | null> => {
      before?.(key);
      return storage.get<T>(key);
    },
    list:
      list &&
      (async (prefix) => {
        before?.(prefix);
        return list(prefix);
      }),
    set: (key, value) => write(key, value, () => storage.set(key, value)),
    delete: (key) => write(key, undefined, () => storage.delete(key)),
    swap: swap && ((key, prev, next) => write(key, next, () => swap(key, prev, next))),
    swapGuarded:
      swapGuarded && ((change) => write(change.key, change.next, () => swapGuarded(change))),
  };
}

async function untilHeld(harness: AgentHarness): Promise<void> {
  const poll = async (): Promise<void> => {
    while ((await harness.pending(THREAD)).length < 2) {
      await Bun.sleep(1);
    }
  };
  await within(poll(), 'the held calls');
}

/** What a process that died left in `storage`, without its lease. */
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

/** A turn cut off while it held two calls. */
async function leftHolding(make: () => StorageAdapter): Promise<StorageAdapter> {
  const storage = make();
  const died = twoHolds().open(storage, 1e8);
  await died.execute('start', as('start'));
  await untilHeld(died);
  return leftBy(storage, make);
}

/** A parked turn that holds two calls. */
async function leftParked(make: () => StorageAdapter): Promise<StorageAdapter> {
  const storage = make();
  await park(twoHolds().open(storage), as('start'));
  return leftBy(storage, make);
}

/** A turn cut off whose two calls were allowed by a process that died before it woke the turn. */
async function leftAllowed(make: () => StorageAdapter): Promise<StorageAdapter> {
  const storage = await leftHolding(make);
  const answered = Promise.withResolvers<StorageAdapter>();
  const died = twoHolds().open(storage, 1e8, {
    turnOptions: async () => {
      answered.resolve(leftBy(storage, make));
      await new Promise(() => undefined);
      return {};
    },
  });
  void ignore(died.execute(ALLOW_BOTH, THREAD));
  return within(answered.promise, 'the answers');
}

for (const { kind, make } of LEASED) {
  describe(`what is kept behind a turn that is aborted, on ${kind}`, () => {
    for (const when of [
      'before',
      'after',
    ] as const) {
      it(`runs when the abort comes just ${when} the turn is parked`, async () => {
        const { open, server } = twoHolds();
        let aborted: Promise<unknown> | undefined;
        const harness: AgentHarness = open(
          watched(make(), {
            [when]: (key: string, next: unknown) => {
              if (key === RECORD && ParkedSchema.safeParse(next).success) {
                aborted ??= harness.abort(THREAD);
              }
            },
          }),
          30,
        );
        void ignore(harness.execute('start', as('start')));
        await untilHeld(harness);
        await harness.execute('other', as('other'));
        await settle();
        while (!aborted) {
          await Bun.sleep(1);
        }
        await within(aborted, 'abort()');
        await within(harness.waitForIdle(), 'the kept message');
        expect(sentTexts(server)).toEqual([
          'other',
        ]);
      });
    }

    it('runs when the turn had parked before', async () => {
      const { open, server } = twoHolds();
      const harness = open(make());
      await park(harness, as('start'));
      await harness.execute('other', as('other'));
      await within(harness.abort(THREAD), 'abort()');
      await within(harness.waitForIdle(), 'the kept message');
      expect(server.rounds).toHaveLength(2);
      expect(sentTexts(server)).toEqual([
        'other',
      ]);
    });
  });
}

for (const { kind, make } of ALL) {
  describe(`a turn aborted while something brings it back, on ${kind}`, () => {
    /** What brings the turn back, and what the turn was left with. */
    const causes: Record<
      string,
      {
        left(make: () => StorageAdapter): Promise<StorageAdapter>;
        send(harness: AgentHarness): Promise<unknown>;
      }
    > = {
      'the approval of its calls': {
        left: leftHolding,
        send: (harness) => harness.execute(ALLOW_BOTH, THREAD),
      },
      'the approval of its calls, with a message': {
        left: leftHolding,
        send: (harness) =>
          harness.execute(
            [
              ...ALLOW_BOTH,
              userText('go'),
            ],
            as('go'),
          ),
      },
      ...(kind !== 'storage without swap' && {
        'the approval of its calls once it had parked': {
          left: leftParked,
          send: (harness: AgentHarness) => harness.execute(ALLOW_BOTH, THREAD),
        },
        'the approval of its calls once it had parked, with a message': {
          left: leftParked,
          send: (harness: AgentHarness) =>
            harness.execute(
              [
                ...ALLOW_BOTH,
                userText('go'),
              ],
              as('go'),
            ),
        },
      }),
      'a routine wake': {
        left: leftAllowed,
        send: (harness) => harness.wake(),
      },
      'a wake of the thread': {
        left: leftAllowed,
        send: (harness) => harness.wake(THREAD),
      },
    };

    for (const [cause, { left, send }] of Object.entries(causes)) {
      // Every operation of storage, and the question for the turn's options, is a place to abort.
      it(`runs no tool once abort() has settled, wherever it finds ${cause}`, async () => {
        const wrong: string[] = [];
        let stops = 0;
        for (let at = 0; ; at += 1) {
          const { open, runs } = twoHolds();
          let steps = 0;
          let isOn = false;
          let runsBefore = 0;
          let runsThen: number | undefined;
          let aborted: Promise<void> | undefined;
          const step = (): void => {
            if (!isOn || steps > at) {
              return;
            }
            steps += 1;
            if (steps > at) {
              runsBefore = runs.length;
              aborted = harness.abort(THREAD).then(() => {
                runsThen = runs.length;
              });
            }
          };
          const harness: AgentHarness = open(
            watched(await left(make), {
              before: step,
            }),
            1e8,
            {
              turnOptions: async () => {
                step();
                await Bun.sleep(1);
                return {};
              },
            },
          );
          isOn = true;
          const sent = ignore(send(harness));
          await within(sent, `what was sent, at ${at}`);
          await Bun.sleep(1);
          if (!aborted || runsBefore > 0) {
            // The turn had run its tools by then: there is nothing left to hold back.
            await ignore(aborted ?? Promise.resolve());
            break;
          }
          stops += 1;
          await within(aborted, `abort() at ${at}`);
          await Bun.sleep(5);
          // Nor does a routine wake bring it back later.
          await harness.wake();
          await Bun.sleep(5);
          if (runs.length !== runsThen) {
            wrong.push(`${at}: ${runs.length} tools ran`);
          }
          void ignore(harness.abort(THREAD));
        }
        expect(wrong).toEqual([]);
        expect(stops).toBeGreaterThan(3);
      }, 60e3);
    }
  });
}

describe('a turn aborted before its approval brought it back', () => {
  for (const { kind, make } of ALL.filter(({ make }) => !make().swapGuarded)) {
    it(`goes on with that approval when its message is sent again, on ${kind}`, async () => {
      let aborted: Promise<unknown> | undefined;
      const { open, runs } = twoHolds();
      const harness: AgentHarness = open(await leftHolding(make), 1e8, {
        turnOptions: async () => {
          aborted ??= harness.abort(THREAD);
          await aborted;
          return {};
        },
      });
      await within(harness.execute(ALLOW_BOTH, THREAD), 'the approval');
      await within(harness.waitForIdle(), 'the thread');
      assert(aborted);
      expect(runs).toEqual([]);

      await harness.execute('start', as('start'));
      await within(harness.waitForIdle(), 'the turn');
      expect(runs).toEqual([
        'a',
        'b',
      ]);
    });
  }
});

for (const { kind, make } of ALL) {
  describe(`a message sent with an approval, as the turn is aborted, on ${kind}`, () => {
    // Told apart by the record alone: the approval lands on a turn that was given up already.
    it('runs by itself when the abort comes before the message has its place', async () => {
      let aborted: Promise<unknown> | undefined;
      const { open, runs, server } = twoHolds();
      const harness: AgentHarness = open(
        watched(await leftHolding(make), {
          before: () => {
            aborted ??= harness.abort(THREAD);
          },
        }),
        1e8,
      );
      await harness.execute(
        [
          ...ALLOW_BOTH,
          userText('go'),
        ],
        as('go'),
      );
      await within(untilHeld(harness), 'the turn of the message');
      assert(aborted);
      await aborted;
      expect(runs).toEqual([]);
      expect(sentTexts(server)).toEqual([
        'go',
      ]);
      void ignore(harness.abort(THREAD));
    });
  });
}

describe('abort() in the turn it stops', () => {
  for (const { kind, make } of ALL) {
    it(`ends the turn when a tool calls it without awaiting it, on ${kind}`, async () => {
      const { open, runs, server } = twoHolds(async (harness) => {
        void ignore(harness.abort(THREAD));
      });
      const harness = open(make(), 1e8);
      void ignore(harness.execute('start', as('start')));
      await untilHeld(harness);
      const answer = harness.getAgentResponse(THREAD).then(
        () => 'answered',
        (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
      );
      await harness.execute(ALLOW_BOTH, THREAD);
      expect(await within(answer, 'the turn')).toBe('cancelled');
      await within(harness.waitForIdle(), 'the thread');
      expect(harness.getStatus(THREAD).kind).toBe('idle');
      expect(runs).toContain('a');
      expect(server.rounds).toHaveLength(1);
    });
  }
});
