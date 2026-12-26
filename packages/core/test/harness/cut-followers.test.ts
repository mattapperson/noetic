/**
 * Whoever follows a turn that was cut here is told how it ended, whichever harness ended it (spec
 * 23a § New or a copy): the turn has not ended, and no other event comes for it.
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf, until } from './_counted';
import type { Storage } from './_worker';
import { gated, THREAD } from './_worker';

//#region Helpers

const LEASED = [
  'swap',
  'guarded',
] as const satisfies ReadonlyArray<Storage>;
type Leased = (typeof LEASED)[number];

const RECORD_KEY = `session:${THREAD.threadId}`;
const CUT = [
  'turn_started one',
  'turn_cut',
];
const CANCELLED = [
  ...CUT,
  'turn_started one',
  'turn_aborted cancelled',
];

async function note(host: AgentHarness, events: string[]): Promise<void> {
  for await (const { type, data } of host.getFullStream(THREAD)) {
    const name = type.split(':')[1] ?? '';
    if (name.startsWith('turn_')) {
      events.push(`${name} ${data.messageIds ?? data.errorKind ?? ''} ${data.text ?? ''}`.trim());
    }
  }
}

function follow(host: AgentHarness): string[] {
  const events: string[] = [];
  void note(host, events);
  return events;
}

const isCut = async (host: AgentHarness): Promise<boolean> =>
  (await host.getAgentResponse(THREAD)).cut !== undefined;

/** Runs `text` on a host of `thread` until storage refuses what its tool came to, which cuts the turn. */
async function cutOne(thread: CountedThread, text: string, taskPollMs: number) {
  let isArmed = false;
  const host = thread.open(
    gated(thread.storage, (key, next) => {
      if (isArmed && next !== undefined && key.includes(':ledger:')) {
        isArmed = false;
        throw new Error('disk');
      }
    }),
    {
      park: {
        taskPollMs,
      },
    },
  );
  const events = follow(host);
  thread.hold(text);
  await send(host, text);
  assert(await until(() => thread.countOf(text) > 0, 2e3));
  isArmed = true;
  thread.letGo();
  assert(await isCut(host));
  return {
    host,
    events,
  };
}

async function cutHere(kind: Leased, taskPollMs = 5) {
  const thread = new CountedThread(kind);
  const { host, events } = await cutOne(thread, 'one', taskPollMs);
  return {
    thread,
    here: host,
    events,
  };
}

/** A turn that is cut as storage refuses its checkpoint: it runs from the top. */
async function cutWithoutCheckpoint(kind: Leased) {
  const thread = new CountedThread(kind);
  let isRefusing = true;
  const here = thread.open(
    gated(thread.storage, (key, next) => {
      if (isRefusing && next !== undefined && key.startsWith('execution:')) {
        throw new Error('disk');
      }
    }),
    {
      park: {
        taskPollMs: 5,
      },
    },
  );
  const events = follow(here);
  await send(here, 'one');
  assert(await isCut(here));
  isRefusing = false;
  return {
    thread,
    here,
    events,
  };
}

/** The back-off of the cut is over. */
const wait = (thread: CountedThread): void => {
  thread.ahead += 1e6;
};

//#endregion

describe.each(LEASED)('whoever waits for a turn that was cut here, on %s', (kind) => {
  it('is told the answer that another harness ended it with', async () => {
    const { thread, here, events } = await cutHere(kind);
    const other = thread.open();
    wait(thread);
    await other.wake();
    await other.waitForIdle();
    await until(() => events.length > 2, 1e3);
    expect(events).toEqual([
      ...CUT,
      'turn_replayed one re: one',
    ]);
    const response = await here.getAgentResponse(THREAD);
    expect(response.cut).toBeUndefined();
    expect(response.text).toBe('re: one');
    thread.stop();
  });

  it('is told at the next wake without a timer', async () => {
    const { thread, here, events } = await cutHere(kind, 1e9);
    const other = thread.open();
    wait(thread);
    await other.wake();
    await other.waitForIdle();
    await Bun.sleep(20);
    expect(events).toEqual(CUT);
    await here.wake();
    await until(() => events.length > 2);
    expect(events).toEqual([
      ...CUT,
      'turn_replayed one re: one',
    ]);
    thread.stop();
  });

  it('is told that another harness aborted it', async () => {
    const { thread, here, events } = await cutHere(kind);
    await thread.open().abort(THREAD);
    await until(() => events.length > 3, 1e3);
    expect(events).toEqual(CANCELLED);
    expect(await hear(here)).toContain('Cancelled');
    thread.stop();
  });

  it('is told of an abort here as it resolves, and once', async () => {
    const { thread, here, events } = await cutHere(kind);
    await here.abort(THREAD);
    expect(await hear(here)).toContain('Cancelled');
    await Bun.sleep(30);
    expect(events).toEqual(CANCELLED);
    expect(thread.countOf('one')).toBe(1);
    thread.stop();
  });

  it('is told that an interrupt replaced it', async () => {
    const { thread, here, events } = await cutHere(kind, 1e9);
    await send(here, 'now', {
      deliveryMode: 'interrupt',
    });
    expect(await hear(here)).toBe('re: now');
    await until(() => events.length > 5);
    // The record says of a turn that was cut that its message can be sent again.
    expect(await statusOf(here, 'one')).toBe('retry');
    expect(events).toEqual([
      ...CUT,
      'turn_started one',
      'turn_aborted',
      'turn_started now',
      'turn_completed',
    ]);
    thread.stop();
  });

  it('is told once when it goes on here', async () => {
    const { thread, here, events } = await cutHere(kind);
    wait(thread);
    await here.wake();
    expect(await hear(here)).toBe('re: one');
    await here.wake();
    await Bun.sleep(30);
    expect(events).toEqual([
      ...CUT,
      'turn_started one',
      'turn_completed',
    ]);
    thread.stop();
  });

  it('is told once when it goes on here with no checkpoint to resume', async () => {
    const { thread, here, events } = await cutWithoutCheckpoint(kind);
    wait(thread);
    await here.wake();
    expect(await hear(here)).toBe('re: one');
    await here.wake();
    await Bun.sleep(30);
    expect(events).toEqual([
      ...CUT,
      'turn_started one',
      'turn_completed',
    ]);
    thread.stop();
  });

  it('is told the answer though another harness ran it with no checkpoint to resume', async () => {
    const { thread, here, events } = await cutWithoutCheckpoint(kind);
    thread.hold('one');
    const other = thread.open();
    wait(thread);
    const woken = other.wake();
    assert(await until(() => thread.countOf('one') > 0, 2e3));
    await Bun.sleep(30);
    // It runs there: nothing has become of it yet.
    expect(events).toEqual(CUT);
    thread.letGo();
    await woken;
    await other.waitForIdle();
    await until(() => events.length > 2, 1e3);
    expect(events).toEqual([
      ...CUT,
      'turn_replayed one re: one',
    ]);
    expect(await hear(here)).toBe('re: one');
    thread.stop();
  });

  it('is told the end of it with the steer that it had taken', async () => {
    const thread = new CountedThread(kind);
    let refused = '';
    const here = thread.open(
      gated(thread.storage, (key, next) => {
        const isRefused =
          refused !== '' &&
          next !== undefined &&
          JSON.stringify([
            key,
            next,
          ]).includes(refused);
        if (isRefused) {
          throw new Error('disk');
        }
      }),
      {
        park: {
          taskPollMs: 1e9,
        },
      },
    );
    const events = follow(here);
    thread.hold('one');
    thread.hold('two');
    await send(here, 'one');
    assert(await until(() => thread.countOf('one') > 0, 2e3));
    // Storage does not have the steer that the turn takes.
    refused = '"two"';
    await send(here, 'two', {
      deliveryMode: 'between-rounds',
    });
    await Bun.sleep(10);
    refused = '';
    thread.letGo('one');
    assert(await until(() => thread.countOf('two') > 0, 2e3));
    refused = ':ledger:';
    thread.letGo();
    assert(await isCut(here));
    refused = '';
    await thread.open().abort(THREAD);
    await here.wake();
    await until(() => events.length > 3);
    expect(await statusOf(here, 'two')).toBe('dropped');
    expect(events).toEqual([
      ...CUT,
      'turn_started two,one',
      'turn_aborted cancelled',
    ]);
    thread.stop();
  });

  it('is told that it got stuck on another harness', async () => {
    const { thread, here, events } = await cutHere(kind);
    const row = await thread.storage.get<{
      turn: object;
    }>(RECORD_KEY);
    assert(row);
    await thread.storage.set(RECORD_KEY, {
      ...row,
      turn: {
        ...row.turn,
        stuck: {
          path: 'p',
          from: '1',
          to: '2',
        },
      },
    });
    await until(() => events.length > 3, 1e3);
    expect(events).toEqual([
      ...CUT,
      'turn_started one',
      'turn_aborted turn_stuck',
    ]);
    expect(await hear(here)).toContain('stuck');
    thread.stop();
  });

  it('is not told for the message behind it that it was aborted', async () => {
    const { thread, here, events } = await cutHere(kind, 1e9);
    await send(here, 'two');
    await here.waitForIdle();
    await here.abort(THREAD);
    expect(await statusOf(here, 'two')).toBe('waiting');
    const answer = here.getAgentResponse(THREAD);
    expect(events).toEqual(CANCELLED);
    await here.wake();
    expect((await answer).text).toBe('re: two');
    expect(thread.countOf('two')).toBe(1);
    thread.stop();
  });

  it('is not told its answer for the message behind it', async () => {
    const { thread, here, events } = await cutHere(kind);
    await send(here, 'hold two');
    await here.waitForIdle();
    const other = thread.open();
    wait(thread);
    await other.wake();
    await other.waitForIdle();
    await until(() => events.length > 2, 1e3);
    expect(events).toEqual([
      ...CUT,
      'turn_replayed one re: one',
    ]);
    expect(await hear(here)).toBe('nothing');
    const answer = here.getAgentResponse(THREAD);
    await approve(other);
    expect((await answer).text).toBe('re: hold two');
    thread.stop();
  });

  it('is not told its end again once it was sent again and answered', async () => {
    const { thread, here, events } = await cutHere(kind, 1e9);
    await thread.open().abort(THREAD);
    await send(here, 'one');
    expect(await hear(here)).toBe('re: one');
    await here.wake();
    await Bun.sleep(10);
    expect(events).toEqual([
      ...CUT,
      'turn_started one',
      'turn_completed',
    ]);
    expect(await hear(here)).toBe('re: one');
    thread.stop();
  });

  it('is told the answer it got, though one behind it was dropped', async () => {
    const { thread, here } = await cutHere(kind, 1e9);
    await send(here, 'two');
    await here.waitForIdle();
    await thread.storage.set(RECORD_KEY, {
      items: [],
      done: [
        {
          messageIds: [
            'one',
          ],
          text: 'there: one',
        },
      ],
      unanswered: [
        {
          id: 'two',
          status: 'dropped',
        },
      ],
    });
    expect(await hear(here)).toBe('there: one');
    thread.stop();
  });

  it('is told that it was given up, and of the turn that it has then, when it is sent again as that is stored', async () => {
    const { thread, here, events } = await cutHere(kind, 1e9);
    await Promise.all([
      here.abort(THREAD),
      send(here, 'one'),
    ]);
    await here.waitForIdle();
    expect(await hear(here)).toBe('re: one');
    await here.wake();
    expect(events).toEqual([
      ...CANCELLED,
      'turn_started one',
      'turn_completed',
    ]);
    thread.stop();
  });

  it('is told that the thread was forgotten here', async () => {
    const { thread, here, events } = await cutHere(kind);
    await here.forget(THREAD);
    await until(() => events.length > 3, 1e3);
    expect(events).toEqual(CANCELLED);
    thread.stop();
  });

  it('is told by asking alone, with no timer and nobody at the events', async () => {
    const { thread, here } = await cutHere(kind, 1e9);
    const other = thread.open();
    wait(thread);
    await other.wake();
    await other.waitForIdle();
    expect(await hear(here)).toBe('re: one');
    thread.stop();
  });
});
