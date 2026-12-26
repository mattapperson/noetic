/**
 * An `abort()` of a parked turn whose call was approved, as storage fails at any operation. The
 * record decides what is left: a turn that is stopped there never goes on, whoever comes next, and
 * one that is not goes on and runs the tool once (spec 23a § After a turn has ended).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf } from './_counted';
import { count, runToEnd } from './_delivery';
import {
  allow,
  as,
  holdElsewhere,
  LEASE,
  LEASED,
  park,
  RECORD,
  savedTurn,
  sentTexts,
  settle,
  stopServers,
  twoHolds,
} from './_two-holds';
import { faulty, gated, THREAD } from './_worker';

afterEach(stopServers);

const MAX_OPS = 60;
const MESSAGE = 'hold m-1';
const NEXT = [
  'a wake',
  'a second abort',
  'its message again',
] as const;

interface Lease {
  cancelled?: {
    executionId: string;
  };
}

/** What `host` says of the turns that fail as they begin with `text`. */
function failuresOf(host: AgentHarness, text: string): string[] {
  const failures: string[] = [];
  let ids: unknown;
  const listen = async (): Promise<void> => {
    for await (const { type, data } of host.getFullStream(THREAD)) {
      ids = type.endsWith(':turn_started') ? data.messageIds : ids;
      if (type.endsWith(':turn_aborted') && Array.isArray(ids) && ids.includes(text)) {
        failures.push(String(data.reason));
      }
    }
  };
  void listen();
  return failures;
}

/** Whether storage says that the turn `executionId` was stopped. */
async function isStopped(thread: CountedThread, executionId: string): Promise<boolean> {
  const turn = await savedTurn(thread.storage);
  const lease = await thread.storage.get<Lease>('turn-lease:t');
  return (
    turn?.executionId !== executionId ||
    turn.stopped !== undefined ||
    lease?.cancelled?.executionId === executionId
  );
}

const DOES: Record<(typeof NEXT)[number], (host: AgentHarness) => Promise<unknown>> = {
  'a wake': (host) => host.wake(THREAD),
  'a second abort': (host) => host.abort(THREAD),
  'its message again': (host) => send(host, MESSAGE),
};

const CELLS = (
  [
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  (
    [
      'fails',
      'lands and fails',
    ] as const
  ).flatMap((fault) =>
    [
      'here',
      'elsewhere',
    ].flatMap((approved) =>
      NEXT.flatMap((next) =>
        [
          'here',
          'elsewhere',
        ].map((where) => ({
          kind,
          fault,
          approved,
          next,
          where,
        })),
      ),
    ),
  ),
);

describe('an abort of a parked turn that was approved', () => {
  it.each(
    CELLS,
  )('leaves what the record says, $kind, an operation $fault, approved $approved, then $next $where', async ({
    kind,
    fault,
    approved,
    next,
    where,
  }) => {
    const wrong: string[] = [];
    const seen = new Set<string>();
    let tried = 0;
    for (let at = 1; at < MAX_OPS; at += 1) {
      const thread = new CountedThread(kind);
      const broken = faulty(thread.storage, fault);
      const gone = faulty(thread.storage, 'is the last of its host');
      const host = thread.open(broken.storage);
      const teller = approved === 'here' ? host : thread.open(gone.storage);
      await send(host, MESSAGE);
      await hear(host);
      const turn = (await savedTurn(thread.storage))?.executionId ?? 'none';
      // Another host has the lease, so that the approval is on record and nobody acts on it yet.
      const free = await holdElsewhere(thread.storage);
      await approve(teller);
      await Bun.sleep(5);
      gone.die();
      broken.arm(at);
      const aborted = await host.abort(THREAD).then(
        () => 'resolved',
        () => 'rejected',
      );
      const isHit = broken.isHit();
      broken.disarm();
      const isOver = await isStopped(thread, turn);
      await free();
      // Nothing but a wake, or its message sent again, brings the turn back.
      await Bun.sleep(10);
      await host.waitForIdle();
      const early = thread.countOf(MESSAGE);
      const actor = where === 'here' ? host : thread.open();
      await DOES[next](actor).catch(() => undefined);
      await actor.waitForIdle();
      await thread.finish([
        actor,
        host,
      ]);
      const ofTurn = thread.effectsOf(MESSAGE).filter((id) => id === turn).length;
      const all = thread.countOf(MESSAGE);
      const goesOn = aborted === 'rejected' && !isOver && next !== 'a second abort';
      const expected = [
        goesOn ? 1 : 0,
        goesOn || next === 'its message again' ? 1 : 0,
        goesOn || next === 'its message again' ? 'answered' : 'dropped',
      ].join();
      const came = [
        ofTurn,
        all,
        await statusOf(actor, MESSAGE),
      ].join();
      thread.stop();
      if (!isHit) {
        break;
      }
      tried = at;
      seen.add(`${aborted}, ${isOver ? 'stopped' : 'not stopped'}`);
      if (early > 0) {
        wrong.push(`operation ${at}, ${aborted}: went on by itself`);
      }
      if (came !== expected) {
        wrong.push(
          `operation ${at}, ${aborted}, ${isOver ? '' : 'not '}stopped: ${came}, not ${expected}`,
        );
      }
    }
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(3);
    expect(seen).toContain('rejected, not stopped');
  });
});

it.each([
  'swap',
  'guarded',
] as const)('a turn that was stopped as it was parked is due at once, and a wake drops it, %s', async (kind) => {
  let hasStopped = false;
  for (let at = 1; !hasStopped && at < MAX_OPS; at += 1) {
    const thread = new CountedThread(kind);
    const broken = faulty(thread.storage, 'fails');
    const host = thread.open(broken.storage);
    await send(host, MESSAGE);
    await hear(host);
    broken.arm(at);
    await host.abort(THREAD).catch(() => undefined);
    broken.disarm();
    const turn = await savedTurn(thread.storage);
    hasStopped = turn?.stopped !== undefined;
    if (hasStopped) {
      const other = thread.open();
      expect(await other.getNextWakeTime()).toBeLessThanOrEqual(Date.now());
      await other.wake();
      expect(await savedTurn(thread.storage)).toBeUndefined();
      expect(await statusOf(other, MESSAGE)).toBe('dropped');
    }
    thread.stop();
  }
  expect(hasStopped).toBe(true);
});

describe('a turn that a failed abort left, with a wake for its approvals still to be made', () => {
  const isWrite = (next: unknown): boolean => next !== undefined;
  const OUTAGES = {
    'the first read of the record': (key: string, next: unknown, count: number) =>
      key === RECORD && !isWrite(next) && count === 1,
    'every write to the record': (key: string, next: unknown) => key === RECORD && isWrite(next),
    'every write': (_key: string, next: unknown) => isWrite(next),
    'every operation': () => true,
  };

  it.each(
    LEASED.flatMap(({ kind, make }) =>
      (
        [
          'the first read of the record',
          'every write to the record',
          'every write',
          'every operation',
        ] as const
      ).flatMap((outage) =>
        [
          'together',
          'one by one',
        ].flatMap((how) =>
          (
            [
              undefined,
              'next-turn',
              'next-item',
            ] as const
          ).map((late) => ({
            behind: late ?? 'nothing',
            kind,
            make,
            outage,
            how,
            late,
          })),
        ),
      ),
    ),
  )('goes on for a later wake only, $kind, $outage fails, approved $how, $behind queued', async ({
    make,
    outage,
    how,
    late,
  }) => {
    const storage = make();
    const { open, runs, server } = twoHolds();
    let isOut = false;
    let reads = 0;
    const host = open(
      gated(storage, (key, next) => {
        reads += isOut && key === RECORD && !isWrite(next) ? 1 : 0;
        if (isOut && OUTAGES[outage](key, next, reads)) {
          throw new Error('disk');
        }
      }),
    );
    const failures = failuresOf(host, 'late');
    await park(host);
    const turn = (await savedTurn(storage))?.executionId;
    const free = await holdElsewhere(storage);
    const both = [
      allow('a'),
      allow('b'),
    ];
    for (const approval of how === 'together'
      ? [
          both,
        ]
      : both) {
      await host.execute(approval, THREAD);
    }
    if (late) {
      await host.execute('late', as('late', late));
    }
    isOut = true;
    const aborted = await host.abort(THREAD).then(
      () => 'resolved',
      () => 'rejected',
    );
    isOut = false;
    const left = await savedTurn(storage);
    const lease = await storage.get<Lease>(LEASE);
    const goesOn =
      left?.executionId === turn && !left?.stopped && lease?.cancelled?.executionId !== turn;
    await free();
    await settle();
    await settle();
    await host.waitForIdle();
    expect(runs).toEqual([]);
    expect(aborted).toBe('rejected');
    await host.wake(THREAD);
    await host.waitForIdle();
    await host.wake(THREAD);
    await host.waitForIdle();
    // The turn of what was queued behind it takes its place. A steer is on record since it was sent,
    // so it waits there while storage is out. Any other message is not: its sender is told.
    const isRefused = late === 'next-turn' && outage === 'every operation';
    const isReplaced = late !== undefined && !isRefused;
    if (goesOn && isReplaced) {
      expect((await savedTurn(storage))?.messageIds).toEqual([
        'late',
      ]);
    }
    expect(runs).toEqual(
      goesOn && !isReplaced
        ? [
            'a',
            'b',
          ]
        : [],
    );
    expect(failures).toEqual(
      isRefused
        ? [
            'disk',
          ]
        : [],
    );
    if (!late) {
      return;
    }
    if (isRefused) {
      assert(server.rounds.every(({ input }) => !JSON.stringify(input).includes('late')));
      await host.execute('late', as('late', late));
    }
    await runToEnd(host);
    expect(count(sentTexts(server), 'late')).toBe(1);
  });
});
