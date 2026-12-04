import { describe, expect, it } from 'bun:test';
import type { StreamEvent } from '@noetic-tools/types';
import { EventBroadcaster, withBroadcastParkHook } from '../../src/runtime/event-broadcaster';

function textDelta(text: string): StreamEvent {
  return {
    source: 'sdk',
    type: 'response.output_text.delta',
    data: {
      delta: text,
    },
    outputIndex: 0,
  };
}

function frameworkEvent(type: `${string}:${string}`, data: Record<string, unknown>): StreamEvent {
  return {
    source: 'framework',
    type,
    data,
  };
}

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iter) {
    items.push(item);
  }
  return items;
}

describe('EventBroadcaster', () => {
  it('emits events to a single consumer', async () => {
    const bc = new EventBroadcaster();
    const promise = collect(bc);

    bc.emit(textDelta('hello'));
    bc.emit(textDelta(' world'));
    bc.complete();

    const events = await promise;
    expect(events).toHaveLength(2);
    expect(events[0].data.delta).toBe('hello');
    expect(events[1].data.delta).toBe(' world');
  });

  it('supports multiple concurrent consumers', async () => {
    const bc = new EventBroadcaster();
    const p1 = collect(bc);
    const p2 = collect(bc);

    bc.emit(textDelta('a'));
    bc.emit(textDelta('b'));
    bc.complete();

    const [r1, r2] = await Promise.all([
      p1,
      p2,
    ]);
    expect(r1).toHaveLength(2);
    expect(r2).toHaveLength(2);
    expect(r1[0].data.delta).toBe('a');
    expect(r2[0].data.delta).toBe('a');
  });

  it('replays buffered events for late subscribers', async () => {
    const bc = new EventBroadcaster();

    bc.emit(textDelta('early'));
    bc.emit(textDelta('also early'));

    // Subscribe after events were emitted
    const promise = collect(bc);

    bc.emit(textDelta('late'));
    bc.complete();

    const events = await promise;
    expect(events).toHaveLength(3);
    expect(events[0].data.delta).toBe('early');
    expect(events[1].data.delta).toBe('also early');
    expect(events[2].data.delta).toBe('late');
  });

  it('complete() ends all iterators', async () => {
    const bc = new EventBroadcaster();
    bc.complete();

    const events = await collect(bc);
    expect(events).toHaveLength(0);
  });

  it('error() propagates to all iterators', async () => {
    const bc = new EventBroadcaster();
    const promise = collect(bc);

    bc.emit(textDelta('before error'));
    bc.error(new Error('test error'));

    try {
      await promise;
      expect.unreachable('should have thrown');
    } catch (e: unknown) {
      expect(e).toBeInstanceOf(Error);
      if (e instanceof Error) {
        expect(e.message).toBe('test error');
      }
    }
  });

  it('ignores emit after complete', async () => {
    const bc = new EventBroadcaster();
    const promise = collect(bc);

    bc.emit(textDelta('before'));
    bc.complete();
    bc.emit(textDelta('after'));

    const events = await promise;
    expect(events).toHaveLength(1);
  });

  it('handles mixed sdk and framework events', async () => {
    const bc = new EventBroadcaster();
    const promise = collect(bc);

    bc.emit(textDelta('text'));
    bc.emit(
      frameworkEvent('test:step_started', {
        stepId: 's1',
      }),
    );
    bc.complete();

    const events = await promise;
    expect(events).toHaveLength(2);
    expect(events[0].source).toBe('sdk');
    expect(events[1].source).toBe('framework');
  });

  it('iterator return() removes the consumer', async () => {
    const bc = new EventBroadcaster();
    const iter = bc[Symbol.asyncIterator]();

    bc.emit(textDelta('a'));
    const first = await iter.next();
    expect(first.done).toBe(false);

    await iter.return?.();
    bc.emit(textDelta('b'));
    bc.complete();

    const after = await iter.next();
    expect(after.done).toBe(true);
  });

  it('trims buffer when exceeding maxBufferSize', async () => {
    const bc = new EventBroadcaster({
      maxBufferSize: 5,
    });

    // Emit 8 events — only last 5 should remain
    for (let i = 0; i < 8; i++) {
      bc.emit(textDelta(`event-${i}`));
    }
    expect(bc.bufferSize).toBe(5);

    // Late subscriber should only see the retained window
    const promise = collect(bc);
    bc.complete();

    const events = await promise;
    expect(events).toHaveLength(5);
    expect(events[0].data.delta).toBe('event-3');
    expect(events[4].data.delta).toBe('event-7');
  });

  it('adjusts active iterator cursors on buffer trim', async () => {
    const bc = new EventBroadcaster({
      maxBufferSize: 3,
    });
    const iter = bc[Symbol.asyncIterator]();

    // Read first event
    bc.emit(textDelta('a'));
    const first = await iter.next();
    expect(first.done).toBe(false);

    // Emit enough to trigger trim — cursor should adjust
    bc.emit(textDelta('b'));
    bc.emit(textDelta('c'));
    bc.emit(textDelta('d'));
    bc.emit(textDelta('e'));

    bc.complete();

    // Collect remaining from iterator
    const remaining: StreamEvent[] = [];
    let next = await iter.next();
    while (!next.done) {
      remaining.push(next.value);
      next = await iter.next();
    }

    // After reading 'a', buffer was [a,b,c] → emit d,e trims to [c,d,e].
    // Iterator cursor adjusts so it continues from 'c' onward.
    expect(remaining).toHaveLength(3);
    expect(remaining[0].data.delta).toBe('c');
    expect(remaining[1].data.delta).toBe('d');
    expect(remaining[2].data.delta).toBe('e');
  });

  it('stops buffering when all consumers have departed', async () => {
    const bc = new EventBroadcaster();

    // Subscribe and immediately break
    const iter = bc[Symbol.asyncIterator]();
    bc.emit(textDelta('before'));
    await iter.next();
    await iter.return?.();

    // Now emit more — buffer should NOT grow since all consumers left
    const sizeBefore = bc.bufferSize;
    bc.emit(textDelta('after-1'));
    bc.emit(textDelta('after-2'));
    expect(bc.bufferSize).toBe(sizeBefore);
  });

  it('still buffers when no consumers have subscribed yet (for replay)', () => {
    const bc = new EventBroadcaster();

    bc.emit(textDelta('early-1'));
    bc.emit(textDelta('early-2'));
    expect(bc.bufferSize).toBe(2);
  });
});

describe('BroadcastIterator pipelined next() (C9)', () => {
  function getText(result: IteratorResult<StreamEvent>): string {
    if (result.done) {
      throw new Error('expected a value result');
    }
    const data = result.value.data;
    if (typeof data !== 'object' || data === null || !('delta' in data)) {
      throw new Error('expected a text delta event');
    }
    return String(data.delta);
  }

  it('two pipelined next() calls receive emitted events in FIFO order', async () => {
    const bc = new EventBroadcaster();
    const iter = bc[Symbol.asyncIterator]();

    const first = iter.next();
    const second = iter.next();
    bc.emit(textDelta('a'));
    bc.emit(textDelta('b'));

    expect(getText(await first)).toBe('a');
    expect(getText(await second)).toBe('b');
  });

  it('complete() settles all pipelined waiters with done', async () => {
    const bc = new EventBroadcaster();
    const iter = bc[Symbol.asyncIterator]();

    const first = iter.next();
    const second = iter.next();
    bc.complete();

    expect((await first).done).toBe(true);
    expect((await second).done).toBe(true);
  });

  it('error() rejects all pipelined waiters', async () => {
    const bc = new EventBroadcaster();
    const iter = bc[Symbol.asyncIterator]();

    const first = iter.next();
    const second = iter.next();
    // Attach handlers before triggering so neither rejection is ever
    // observed as unhandled.
    const settled = Promise.allSettled([
      first,
      second,
    ]);
    bc.error(new Error('stream broke'));

    const [r1, r2] = await settled;
    expect(r1.status).toBe('rejected');
    expect(r2.status).toBe('rejected');
    if (r1.status === 'rejected') {
      expect(String(r1.reason)).toContain('stream broke');
    }
    if (r2.status === 'rejected') {
      expect(String(r2.reason)).toContain('stream broke');
    }
  });

  it('return() settles parked waiters with done', async () => {
    const bc = new EventBroadcaster();
    const iter = bc[Symbol.asyncIterator]();

    const first = iter.next();
    const second = iter.next();
    const ret = await iter.return!();

    expect(ret.done).toBe(true);
    expect((await first).done).toBe(true);
    expect((await second).done).toBe(true);
  });

  it('for-await consumption is unaffected (regression)', async () => {
    const bc = new EventBroadcaster();
    bc.emit(textDelta('x'));
    bc.emit(textDelta('y'));
    queueMicrotask(() => {
      bc.complete();
    });
    const events = await collect(bc);
    expect(events).toHaveLength(2);
  });

  describe('observe()', () => {
    it('hears every event with no consumer attached, and after every consumer left', async () => {
      const bc = new EventBroadcaster();
      const heard: StreamEvent[] = [];
      bc.observe((event) => heard.push(event));

      bc.emit(textDelta('a'));
      const iterator = bc[Symbol.asyncIterator]();
      await iterator.next();
      await iterator.return?.();
      // No consumer is left, so the buffer stops filling; the observer still hears.
      bc.emit(textDelta('b'));

      expect(heard).toEqual([
        textDelta('a'),
        textDelta('b'),
      ]);
      expect(bc.bufferSize).toBe(1);
    });

    it('is not replayed what was emitted before it, and stops when told to', () => {
      const bc = new EventBroadcaster();
      bc.emit(textDelta('before'));
      const heard: StreamEvent[] = [];
      const stop = bc.observe((event) => heard.push(event));
      bc.emit(textDelta('during'));
      stop();
      bc.emit(textDelta('after'));

      expect(heard).toEqual([
        textDelta('during'),
      ]);
    });

    it('hears nothing once the stream is done', () => {
      const bc = new EventBroadcaster();
      const heard: StreamEvent[] = [];
      bc.observe((event) => heard.push(event));
      bc.complete();
      bc.emit(textDelta('late'));
      expect(heard).toEqual([]);
    });
  });
});

describe('withBroadcastParkHook', () => {
  function counting(): {
    onPark: () => () => void;
    parked: () => number;
    released: () => number;
  } {
    let parked = 0;
    let released = 0;
    return {
      onPark: () => {
        parked += 1;
        return () => {
          released += 1;
        };
      },
      parked: () => parked,
      released: () => released,
    };
  }

  it('calls the hook only when next() parks, and releases it when an event arrives', async () => {
    const bc = new EventBroadcaster();
    const hook = counting();
    const iter = withBroadcastParkHook(hook.onPark, () => bc[Symbol.asyncIterator]());

    bc.emit(textDelta('buffered'));
    await iter.next();
    expect(hook.parked()).toBe(0);

    const parked = iter.next();
    await Promise.resolve();
    expect(hook.parked()).toBe(1);
    expect(hook.released()).toBe(0);

    bc.emit(textDelta('late'));
    expect((await parked).value?.data.delta).toBe('late');
    expect(hook.released()).toBe(1);
  });

  it('releases a parked hook when the stream completes, errors, or the reader leaves', async () => {
    const ends: Array<(bc: EventBroadcaster, iter: AsyncIterator<StreamEvent>) => void> = [
      (bc) => bc.complete(),
      (bc) => bc.error(new Error('boom')),
      (_bc, iter) => void iter.return?.(),
    ];
    for (const end of ends) {
      const bc = new EventBroadcaster();
      const hook = counting();
      const iter = withBroadcastParkHook(hook.onPark, () => bc[Symbol.asyncIterator]());
      const parked = iter.next().catch(() => undefined);
      await Promise.resolve();
      expect(hook.parked()).toBe(1);
      end(bc, iter);
      await parked;
      expect(hook.released()).toBe(1);
    }
  });

  it('gives no hook to an iterator opened outside it, and puts the outer hook back', async () => {
    const bc = new EventBroadcaster();
    const outer = counting();
    const inner = counting();
    const viaOuter = withBroadcastParkHook(outer.onPark, () => {
      withBroadcastParkHook(inner.onPark, () => undefined);
      return bc[Symbol.asyncIterator]();
    });
    const plain = bc[Symbol.asyncIterator]();

    const waits = [
      viaOuter.next(),
      plain.next(),
    ];
    await Promise.resolve();
    expect(outer.parked()).toBe(1);
    expect(inner.parked()).toBe(0);
    bc.complete();
    await Promise.all(waits);
  });
});
