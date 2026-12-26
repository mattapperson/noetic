/**
 * A steer that waits both on record and at its host goes with an `interrupt` there, once another
 * host's turn had taken it and failed (spec 23a § New or a copy). The delivery is still that of the
 * `interrupt`: it replaces the failed turn. A message that the thread had kept, whose turn is opening
 * as an `interrupt` comes, goes ahead of that in one turn (spec 08 § Delivery Modes).
 */

import { afterEach, describe, expect, it, mock } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import type { Harness } from './_delivery';
import { count, runToEnd } from './_delivery';
import { LeaseSchema, RecordSchema } from './_stored-thread';
import type { Lease } from './_two-holds';
import {
  allow,
  as,
  holdElsewhere,
  ignore,
  LEASE,
  LEASED,
  leftIn,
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

afterEach(stopServers);

const ANSWER = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [
    {
      type: 'output_text',
      text: 'hi',
      annotations: [],
    },
  ],
};

for (const { kind, make } of LEASED) {
  describe(`a steer that a failed turn had taken (${kind})`, () => {
    it('runs with the interrupt and the message that waited, each once', async () => {
      const storage = make();
      const free = await holdElsewhere(storage);
      const turnOf = (executionId: string, messageIds: ReadonlyArray<string>) => ({
        executionId,
        messageIds,
        inputItems: messageIds.map(userText),
      });
      await storage.set(RECORD, {
        items: [],
        turn: turnOf('running', [
          'theirs',
        ]),
      });
      const { open, server } = twoHolds();
      const harness = open(storage);
      const failures: string[] = [];
      const follow = async (): Promise<void> => {
        for await (const { type, data } of harness.getFullStream(THREAD)) {
          if (type.endsWith(':turn_aborted')) {
            failures.push(String(data.reason));
          }
        }
      };
      void follow();
      await harness.execute('one', as('one'));
      await settle();
      await harness.execute('now', as('now', 'interrupt'));
      await harness.execute('steer', as('steer', 'next-item'));
      await settle();
      // The other host was sent `one` too: its turn has both, and failed.
      await storage.set(RECORD, {
        items: [],
        turn: {
          ...turnOf('failed', [
            'steer',
            'one',
          ]),
          stopped: {
            at: Date.now(),
            reason: 'bad',
          },
        },
      });
      await free();
      await runToEnd(harness);
      const heard = sentTexts(server);
      for (const text of [
        'one',
        'now',
        'steer',
      ]) {
        expect(count(heard, text)).toBe(1);
      }
      expect(failures).toEqual([]);
    });
  });
}

/** `storage`, where `mark` runs just before the write that has a parked turn go on. */
function markedAsItGoesOn(storage: StorageAdapter, mark: () => Promise<void>): StorageAdapter {
  const { swap, swapGuarded } = storage;
  let isMarked = false;
  const before = async (value: unknown): Promise<void> => {
    const turn = RecordSchema.safeParse(value).data?.turn;
    const was = RecordSchema.safeParse(await storage.get(RECORD)).data?.turn;
    if (!isMarked && was?.parked && turn && !turn.parked) {
      isMarked = true;
      await mark();
    }
  };
  return {
    ...storage,
    swap: swap && ((key, prev, next) => before(next).then(() => swap(key, prev, next))),
    swapGuarded: swapGuarded && ((change) => before(change.next).then(() => swapGuarded(change))),
  };
}

/** Another host was sent `start` again, after an `interrupt`, and says so on record. */
async function sentAgainElsewhere(storage: StorageAdapter): Promise<void> {
  const { turn, ...stored } = RecordSchema.parse(await storage.get(RECORD));
  await storage.set(RECORD, {
    ...stored,
    turn: {
      ...turn,
      sentAgain: [
        'start',
      ],
    },
    steers: [
      {
        id: 'start',
        input: 'start',
        deliveryMode: 'between-rounds',
        enqueuedAt: 1,
      },
    ],
  });
}

const ALLOW_BOTH = [
  allow('a'),
  allow('b'),
];

for (const { kind, make } of LEASED) {
  describe(`a message sent again just before its own turn goes on (${kind})`, () => {
    it('runs once more after that turn', async () => {
      const storage = make();
      const { open, server } = twoHolds();
      const mark = mock(() => sentAgainElsewhere(storage));
      const harness = open(markedAsItGoesOn(storage, mark));
      await park(harness, as('start'));
      await harness.execute(ALLOW_BOTH, THREAD);
      await runToEnd(harness);
      expect(mark).toHaveBeenCalledTimes(1);
      expect(sentTexts(server)).toEqual([
        'start',
        'start',
      ]);
    });

    /** That turn goes on here as far as call `b`, which is still held. */
    const goingOn = async () => {
      const storage = make();
      const { open, server } = twoHolds();
      const harness = open(
        markedAsItGoesOn(storage, () => sentAgainElsewhere(storage)),
        1e4,
      );
      await park(open(storage), as('start'));
      const decided = ignore(
        harness.execute(
          [
            allow('a'),
          ],
          THREAD,
        ),
      );
      await untilOpen(harness, [
        'b',
      ]);
      const isKept = async (): Promise<boolean> =>
        RecordSchema.parse(await storage.get(RECORD)).steers.some(({ id }) => id === 'start');
      expect(await isKept()).toBe(true);
      return {
        storage,
        server,
        harness,
        decided,
        isKept,
        other: () => open(storage),
        /** Nothing says that this host still has the turn. */
        die: async (): Promise<void> =>
          storage.set(LEASE, {
            ...(await storage.get<Lease>(LEASE)),
            holder: 'gone',
            heldUntil: 0,
          }),
      };
    };

    it('runs once that turn is aborted', async () => {
      const { harness, server, decided, isKept } = await goingOn();
      await harness.abort(THREAD);
      await decided;
      await settle();
      if (await isKept()) {
        // The aborted turn is still on record, and nothing but a wake runs what waits behind it.
        expect(await harness.getNextWakeTime()).toBeLessThanOrEqual(Date.now());
        await harness.wake();
      }
      await runToEnd(harness);
      expect(await isKept()).toBe(false);
      expect(sentTexts(server).at(-1)).toBe('start');
      expect((await harness.getStoredThread(THREAD.threadId))?.messages).toContainEqual(
        expect.objectContaining({
          id: 'start',
          status: 'answered',
        }),
      );
    });

    it('runs once on the host that finds that turn cut, which was given up', async () => {
      const { server, other, die, isKept } = await goingOn();
      await die();
      const next = other();
      await next.wake(THREAD);
      await untilOpen(next, [
        'a',
        'b',
      ]);
      await runToEnd(next);
      expect(await isKept()).toBe(false);
      expect(sentTexts(server)).toEqual([
        'start',
      ]);
      expect((await next.getStoredThread(THREAD.threadId))?.messages).toEqual([
        expect.objectContaining({
          id: 'start',
          status: 'answered',
        }),
      ]);
    });

    it('goes with the thread when that is forgotten, but not as that turn runs', async () => {
      const { storage, server, harness, other, die, isKept } = await goingOn();
      await expect(harness.forget(THREAD)).rejects.toThrow('has a turn running');
      expect(await isKept()).toBe(true);
      const rounds = server.rounds.length;
      await die();
      const next = other();
      await next.forget(THREAD);
      expect(await storage.get(RECORD)).toBeNull();
      await next.wake();
      await next.waitForIdle();
      expect(await next.getNextWakeTime()).toBeUndefined();
      expect(server.rounds).toHaveLength(rounds);
    });

    it('is not heard by that turn when it waits here as a steer too', async () => {
      const parked = make();
      const { open, server } = twoHolds();
      const other = open(parked);
      await park(other, as('start'));
      await holdElsewhere(parked);
      void ignore(other.execute(ALLOW_BOTH, THREAD));
      await settle();
      // The other host dies with its turn decided. This one was sent a message before it parked.
      const left = await leftIn(parked, make);
      const decided = await left.get(RECORD);
      await left.delete(RECORD);
      const free = await holdElsewhere(left);
      const mark = mock(() => sentAgainElsewhere(left));
      const harness = open(markedAsItGoesOn(left, mark));
      const first = harness.execute('first', as('first', 'next-turn'));
      await settle();
      await left.set(RECORD, decided);
      const sent = harness.execute('start', as('start', 'between-rounds'));
      await settle();
      await free();
      await Promise.all([
        first,
        sent,
      ]);
      await runToEnd(harness);
      expect(mark).toHaveBeenCalledTimes(1);
      expect(count(sentTexts(server), 'start')).toBe(2);
    });
  });
}

/** Storage takes a while, and `onBegun` hears of a turn that has `kept` alone. */
function slowed(storage: StorageAdapter, onBegun: () => void): StorageAdapter {
  const write = async <T>(value: unknown, land: () => Promise<T>): Promise<T> => {
    await Bun.sleep(5);
    const begun = RecordSchema.safeParse(value).data?.turn?.messageIds;
    if (begun?.join() === 'kept') {
      onBegun();
    }
    return land();
  };
  const { swap, swapGuarded } = storage;
  return {
    ...storage,
    get: async (key) => {
      await Bun.sleep(5);
      return storage.get(key);
    },
    set: (key, value) => write(value, () => storage.set(key, value)),
    swap: swap && ((key, prev, next) => write(next, () => swap(key, prev, next))),
    swapGuarded: swapGuarded && ((change) => write(change.next, () => swapGuarded(change))),
  };
}

const THEIRS = {
  executionId: 'theirs',
  messageIds: [
    'theirs',
  ],
  inputItems: [
    userText('theirs'),
  ],
};

/** What sets the kept message running, and the turn on record before that. */
const STARTS: Record<
  string,
  {
    readonly turn?: object;
    readonly start: (harness: Harness) => Promise<unknown>;
  }
> = {
  'wake()': {
    start: (harness) => harness.wake(THREAD),
  },
  'abort()': {
    turn: {
      ...THEIRS,
      parked: {
        at: 1,
      },
    },
    start: (harness) => harness.abort(THREAD),
  },
  abandon: {
    turn: {
      ...THEIRS,
      stuck: {
        path: 'agent',
        from: '1',
        to: '2',
      },
    },
    start: (harness) =>
      harness.execute(
        [
          {
            type: 'noetic:decision',
            action: 'abandon',
          },
        ],
        THREAD,
      ),
  },
};

/** By how many ms each try sends the interrupt later than the one before. */
const GAP = 3;

for (const { kind, make } of STORAGES) {
  for (const [name, { turn, start }] of Object.entries(STARTS)) {
    // Without a lease, no wake runs what is kept: it waits for a message (spec 23).
    if (kind === 'none' && turn === undefined) {
      continue;
    }
    describe(`a kept message whose turn opens after ${name} as an interrupt comes (${kind})`, () => {
      /** Resolves the messages of each turn, unless none was opening or that of `kept` had begun. */
      async function turnsAt(gap: number): Promise<string[] | undefined> {
        const storage = make();
        await storage.set(RECORD, {
          items: [],
          turn,
          steers: [
            {
              id: 'kept',
              input: 'kept',
              deliveryMode: 'next-turn',
              enqueuedAt: 1,
            },
          ],
          keptCount: 1,
        });
        const { open, server } = twoHolds(undefined, () => [
          ANSWER,
        ]);
        let isBegun = false;
        const harness = open(
          slowed(storage, () => {
            isBegun = true;
          }),
          1e4,
        );
        const turns: string[] = [];
        const follow = async (): Promise<void> => {
          for await (const { type, data } of harness.getFullStream(THREAD)) {
            if (type.endsWith(':turn_started')) {
              turns.push(String(data.messageIds));
            }
            // `abort()` says of the parked turn that it started, and then that it has no answer.
            if (type.endsWith(':turn_aborted') && turns.at(-1) !== 'theirs') {
              turns.push(`aborted: ${data.reason}`);
            }
          }
        };
        void follow();
        const started = start(harness);
        const isGenerating = (): boolean => harness.getStatus(THREAD).kind === 'generating';
        const untilOpening = async (): Promise<void> => {
          while (!isGenerating() && !isBegun) {
            await Bun.sleep(1);
          }
        };
        await within(untilOpening(), 'the opening');
        await Bun.sleep(gap);
        const isOpening = isGenerating();
        await harness.execute('now', as('now', 'interrupt'));
        const wasBegun = isBegun;
        await started;
        await runToEnd(harness);
        const heard = sentTexts(server);
        expect(count(heard, 'kept')).toBe(1);
        expect(count(heard, 'now')).toBe(1);
        if (!isOpening || wasBegun) {
          return undefined;
        }
        const stored = await harness.getStoredThread(THREAD.threadId);
        expect(stored?.messages).toContainEqual(
          expect.objectContaining({
            id: 'kept',
            status: 'answered',
          }),
        );
        return turns.filter((messageIds) => messageIds !== 'theirs');
      }

      it('goes ahead of the interrupt, in its turn', async () => {
        const all = await Promise.all(
          Array.from(
            {
              length: 24,
            },
            (_, at) => turnsAt(at * GAP),
          ),
        );
        const early = all.filter((turns) => turns !== undefined);
        expect(early.length).toBeGreaterThan(0);
        for (const turns of early) {
          expect(turns).toEqual([
            'kept,now',
          ]);
        }
      });
    });
  }
}

/**
 * What comes as the turn of what the thread keeps opens, in order, and the messages of the turn then.
 * One with an `s` is kept as a steer.
 */
const AGAIN: Record<
  string,
  {
    readonly kept: ReadonlyArray<string>;
    readonly sent: ReadonlyArray<string>;
    readonly turn: string;
    /** What it hears after that. */
    readonly steers?: string;
  }
> = {
  'the one message': {
    kept: [
      'k',
    ],
    sent: [
      'k',
      'now',
    ],
    turn: 'k,now',
  },
  'the first of two': {
    kept: [
      'k1',
      'k2',
    ],
    sent: [
      'k1',
      'now',
    ],
    turn: 'k1,k2,now',
  },
  'the second of two': {
    kept: [
      'k1',
      'k2',
    ],
    sent: [
      'k2',
      'now',
    ],
    turn: 'k1,k2,now',
  },
  'both, the first just after the interrupt': {
    kept: [
      'k1',
      'k2',
    ],
    sent: [
      'k2',
      'now',
      'k1',
    ],
    turn: 'k1,k2,now',
  },
  'the last of two, and the first is a steer': {
    kept: [
      's',
      'k',
    ],
    sent: [
      'now',
    ],
    turn: 's,k,now',
  },
  'the one between two steers': {
    kept: [
      's1',
      'k',
      's2',
    ],
    sent: [
      'now',
    ],
    turn: 's1,k,now',
    steers: ',s2',
  },
  'the one message, just after the interrupt': {
    kept: [
      'k',
    ],
    sent: [
      'now',
      'k',
    ],
    turn: 'k,now',
  },
};

/** `storage`, where nobody gets the lease until the promise resolves. */
function leasedAfter(storage: StorageAdapter, free: Promise<void>): StorageAdapter {
  const { swap, swapGuarded } = storage;
  const waitFor = async (key: string): Promise<void> => {
    if (key === LEASE) {
      await free;
    }
  };
  return {
    ...storage,
    swap: swap && ((key, prev, next) => waitFor(key).then(() => swap(key, prev, next))),
    swapGuarded: swapGuarded && ((change) => waitFor(change.key).then(() => swapGuarded(change))),
  };
}

for (const { kind, make } of LEASED) {
  describe(`a kept message whose turn an interrupt ends as it opens (${kind})`, () => {
    it.each(Object.entries(AGAIN))('goes ahead of the interrupt: %s', async (_name, again) => {
      const storage = make();
      await storage.set(RECORD, {
        items: [],
        steers: again.kept.map((id, at) => ({
          id,
          input: id,
          deliveryMode: id.startsWith('s') ? 'between-rounds' : 'next-turn',
          enqueuedAt: at + 1,
        })),
        keptCount: again.kept.length,
      });
      const { open, server } = twoHolds(undefined, () => [
        ANSWER,
      ]);
      const free = Promise.withResolvers<void>();
      const harness = open(leasedAfter(storage, free.promise), 1e4);
      const turns: string[] = [];
      const follow = async (): Promise<void> => {
        for await (const { type, data } of harness.getFullStream(THREAD)) {
          if (type.endsWith(':turn_started')) {
            turns.push(String(data.messageIds));
          }
        }
      };
      void follow();
      void harness.wake(THREAD);
      await settle();
      expect(harness.getStatus(THREAD).kind).toBe('generating');
      const sent = again.sent.map((id) =>
        harness.execute(id, as(id, id === 'now' ? 'interrupt' : 'next-turn')),
      );
      await settle();
      free.resolve();
      await Promise.all(sent);
      await runToEnd(harness);
      expect(turns).toEqual([
        again.turn,
      ]);
      expect(sentTexts(server).join()).toBe(again.turn + (again.steers ?? ''));
    });
  });
}

for (const { kind, make } of LEASED) {
  describe(`a kept message whose turn an interrupt ends, before another host dies in one (${kind})`, () => {
    it('still goes ahead of the interrupt', async () => {
      const storage = make();
      const steers = [
        {
          id: 'k',
          input: 'k',
          deliveryMode: 'next-turn',
          enqueuedAt: 1,
        },
      ];
      await storage.set(RECORD, {
        items: [],
        steers,
      });
      const { open, server } = twoHolds(undefined, () => [
        ANSWER,
      ]);
      const free = await holdElsewhere(storage);
      const harness = open(storage, 1e4);
      void harness.wake(THREAD);
      await settle();
      const sent = harness.execute('now', as('now', 'interrupt'));
      await settle();
      await storage.set(RECORD, {
        items: [],
        steers,
        turn: THEIRS,
      });
      await free();
      await sent;
      await runToEnd(harness);
      expect(sentTexts(server).filter((text) => text !== 'theirs')).toEqual([
        'k',
        'now',
      ]);
    });
  });
}

/** `storage`, where `act` runs just before a lease is first taken with no turn on record any more. */
function beforeNextOpens(storage: StorageAdapter, act: () => Promise<void>): StorageAdapter {
  const { swap, swapGuarded } = storage;
  let hasRun = false;
  const before = async (key: string, next: unknown): Promise<void> => {
    const isTaken = (LeaseSchema.safeParse(next).data?.heldUntil ?? 0) > Date.now();
    const record = RecordSchema.safeParse(await storage.get(RECORD)).data;
    if (hasRun || key !== LEASE || !isTaken || !record || record.turn) {
      return;
    }
    hasRun = true;
    await act();
  };
  return {
    ...storage,
    swap: swap && ((key, prev, next) => before(key, next).then(() => swap(key, prev, next))),
    swapGuarded:
      swapGuarded && ((change) => before(change.key, change.next).then(() => swapGuarded(change))),
  };
}

for (const { kind, make } of LEASED) {
  describe(`a steer kept behind what another host was sent (${kind})`, () => {
    it('stays ahead of a message that was sent after it, when interrupts end the turn and the next opening', async () => {
      const storage = make();
      const ran = Promise.withResolvers<void>();
      const { open, server } = twoHolds(() => ran.promise);
      const sent: Promise<unknown>[] = [];
      const options = {
        steerWhileHeld: 'defer',
      } as const;
      const here: Harness = open(
        beforeNextOpens(storage, async () => {
          sent.push(here.execute('last', as('last', 'interrupt')));
          await settle();
        }),
        0,
        options,
      );
      await park(here, as('start'));
      sent.push(open(storage, 0, options).execute('theirs', as('theirs')));
      await settle();
      sent.push(here.execute('steer', as('steer', 'between-rounds')));
      await settle();
      sent.push(
        here.execute(
          [
            allow('a'),
            allow('b'),
          ],
          THREAD,
        ),
      );
      await settle();
      sent.push(here.execute('next', as('next')));
      sent.push(here.execute('first', as('first', 'interrupt')));
      await settle();
      ran.resolve();
      await within(Promise.all(sent), 'what was sent');
      await runToEnd(here);
      expect(sentTexts(server)).toEqual([
        'start',
        'theirs',
        'steer',
        'next',
        'first',
        'last',
      ]);
    });
  });
}

/** Where a steer is kept: with the message whose turn is opening, or alone. */
const PLACES = {
  before: [
    's',
    'k',
  ],
  between: [
    'k',
    's',
    'l',
  ],
  after: [
    'k',
    's',
  ],
  alone: [
    's',
  ],
};

for (const { kind, make } of LEASED) {
  describe.each(Object.entries(PLACES))(`a steer kept %s (${kind})`, (_place, kept) => {
    it.each([
      undefined,
      'apply',
      'drop',
    ] as const)('is heard once or dropped, as the interrupt that ends the opening says: %s', async (keptSteers) => {
      const storage = make();
      await storage.set(RECORD, {
        items: [],
        steers: kept.map((id, at) => ({
          id,
          input: id,
          deliveryMode: id === 's' ? 'between-rounds' : 'next-turn',
          enqueuedAt: at + 1,
        })),
        keptCount: kept.length,
      });
      const { open, server } = twoHolds(undefined, () => [
        ANSWER,
      ]);
      const free = Promise.withResolvers<void>();
      const harness = open(leasedAfter(storage, free.promise), 1e4);
      const dropped: unknown[] = [];
      const follow = async (): Promise<void> => {
        for await (const { type, data } of harness.getFullStream(THREAD)) {
          if (type.endsWith(':steer_dropped')) {
            dropped.push(data);
          }
        }
      };
      void follow();
      void harness.wake(THREAD);
      await settle();
      const sent = harness.execute('now', {
        ...as('now', 'interrupt'),
        keptSteers,
      });
      await settle();
      free.resolve();
      await sent;
      await runToEnd(harness);
      const isDropped = keptSteers === 'drop';
      const isAhead = kept.indexOf('s') < kept.findLastIndex((id) => id !== 's');
      const heard = [
        ...kept.filter((id) => id !== 's' || (isAhead && !isDropped)),
        'now',
        ...(isAhead || isDropped
          ? []
          : [
              's',
            ]),
      ];
      expect(sentTexts(server)).toEqual(heard);
      expect(dropped).toEqual(
        isDropped
          ? [
              {
                messageId: 's',
                reason: 'kept_steers',
              },
            ]
          : [],
      );
      const stored = await harness.getStoredThread(THREAD.threadId);
      expect(stored?.messages?.filter(({ status }) => status === 'waiting')).toEqual([]);
    });
  });
}
