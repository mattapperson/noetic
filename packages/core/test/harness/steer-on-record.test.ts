/**
 * No host finds a call skipped for a message that the thread does not have: "A skipped call and
 * the steer it was skipped for are stored together" (spec 08 § Steers).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import type { Saved } from './_two-holds';
import {
  allow,
  durable,
  LEASE,
  RECORD,
  sentTexts,
  stopServers,
  swapOnly,
  THREAD,
  twoHolds,
  userText,
  within,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

type Storage = ReturnType<typeof createInMemoryStorage>;

const STEER = 'and hurry';
const SKIPPED = 'Skipped: a new message arrived';
/** Long enough that no turn parks. */
const LIVE = 6e4;
const START = {
  ...THREAD,
  messageId: 'start',
};
const AS_STEER = {
  ...THREAD,
  messageId: 'steer',
  deliveryMode: 'next-item',
} as const;

interface Watch {
  /** Before and after a write that puts the steer on the thread's record. */
  before?(): Promise<void>;
  after?(): Promise<void>;
  /** After a write that lets nobody answer a call any more. */
  closed?(): Promise<void>;
  /** After the write of a round in which calls were skipped. */
  skipped?(): Promise<void>;
}

/** `storage`, with `watch` told of its writes. */
function watched(storage: Storage, watch: Watch): Storage {
  const { swap, swapGuarded } = storage;
  const around = async <T>(key: string, value: unknown, write: () => Promise<T>): Promise<T> => {
    const text = JSON.stringify(value) ?? '';
    const isSteer = key === 'session:t' && text.includes(STEER);
    await (isSteer && watch.before?.());
    const written = await write();
    await (isSteer && watch.after?.());
    await (text.includes('"closed":true') && watch.closed?.());
    await (key.includes(':ledger:') && text.includes(SKIPPED) && watch.skipped?.());
    return written;
  };
  return {
    ...storage,
    set: (key, value) => around(key, value, () => storage.set(key, value)),
    swap: swap && ((key, prev, next) => around(key, next, () => swap(key, prev, next))),
    swapGuarded:
      swapGuarded && ((params) => around(params.key, params.next, () => swapGuarded(params))),
  };
}

/** What a host that dies now leaves. Its lease has run out. */
async function leftOf(storage: Storage, left: Storage): Promise<Storage> {
  for (const key of await storage.list('')) {
    if (key !== LEASE) {
      await left.set(key, structuredClone(await storage.get(key)));
    }
  }
  return left;
}

/** What a host on another flow version leaves of a turn it could not go on with. */
async function stick(storage: Storage): Promise<void> {
  const record = await storage.get<Saved>(RECORD);
  await storage.set(RECORD, {
    ...record,
    turn: {
      ...record?.turn,
      stuck: {
        path: '/x',
        from: 'v1',
        to: 'v2',
      },
    },
  });
}

/** An `interrupt` on another harness drops the copy of the message that waits there. */
async function dropMessage(storage: Storage, id: string): Promise<void> {
  await storage.set(RECORD, {
    ...(await storage.get<Saved>(RECORD)),
    unanswered: [
      {
        id,
        status: 'dropped',
      },
    ],
  });
}

/** What the harness says of the steers it drops, from now on. */
function droppedSteers(harness: AgentHarness): unknown[] {
  const told: unknown[] = [];
  const watch = async (): Promise<void> => {
    for await (const event of harness.getFullStream(THREAD)) {
      if (event.type.endsWith('steer_dropped') && 'data' in event) {
        told.push(event.data);
      }
    }
  };
  void watch();
  return told;
}

async function holdBoth(harness: AgentHarness): Promise<void> {
  await harness.execute('go', START);
  await untilHeld(harness);
}

async function untilHeld(harness: AgentHarness): Promise<void> {
  const held = async (): Promise<void> => {
    while ((await harness.pending(THREAD)).length < 2) {
      await Bun.sleep(1);
    }
  };
  await within(held(), 'the question');
}

/** Long enough for a round to go on, if it is going to. */
const settle = (): Promise<void> => Bun.sleep(100);

const STORAGES: ReadonlyArray<{
  kind: string;
  make: () => Storage;
}> = [
  {
    kind: 'none',
    make: () => createInMemoryStorage(),
  },
  {
    kind: 'swap',
    make: swapOnly,
  },
  {
    kind: 'swapGuarded',
    make: durable,
  },
];

//#endregion

for (const { kind, make } of STORAGES) {
  describe(`a steer that skips held calls, on storage of kind ${kind}`, () => {
    // Other harnesses share a thread only on storage that can compare and set.
    it.skipIf(kind === 'none')(
      'leaves them open when another harness dropped the message as it was sent, and runs when sent again',
      async () => {
        const { open, runs, server } = twoHolds();
        const storage = make();
        let isDropped = false;
        const harness = open(
          watched(storage, {
            before: async () => {
              if (!isDropped) {
                isDropped = true;
                await dropMessage(storage, AS_STEER.messageId);
              }
            },
          }),
          LIVE,
        );
        await holdBoth(harness);
        const told = droppedSteers(harness);
        await harness.execute(
          [
            userText(STEER),
          ],
          AS_STEER,
        );
        await settle();
        expect(await harness.pending(THREAD)).toHaveLength(2);
        expect(server.rounds).toHaveLength(1);
        expect(told).toEqual([
          {
            messageId: 'steer',
            reason: 'given_up',
          },
        ]);

        await harness.execute(
          [
            userText(STEER),
          ],
          AS_STEER,
        );
        const { text } = await within(harness.getAgentResponse(THREAD), 'the turn');
        expect(text).toBe('done');
        expect(sentTexts(server).filter((heard) => heard === STEER)).toHaveLength(1);
        expect(JSON.stringify(server.rounds.at(-1)?.input).split(SKIPPED)).toHaveLength(3);
        expect(told).toHaveLength(1);
        expect(runs).toEqual([]);
      },
    );

    it('leaves them open when the host dies before it is on record, and runs once when sent again', async () => {
      const release = Promise.withResolvers<void>();
      const writing = Promise.withResolvers<void>();
      const { open, runs, server } = twoHolds();
      const storage = make();
      const dying = open(
        watched(storage, {
          before: () => {
            writing.resolve();
            return release.promise;
          },
        }),
        LIVE,
      );
      await holdBoth(dying);
      const sent = dying.execute(
        [
          userText(STEER),
        ],
        AS_STEER,
      );
      await writing.promise;
      await settle();

      const next = open(await leftOf(storage, make()), LIVE);
      await next.execute('go', START);
      await untilHeld(next);
      expect(JSON.stringify(server.rounds)).not.toContain(SKIPPED);

      await next.execute(
        [
          userText(STEER),
        ],
        AS_STEER,
      );
      const { text } = await within(next.getAgentResponse(THREAD), 'the turn');
      expect(text).toBe('done');
      expect(sentTexts(server).filter((heard) => heard === STEER)).toHaveLength(1);
      expect(JSON.stringify(server.rounds.at(-1)?.input).split(SKIPPED)).toHaveLength(3);
      expect(await next.pending(THREAD)).toEqual([]);
      expect(runs).toEqual([]);

      release.resolve();
      await sent;
    });

    it('is shown by the next host when the host dies once it is on record', async () => {
      const { open, runs, server } = twoHolds();
      const storage = make();
      const landed = Promise.withResolvers<Storage>();
      const dying = open(
        watched(storage, {
          after: async () => landed.resolve(await leftOf(storage, make())),
        }),
        LIVE,
      );
      await holdBoth(dying);
      const sent = dying.execute(
        [
          userText(STEER),
        ],
        AS_STEER,
      );
      const left = await within(landed.promise, 'the write');
      await sent;
      await within(dying.getAgentResponse(THREAD), 'the first turn');

      const next = open(left, LIVE);
      await next.execute('go', START);
      const { text } = await within(next.getAgentResponse(THREAD), 'the turn');
      expect(text).toBe('done');
      expect(sentTexts(server).filter((heard) => heard === STEER)).toHaveLength(1);
      expect(JSON.stringify(server.rounds.at(-1)?.input).split(SKIPPED)).toHaveLength(3);
      expect(runs).toEqual([]);
    });

    for (const { what, refused, resume, stuck, heard } of [
      {
        what: 'drops kept steers',
        refused: 0,
        resume: {
          ...START,
          keptSteers: 'drop',
        },
        stuck: false,
        heard: 0,
      },
      {
        what: 'finds none, for storage refused it',
        refused: 1,
        resume: START,
        stuck: false,
        heard: 0,
      },
      {
        what: 'is told to run the stuck turn from the top',
        refused: 0,
        resume: START,
        stuck: true,
        heard: 1,
      },
    ] as const) {
      it(`leaves them open when the host dies before the round, and the next ${what}`, async () => {
        const { open, runs, server } = twoHolds();
        const storage = make();
        const closed = Promise.withResolvers<Storage>();
        let writes = 0;
        const dying = open(
          watched(storage, {
            before: async () => {
              writes += 1;
              if (writes <= refused) {
                throw new Error('storage is full');
              }
            },
            closed: async () => closed.resolve(await leftOf(storage, make())),
          }),
          LIVE,
        );
        await holdBoth(dying);
        await dying.execute(
          [
            userText(STEER),
          ],
          AS_STEER,
        );
        const left = await within(closed.promise, 'the first closed call');
        await within(dying.getAgentResponse(THREAD), 'the first turn');
        const asked = server.rounds.length;

        const next = open(left, LIVE);
        if (stuck) {
          await stick(left);
          await next.execute(
            {
              type: 'noetic:decision',
              action: 'restart',
            },
            THREAD,
          );
        } else {
          await next.execute('go', resume);
        }
        await untilHeld(next);
        await next.execute(
          [
            allow('a'),
            allow('b'),
          ],
          THREAD,
        );
        const { text } = await within(next.getAgentResponse(THREAD), 'the turn');
        expect(text).toBe('done');
        // From the top, the model is asked for the calls again.
        expect(server.rounds).toHaveLength(asked + (stuck ? 2 : 1));
        expect(sentTexts(server).filter((each) => each === STEER)).toHaveLength(heard);
        expect(JSON.stringify(server.rounds.at(-1)?.input)).not.toContain(SKIPPED);
        expect(runs).toEqual([
          'a',
          'b',
        ]);
      });
    }

    for (const { what, refused, resume } of [
      {
        what: 'the next host drops kept steers',
        refused: 0,
        resume: {
          ...START,
          keptSteers: 'drop',
        },
      },
      {
        what: 'storage refused the steer',
        refused: 1,
        resume: START,
      },
    ] as const) {
      it(`is shown beside the calls it skipped when the host dies after the round, though ${what}`, async () => {
        const { open, runs, server } = twoHolds();
        const storage = make();
        const recorded = Promise.withResolvers<Storage>();
        let writes = 0;
        const dying = open(
          watched(storage, {
            before: async () => {
              writes += 1;
              if (writes <= refused) {
                throw new Error('storage is full');
              }
            },
            skipped: async () => recorded.resolve(await leftOf(storage, make())),
          }),
          LIVE,
        );
        await holdBoth(dying);
        await dying.execute(
          [
            userText(STEER),
          ],
          AS_STEER,
        );
        const left = await within(recorded.promise, 'the round');
        await within(dying.getAgentResponse(THREAD), 'the first turn');

        const next = open(left, LIVE);
        await next.execute('go', resume);
        const { text } = await within(next.getAgentResponse(THREAD), 'the turn');
        expect(text).toBe('done');
        expect(server.rounds).toHaveLength(3);
        expect(sentTexts(server).filter((heard) => heard === STEER)).toHaveLength(1);
        expect(JSON.stringify(server.rounds.at(-1)?.input).split(SKIPPED)).toHaveLength(3);
        expect(runs).toEqual([]);
      });
    }
  });
}
