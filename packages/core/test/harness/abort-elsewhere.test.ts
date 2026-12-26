/**
 * An `abort()` by a host that does not run the turn: once it has resolved, no tool of the turn
 * starts, and the host that runs it neither answers nor parks (spec 23a § New or a copy).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { allow, ignore, stopServers, THREAD, twoHolds } from './_two-holds';
import { gated, storageOf, waitingAt } from './_worker';

afterEach(stopServers);

const KINDS = [
  'swap',
  'guarded',
] as const;
const STAYS_LIVE = 6e5;
const MAX_OPS = 60;
const ALLOW_BOTH = [
  allow('a'),
  allow('b'),
];

async function holds(harness: AgentHarness, count = 2): Promise<void> {
  while ((await harness.pending(THREAD)).length < count) {
    await Bun.sleep(1);
  }
}

/** What whoever waits for the turn on `harness` hears. */
const heard = (harness: AgentHarness): Promise<string> =>
  harness.getAgentResponse(THREAD).then(
    ({ text, parked }) => (parked ? 'parked' : text),
    (error: unknown) => String(error),
  );

describe.each(KINDS)('a turn that another host aborts, on storage with %s', (kind) => {
  it.each([
    'the host that runs it',
    'the host that aborted it',
  ])('does not run a tool that is approved after that on %s', async (where) => {
    const { open, runs } = twoHolds();
    const storage = storageOf(kind);
    const runner = open(storage, STAYS_LIVE);
    const other = open(storage, STAYS_LIVE);
    await runner.execute('go', THREAD);
    const answer = heard(runner);
    await holds(runner);
    await other.abort(THREAD);
    const approver = where === 'the host that runs it' ? runner : other;
    await ignore(approver.execute(ALLOW_BOTH, THREAD));
    // One that was told so elsewhere looks again when it is approved here.
    await ignore(runner.execute(ALLOW_BOTH, THREAD));
    expect(await answer).toContain('Cancelled');
    await runner.waitForIdle();
    expect(runs).toEqual([]);
  });

  it('does not start the next tool of the round it is in', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { open, runs } = twoHolds(() => {
      entered.resolve();
      return release.promise;
    });
    const storage = storageOf(kind);
    const runner = open(storage, STAYS_LIVE);
    const other = open(storage);
    await runner.execute('go', THREAD);
    const answer = heard(runner);
    await holds(runner);
    await runner.execute(ALLOW_BOTH, THREAD);
    await entered.promise;
    await other.abort(THREAD);
    release.resolve();
    expect(await answer).toContain('Cancelled');
    expect(runs).toEqual([
      'a',
    ]);
  });

  it('neither parks nor runs what is approved then', async () => {
    const { open, runs } = twoHolds();
    const storage = storageOf(kind);
    const runner = open(storage, 30);
    const other = open(storage);
    await runner.execute('go', THREAD);
    const answer = heard(runner);
    await holds(runner);
    await other.abort(THREAD);
    expect(await answer).toContain('Cancelled');
    await runner.waitForIdle();
    expect((await other.getStoredThread(THREAD.threadId))?.turn?.parked).toBeUndefined();
    await ignore(other.execute(ALLOW_BOTH, THREAD));
    await other.wake(THREAD);
    await Promise.all([
      runner.waitForIdle(),
      other.waitForIdle(),
    ]);
    expect(runs).toEqual([]);
  });

  it.each([
    'waits',
    'fails',
  ] as const)('starts no tool after the abort has resolved, whichever operation of it %s', async (what) => {
    const late: string[] = [];
    let tried = 0;
    for (let at = 1; at < MAX_OPS; at += 1) {
      let left = 0;
      let isHit = false;
      let hasResolved = false;
      const reached = Promise.withResolvers<void>();
      const goOn = Promise.withResolvers<void>();
      const { open, runs } = twoHolds();
      const storage = storageOf(kind);
      const runner = open(storage, STAYS_LIVE);
      const other = open(
        gated(storage, async () => {
          left -= 1;
          if (left !== 0) {
            return;
          }
          isHit = true;
          reached.resolve();
          await goOn.promise;
          if (what !== 'waits') {
            throw new Error('disk');
          }
        }),
      );
      await runner.execute('go', THREAD);
      const answer = heard(runner);
      await holds(runner);
      left = at;
      const abort = other.abort(THREAD).then(
        () => {
          hasResolved = true;
        },
        () => undefined,
      );
      await Promise.race([
        reached.promise,
        abort,
      ]);
      if (what === 'waits') {
        // Refused once the record says that the turn was stopped.
        await ignore(runner.execute(allow('a'), THREAD));
        await Bun.sleep(2);
      }
      goOn.resolve();
      await abort;
      left = 0;
      const before = runs.length;
      for (const decision of ALLOW_BOTH) {
        await ignore(runner.execute(decision, THREAD));
      }
      await answer;
      await runner.waitForIdle();
      if (hasResolved && runs.length > before) {
        late.push(`operation ${at}: ${runs.slice(before).join()}`);
      }
      if (!isHit) {
        break;
      }
      tried = at;
    }
    expect(late).toEqual([]);
    expect(tried).toBeGreaterThan(2);
  });

  it.each([
    true,
    false,
  ])('starts no tool after the abort has resolved, whichever operation of its own host waits, durable: %s', async (isDurable) => {
    const late: string[] = [];
    let tried = 0;
    for (let at = 1; at < MAX_OPS; at += 1) {
      const { open, runs } = twoHolds(undefined, undefined, {
        durable: isDurable,
      });
      const storage = storageOf(kind);
      const waits = waitingAt(storage);
      const runner = open(waits.storage, STAYS_LIVE);
      const other = open(storage, STAYS_LIVE);
      await runner.execute('go', THREAD);
      const answer = heard(runner);
      await holds(other);
      waits.arm(at);
      const told = ignore(runner.execute(ALLOW_BOTH, THREAD));
      const isHit = await Promise.race([
        waits.reached,
        Bun.sleep(300).then(() => false),
      ]);
      if (isHit) {
        await other.abort(THREAD);
      }
      const before = runs.length;
      waits.goOn();
      await told;
      if (!isHit) {
        break;
      }
      await answer;
      await runner.waitForIdle();
      if (runs.length > before) {
        late.push(`operation ${at}: ${runs.slice(before).join()}`);
      }
      tried = at;
    }
    expect(late).toEqual([]);
    expect(tried).toBeGreaterThan(20);
  }, 6e4);
});
