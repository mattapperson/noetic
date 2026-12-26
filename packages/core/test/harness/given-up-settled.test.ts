/**
 * A stuck turn that was given up, and whose message was sent again, is settled by another host just
 * as the message is to take it off the record. The message is new and runs once, in a turn of its
 * own (spec 23a § New or a copy).
 */

import { describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { outcomeOf } from '../../src/harness/thread-record';
import { approve, CountedThread, hear, send, statusOf, until } from './_counted';
import { gated, leaseElsewhere, THREAD } from './_worker';

//#region Helpers

const SESSION_KEY = `session:${THREAD.threadId}`;
const LEASE_KEY = `turn-lease:${THREAD.threadId}`;
const ASKED = 'hold m-1';
const CONTINUE = {
  type: 'noetic:decision',
  action: 'continue',
} as const;
const KINDS = [
  'swap',
  'guarded',
] as const;

const RecordSchema = z.looseObject({
  turn: z
    .looseObject({
      executionId: z.string(),
      sentAgain: z.array(z.string()).optional(),
      stuck: z.unknown().optional(),
      parked: z.unknown().optional(),
    })
    .optional(),
});

const LeaseSchema = z.looseObject({
  cancelled: z.unknown().optional(),
});

const recordOf = async (storage: StorageAdapter): Promise<z.infer<typeof RecordSchema>> =>
  RecordSchema.parse(await storage.get(SESSION_KEY));

interface HeldStorage {
  readonly storage: StorageAdapter;
  readonly isReached: () => boolean;
  readonly goOn: () => void;
}

/** `storage` for a host that waits, before or `after` the first write that `isMeant`, until `goOn`. */
function heldAt(
  storage: StorageAdapter,
  isMeant: (key: string, next: unknown) => boolean,
  after?: 'after',
): HeldStorage {
  const release = Promise.withResolvers<void>();
  let isReached = false;
  return {
    storage: gated(storage, async (key, next) => {
      const isNow = !isReached && next !== undefined && isMeant(key, next);
      if (isNow ? !after : isReached && after) {
        isReached = true;
        await release.promise;
      }
      isReached ||= isNow;
    }),
    isReached: () => isReached,
    goOn: release.resolve,
  };
}

/** For a host that waits as it first takes a turn off the record. */
const heldAtDrop = (storage: StorageAdapter): HeldStorage =>
  heldAt(
    storage,
    (key, next) => key === SESSION_KEY && RecordSchema.parse(next).turn === undefined,
  );

/** For a host that hears no more of storage once it has cancelled a turn there. */
const deadOnceCancelled = (storage: StorageAdapter): HeldStorage =>
  heldAt(
    storage,
    (key, next) => key === LEASE_KEY && LeaseSchema.parse(next).cancelled !== undefined,
    'after',
  );

/** The turn on record is one that no longer fits its flow. */
async function stick(storage: StorageAdapter): Promise<void> {
  const { turn, ...record } = await recordOf(storage);
  await storage.set(SESSION_KEY, {
    ...record,
    turn: {
      ...turn,
      parked: undefined,
      stuck: {
        path: 'x',
        from: 'v1',
        to: 'v2',
      },
    },
  });
}

const isStuckIn = (value: unknown): boolean => RecordSchema.parse(value).turn?.stuck !== undefined;

const isAskedAgain = (value: unknown): boolean =>
  value !== null && RecordSchema.parse(value).turn?.sentAgain?.includes(ASKED) === true;

/** The thread has a stuck turn that was given up by the interrupt of a host that has died since. */
async function leaveGivenUp(thread: CountedThread): Promise<void> {
  const first = thread.open();
  await send(first, ASKED);
  expect(await hear(first)).toBe('parked');
  await first.close();
  await stick(thread.storage);
  const { turn, ...record } = await recordOf(thread.storage);
  await thread.storage.set(SESSION_KEY, {
    ...record,
    turn: {
      ...turn,
      sentAgain: [],
    },
  });
}

//#endregion

describe('the message of a stuck turn that was given up, sent again', () => {
  it.each(
    KINDS.flatMap((kind) =>
      (
        [
          'continue',
          'restart',
        ] as const
      ).map((action) => ({
        kind,
        action,
      })),
    ),
  )('runs once, as new, when another host settles the turn first ($action, $kind)', async ({
    kind,
    action,
  }) => {
    const thread = new CountedThread(kind);
    await leaveGivenUp(thread);
    const before = (await recordOf(thread.storage)).turn?.executionId;
    // Sent again since, the message is new. Its host is about to take the old turn off the record.
    const dropping = heldAtDrop(thread.storage);
    const second = thread.open(dropping.storage);
    await send(second, ASKED);
    expect(await until(dropping.isReached)).toBe(true);
    const third = thread.open();
    await third.execute(
      {
        type: 'noetic:decision',
        action,
      },
      THREAD,
    );
    dropping.goOn();
    expect(await hear(second)).toBe('parked');
    const began = (await recordOf(thread.storage)).turn?.executionId;
    await thread.finish([
      second,
      third,
    ]);
    expect(thread.countOf(ASKED)).toBe(1);
    expect(await statusOf(second, ASKED)).toBe('answered');
    expect(began).not.toBe(before);
    thread.stop();
  });

  it.each(
    KINDS,
  )('is told, and can be sent once more, when other hosts change the turn without end, %s', async (kind) => {
    const thread = new CountedThread(kind);
    await leaveGivenUp(thread);
    const { turn } = await recordOf(thread.storage);
    // It is stuck whenever the host reads it to begin, and settled when it is to take it off.
    let isOn = true;
    let reads = 0;
    const second = thread.open({
      ...thread.storage,
      get: async <T>(key: string): Promise<T | null> => {
        const value = await thread.storage.get<T>(key);
        if (!isOn || key !== SESSION_KEY || !isAskedAgain(value)) {
          return value;
        }
        reads += 1;
        const { stuck, ...settled } = turn ?? {};
        await thread.storage.set(key, {
          ...value,
          turn: {
            ...settled,
            sentAgain: [
              ASKED,
            ],
            ...(isStuckIn(value)
              ? {
                  answerReady: true,
                }
              : {
                  stuck,
                }),
          },
        });
        return thread.storage.get<T>(key);
      },
    });
    await send(second, ASKED);
    expect(await hear(second)).toContain('changed as another was to replace it');
    expect(reads).toBeLessThan(100);
    // The record names it as sent again only: that is no status, and whoever asks is told the same.
    expect(await statusOf(second, ASKED)).toBe('unknown');
    const record = await thread.storage.get<Parameters<typeof outcomeOf>[0]>(SESSION_KEY);
    expect(outcomeOf(record ?? undefined, ASKED)).toMatchObject({
      noeticError: {
        kind: 'cancelled',
      },
    });
    expect(thread.countOf(ASKED)).toBe(0);
    isOn = false;
    await send(second, ASKED);
    await hear(second);
    await thread.finish([
      second,
    ]);
    expect(thread.countOf(ASKED)).toBe(1);
    expect(await statusOf(second, ASKED)).toBe('answered');
    thread.stop();
  });

  it.each(KINDS)('is told when storage keeps refusing to take the turn off, %s', async (kind) => {
    const thread = new CountedThread(kind);
    await leaveGivenUp(thread);
    let isOn = true;
    let refused = 0;
    const refuses = (key: string, next: unknown): boolean => {
      const isIt = isOn && key === SESSION_KEY && RecordSchema.parse(next).turn === undefined;
      refused += isIt ? 1 : 0;
      return isIt;
    };
    const { swap, swapGuarded } = thread.storage;
    const second = thread.open({
      ...thread.storage,
      ...(swap && {
        swap: async (key, prev, next) => !refuses(key, next) && swap(key, prev, next),
      }),
      ...(swapGuarded && {
        swapGuarded: async (change) => !refuses(change.key, change.next) && swapGuarded(change),
      }),
    });
    await send(second, ASKED);
    expect(await hear(second)).toContain('kept changing while it was being written');
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(100);
    isOn = false;
    await send(second, ASKED);
    await hear(second);
    await thread.finish([
      second,
    ]);
    expect(thread.countOf(ASKED)).toBe(1);
    thread.stop();
  });
});

describe('another host that decides about a turn just as it is taken off the record', () => {
  /** How often each ran, and how it stands. */
  const outcome = async (
    thread: CountedThread,
    host: AgentHarness,
    ids: ReadonlyArray<string>,
  ): Promise<string[]> =>
    Promise.all(ids.map(async (id) => `${id}: ${thread.countOf(id)} ${await statusOf(host, id)}`));

  it.each(KINDS)('by a wake, once an abort had stopped it, %s', async (kind) => {
    const thread = new CountedThread(kind);
    const first = thread.open();
    await send(first, ASKED);
    expect(await hear(first)).toBe('parked');
    await send(first, 'm-3');
    await first.close();
    await stick(thread.storage);
    const { turn, ...record } = await recordOf(thread.storage);
    await thread.storage.set(SESSION_KEY, {
      ...record,
      turn: {
        ...turn,
        stopped: {
          at: 1,
          reason: 'aborted',
        },
      },
    });
    const dropping = heldAtDrop(thread.storage);
    const waking = thread.open(dropping.storage);
    const woken = waking.wake(THREAD);
    expect(await until(dropping.isReached)).toBe(true);
    const settling = thread.open();
    await settling.execute(CONTINUE, THREAD);
    const heard = hear(settling);
    dropping.goOn();
    await woken;
    // The cancellation that comes before the drop stops the turn for whoever has it.
    const isCancelled = kind === 'guarded';
    expect(await heard).toContain(isCancelled ? 'cancelled' : 'parked');
    await thread.finish([
      waking,
      settling,
    ]);
    expect(
      await outcome(thread, settling, [
        ASKED,
        'm-3',
      ]),
    ).toEqual([
      `${ASKED}: ${isCancelled ? '0 dropped' : '1 answered'}`,
      'm-3: 1 answered',
    ]);
    thread.stop();
  });

  it('as it parks, once another one had cancelled it', async () => {
    const thread = new CountedThread('guarded');
    const parking = heldAt(
      thread.storage,
      (key, next) => key === SESSION_KEY && RecordSchema.parse(next).turn?.parked !== undefined,
    );
    const dropping = heldAtDrop(parking.storage);
    const first = thread.open(dropping.storage);
    await send(first, ASKED);
    expect(await until(parking.isReached)).toBe(true);
    await send(thread.open(), 'm-3');
    const cancelling = deadOnceCancelled(thread.storage);
    void thread.open(cancelling.storage).abort(THREAD);
    expect(await until(cancelling.isReached)).toBe(true);
    await Bun.sleep(2);
    const heard = hear(first);
    parking.goOn();
    expect(await until(dropping.isReached)).toBe(true);
    const deciding = thread.open();
    await approve(deciding);
    await deciding.wake(THREAD);
    dropping.goOn();
    expect(await heard).toContain('Cancelled');
    await thread.finish([
      first,
      deciding,
    ]);
    expect(
      await outcome(thread, deciding, [
        ASKED,
        'm-3',
      ]),
    ).toEqual([
      `${ASKED}: 0 dropped`,
      'm-3: 1 answered',
    ]);
    thread.stop();
  });

  it.each([
    false,
    true,
  ])('as it closes a run that another one cancelled, and the thread is taken over: %s', async (isTakenOver) => {
    const thread = new CountedThread('guarded');
    thread.hold('m-1');
    const dropping = heldAtDrop(thread.storage);
    const first = thread.open(dropping.storage);
    await send(first, 'm-1');
    expect(await until(() => thread.countOf('m-1') === 1)).toBe(true);
    const cancelling = deadOnceCancelled(thread.storage);
    void thread.open(cancelling.storage).abort(THREAD);
    expect(await until(cancelling.isReached)).toBe(true);
    await Bun.sleep(2);
    const other = thread.open();
    // Sent after the abort, it is new.
    await send(other, 'm-3');
    const heard = hear(first);
    thread.letGo();
    expect(await until(dropping.isReached, 2e3)).toBe(true);
    await expect(other.execute(CONTINUE, THREAD)).rejects.toThrow('no stuck turn');
    if (isTakenOver) {
      await thread.expire();
      await other.wake(THREAD);
      await other.waitForIdle();
    }
    dropping.goOn();
    expect(await heard).toContain('ancelled');
    await thread.finish([
      first,
      other,
    ]);
    expect(
      await outcome(thread, other, [
        'm-1',
        'm-3',
      ]),
    ).toEqual([
      'm-1: 1 dropped',
      'm-3: 1 answered',
    ]);
    thread.stop();
  });

  it.each(
    KINDS,
  )('for a message sent since an abort that failed: the turn goes on, and that one waits, %s', async (kind) => {
    const thread = new CountedThread(kind);
    const first = thread.open();
    await send(first, ASKED);
    expect(await hear(first)).toBe('parked');
    await first.close();
    const dropping = heldAtDrop(thread.storage);
    let isOut = false;
    const aborting = thread.open(
      gated(dropping.storage, (_key, next) => {
        if (isOut && next !== undefined) {
          throw new Error('disk');
        }
      }),
    );
    await leaseElsewhere(thread.storage, Date.now() + 1e6);
    await send(aborting, ASKED);
    await Bun.sleep(5);
    isOut = true;
    await expect(aborting.abort(THREAD)).rejects.toThrow('disk');
    isOut = false;
    await stick(thread.storage);
    await send(aborting, 'm-2');
    await leaseElsewhere(thread.storage, 0);
    expect(await until(dropping.isReached, 1e3)).toBe(true);
    const settling = thread.open();
    await settling.execute(CONTINUE, THREAD);
    dropping.goOn();
    expect(await hear(settling)).toBe('parked');
    await thread.finish([
      aborting,
      settling,
    ]);
    expect(
      await outcome(thread, aborting, [
        ASKED,
        'm-2',
      ]),
    ).toEqual([
      `${ASKED}: 1 answered`,
      'm-2: 1 answered',
    ]);
    thread.stop();
  });
});
