/**
 * A steer that the running turn has taken, or is still to, sent again once the thread has given that
 * turn up. It is new then and runs (spec 23a § New or a copy), though the turn knows its message id
 * as one that it took, and takes a copy off the queue.
 */

import { describe, expect, it } from 'bun:test';
import { CountedThread, hear, send, statusOf, until } from './_counted';
import { gated, THREAD } from './_worker';

const STEER = 'steer';
/** One whose call has to be approved. */
const HELD_STEER = 'hold steer';
const MAX_OPS = 80;
const CELLS = (
  [
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  (
    [
      'abort here',
      'interrupt here',
      'abort elsewhere',
      'interrupt elsewhere',
    ] as const
  ).flatMap((way) =>
    (
      [
        'the host that runs it',
        'another host',
      ] as const
    ).flatMap((where) =>
      [
        true,
        false,
      ].map((isTaken) => ({
        kind,
        way,
        where,
        isTaken,
        state: isTaken ? 'taken' : 'still waiting',
      })),
    ),
  ),
);

/** Runs it once, with operation `at` of the running host after the turn was given up waiting. */
async function play({ kind, way, where, isTaken }: (typeof CELLS)[number], at: number) {
  const thread = new CountedThread(kind);
  let left = 0;
  const release = Promise.withResolvers<void>();
  let isHit = false;
  const running = thread.open(
    gated(thread.storage, async () => {
      left -= 1;
      if (left === 0) {
        isHit = true;
        await release.promise;
      }
    }),
  );
  const other = thread.open();
  thread.hold('m-1');
  thread.hold(STEER);
  await send(running, 'm-1');
  expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
  await send(running, STEER, {
    deliveryMode: 'next-item',
  });
  if (isTaken) {
    // The turn takes the steer, and runs the call that the model made for it.
    thread.letGo('m-1');
    expect(await until(() => thread.countOf(STEER) > 0, 5e3)).toBe(true);
  }
  const before = thread.countOf(STEER);
  left = at;
  const by = way.endsWith('here') ? running : other;
  const givenUp = way.startsWith('abort')
    ? by.abort(THREAD)
    : send(by, 'm-2', {
        deliveryMode: 'interrupt',
      });
  // Between hosts the order is that in which storage takes their writes.
  let isMarked = true;
  const isSameHost = (by === running) === (where === 'the host that runs it');
  if (!isSameHost) {
    isMarked = await until(async () => {
      const stored = await thread.storage.get<{
        turn?: {
          sentAgain?: string[];
        };
        unanswered?: {
          id: string;
        }[];
      }>('session:t');
      return (
        stored?.turn?.sentAgain !== undefined || stored?.unanswered?.some(({ id }) => id === STEER)
      );
    }, 40);
  }
  const again = send(where === 'another host' ? other : running, STEER, {
    deliveryMode: 'next-item',
  });
  await Bun.sleep(2);
  release.resolve();
  thread.letGo();
  await Promise.all([
    givenUp,
    again,
  ]);
  await thread.finish([
    running,
    other,
  ]);
  const came = `${await statusOf(other, STEER)}, ${thread.countOf(STEER) - before} more`;
  thread.stop();
  return {
    isHit,
    isNew: isMarked,
    before,
    came,
  };
}

describe('a steer for the running turn, sent again after that was given up', () => {
  it.each(
    CELLS,
  )('runs once more, whichever operation waits, $kind, $state, $way, to $where', async (cell) => {
    const wrong: string[] = [];
    let tried = 0;
    for (let at = 1; at < MAX_OPS; at += 1) {
      const { isHit, isNew, before, came } = await play(cell, at);
      expect(before).toBe(cell.isTaken ? 1 : 0);
      if (isNew && !came.startsWith('answered')) {
        wrong.push(`operation ${at}: ${came}`);
      }
      if (!isHit) {
        break;
      }
      tried += 1;
    }
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(1);
  }, 6e4);
});

describe('a steer that a parked turn took, sent again as a wake sent after the interrupt overtakes it', () => {
  it.each(
    (
      [
        'swap',
        'guarded',
      ] as const
    ).flatMap((kind) =>
      (
        [
          'next-turn',
          'next-item',
        ] as const
      ).map((mode) => ({
        kind,
        mode,
      })),
    ),
  )('is not lost, whichever operation waits, $kind, $mode', async ({ kind, mode }) => {
    const wrong: string[] = [];
    let tried = 0;
    for (let at = 1; at < MAX_OPS; at += 1) {
      const thread = new CountedThread(kind);
      let left = 0;
      let isHit = false;
      const release = Promise.withResolvers<void>();
      const first = thread.open();
      const second = thread.open(
        gated(thread.storage, async () => {
          left -= 1;
          if (left === 0) {
            isHit = true;
            await release.promise;
          }
        }),
      );
      thread.hold('m-1');
      await send(first, 'm-1');
      expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
      await send(first, HELD_STEER, {
        deliveryMode: 'next-item',
      });
      thread.letGo('m-1');
      expect(await hear(first)).toBe('parked');
      left = at;
      const sent = [
        send(second, 'm-2', {
          deliveryMode: 'interrupt',
        }),
        second.wake(THREAD),
      ];
      await until(() => isHit, 40);
      sent.push(
        send(second, HELD_STEER, {
          deliveryMode: mode,
        }),
      );
      await Bun.sleep(1);
      release.resolve();
      await Promise.all(sent);
      await second.waitForIdle();
      await thread.finish([
        second,
      ]);
      const came = await statusOf(second, HELD_STEER);
      thread.stop();
      if (!isHit) {
        break;
      }
      tried += 1;
      if (came !== 'answered') {
        wrong.push(`operation ${at}: ${came}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(3);
  }, 6e4);
});
