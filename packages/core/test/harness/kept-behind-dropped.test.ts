/**
 * An `abort()` of a parked turn whose storage fails at any operation: what the thread kept behind
 * that turn runs all the same (spec 23a § After a turn has ended).
 */

import { describe, expect, it } from 'bun:test';
import { approve, CountedThread, hear, send, statusOf } from './_counted';
import { faulty, THREAD } from './_worker';

const MAX_OPS = 60;
const PARKED = 'hold m-1';

describe.each([
  'swap',
  'guarded',
] as const)('what is kept behind a parked turn that is aborted, on storage with %s', (kind) => {
  it.each([
    'fails',
    'lands and fails',
  ] as const)('runs once, whichever operation of the abort %s', async (fault) => {
    const wrong: string[] = [];
    let tried = 0;
    for (let at = 1; at < MAX_OPS; at += 1) {
      const thread = new CountedThread(kind);
      const broken = faulty(thread.storage, fault);
      const host = thread.open(broken.storage);
      await send(host, PARKED);
      await hear(host);
      await send(host, 'm-2');
      broken.arm(at);
      const first = await host.abort(THREAD).then(
        () => 'resolved',
        () => 'rejected',
      );
      if (first === 'resolved') {
        // What it has started still reads and writes.
        await host.waitForIdle();
      }
      broken.disarm();
      if (first === 'rejected') {
        await host.abort(THREAD);
        await host.waitForIdle();
      }
      if (!broken.isHit()) {
        thread.stop();
        break;
      }
      tried = at;
      // An operation of the kept message's own turn can have failed: it is sent again then.
      if (first === 'resolved' && (await statusOf(host, 'm-2')) !== 'answered') {
        await send(host, 'm-2');
        await host.waitForIdle();
      }
      await approve(host);
      await host.waitForIdle();
      const status = await statusOf(host, 'm-2');
      const came = `${thread.countOf(PARKED)}, ${thread.repeatsOf('m-2')}, ${status}`;
      if (came !== '0, , answered') {
        wrong.push(`operation ${at}, ${first}: ${came}`);
      }
      thread.stop();
    }
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(5);
  });
});
