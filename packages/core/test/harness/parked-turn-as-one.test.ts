/**
 * A parked turn that has two messages, or one and a steer that it took, is replaced by an
 * `interrupt`, and one of the two comes again. What the record says of the other, what its sender
 * hears and what the model answers agree (spec 23a § New or a copy).
 */

import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { CountedThread, hear, send, statusOf, until } from './_counted';
import { gated, THREAD } from './_worker';

const LEASED = [
  'swap',
  'guarded',
] as const;

/** What the senders on `host` are told of each message, in order. */
function follow(host: AgentHarness): string[] {
  const told: string[] = [];
  const read = async (): Promise<void> => {
    let running: unknown;
    for await (const { type, data } of host.getFullStream(THREAD)) {
      const name = type.split(':')[1] ?? '';
      if (name === 'turn_started') {
        running = data.messageIds;
      }
      if (name === 'turn_replayed') {
        told.push(`answered ${data.messageIds}`);
      }
      if (name === 'turn_completed') {
        told.push(`answered ${running}`);
      }
      if (name === 'turn_aborted') {
        told.push(`cancelled ${running}`);
      }
    }
  };
  void read();
  return told;
}

const toldOf = (told: ReadonlyArray<string>, text: string): string[] =>
  told.flatMap((line) => {
    const [what = '', ids = ''] = line.split(/ (.*)/);
    return ids.split(',').includes(text)
      ? [
          what,
        ]
      : [];
  });

/** The thread's turn has `one` and `hold two`, and waits for an approval of the latter. */
async function parkWithTwo(thread: CountedThread, here: AgentHarness): Promise<void> {
  await send(here, 'hold zero');
  expect(await hear(here)).toBe('parked');
  for (const text of [
    'one',
    'hold two',
  ]) {
    await send(here, text);
  }
  const [zero] = await here.pending(THREAD);
  await here.execute(
    {
      type: 'noetic:decision',
      callId: zero?.callId ?? '',
      action: 'allow',
    },
    THREAD,
  );
  await until(async () => (await here.pending(THREAD))[0]?.callId === 'call_hold two', 2e3);
  await here.waitForIdle();
  expect(thread.countOf('one')).toBe(1);
}

/** The thread's turn began with `one`, took the steer `hold two`, and waits for an approval for that. */
async function parkWithSteer(thread: CountedThread, here: AgentHarness): Promise<void> {
  thread.hold('one');
  await send(here, 'one');
  await until(() => thread.countOf('one') === 1, 2e3);
  await send(here, 'hold two', {
    deliveryMode: 'between-rounds',
  });
  thread.letGo('one');
  await until(async () => (await here.pending(THREAD)).length === 1, 2e3);
  await here.waitForIdle();
}

/** A host of `thread` that takes the lease only once `goOn` is called, from `stall` on. */
function stalling(thread: CountedThread) {
  const release = Promise.withResolvers<void>();
  let isStalled = false;
  const host = thread.open(
    gated(thread.storage, async (key, next) => {
      if (isStalled && key.startsWith('turn-lease') && next !== undefined) {
        await release.promise;
      }
    }),
  );
  return {
    host,
    stall: () => {
      isStalled = true;
    },
    goOn: () => {
      isStalled = false;
      release.resolve();
    },
  };
}

/**
 * `now` interrupts the parked turn, and `one` comes again once the turn of `now` is over, or with
 * `isTogether` before that opens. Resolves whether `hold two` was heard.
 */
async function replaced(
  kind: (typeof LEASED)[number],
  {
    isElsewhere,
    isTogether,
    isSteer = false,
  }: {
    isElsewhere: boolean;
    isTogether: boolean;
    isSteer?: boolean;
  },
): Promise<boolean> {
  const thread = new CountedThread(kind);
  const [here, elsewhere] = [
    stalling(thread),
    stalling(thread),
  ];
  const told = follow(here.host);
  await (isSteer ? parkWithSteer : parkWithTwo)(thread, here.host);
  const toldElsewhere = follow(elsewhere.host);
  const again = isElsewhere ? elsewhere : here;
  const interrupt = {
    deliveryMode: 'interrupt',
  } as const;
  if (isTogether) {
    again.stall();
    const woken = again.host.wake(THREAD).catch(() => undefined);
    await until(() => again.host.getStatus(THREAD).kind === 'generating', 2e3);
    const sent = [
      send(again.host, 'now', interrupt),
      send(again.host, 'one'),
    ];
    await Bun.sleep(20);
    again.goOn();
    await Promise.all([
      ...sent,
      woken,
    ]);
  } else {
    await send(here.host, 'now', interrupt);
    await here.host.waitForIdle();
    await send(again.host, 'one');
  }
  await thread.finish([
    here.host,
    elsewhere.host,
  ]);
  const isHeard = thread.countOf('hold two') > 0;
  const said = isHeard ? 'answered' : 'cancelled';
  expect(await statusOf(here.host, 'hold two')).toBe(isHeard ? 'answered' : 'dropped');
  expect(toldOf(told, 'hold two')).toEqual([
    said,
  ]);
  expect(toldOf(toldElsewhere, 'hold two').filter((what) => what !== said)).toEqual([]);
  expect(await statusOf(here.host, 'one')).toBe('answered');
  // What it had finished goes along with the turn, and does not run again.
  expect(thread.countOf('one')).toBe(isHeard ? 1 : 2);
  thread.stop();
  return isHeard;
}

describe.each(
  LEASED,
)('a parked turn with two messages that an interrupt replaces, on %s', (kind) => {
  it.each(
    [
      false,
      true,
    ].flatMap((isElsewhere) =>
      [
        false,
        true,
      ].flatMap((isTogether) =>
        [
          false,
          true,
        ].map((isSteer) => ({
          isElsewhere,
          isTogether,
          isSteer,
        })),
      ),
    ),
  )('is heard as one or dropped as one: %j', async (when) => {
    expect(await replaced(kind, when)).toBe(when.isTogether);
  });

  it.each([
    'an abort',
    'an interrupt',
    'an interrupt that drops kept steers',
  ])('has its steer dropped with it by %s alone', async (how) => {
    const thread = new CountedThread(kind);
    const host = thread.open();
    const told = follow(host);
    await parkWithSteer(thread, host);
    await (how === 'an abort'
      ? host.abort(THREAD)
      : send(host, 'now', {
          deliveryMode: 'interrupt',
          ...(how.endsWith('steers') && {
            keptSteers: 'drop',
          }),
        }));
    await thread.finish([
      host,
    ]);
    expect(thread.countOf('hold two')).toBe(0);
    for (const text of [
      'one',
      'hold two',
    ]) {
      expect(await statusOf(host, text)).toBe('dropped');
      expect(toldOf(told, text)).toEqual([
        'cancelled',
      ]);
    }
    thread.stop();
  });

  it('has a steer once that comes again ahead of the message which brings it back', async () => {
    const thread = new CountedThread(kind);
    const [here, elsewhere] = [
      thread.open(),
      stalling(thread),
    ];
    elsewhere.stall();
    const sent = [
      send(elsewhere.host, 'early', {
        deliveryMode: 'interrupt',
      }),
    ];
    await until(() => elsewhere.host.getStatus(THREAD).kind === 'generating', 2e3);
    // The thread keeps it, and the turn that begins on the other host takes it.
    await send(elsewhere.host, 'hold two', {
      deliveryMode: 'next-item',
    });
    await send(here, 'one');
    expect(await hear(here)).toBe('parked');
    sent.push(
      send(elsewhere.host, 'now', {
        deliveryMode: 'interrupt',
      }),
      send(elsewhere.host, 'one'),
    );
    await Bun.sleep(20);
    elsewhere.goOn();
    await Promise.all(sent);
    await thread.finish([
      elsewhere.host,
      here,
    ]);
    const { items } = z
      .object({
        items: z.array(
          z.looseObject({
            role: z.string().optional(),
          }),
        ),
      })
      .parse(await thread.storage.get(`session:${THREAD.threadId}`));
    const heard = items.filter(({ role }) => role === 'user').map((item) => JSON.stringify(item));
    for (const text of [
      'early',
      'hold two',
      'one',
      'now',
    ]) {
      expect(heard.filter((item) => item.includes(`"${text}"`)).length).toBe(1);
    }
    thread.stop();
  });

  it('is told of by a wake on a host that told nobody yet', async () => {
    const thread = new CountedThread(kind);
    await parkWithTwo(thread, thread.open());
    const record = await thread.storage.get<{
      turn: object;
    }>('session:t');
    // An interrupt on a host that is gone by now gave it up, as an approval came.
    await thread.storage.set('session:t', {
      ...record,
      turn: {
        ...record?.turn,
        answerReady: true,
        sentAgain: [],
      },
      unanswered: [
        'one',
        'hold two',
      ].map((id) => ({
        id,
        status: 'dropped',
      })),
    });
    const next = thread.open();
    const told = follow(next);
    await next.wake(THREAD).catch(() => undefined);
    await next.waitForIdle();
    await until(() => told.length > 0);
    expect(toldOf(told, 'hold two')).toEqual([
      'cancelled',
    ]);
    expect(thread.countOf('hold two')).toBe(0);
    thread.stop();
  });
});
