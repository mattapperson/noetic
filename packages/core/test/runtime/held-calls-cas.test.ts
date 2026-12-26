import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import { isNoeticError } from '@noetic-tools/types';
import { HeldCalls, heldArgsHash } from '../../src/runtime/held-calls';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';

describe('HeldCalls.open cross-process CAS safety', () => {
  it('does not overwrite an accepted answer when a concurrent open() stalls between read and write', async () => {
    const shared = createInMemoryStorage({
      swap: true,
    });
    let releaseStalledRead: (() => void) | undefined;
    let readPaused: (() => void) | undefined;
    const stalledReadReached = new Promise<void>((resolve) => {
      readPaused = resolve;
    });
    let pausedOnce = false;

    const swap = shared.swap;
    assert(swap);

    const stalledStorage: StorageAdapter = {
      get: async <T>(key: string) => {
        const value = await shared.get<T>(key);
        if (!pausedOnce && key.includes(':held:')) {
          pausedOnce = true;
          readPaused?.();
          await new Promise<void>((resolve) => {
            releaseStalledRead = resolve;
          });
        }
        return value;
      },
      set: (key, value) => shared.set(key, value),
      delete: (key) => shared.delete(key),
      list: (prefix) => shared.list(prefix),
      swap: (key, prev, next) => swap(key, prev, next),
    };

    const clock = () => 1_000;
    const liveHolds = new HeldCalls(shared, clock);
    const stalledHolds = new HeldCalls(stalledStorage, clock);
    const args = {
      amount: 100,
    };
    const record = {
      callId: 'call_1',
      name: 'refund',
      args,
      argsHash: heldArgsHash('refund', args),
      reason: 'approval' as const,
    };

    // Process 2 starts opening the public hold and stalls right after reading `null`.
    const stalledOpen = stalledHolds.open('exec-1', record);
    await stalledReadReached;

    // Meanwhile Process 1 opens the same hold and an approver resolves it.
    await liveHolds.open('exec-1', record);
    await liveHolds.resolve('exec-1', {
      callId: 'call_1',
      argsHash: record.argsHash,
      resolution: {
        action: 'allow',
      },
    });

    // Process 2 resumes: CAS must fail and retry, preserving the accepted answer.
    releaseStalledRead?.();
    const returned = await stalledOpen;
    expect(returned.resolution).toEqual({
      action: 'allow',
    });

    const stored = await liveHolds.load('exec-1', 'call_1');
    expect(stored?.resolution).toEqual({
      action: 'allow',
    });
  });

  it('refuses open() with hold_refused when the record keeps changing across every CAS retry', async () => {
    const inner = createInMemoryStorage({
      swap: true,
    });
    const innerSwap = inner.swap;
    assert(innerSwap);
    let version = 0;

    const contendingStorage: StorageAdapter = {
      ...inner,
      swap: async (key, prev, next) => {
        version += 1;
        // Another process replaces the record with a different question before every swap.
        const otherArgs = {
          amount: version,
        };
        await inner.set(key, {
          callId: 'call_2',
          name: 'refund',
          args: otherArgs,
          argsHash: heldArgsHash('refund', otherArgs),
          reason: 'approval',
        });
        return innerSwap(key, prev, next);
      },
    };

    const holds = new HeldCalls(contendingStorage, () => 1_000);
    const args = {
      amount: 999,
    };
    const error = await holds
      .open('exec-2', {
        callId: 'call_2',
        name: 'refund',
        args,
        argsHash: heldArgsHash('refund', args),
        reason: 'approval',
      })
      .catch((e: unknown) => e);

    assert(isNoeticError(error));
    expect(error.noeticError.kind).toBe('hold_refused');
    expect(error.message).toContain('kept changing');
  });
});

describe('HeldCalls.close cross-process CAS safety', () => {
  for (const action of [
    'allow',
    'deny',
  ] as const) {
    it(`announces a call that another process answers with ${action} as it closes as answered`, async () => {
      const shared = createInMemoryStorage({
        swap: true,
      });
      const { swap } = shared;
      assert(swap);
      const args = {
        amount: 5,
      };
      const record = {
        callId: 'call_1',
        name: 'refund',
        args,
        argsHash: heldArgsHash('refund', args),
        reason: 'approval' as const,
      };
      const deciding = new HeldCalls(shared, () => 1_000);
      let isClosing = false;
      const closing = new HeldCalls(
        {
          ...shared,
          swap: async (key, prev, next) => {
            if (isClosing) {
              isClosing = false;
              await deciding.resolve('exec-1', {
                callId: 'call_1',
                resolution: {
                  action,
                },
              });
            }
            return swap(key, prev, next);
          },
        },
        () => 1_000,
      );
      await closing.open('exec-1', record);
      const announced: string[] = [];
      closing.watch('exec-1', record, ({ by }) => announced.push(by));
      isClosing = true;
      await closing.close('exec-1', 'call_1');
      expect(isClosing).toBe(false);
      expect(announced).toEqual([
        'answer',
      ]);
    });
  }
});
