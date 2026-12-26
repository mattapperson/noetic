/**
 * Storage fails as a host hands the lease of a finished turn back, or the host dies first, so the
 * lease looks held until it runs out. The holder that had it knows better: it takes a stopped turn
 * off the record, and runs what was kept behind that, at once (spec 23 § One writer per turn).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { TurnLease } from '../../src/runtime/durable/turn-lease';
import { runToEnd } from './_delivery';
import {
  as,
  LEASE,
  LEASED,
  RECORD,
  savedTurn,
  sentTexts,
  stopServers,
  THREAD,
  twoHolds,
  userText,
} from './_two-holds';
import { gated } from './_worker';

afterEach(stopServers);

const TTL_MS = 3e4;

/** `storage`, which refuses to take a lease back while `isBroken()`. */
const refusing = (storage: StorageAdapter, isBroken: () => boolean): StorageAdapter =>
  gated(storage, (key, value) => {
    const isBack =
      typeof value === 'object' && value !== null && 'heldUntil' in value && value.heldUntil === 0;
    if (key === LEASE && isBack && isBroken()) {
      throw new Error('storage is down');
    }
    return undefined;
  });

/** What the record has of a turn that stopped, and of a message that waits behind it. */
const stoppedWithKept = {
  turn: {
    executionId: 'stopped',
    messageIds: [
      'theirs',
    ],
    inputItems: [
      userText('theirs'),
    ],
    stopped: {
      at: 1,
      reason: 'bad',
    },
  },
  steers: [
    {
      id: 'kept',
      input: 'kept',
      deliveryMode: 'next-turn',
      enqueuedAt: 1,
    },
  ],
};

for (const { kind, make } of LEASED) {
  describe(`a lease that storage did not take back (${kind})`, () => {
    const leaseOf = (storage: StorageAdapter) => {
      const { swap, swapGuarded } = storage;
      if (!swap) {
        return expect.unreachable('the storage has swap');
      }
      return {
        storage: Object.assign(storage, {
          swap,
          swapGuarded,
        }),
        holder: 'here',
        ttlMs: TTL_MS,
        waitMs: 0,
        now: Date.now,
      };
    };
    const onlyIfFree = {
      onlyIfFree: true,
    } as const;

    it('is free for the host that had it, and for no other', async () => {
      const storage = refusing(make(), () => true);
      const opts = leaseOf(storage);
      const lease = await TurnLease.take(opts, 't');
      // A turn that runs on this host has it.
      await expect(TurnLease.take(opts, 't', onlyIfFree)).rejects.toThrow('is held by');
      await lease.release();
      await expect(
        TurnLease.take(
          {
            ...opts,
            holder: 'other',
          },
          't',
          onlyIfFree,
        ),
      ).rejects.toThrow('is held by');
      const next = await TurnLease.take(opts, 't', onlyIfFree);
      expect(next.term).toBeGreaterThan(lease.term);
      // So has the one that took it since.
      await expect(TurnLease.take(opts, 't', onlyIfFree)).rejects.toThrow('is held by');
      await next.release();
    });

    it.each([
      'failed',
      'aborted',
    ])('does not keep what waits behind a turn that %s', async (how) => {
      const inner = make();
      let isBroken = true;
      const storage = refusing(inner, () => isBroken);
      const { open, server } = twoHolds(undefined, () => [
        {
          type: 'message',
          id: 'msg',
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'output_text',
              text: 'done',
              annotations: [],
            },
          ],
        },
      ]);
      const harness = open(storage);
      await harness.execute('first', as('first'));
      await harness.waitForIdle();
      const lease = await inner.get<{
        heldUntil: number;
      }>(LEASE);
      expect(lease?.heldUntil).toBeGreaterThan(Date.now());
      isBroken = false;
      await inner.set(RECORD, {
        ...(await inner.get<object>(RECORD)),
        ...stoppedWithKept,
      });
      if (how === 'aborted') {
        await inner.set(LEASE, {
          ...lease,
          cancelled: {
            executionId: 'stopped',
          },
        });
      }
      const startedAt = Date.now();
      await harness.wake();
      await runToEnd(harness);
      expect(Date.now() - startedAt).toBeLessThan(TTL_MS / 10);
      expect(sentTexts(server)).toEqual([
        'first',
        'kept',
      ]);
      expect(await savedTurn(inner)).toBeUndefined();
      expect(await harness.getAgentResponse(THREAD)).toMatchObject({
        text: 'done',
      });
    });

    it('is over for a host that comes back under the same holder', async () => {
      const storage = make();
      await storage.set(LEASE, {
        id: 'dead',
        term: 1,
        holder: 'object',
        heldUntil: Date.now() + TTL_MS,
      });
      await storage.set(RECORD, {
        items: [],
        ...stoppedWithKept,
      });
      const { open, server } = twoHolds();
      const harness = open(storage, 0, {
        lease: {
          holder: 'object',
        },
      });
      expect(await harness.wake()).toEqual([
        't',
      ]);
      await harness.waitForIdle();
      expect(sentTexts(server)).toEqual([
        'kept',
      ]);
    });
  });
}
