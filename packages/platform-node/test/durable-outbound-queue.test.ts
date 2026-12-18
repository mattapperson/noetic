/**
 * DurableOutboundQueue unit tests — verify the transport primitive in
 * isolation without needing a real IPC server.
 *
 * Invariants covered:
 *   1. append() assigns monotonic seqs and persists frames.
 *   2. frameRange(startSeq) returns every un-acked frame with seq >= startSeq,
 *      ordered by seq ascending.
 *   3. ackUpTo(seq) deletes frames at/below the watermark and advances
 *      lastAckedSeq.
 *   4. Re-hydration from the same storage picks up exactly where the
 *      prior instance left off (persistence survives drop + restart).
 *   5. clear() wipes frames + meta.
 */

import { describe, expect, it } from 'bun:test';
import { createInMemoryStorage } from '@noetic-tools/core';
import { createDurableOutboundQueue } from '../src/durable-outbound-queue';

describe('DurableOutboundQueue', () => {
  it('append assigns monotonic seqs starting from 1', async () => {
    const storage = createInMemoryStorage();
    const queue = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/s1',
    });
    const e1 = await queue.append('frame-a');
    const e2 = await queue.append('frame-b');
    const e3 = await queue.append('frame-c');
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
    expect(e3.seq).toBe(3);
    expect(queue.getHeadSeq()).toBe(3);
    expect(queue.getLastAckedSeq()).toBe(0);
  });

  it('frameRange replays every unacked frame from startSeq onwards in order', async () => {
    const storage = createInMemoryStorage();
    const queue = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/replay',
    });
    await queue.append('a');
    await queue.append('b');
    await queue.append('c');
    const all = await queue.frameRange(1);
    expect(all.map((e) => e.frame)).toEqual([
      'a',
      'b',
      'c',
    ]);
    const partial = await queue.frameRange(2);
    expect(partial.map((e) => e.frame)).toEqual([
      'b',
      'c',
    ]);
  });

  it('ackUpTo deletes at/below the watermark and advances lastAckedSeq', async () => {
    const storage = createInMemoryStorage();
    const queue = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/ack',
    });
    await queue.append('a');
    await queue.append('b');
    await queue.append('c');
    await queue.append('d');
    expect(await queue.queueSize()).toBe(4);
    await queue.ackUpTo(2);
    expect(queue.getLastAckedSeq()).toBe(2);
    expect(await queue.queueSize()).toBe(2);
    const remaining = await queue.frameRange(1);
    expect(remaining.map((e) => e.frame)).toEqual([
      'c',
      'd',
    ]);
  });

  it('ackUpTo clamps to headSeq so a buggy peer can not ack unacked seqs', async () => {
    const storage = createInMemoryStorage();
    const queue = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/clamp',
    });
    await queue.append('a');
    await queue.ackUpTo(999);
    expect(queue.getLastAckedSeq()).toBe(1);
    expect(await queue.queueSize()).toBe(0);
  });

  it('ackUpTo ignores watermarks at or below the current ack', async () => {
    const storage = createInMemoryStorage();
    const queue = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/noop',
    });
    await queue.append('a');
    await queue.append('b');
    await queue.ackUpTo(2);
    expect(queue.getLastAckedSeq()).toBe(2);
    await queue.ackUpTo(1);
    expect(queue.getLastAckedSeq()).toBe(2);
  });

  it('re-hydrates from storage so a fresh queue continues from the prior head seq', async () => {
    const storage = createInMemoryStorage();
    const first = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/persist',
    });
    await first.append('a');
    await first.append('b');
    const second = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/persist',
    });
    expect(second.getHeadSeq()).toBe(2);
    const next = await second.append('c');
    expect(next.seq).toBe(3);
    const replay = await second.frameRange(1);
    expect(replay.map((e) => e.frame)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('isolates namespaces by socketPath so two queues on the same storage do not collide', async () => {
    const storage = createInMemoryStorage();
    const a = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/a',
    });
    const b = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/b',
    });
    await a.append('a1');
    await a.append('a2');
    await b.append('b1');
    expect(a.getHeadSeq()).toBe(2);
    expect(b.getHeadSeq()).toBe(1);
    const aFrames = await a.frameRange(1);
    const bFrames = await b.frameRange(1);
    expect(aFrames.map((e) => e.frame)).toEqual([
      'a1',
      'a2',
    ]);
    expect(bFrames.map((e) => e.frame)).toEqual([
      'b1',
    ]);
  });

  it('clear wipes every persisted frame + meta', async () => {
    const storage = createInMemoryStorage();
    const queue = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/clear',
    });
    await queue.append('a');
    await queue.append('b');
    await queue.clear();
    expect(queue.getHeadSeq()).toBe(0);
    expect(queue.getLastAckedSeq()).toBe(0);
    expect(await queue.queueSize()).toBe(0);

    // A fresh queue on the same storage + socketPath starts clean.
    const next = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/clear',
    });
    expect(next.getHeadSeq()).toBe(0);
  });

  it('queueSize reflects only frames above the ack watermark', async () => {
    const storage = createInMemoryStorage();
    const queue = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/size',
    });
    await queue.append('a');
    await queue.append('b');
    await queue.append('c');
    expect(await queue.queueSize()).toBe(3);
    await queue.ackUpTo(1);
    expect(await queue.queueSize()).toBe(2);
    await queue.ackUpTo(3);
    expect(await queue.queueSize()).toBe(0);
  });
});

describe('DurableOutboundQueue + IPC resume semantics (zero-dup-zero-loss)', () => {
  it('a reconnecting client replays only frames past its acked watermark', async () => {
    // Simulated client journey:
    //   1. Server appends 5 frames. Client has delivered through seq=3.
    //   2. Connection drops.
    //   3. Client reconnects; emits `durableResume(ackedThrough=3)`.
    //   4. Server replays via `frameRange(4)` — returns frames 4, 5 only.
    //   5. No duplicates of 1-3, no loss of 4-5.
    const storage = createInMemoryStorage();
    const serverQueue = await createDurableOutboundQueue({
      storage,
      socketPath: '/tmp/resume',
    });
    for (let i = 1; i <= 5; i++) {
      await serverQueue.append(`frame-${i}`);
    }
    // Client pretends to have acked through 3.
    await serverQueue.ackUpTo(3);

    // Reconnect — server receives durableResume(ackedThrough=3); replay.
    const replay = await serverQueue.frameRange(4);
    expect(replay.map((e) => e.frame)).toEqual([
      'frame-4',
      'frame-5',
    ]);

    // No duplication: the resume request is idempotent against storage.
    const replayAgain = await serverQueue.frameRange(4);
    expect(replayAgain.map((e) => e.frame)).toEqual([
      'frame-4',
      'frame-5',
    ]);
  });

  it('serializes concurrent append and ackUpTo so acknowledged frames never remain persisted', async () => {
    const inner = createInMemoryStorage();
    let releaseFirstSet: (() => void) | undefined;
    let setStarted: (() => void) | undefined;
    const firstSetStarted = new Promise<void>((resolve) => {
      setStarted = resolve;
    });
    let pausedOnce = false;

    const delayed: typeof inner = {
      get: (key) => inner.get(key),
      set: async (key, value) => {
        if (!pausedOnce && key.includes(':frame:')) {
          pausedOnce = true;
          setStarted?.();
          await new Promise<void>((resolve) => {
            releaseFirstSet = resolve;
          });
        }
        await inner.set(key, value);
      },
      delete: (key) => inner.delete(key),
      list: (prefix) => inner.list(prefix),
    };

    const queue = await createDurableOutboundQueue({
      storage: delayed,
      socketPath: '/tmp/concurrent-ack',
    });

    const appending = queue.append('frame-1');
    await firstSetStarted;
    // Peer over-acks seq=1 while frame-1 is still being written to storage.
    const acking = queue.ackUpTo(1);
    releaseFirstSet?.();
    await Promise.all([
      appending,
      acking,
    ]);

    expect(queue.getHeadSeq()).toBe(1);
    expect(queue.getLastAckedSeq()).toBe(1);
    expect(await queue.frameRange(1)).toEqual([]);
  });

  it('leaves lastAckedSeq unadvanced when a delete fails so a repeated ackUpTo retries', async () => {
    const inner = createInMemoryStorage();
    let failedOnce = false;
    const flaky: typeof inner = {
      get: (key) => inner.get(key),
      set: (key, value) => inner.set(key, value),
      list: (prefix) => inner.list(prefix),
      delete: async (key) => {
        if (!failedOnce) {
          failedOnce = true;
          throw new Error('transient delete failure');
        }
        await inner.delete(key);
      },
    };

    const queue = await createDurableOutboundQueue({
      storage: flaky,
      socketPath: '/tmp/flaky-delete',
    });
    await queue.append('frame-1');
    await queue.append('frame-2');

    await expect(queue.ackUpTo(2)).rejects.toThrow('transient delete failure');
    expect(queue.getLastAckedSeq()).toBe(0);

    await queue.ackUpTo(2);
    expect(queue.getLastAckedSeq()).toBe(2);
    expect(await queue.frameRange(1)).toEqual([]);
  });

  it('preserves monotonic headSeq across a frame-only crash followed by a mid-ack crash', async () => {
    const inner = createInMemoryStorage();
    let failOnMetaWrite = false;
    const crashable: typeof inner = {
      get: (key) => inner.get(key),
      list: (prefix) => inner.list(prefix),
      delete: (key) => inner.delete(key),
      set: async (key, value) => {
        if (failOnMetaWrite && key.endsWith(':meta')) {
          throw new Error('simulated crash before meta flush');
        }
        await inner.set(key, value);
      },
    };

    // Crash 1: frame 1 is written, meta flush crashes before persisting headSeq=1.
    const q1 = await createDurableOutboundQueue({
      storage: crashable,
      socketPath: '/tmp/two-crash',
    });
    failOnMetaWrite = true;
    await expect(q1.append('frame-1')).rejects.toThrow('simulated crash before meta flush');

    // Restart 1: recovers headSeq=1 from the frame scan.
    failOnMetaWrite = false;
    let metaWrites = 0;
    const crashSecondMeta: typeof inner = {
      get: (key) => inner.get(key),
      list: (prefix) => inner.list(prefix),
      delete: (key) => inner.delete(key),
      set: async (key, value) => {
        if (key.endsWith(':meta')) {
          metaWrites += 1;
          if (metaWrites === 2) {
            throw new Error('simulated crash before final ack meta flush');
          }
        }
        await inner.set(key, value);
      },
    };
    const q2 = await createDurableOutboundQueue({
      storage: crashSecondMeta,
      socketPath: '/tmp/two-crash',
    });
    expect(q2.getHeadSeq()).toBe(1);

    // Crash 2: ackUpTo(1) pre-flushes headSeq=1, deletes frame 1, then crashes before final meta flush.
    await expect(q2.ackUpTo(1)).rejects.toThrow('simulated crash before final ack meta flush');

    // Restart 2: headSeq must still be 1 so seq 1 is never reused.
    const q3 = await createDurableOutboundQueue({
      storage: inner,
      socketPath: '/tmp/two-crash',
    });
    expect(q3.getHeadSeq()).toBe(1);
    const next = await q3.append('frame-2');
    expect(next.seq).toBe(2);
  });
});
