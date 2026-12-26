/**
 * A message that is set aside behind a turn that rests is not answered with what an earlier turn
 * came to (spec 23a § New or a copy).
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { CountedThread, hear, send, until } from './_counted';
import type { Storage } from './_worker';
import { gated, THREAD } from './_worker';

const LEASED = [
  'swap',
  'guarded',
] as const satisfies ReadonlyArray<Storage>;

const RECORD_KEY = `session:${THREAD.threadId}`;
const NEVER = {
  park: {
    taskPollMs: 1e9,
  },
};

/** A host whose turn for `text` is cut, as storage refuses what its tool came to. */
async function cutOn(thread: CountedThread, text: string) {
  let isArmed = false;
  const host = thread.open(
    gated(thread.storage, (key, next) => {
      if (isArmed && next !== undefined && key.includes(':ledger:')) {
        isArmed = false;
        throw new Error('disk');
      }
    }),
    NEVER,
  );
  return {
    host,
    cut: async (): Promise<void> => {
      thread.hold(text);
      await send(host, text);
      assert(await until(() => thread.countOf(text) > 0, 2e3));
      isArmed = true;
      thread.letGo();
      assert((await host.getAgentResponse(THREAD)).cut);
    },
  };
}

/** The turn on record got stuck: only its host can say how it goes on. */
async function getStuck(thread: CountedThread): Promise<void> {
  const row = await thread.storage.get<{
    turn: {
      parked?: unknown;
    };
  }>(RECORD_KEY);
  assert(row);
  const { parked: _parked, ...turn } = row.turn;
  await thread.storage.set(RECORD_KEY, {
    ...row,
    turn: {
      ...turn,
      stuck: {
        path: 'p',
        from: '1',
        to: '2',
      },
    },
  });
}

describe.each(LEASED)('whoever sends a message behind a turn at rest, on %s', (kind) => {
  it('is not told the answer before it when another harness was cut', async () => {
    const thread = new CountedThread(kind);
    const here = thread.open(thread.storage, NEVER);
    await send(here, 'one');
    expect(await hear(here)).toBe('re: one');
    const other = await cutOn(thread, 'x');
    await other.cut();
    await send(here, 'two');
    expect(await hear(here)).toBe('nothing');
    const answer = here.getAgentResponse(THREAD);
    thread.ahead += 1e6;
    await other.host.wake();
    await other.host.waitForIdle();
    await here.wake();
    expect((await answer).text).toBe('re: two');
    expect(thread.countOf('two')).toBe(1);
    thread.stop();
  });

  it('is not told the answer before it when the turn is stuck', async () => {
    const thread = new CountedThread(kind);
    const here = thread.open(thread.storage, NEVER);
    await send(here, 'one');
    expect(await hear(here)).toBe('re: one');
    const other = thread.open();
    await send(other, 'hold x');
    expect(await hear(other)).toBe('parked');
    await getStuck(thread);
    await send(here, 'two');
    expect(await hear(here)).toBe('nothing');
    await here.close();
    expect(await hear(here)).toContain('closed');
    thread.stop();
  });

  it('is told that the turn it waits for was cut here', async () => {
    const thread = new CountedThread(kind);
    const { host, cut } = await cutOn(thread, 'x');
    await send(host, 'one');
    expect(await hear(host)).toBe('re: one');
    await cut();
    await send(host, 'two');
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).cut?.reason).toBe('ledger_write_failed');
    thread.stop();
  });

  it('keeps an answer when a wake finds that another harness runs what it sent itself', async () => {
    const thread = new CountedThread(kind);
    const other = thread.open(thread.storage, NEVER);
    let isOpening = false;
    const here = thread.open(
      gated(thread.storage, async (key, next) => {
        if (isOpening && next !== undefined && key.startsWith('turn-lease:')) {
          isOpening = false;
          await other.wake();
          await other.waitForIdle();
        }
      }),
      NEVER,
    );
    await send(here, 'one');
    expect(await hear(here)).toBe('re: one');
    await send(other, 'hold x');
    expect(await hear(other)).toBe('parked');
    await send(other, 'hold y');
    // The turn ahead is over, and both start what was kept behind it.
    const { turn: _turn, ...row } = (await thread.storage.get<{
      turn: unknown;
    }>(RECORD_KEY)) ?? {
      turn: undefined,
    };
    await thread.storage.set(RECORD_KEY, row);
    isOpening = true;
    await here.wake();
    await here.waitForIdle();
    expect(isOpening).toBe(false);
    expect((await other.pending(THREAD)).map(({ callId }) => callId)).toEqual([
      'call_hold y',
    ]);
    expect(await hear(here)).toBe('re: one');
    thread.stop();
  });
});
