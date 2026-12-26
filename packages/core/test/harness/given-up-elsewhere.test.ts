/**
 * A message that is sent again to another host as the first one, which gives it up, dies or waits at
 * any operation. Sent after the thread gave it up it is new and runs once; before that it is a copy,
 * and goes with what the thread has (spec 23a § New or a copy).
 */

import { describe, expect, it } from 'bun:test';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf, until } from './_counted';
import { faulty, gated, THREAD, waitingAt } from './_worker';

const MAX_OPS = 200;
/** How many of a wake's are tried: by then its turn has begun and the message has come. */
const MAX_OPS_OF_WAKE = 60;
/** Has the operations of the whole turn that replaces the parked one wait too: minutes more. */
const IS_FULL = process.env.SENT_AGAIN_FULL === '1';
const PARKED = 'hold m-1';
const KINDS = [
  'swap',
  'guarded',
] as const;
const WAYS = [
  'abort',
  'interrupt',
] as const;
const CELLS = KINDS.flatMap((kind) =>
  WAYS.flatMap((way) =>
    (
      [
        'next-turn',
        'next-item',
        'interrupt',
      ] as const
    ).map((mode) => ({
      kind,
      way,
      mode,
    })),
  ),
);

interface Stored {
  items?: unknown[];
  turn?: {
    executionId: string;
    messageIds: string[];
    sentAgain?: string[];
  };
  unanswered?: {
    id: string;
    status: string;
  }[];
}

const storedIn = (thread: CountedThread): Promise<Stored | null> =>
  thread.storage.get<Stored>('session:t');

/** Whether the thread has given `id` up, so that it is new when it is sent again. */
async function hasGivenUp(thread: CountedThread, id: string): Promise<boolean> {
  const stored = await storedIn(thread);
  const { turn, unanswered = [] } = stored ?? {};
  return (
    (turn?.sentAgain !== undefined && turn.messageIds.includes(id)) ||
    unanswered.some((one) => one.id === id && one.status === 'dropped')
  );
}

const giveUp = (host: AgentHarness, way: (typeof WAYS)[number]): Promise<unknown> =>
  (way === 'abort'
    ? host.abort(THREAD)
    : send(host, 'm-2', {
        deliveryMode: 'interrupt',
      })
  ).catch(() => undefined);

/** What `run` finds wrong at each operation, until it resolves undefined: none is left. */
async function eachOperation(run: (at: number) => Promise<string | undefined>): Promise<{
  tried: number;
  wrong: string[];
}> {
  const wrong: string[] = [];
  for (let at = 1; at < MAX_OPS; at += 1) {
    const problem = await run(at);
    if (problem === undefined) {
      return {
        tried: at - 1,
        wrong,
      };
    }
    if (problem !== '') {
      wrong.push(`operation ${at}: ${problem}`);
    }
  }
  throw new Error('there is no end to the operations');
}

/** What became of `id`, which was sent again: `isNew` when the thread had given it up by then. */
async function wrongWith(
  thread: CountedThread,
  host: AgentHarness,
  {
    id,
    isNew,
  }: {
    id: string;
    isNew: boolean;
  },
): Promise<string> {
  const came = `${thread.countOf(id)} ${await statusOf(host, id)}`;
  const isRight = came === '1 answered' || (!isNew && came === '0 dropped');
  return isRight ? '' : `${isNew ? 'new' : 'a copy'}, ${came}`;
}

describe('the message of a parked turn, sent again to another host', () => {
  it.each(CELLS)('runs as new once $way gave it up and that host died, $kind, $mode', async ({
    kind,
    way,
    mode,
  }) => {
    const { tried, wrong } = await eachOperation(async (at) => {
      const thread = new CountedThread(kind);
      const broken = faulty(thread.storage, 'is the last of its host');
      const first = thread.open();
      await send(first, PARKED);
      await hear(first);
      const before = (await storedIn(thread))?.turn?.executionId;
      broken.arm(at);
      await Promise.race([
        giveUp(thread.open(broken.storage), way),
        until(() => broken.isHit()),
      ]);
      await Bun.sleep(1);
      broken.die();
      await thread.expire();
      const isNew = await hasGivenUp(thread, PARKED);
      const second = thread.open();
      await send(second, PARKED, {
        deliveryMode: mode,
      });
      await hear(second);
      const after = (await storedIn(thread))?.turn?.executionId;
      await thread.finish([
        second,
      ]);
      const problem = await wrongWith(thread, second, {
        id: PARKED,
        isNew,
      });
      thread.stop();
      if (!broken.isHit()) {
        return undefined;
      }
      return problem || (isNew && after === before ? 'brought the turn back' : '');
    });
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(3);
  });

  it.each(CELLS)('runs once, whichever operation of the $way waits, $kind, $mode', async ({
    kind,
    way,
    mode,
  }) => {
    const { tried, wrong } = await eachOperation(async (at) => {
      const thread = new CountedThread(kind);
      const held = waitingAt(thread.storage);
      const first = thread.open(held.storage);
      const second = thread.open();
      await send(first, PARKED);
      await hear(first);
      held.arm(at);
      const given = giveUp(first, way);
      const isHit = await Promise.race([
        held.reached,
        Bun.sleep(40).then(() => false),
      ]);
      const isNew = await hasGivenUp(thread, PARKED);
      const hasReplaced = (await storedIn(thread))?.turn?.messageIds.includes('m-2');
      await send(second, PARKED, {
        deliveryMode: mode,
      });
      await Bun.sleep(2);
      // An interrupt replaces a turn that began elsewhere since, and what that has goes with it.
      const isReplaced = way === 'interrupt' && !(await hasGivenUp(thread, PARKED));
      held.goOn();
      await given;
      await thread.finish([
        first,
        second,
      ]);
      const problem = await wrongWith(thread, second, {
        id: PARKED,
        isNew: isNew && !isReplaced,
      });
      thread.stop();
      return isHit && (IS_FULL || !hasReplaced) ? problem : undefined;
    });
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(3);
  }, 1.2e5);
});

describe('a message kept behind a parked turn, sent again to another host', () => {
  it.each(
    CELLS,
  )('runs after that turn when the host whose $way gave it up died, $kind, $mode', async ({
    kind,
    way,
    mode,
  }) => {
    let marked = 0;
    const { tried, wrong } = await eachOperation(async (at) => {
      const thread = new CountedThread(kind);
      const broken = faulty(thread.storage, 'is the last of its host');
      const first = thread.open();
      await send(first, PARKED);
      await hear(first);
      await send(first, 's-1');
      broken.arm(at);
      await Promise.race([
        giveUp(thread.open(broken.storage), way),
        until(() => broken.isHit()),
      ]);
      await Bun.sleep(1);
      broken.die();
      await thread.expire();
      const { turn } = (await storedIn(thread)) ?? {};
      marked += turn?.messageIds.includes(PARKED) && turn.sentAgain ? 1 : 0;
      const second = thread.open();
      await send(second, 's-1', {
        deliveryMode: mode,
      });
      await second.waitForIdle();
      // Only this answer brings the parked turn back: no other wake or message follows.
      await approve(second);
      await second.waitForIdle();
      const came = await statusOf(second, 's-1');
      const problem = came === 'answered' ? thread.repeatsOf('s-1') : came;
      thread.stop();
      if (!broken.isHit()) {
        return undefined;
      }
      return problem;
    });
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(3);
    expect(marked).toBeGreaterThan(0);
  });
});

describe('the message of a parked turn, sent again as a wake sent after the interrupt overtakes it', () => {
  it.each(
    CELLS.filter(({ way }) => way === 'interrupt'),
  )('is not lost, whichever operation waits, $kind, $mode', async ({ kind, mode }) => {
    const { tried, wrong } = await eachOperation(async (at) => {
      const thread = new CountedThread(kind);
      const held = waitingAt(thread.storage);
      const first = thread.open();
      const second = thread.open(held.storage);
      await send(first, PARKED);
      await hear(first);
      held.arm(at);
      const interrupted = giveUp(second, 'interrupt');
      const woken = second.wake(THREAD);
      const isHit = await Promise.race([
        held.reached,
        Bun.sleep(40).then(() => false),
      ]);
      const again = send(second, PARKED, {
        deliveryMode: mode,
      });
      await Bun.sleep(1);
      held.goOn();
      await Promise.all([
        interrupted,
        woken,
        again,
      ]);
      // Nobody approves the call of the first turn before the interrupt has replaced it.
      await second.waitForIdle();
      await thread.finish([
        second,
      ]);
      const came = `${await statusOf(second, PARKED)}, ${thread.countOf(PARKED)} effects`;
      thread.stop();
      // Those after that are of the turns that follow.
      if (!isHit || at > MAX_OPS_OF_WAKE) {
        return undefined;
      }
      return came === 'answered, 1 effects' ? '' : came;
    });
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(3);
  }, 3e4);
});

describe('a message sent before and after an interrupt to one host, as its turn begins on another', () => {
  it.each(
    KINDS.flatMap((kind) =>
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
  )('runs once after the interrupt, whichever operation waits, $kind, $mode', async ({
    kind,
    mode,
  }) => {
    const { tried, wrong } = await eachOperation(async (at) => {
      const thread = new CountedThread(kind);
      const held = waitingAt(thread.storage);
      const first = thread.open(held.storage);
      const second = thread.open();
      held.arm(at);
      const begun = send(first, PARKED);
      const isHit = await Promise.race([
        held.reached,
        Bun.sleep(40).then(() => false),
      ]);
      const sent = [
        send(second, PARKED),
        giveUp(second, 'interrupt'),
        send(second, PARKED, {
          deliveryMode: mode,
        }),
      ];
      await Bun.sleep(1);
      held.goOn();
      await Promise.all([
        begun,
        ...sent,
      ]);
      await second.waitForIdle();
      await thread.finish([
        second,
      ]);
      const came = `${await statusOf(second, PARKED)}, ${thread.countOf(PARKED)} effects`;
      thread.stop();
      if (!isHit) {
        return undefined;
      }
      return came === 'answered, 1 effects' ? '' : came;
    });
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(3);
  }, 3e4);
});

describe('an interrupt that is still on its way as one sent after it stops the turn', () => {
  it.each([
    ...KINDS,
  ])('does not give up what the later one starts, however many are sent before it, %s', async (kind) => {
    const wrong: string[] = [];
    for (let count = 1; count < 12; count += 1) {
      const thread = new CountedThread(kind);
      const first = thread.open();
      const second = thread.open();
      const interrupt = {
        deliveryMode: 'interrupt',
      } as const;
      // The other host runs a turn, so that one that starts here waits for the lease.
      thread.hold('m-1');
      await send(first, 'm-1');
      expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
      const before = Array.from(
        {
          length: count,
        },
        (_, at) => `m-1-${at}`,
      );
      const sent = before.map((text) => send(second, text));
      sent.push(send(second, 'hold m-2', interrupt));
      // Each delivery waits for the one before it, but not an interrupt that finds a turn to stop.
      for (let i = 0; i < 1e4 && second.getStatus(THREAD).kind !== 'generating'; i += 1) {
        await Promise.resolve();
      }
      sent.push(send(second, 'hold m-3', interrupt));
      await Promise.all(sent);
      thread.letGo();
      await second.waitForIdle();
      await thread.finish([
        second,
      ]);
      for (const text of [
        'hold m-2',
        'hold m-3',
      ]) {
        const came = `${await statusOf(second, text)} ${thread.countOf(text)}`;
        if (came !== 'answered 1') {
          wrong.push(`${text} after ${count}: ${came}`);
        }
      }
      thread.stop();
    }
    expect(wrong).toEqual([]);
  }, 3e4);
});

describe('a message sent again after an interrupt, as abort() stops the turn there is', () => {
  it.each(
    KINDS.flatMap((kind) =>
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
  )('is answered with the interrupt, or given up with it, $kind, $mode', async ({ kind, mode }) => {
    const wrong: string[] = [];
    const seen = new Set<string>();
    for (let count = 1; count < 50; count += 1) {
      const thread = new CountedThread(kind);
      const from = Promise.withResolvers<void>();
      let left = count;
      // Its operations take a while, so the interrupt comes as the turn before it opens.
      const host = thread.open(
        gated(thread.storage, async () => {
          await Bun.sleep(1);
          left -= 1;
          if (left === 0) {
            from.resolve();
          }
        }),
      );
      thread.hold('m-1');
      const sent = [
        send(host, 'm-1'),
        send(host, 'm-2', {
          deliveryMode: 'interrupt',
        }),
        send(host, 'm-1', {
          deliveryMode: mode,
        }),
      ];
      const isReached = await Promise.race([
        from.promise.then(() => true),
        Bun.sleep(400).then(() => false),
      ]);
      const aborted = host.abort(THREAD);
      // It waits for a tool that had started.
      thread.letGo();
      await aborted;
      await Promise.all(sent);
      await thread.finish([
        host,
      ]);
      // The abort came before the turn that the interrupt leads, or stopped that one: it has both.
      const came = `${await statusOf(host, 'm-1')} with ${await statusOf(host, 'm-2')}`;
      seen.add(came);
      if (came === 'dropped with dropped') {
        await send(host, 'm-1', {
          deliveryMode: mode,
        });
        await thread.finish([
          host,
        ]);
      }
      const last = await statusOf(host, 'm-1');
      if (last !== 'answered') {
        wrong.push(`after ${count}: ${came}, then ${last}`);
      }
      thread.stop();
      if (!isReached) {
        break;
      }
    }
    expect(wrong).toEqual([]);
    expect([
      ...seen,
    ]).toEqual([
      'answered with answered',
      'dropped with dropped',
    ]);
  }, 6e4);
});

describe('a message sent after an interrupt that waits, as the turn before it parks', () => {
  it.each([
    ...KINDS,
  ])('runs, whenever another host wakes that turn, %s', async (kind) => {
    const wrong: string[] = [];
    for (let count = 1; count < 60; count += 1) {
      const thread = new CountedThread(kind);
      const from = Promise.withResolvers<void>();
      let left = count;
      const first = thread.open(
        gated(thread.storage, async () => {
          await Bun.sleep(1);
          left -= 1;
          if (left === 0) {
            from.resolve();
          }
        }),
      );
      const second = thread.open();
      const sent = [
        send(first, PARKED),
        send(first, 'm-2', {
          deliveryMode: 'interrupt',
        }),
        send(first, 'hold m-3'),
      ];
      const isReached = await Promise.race([
        from.promise.then(() => true),
        Bun.sleep(400).then(() => false),
      ]);
      await approve(second).catch(() => undefined);
      await Promise.all(sent);
      await first.waitForIdle();
      await thread.finish([
        second,
        first,
      ]);
      const came = await statusOf(second, 'hold m-3');
      if (came !== 'answered') {
        wrong.push(`after ${count}: ${came}`);
      }
      thread.stop();
      if (!isReached) {
        break;
      }
    }
    expect(wrong).toEqual([]);
  }, 9e4);
});

describe('a message sent before and after an interrupt that waits, as the turn before it parks', () => {
  it.each([
    ...KINDS,
  ])('runs after it, whichever operation waits as it comes again, %s', async (kind) => {
    const { tried, wrong } = await eachOperation(async (at) => {
      const thread = new CountedThread(kind);
      const waits = waitingAt(thread.storage);
      const host = thread.open(waits.storage);
      waits.arm(at);
      const sent = [
        send(host, PARKED),
        send(host, 'm-2', {
          deliveryMode: 'interrupt',
        }),
      ];
      const isHit = await Promise.race([
        waits.reached,
        Bun.sleep(300).then(() => false),
      ]);
      if (isHit) {
        sent.push(send(host, PARKED));
        await Bun.sleep(5);
      }
      waits.goOn();
      await Promise.all(sent);
      await host.waitForIdle();
      await thread.finish([
        host,
      ]);
      const came = await statusOf(host, PARKED);
      thread.stop();
      if (!isHit) {
        return undefined;
      }
      return came === 'answered' ? '' : came;
    });
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(20);
  }, 9e4);
});

describe('a message sent again to the host that resumes its turn, once another one aborted that', () => {
  it.each(
    KINDS.flatMap((kind) =>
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
  )('runs, whichever operation waits, $kind, $mode', async ({ kind, mode }) => {
    const { tried, wrong } = await eachOperation(async (at) => {
      const thread = new CountedThread(kind);
      const gone = faulty(thread.storage, 'is the last of its host');
      thread.hold('m-1');
      await send(thread.open(gone.storage), 'm-1');
      await until(() => thread.countOf('m-1') === 1, 5e3);
      gone.die();
      thread.letGo();
      await thread.expire();
      const waits = waitingAt(thread.storage);
      const host = thread.open(waits.storage);
      waits.arm(at);
      const woken = host.wake(THREAD);
      const isHit = await Promise.race([
        waits.reached,
        Bun.sleep(300).then(() => false),
      ]);
      if (isHit) {
        await thread.open().abort(THREAD);
        const again = send(host, 'm-1', {
          deliveryMode: mode,
        });
        await Bun.sleep(5);
        waits.goOn();
        await again;
      }
      waits.goOn();
      await woken;
      await host.waitForIdle();
      await thread.finish([
        host,
      ]);
      const came = await statusOf(host, 'm-1');
      thread.stop();
      if (!isHit) {
        return undefined;
      }
      return came === 'answered' ? '' : came;
    });
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(10);
  }, 9e4);
});

describe('an interrupt that is looked up as one sent after it stops the turn', () => {
  it.each([
    ...KINDS,
  ])('does not give up what the later one starts, however far that has come, %s', async (kind) => {
    const wrong: string[] = [];
    for (let count = 1; count < 30; count += 1) {
      const thread = new CountedThread(kind);
      const first = thread.open();
      const from = Promise.withResolvers<void>();
      let left = count;
      const second = thread.open(
        gated(thread.storage, async () => {
          await Bun.sleep(1);
          left -= 1;
          if (left === 0) {
            from.resolve();
          }
        }),
      );
      const interrupt = {
        deliveryMode: 'interrupt',
      } as const;
      // The other host runs a turn, so that one that starts here waits for the lease.
      thread.hold('m-1');
      await send(first, 'm-1');
      expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
      const sent = [
        send(second, 'm-2', interrupt),
        send(second, 'hold m-3', interrupt),
      ];
      await from.promise;
      sent.push(send(second, 'hold m-4', interrupt));
      await Promise.all(sent);
      thread.letGo();
      await second.waitForIdle();
      await thread.finish([
        second,
      ]);
      const came = `${await statusOf(second, 'hold m-4')} ${thread.countOf('hold m-4')}`;
      if (came !== 'answered 1') {
        wrong.push(`after ${count}: ${came}`);
      }
      thread.stop();
    }
    expect(wrong).toEqual([]);
  }, 6e4);
});

describe('an interrupt that another host runs, sent again to one where an earlier one waits', () => {
  it.each([
    ...KINDS,
  ])('is not given up by that, whichever operation waits, %s', async (kind) => {
    const { tried, wrong } = await eachOperation(async (at) => {
      const thread = new CountedThread(kind);
      const held = waitingAt(thread.storage);
      const first = thread.open(held.storage);
      const second = thread.open();
      const interrupt = {
        deliveryMode: 'interrupt',
      } as const;
      held.arm(at);
      const sent = [
        send(first, PARKED),
        send(first, 'hold m-2', interrupt),
      ];
      const isHit = await Promise.race([
        held.reached,
        Bun.sleep(40).then(() => false),
      ]);
      sent.push(send(second, 'hold m-3', interrupt));
      await Bun.sleep(1);
      sent.push(send(first, 'hold m-3', interrupt));
      held.goOn();
      await Promise.all(sent);
      await thread.finish([
        second,
        first,
      ]);
      const came = `${await statusOf(second, 'hold m-3')}, ${thread.countOf('hold m-3')} effects`;
      thread.stop();
      if (!isHit) {
        return undefined;
      }
      return came === 'answered, 1 effects' ? '' : came;
    });
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(3);
  }, 6e4);
});

describe('a message that a turn answered, sent again behind an interrupt that waits', () => {
  it.each(
    KINDS.flatMap((kind) =>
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
  )('does not run again, however far the turn before that has opened, $kind, $mode', async ({
    kind,
    mode,
  }) => {
    const wrong: string[] = [];
    for (let count = 0; count < 30; count += 1) {
      const thread = new CountedThread(kind);
      const first = thread.open();
      await send(first, 'm-1');
      await first.waitForIdle();
      const interrupt = {
        deliveryMode: 'interrupt',
      } as const;
      const from = Promise.withResolvers<void>();
      let left = count;
      // Its operations take a while, so the second interrupt waits as the first one's turn opens.
      const host = thread.open(
        gated(thread.storage, async () => {
          await Bun.sleep(1);
          left -= 1;
          if (left <= 0) {
            from.resolve();
          }
        }),
      );
      const sent = [
        send(host, 'm-2', interrupt),
        send(host, 'm-3', interrupt),
      ];
      await from.promise;
      sent.push(
        send(host, 'm-1', {
          deliveryMode: mode,
        }),
      );
      await Promise.all(sent);
      await thread.finish([
        host,
      ]);
      const { items } = (await storedIn(thread)) ?? {};
      const times = JSON.stringify(items).split('"text":"m-1"').length - 1;
      const came = `${await statusOf(host, 'm-1')}, ${times} times in the conversation`;
      thread.stop();
      if (came !== 'answered, 1 times in the conversation') {
        wrong.push(`after ${count}: ${came}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 6e4);
});

describe('a kept steer that is sent again as its turn resumes with keptSteers: drop', () => {
  it.each(
    KINDS.flatMap((kind) =>
      [
        'the host that resumes it',
        'another host',
      ].map((where) => ({
        kind,
        where,
      })),
    ),
  )('is not lost, whichever operation waits, $kind, to $where', async ({ kind, where }) => {
    const { tried, wrong } = await eachOperation(async (at) => {
      const thread = new CountedThread(kind);
      const broken = faulty(thread.storage, 'is the last of its host');
      const dead = thread.open(broken.storage);
      thread.hold('m-1');
      await send(dead, 'm-1');
      expect(await until(() => thread.countOf('m-1') > 0, 5e3)).toBe(true);
      await send(dead, 'steer', {
        deliveryMode: 'next-item',
      });
      broken.die();
      await thread.expire();
      thread.letGo();
      const held = waitingAt(thread.storage);
      const first = thread.open(held.storage);
      const second = thread.open();
      held.arm(at);
      const resumed = send(first, 'm-1', {
        keptSteers: 'drop',
      });
      const isHit = await Promise.race([
        held.reached,
        Bun.sleep(40).then(() => false),
      ]);
      const isHere = where !== 'another host';
      const isNew = await hasGivenUp(thread, 'steer');
      const again = send(isHere ? first : second, 'steer', {
        deliveryMode: 'next-item',
      });
      await Bun.sleep(2);
      held.goOn();
      await Promise.all([
        resumed,
        again,
      ]);
      await thread.finish([
        first,
        second,
      ]);
      const problem = await wrongWith(thread, second, {
        id: 'steer',
        // One that comes to the host that resumes the turn is kept, up to the write that drops it.
        isNew: isNew || isHere,
      });
      thread.stop();
      return isHit ? problem : undefined;
    });
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(5);
  }, 1.2e5);
});
