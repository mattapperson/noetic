/**
 * A read of the lease that fails while a turn runs has not failed the turn: it is cut, and runs
 * again (spec 23 § Cut turns). So also the read just before a model call is paid for.
 */

import { describe, expect, it } from 'bun:test';
import { CountedThread, hear, send, statusOf } from './_counted';
import { gated, THREAD } from './_worker';

const LEASE = `turn-lease:${THREAD.threadId}`;
const MAX_READS = 60;

describe.each([
  'swap',
  'guarded',
] as const)('a read of the lease that fails, on %s', (kind) => {
  it('never fails a turn for good, whichever it is', async () => {
    const wrong: string[] = [];
    let at = 1;
    for (; at < MAX_READS; at += 1) {
      const thread = new CountedThread(kind);
      let reads = 0;
      let isRunning = false;
      const host = thread.open(
        gated(thread.storage, (key, next) => {
          // From where the turn is on record.
          isRunning ||= key === `session:${THREAD.threadId}` && next !== undefined;
          reads += isRunning && key === LEASE && next === undefined ? 1 : 0;
          if (isRunning && key === LEASE && next === undefined && reads === at) {
            throw new Error('disk');
          }
        }),
      );
      await send(host, 'm-1');
      const heard = await hear(host);
      for (let i = 0; i < 20 && (await statusOf(host, 'm-1')) !== 'answered'; i += 1) {
        thread.ahead += 6e4;
        await host.wake(THREAD).catch(() => undefined);
        await host.waitForIdle();
      }
      const status = await statusOf(host, 'm-1');
      if (heard.includes('disk') || status !== 'answered' || thread.repeatsOf('m-1') !== '') {
        wrong.push(`read ${at}: heard ${heard}, then ${status} ${thread.repeatsOf('m-1')}`);
      }
      await host.close();
      thread.stop();
      if (reads < at) {
        break;
      }
    }
    expect(wrong).toEqual([]);
    expect(at).toBeGreaterThan(5);
    expect(at).toBeLessThan(MAX_READS);
  }, 3e4);
});
