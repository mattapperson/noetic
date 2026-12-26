/**
 * Messages kept behind a turn that failed, whose host died before the next turn began. They need
 * neither that host nor another message (spec 23 § A message for a parked thread); the failed turn
 * itself runs again only when it is asked for (§ Waking).
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf } from './_counted';
import { THREAD } from './_worker';

const RECORD = `session:${THREAD.threadId}`;
const FAILED = 'hold x';
const KEPT = 'two';
const KINDS = [
  'swap',
  'guarded',
] as const;

interface Row {
  turn?: {
    executionId: string;
    parked?: unknown;
  };
  steers?: unknown[];
}

/** What a host leaves that resumed the parked turn and died as that had failed. */
async function failedWith(
  kind: (typeof KINDS)[number],
  turn: Record<string, unknown> = {},
): Promise<{
  thread: CountedThread;
  next: AgentHarness;
}> {
  const thread = new CountedThread(kind);
  const first = thread.open();
  await send(first, FAILED);
  expect(await hear(first)).toBe('parked');
  await send(first, KEPT);
  await first.close();
  const row = await thread.storage.get<Row>(RECORD);
  assert(row?.turn && row.steers?.length === 1);
  const { parked: _parked, ...running } = row.turn;
  await thread.storage.set(RECORD, {
    ...row,
    turn: {
      ...running,
      stopped: {
        at: Date.now(),
        reason: 'model down',
      },
      ...turn,
    },
  });
  await thread.expire();
  return {
    thread,
    next: thread.open(),
  };
}

describe.each(KINDS)('a message kept behind a failed turn whose host died (%s)', (kind) => {
  it('is due, runs once with a routine wake, and leaves the failed one to be sent again', async () => {
    const { thread, next } = await failedWith(kind);
    const other = thread.open();
    expect(await next.getNextWakeTime()).toBeLessThanOrEqual(Date.now());
    await Promise.all([
      next.wake(),
      other.wake(),
    ]);
    await next.waitForIdle();
    await other.waitForIdle();
    expect(thread.countOf(KEPT)).toBe(1);
    expect(await statusOf(next, KEPT)).toBe('answered');
    expect(thread.countOf(FAILED)).toBe(0);
    expect(await statusOf(next, FAILED)).toBe('retry');
    expect(await next.pending(THREAD)).toEqual([]);
    expect(await next.getNextWakeTime()).toBeUndefined();

    await send(next, FAILED);
    await hear(next);
    await approve(next);
    await next.waitForIdle();
    expect(thread.countOf(FAILED)).toBe(1);
    expect(thread.countOf(KEPT)).toBe(1);
    thread.stop();
  });

  it('waits for the failed turn when a wake names the thread', async () => {
    const { thread, next } = await failedWith(kind);
    const failed = (await next.getStoredThread(THREAD.threadId))?.turn?.executionId;
    await next.wake(THREAD);
    await next.waitForIdle();
    const { turn } = (await next.getStoredThread(THREAD.threadId)) ?? {};
    expect(turn?.executionId).toBe(failed);
    expect(thread.countOf(KEPT)).toBe(0);
    await approve(next);
    await next.waitForIdle();
    expect(thread.countOf(FAILED)).toBe(1);
    expect(thread.countOf(KEPT)).toBe(1);
    thread.stop();
  });

  it.each([
    [
      'had taken it as a steer',
      {
        takenSteers: [
          KEPT,
        ],
      },
    ],
    [
      'has a decision to act on',
      {
        answerReady: true,
      },
    ],
  ])('leaves alone a failed turn that %s', async (_what, turn) => {
    const { thread, next } = await failedWith(kind, turn);
    const failed = (await next.getStoredThread(THREAD.threadId))?.turn?.executionId;
    await next.wake();
    await next.waitForIdle();
    expect((await next.getStoredThread(THREAD.threadId))?.turn?.executionId).toBe(failed);
    expect(thread.countOf(KEPT)).toBe(0);
    thread.stop();
  });
});
