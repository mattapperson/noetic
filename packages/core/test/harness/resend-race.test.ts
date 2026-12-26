/** The same message sent more than once: no turn has it twice, and it runs once. */

import { describe, expect, it } from 'bun:test';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf, until } from './_counted';
import { gated, THREAD, waitingAt } from './_worker';

//#region Helpers

const MODES = [
  'next-turn',
  'between-rounds',
  'next-item',
  'interrupt',
] as const;

const LEASED = [
  'swap',
  'guarded',
] as const;

/** The messages of each turn that `host` starts. */
function startsOf(host: AgentHarness): string[][] {
  const starts: string[][] = [];
  const watch = async (): Promise<void> => {
    for await (const { type, data } of host.getFullStream(THREAD)) {
      if (type.endsWith(':turn_started') && Array.isArray(data.messageIds)) {
        starts.push(data.messageIds.map(String));
      }
    }
  };
  void watch();
  return starts;
}

const hasTwice = (starts: ReadonlyArray<ReadonlyArray<string>>): boolean =>
  starts.some((ids) => new Set(ids).size < ids.length);

/**
 * A steer is kept for the turn after one that another host gave up, and waits here as what the
 * record keeps. It comes again as storage is asked for the operation with number `at` from then on.
 */
async function sentBesideKept(
  kind: (typeof LEASED)[number],
  mode: (typeof MODES)[number],
  at: number,
): Promise<{
  isHit: boolean;
  problem: string;
}> {
  const thread = new CountedThread(kind);
  let left = Number.POSITIVE_INFINITY;
  let again: Promise<string> | undefined;
  const host: AgentHarness = thread.open(
    gated(thread.storage, async () => {
      left -= 1;
      if (left === 0) {
        again = send(host, 'one', {
          deliveryMode: mode,
        }).then(
          () => 'sent',
          (error: unknown) => String(error),
        );
      }
    }),
  );
  const other = thread.open();
  const starts = startsOf(host);
  thread.hold('zero');
  await send(host, 'zero');
  await until(() => thread.countOf('zero') > 0);
  const aborted = other.abort(THREAD).catch(() => undefined);
  await until(async () => (await statusOf(other, 'zero')) === 'dropped');
  left = at;
  await send(host, 'one', {
    deliveryMode: 'next-item',
  });
  const heard = hear(host);
  thread.letGo();
  await aborted;
  await until(() => thread.countOf('one') > 0, 200);
  await host.waitForIdle();
  const outcome = await Promise.race([
    again,
    Bun.sleep(500).then(() => 'hangs'),
  ]);
  await host.waitForIdle();
  // What is only asked from here on is no longer part of it.
  left = Number.POSITIVE_INFINITY;
  await other.wake(THREAD).catch(() => undefined);
  await other.waitForIdle();
  const found = [
    hasTwice(starts) && 'twice in a turn',
    thread.countOf('one') !== 1 && `ran ${thread.countOf('one')} times`,
    (await statusOf(host, 'one')) !== 'answered' && `is ${await statusOf(host, 'one')}`,
    again && outcome !== 'sent' && `execute(): ${outcome}`,
    (await heard) === 'nothing' && 'whoever waited heard nothing',
    (await hear(host)) === 'nothing' && 'whoever asks later hears nothing',
  ].filter((one) => one !== false && one !== undefined);
  thread.stop();
  return {
    isHit: again !== undefined,
    problem: found.length > 0 ? `${found.join(', ')}: ${JSON.stringify(starts)}` : '',
  };
}

//#endregion

describe('an interrupt that comes twice while the turn before it ends', () => {
  it.each([
    'plain',
    ...LEASED,
  ] as const)('is in no turn twice, %s', async (kind) => {
    const thread = new CountedThread(kind);
    const host = thread.open();
    const starts = startsOf(host);
    thread.hold('zero');
    await send(host, 'zero');
    await until(() => thread.countOf('zero') > 0);
    const aborted = host.abort(THREAD);
    const sent = [
      1,
      2,
    ].map(() =>
      send(host, 'one', {
        deliveryMode: 'interrupt',
      }),
    );
    const heard = hear(host);
    thread.letGo();
    await Promise.all([
      aborted,
      ...sent,
    ]);
    await host.waitForIdle();
    expect(starts).toEqual([
      [
        'zero',
      ],
      [
        'one',
      ],
    ]);
    expect(thread.countOf('one')).toBe(1);
    expect(await heard).not.toBe('nothing');
    expect(await hear(host)).toBe('re: one');
    thread.stop();
  });
});

describe('a message that waits here as what the record keeps, and is sent again', () => {
  it.each(
    LEASED.flatMap((kind) =>
      MODES.map((mode) => ({
        kind,
        mode,
      })),
    ),
  )('runs once, whenever it comes, $kind, $mode', async ({ kind, mode }) => {
    const wrong: string[] = [];
    let at = 1;
    for (let isHit = true; isHit; at += 1) {
      const { problem, ...hit } = await sentBesideKept(kind, mode, at);
      isHit = hit.isHit;
      if (problem) {
        wrong.push(`operation ${at}: ${problem}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(at).toBeGreaterThan(20);
  }, 6e4);
});

/** Which operation of a host that is sent 'one' is the write that begins the turn. */
async function beginOf(kind: ConstructorParameters<typeof CountedThread>[0]): Promise<number> {
  const thread = new CountedThread(kind);
  let count = 0;
  let begin = 0;
  const host = thread.open(
    gated(thread.storage, async (key, next) => {
      count += 1;
      if (begin === 0 && key === `session:${THREAD.threadId}` && hasTurn(next)) {
        begin = count;
      }
    }),
  );
  await send(host, 'one');
  await host.waitForIdle();
  thread.stop();
  return begin;
}

const hasTurn = (next: unknown): boolean =>
  typeof next === 'object' && next !== null && 'turn' in next && next.turn !== undefined;

describe('a message that is kept behind a parked turn, and is sent again', () => {
  it.each(
    LEASED.flatMap((kind) =>
      [
        'the same',
        'another',
      ].map((by) => ({
        kind,
        by,
      })),
    ),
  )('keeps its place, $kind, sent to $by host', async ({ kind, by }) => {
    const thread = new CountedThread(kind);
    const host = thread.open();
    const starts = startsOf(host);
    await send(host, 'hold');
    await host.waitForIdle();
    await send(host, 'one');
    await send(host, 'two');
    await send(by === 'another' ? thread.open() : host, 'one');
    await approve(host);
    await until(() => thread.countOf('two') > 0, 500);
    await host.waitForIdle();
    expect(starts.at(-1)).toEqual([
      'one',
      'two',
    ]);
    expect(thread.countOf('one')).toBe(1);
    thread.stop();
  });
});

describe('a message that another host answers as its turn opens here', () => {
  it.each([
    'plain',
    ...LEASED,
  ] as const)('does not run again, whichever operation waits, %s', async (kind) => {
    const again: number[] = [];
    const wrong: string[] = [];
    let at = 1;
    for (let isHit = true; isHit; at += 1) {
      const thread = new CountedThread(kind);
      const held = waitingAt(thread.storage);
      const host = thread.open(held.storage);
      const other = thread.open();
      const starts = startsOf(host);
      held.arm(at);
      const sent = send(host, 'one').catch(() => undefined);
      isHit = await Promise.race([
        held.reached,
        Bun.sleep(60).then(() => false),
      ]);
      // It ran here already: there is nothing left for the other host to do first.
      const isLate = thread.countOf('one') > 0;
      await thread.expire();
      await send(other, 'one');
      await until(() => thread.countOf('one') > 0, 200);
      await Promise.race([
        other.waitForIdle(),
        Bun.sleep(200),
      ]);
      held.goOn();
      await sent;
      await host.waitForIdle();
      await other.waitForIdle();
      const heard = await hear(host);
      if (isHit && !isLate && thread.countOf('one') > 1) {
        again.push(at);
      }
      if (heard === 'nothing' || (await statusOf(other, 'one')) !== 'answered') {
        wrong.push(`operation ${at}: ${heard}, ${JSON.stringify(starts)}`);
      }
      thread.stop();
    }
    expect(wrong).toEqual([]);
    // Without compare-and-set, nothing keeps the other host out once the write has read the record.
    const begin = await beginOf(kind);
    expect(again.filter((one) => kind !== 'plain' || one < begin)).toEqual([]);
    expect(begin).toBeGreaterThan(10);
    expect(at).toBeGreaterThan(begin);
  }, 6e4);
});
