/** A decision that names a thread's turn by its execution is one about that turn (spec 08 § Held tool calls). */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ExecuteOptions } from '@noetic-tools/types';
import { CountedThread, hear, send, statusOf } from './_counted';
import { THREAD } from './_worker';

const PARKED = 'hold h';

/** What `execute()` is given beside the decision, for a thread of its own and for others. */
const SCOPES: Array<
  [
    string,
    ExecuteOptions | undefined,
  ]
> = [
  [
    'no thread',
    undefined,
  ],
  [
    'its thread',
    THREAD,
  ],
  [
    'another thread',
    {
      threadId: 'other',
    },
  ],
];

describe.each([
  'swap',
  'guarded',
] as const)('a decision with an executionId, on %s', (kind) => {
  it.each(SCOPES)('brings the parked turn back at once: %s', async (_name, options) => {
    const thread = new CountedThread(kind);
    try {
      const host = thread.open();
      await send(host, PARKED);
      expect(await hear(host)).toBe('parked');
      await host.waitForIdle();
      const [held] = await host.pending(THREAD);
      const executionId = (await host.getStoredThread(THREAD.threadId))?.turn?.executionId;
      assert(held && executionId);
      const allow = (): Promise<void> =>
        host.execute(
          {
            type: 'noetic:decision',
            callId: held.callId,
            action: 'allow',
            executionId,
          },
          options,
        );
      await allow();
      await host.waitForIdle();
      expect(thread.countOf(PARKED)).toBe(1);
      expect(await statusOf(host, PARKED)).toBe('answered');
      // The same answer again changes nothing, once the turn is over too.
      await allow().catch(() => undefined);
      await host.waitForIdle();
      expect(thread.countOf(PARKED)).toBe(1);
      await host.close();
    } finally {
      thread.stop();
    }
  });
});
