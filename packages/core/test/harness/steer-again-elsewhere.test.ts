/**
 * A message sent again to a host that has nothing of the thread, once an `interrupt` elsewhere gave up
 * the turn that runs it. It is new and runs once more (spec 23a § New or a copy), though that turn
 * finishes with an answer all the same.
 */

import { describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { approve, CountedThread, send, statusOf, until } from './_counted';
import { gated } from './_worker';

const AGAIN = 'again';
/** Its call waits for a person. */
const ASKS = 'hold-1';

interface StoredTurns {
  readonly turn?: {
    readonly executionId: string;
    readonly sentAgain?: ReadonlyArray<string>;
  };
  readonly done?: ReadonlyArray<{
    readonly messageIds: ReadonlyArray<string>;
    readonly steers?: ReadonlyArray<string>;
    readonly executionId?: string;
  }>;
}

const CELLS = (
  [
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  (
    [
      'next-turn',
      'between-rounds',
      'next-item',
    ] as const
  ).flatMap((deliveryMode) =>
    [
      {
        what: 'started the turn',
        isStarter: true,
        isLate: false,
      },
      {
        what: 'was heard by the turn as a steer',
        isStarter: false,
        isLate: false,
      },
      {
        // The turn has parked since, so the thread no longer keeps the steer. The record says that it
        // was sent again, and the turn ends before the host has the new one kept.
        what: 'was heard by the turn as a steer, and the host is late to store it',
        isStarter: false,
        isLate: true,
      },
    ].map((cell) => ({
      ...cell,
      kind,
      deliveryMode,
    })),
  ),
);

/** `storage` of a host that marks a message as sent again, and does no more with the thread until `goOn`. */
function slowAfterMark(
  storage: StorageAdapter,
  isLate: boolean,
  goOn: Promise<void>,
): StorageAdapter {
  let writes = 0;
  return gated(storage, async (key, next) => {
    writes += Number(key === 'session:t' && next !== undefined);
    if (key.startsWith('turn-lease:') || (isLate && writes > 1)) {
      await goOn;
    }
  });
}

describe('a message sent again to an idle host once the thread has given its turn up', () => {
  it.each(CELLS)('gets a turn of its own when it $what: $kind, $deliveryMode', async ({
    kind,
    deliveryMode,
    isStarter,
    isLate,
  }) => {
    const thread = new CountedThread(kind);
    const goOn = Promise.withResolvers<void>();
    const running = thread.open();
    const interrupting = thread.open();
    // It gets the thread only once the `interrupt` has its turn.
    const idle = thread.open(slowAfterMark(thread.storage, isLate, goOn.promise));
    const stored = async (): Promise<StoredTurns> =>
      (await thread.storage.get<StoredTurns>('session:t')) ?? {};
    const starter = isStarter ? AGAIN : 'm-1';
    thread.hold(starter);
    await send(running, starter);
    expect(await until(() => thread.countOf(starter) > 0, 5e3)).toBe(true);
    if (!isStarter) {
      thread.hold(AGAIN);
      await send(running, AGAIN, {
        deliveryMode: 'next-item',
      });
      thread.letGo(starter);
      expect(await until(() => thread.countOf(AGAIN) > 0, 5e3)).toBe(true);
    }
    if (isLate) {
      await send(running, ASKS, {
        deliveryMode: 'next-item',
      });
      thread.letGo(AGAIN);
      await running.waitForIdle();
      thread.hold(ASKS);
      await approve(running);
      expect(await until(() => thread.countOf(ASKS) > 0, 5e3)).toBe(true);
    }
    const givenUp = (await stored()).turn?.executionId;
    // It waits for the lease there, and the turn finishes meanwhile.
    thread.hold('m-2');
    await send(interrupting, 'm-2', {
      deliveryMode: 'interrupt',
    });
    const sent = send(idle, AGAIN, {
      deliveryMode,
    });
    expect(await until(async () => (await stored()).turn?.sentAgain?.includes(AGAIN), 5e3)).toBe(
      true,
    );
    if (!isLate) {
      await sent;
    }
    thread.letGo(AGAIN);
    thread.letGo(ASKS);
    expect(await until(() => thread.countOf('m-2') > 0, 5e3)).toBe(true);
    const between = await statusOf(running, AGAIN);
    goOn.resolve();
    await sent;
    await thread.finish([
      running,
      interrupting,
      idle,
    ]);
    const { done = [] } = await stored();
    const answers = done.filter(
      ({ messageIds, steers = [] }) => messageIds.includes(AGAIN) || steers.includes(AGAIN),
    );
    const status = await statusOf(idle, AGAIN);
    thread.stop();
    await Promise.all(
      [
        running,
        interrupting,
        idle,
      ].map((host) => host.close()),
    );
    expect(done.some(({ executionId }) => executionId === givenUp)).toBe(true);
    // One that the thread kept can have run by then: the host of the turn goes on with it.
    if (isStarter || isLate) {
      expect(between).toBe('retry');
    }
    expect(answers).toHaveLength(1);
    expect(answers[0]?.executionId).not.toBe(givenUp);
    expect(status).toBe('answered');
  });
});
