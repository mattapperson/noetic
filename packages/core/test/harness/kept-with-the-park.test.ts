/**
 * What waits behind a parked turn and has nobody left to start it: a steer that comes as the turn
 * parks, and what a host that died had kept (spec 23 § Parked turns).
 */

import { describe, expect, it } from 'bun:test';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf, until } from './_counted';
import { faulty, gated, THREAD, waitingAt } from './_worker';

const MAX_OPS = 80;
const PARKED = 'hold x';
const KINDS = [
  'swap',
  'guarded',
] as const;

const isParked = async (host: AgentHarness): Promise<boolean> =>
  (await host.getStoredThread(THREAD.threadId))?.turn?.parked !== undefined;

/** What `run` finds wrong at each operation, until it resolves undefined: none is left. */
async function wrongAtEach(run: (at: number) => Promise<string | undefined>): Promise<string[]> {
  const wrong: string[] = [];
  for (let at = 1; at < MAX_OPS; at += 1) {
    const problem = await run(at);
    if (problem === undefined) {
      return wrong;
    }
    if (problem !== '') {
      wrong.push(`operation ${at}: ${problem}`);
    }
  }
  throw new Error('there is no end to the operations');
}

/** Sends a steer as operation `at` of a turn that parks waits. Undefined when it has parked before. */
async function steeredAt(
  kind: (typeof KINDS)[number],
  at: number,
  {
    steerWhileHeld,
    isAlarmBroken = false,
  }: {
    steerWhileHeld?: 'defer';
    /** The host's listener for the next wake time fails from the turn's start. */
    isAlarmBroken?: boolean;
  } = {},
): Promise<
  | {
      thread: CountedThread;
      host: AgentHarness;
      operations: () => number;
    }
  | undefined
> {
  const thread = new CountedThread(kind);
  const slow = waitingAt(thread.storage);
  const dueAt = Date.now() + 6e4;
  let count = 0;
  const host = thread.open(
    gated(slow.storage, () => {
      count += 1;
    }),
    {
      steerWhileHeld,
      // With a deadline there is a wake time to tell as the turn parks.
      approveToolCall: () => ({
        action: 'hold',
        dueAt,
      }),
    },
  );
  let isBroken = false;
  host.onWakeTimeChange(() => {
    if (isBroken) {
      throw new Error('alarm');
    }
  });
  await host.start();
  isBroken = isAlarmBroken;
  await send(host, PARKED);
  slow.arm(at);
  const isReached = await Promise.race([
    slow.reached,
    hear(host).then(() => false),
  ]);
  if (!isReached) {
    thread.stop();
    return undefined;
  }
  const sent = send(host, 'steer', {
    deliveryMode: 'next-item',
  });
  await Bun.sleep(5);
  slow.goOn();
  await sent;
  return {
    thread,
    host,
    operations: () => count,
  };
}

describe('a steer that comes as the turn parks', () => {
  it.each(
    KINDS.flatMap((kind) =>
      [
        false,
        true,
      ].map((isAlarmBroken) => ({
        kind,
        isAlarmBroken,
      })),
    ),
  )('is taken, whichever operation waits, $kind, wake time listener broken: $isAlarmBroken', async ({
    kind,
    isAlarmBroken,
  }) => {
    const wrong = await wrongAtEach(async (at) => {
      const it = await steeredAt(kind, at, {
        isAlarmBroken,
      });
      if (!it) {
        return undefined;
      }
      const isTaken = await until(() => it.thread.countOf('steer') > 0, 1500);
      await it.host.waitForIdle();
      it.thread.stop();
      return isTaken ? '' : `never taken, ${await statusOf(it.host, 'steer')}`;
    });
    expect(wrong).toEqual([]);
  }, 12e4);

  it.each(KINDS)('does not wake the turn again and again when it is deferred, %s', async (kind) => {
    const wrong = await wrongAtEach(async (at) => {
      const it = await steeredAt(kind, at, {
        steerWhileHeld: 'defer',
      });
      if (!it) {
        return undefined;
      }
      const { thread, host, operations } = it;
      await until(() => isParked(host), 1500);
      await Bun.sleep(150);
      const before = operations();
      await Bun.sleep(150);
      const isQuiet = operations() === before && (await isParked(host));
      await approve(host);
      await host.waitForIdle();
      await until(() => thread.countOf('steer') > 0, 1000);
      const problem = thread.repeatsOf(PARKED) || thread.repeatsOf('steer');
      thread.stop();
      return isQuiet ? problem : 'the turn goes on and on';
    });
    expect(wrong).toEqual([]);
  }, 12e4);
});

describe('a message kept behind a parked turn, whose host dies as it aborts that', () => {
  it.each(KINDS)('is started by a routine wake of one other host, %s', async (kind) => {
    let stranded = 0;
    const wrong = await wrongAtEach(async (at) => {
      const thread = new CountedThread(kind);
      const broken = faulty(thread.storage, 'is the last of its host');
      const first = thread.open(broken.storage);
      await send(first, PARKED);
      await hear(first);
      await send(first, 'two');
      broken.arm(at);
      await Promise.race([
        first.abort(THREAD),
        until(() => broken.isHit(), 5e3),
      ]);
      const isHit = broken.isHit();
      broken.die();
      const hosts = [
        thread.open(),
        thread.open(),
      ] as const;
      await thread.expire();
      const isDropped = (await hosts[0].getStoredThread(THREAD.threadId))?.turn === undefined;
      if (isDropped && thread.countOf('two') === 0) {
        stranded += 1;
        expect(await hosts[0].getNextWakeTime()).toBeLessThanOrEqual(Date.now());
      }
      await Promise.all(hosts.map((host) => host.wake()));
      await Promise.all(hosts.map((host) => host.waitForIdle()));
      if (!isDropped) {
        await thread.finish(hosts);
      }
      const problem = thread.repeatsOf('two');
      thread.stop();
      return isHit ? problem : undefined;
    });
    expect(wrong).toEqual([]);
    expect(stranded).toBeGreaterThan(0);
  }, 12e4);
});

describe('a message sent again after another host aborted its running turn, whose own host is dead', () => {
  it.each([
    {
      kind: 'swap',
      hasWoken: false,
      resumes: true,
    },
    {
      kind: 'swap',
      hasWoken: true,
      resumes: false,
    },
    {
      kind: 'guarded',
      hasWoken: false,
      resumes: false,
    },
    {
      kind: 'guarded',
      hasWoken: true,
      resumes: false,
    },
  ] as const)('$kind, a wake started what was kept behind it: $hasWoken, resumes: $resumes', async ({
    kind,
    hasWoken,
    resumes,
  }) => {
    const thread = new CountedThread(kind);
    const broken = faulty(thread.storage, 'is the last of its host');
    const first = thread.open(broken.storage);
    thread.hold('one');
    await send(first, 'one');
    await until(() => thread.countOf('one') > 0, 5e3);
    await send(first, 'steer', {
      deliveryMode: 'next-item',
    });
    broken.die();
    const before = thread.lastTurnOf('one');
    const host = thread.open();
    await host.abort(THREAD);
    await thread.expire();
    if (hasWoken) {
      await host.wake();
      await host.waitForIdle();
      expect(thread.countOf('steer')).toBe(1);
    }
    thread.letGo();
    await send(host, 'one');
    await host.waitForIdle();
    expect(await statusOf(host, 'one')).toBe('answered');
    expect(thread.lastTurnOf('one') === before).toBe(resumes);
    expect(thread.countOf('steer')).toBe(1);
    thread.stop();
  });
});
