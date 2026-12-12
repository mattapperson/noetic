import { describe, expect, it } from 'bun:test';
import type { SubprocessHandle } from '@noetic-tools/types';
import { createLiveHandles } from '../../src/adapters/live-handles';

function running(id: string): SubprocessHandle {
  return {
    id,
    status: 'running',
    startedAt: 'now',
  };
}

describe('createLiveHandles', () => {
  it('keeps launch controls separate from metadata and drops them at settlement', async () => {
    const live = createLiveHandles();
    const events: string[] = [];
    const unsubscribe = live.subscribe((event) =>
      events.push(event.type === 'output' ? event.data : event.type),
    );
    const fake = {
      ...running('fake'),
      metadata: {
        terminalId: 'forged',
      },
      capabilities: {
        stop: true,
        attach: true,
      },
    };
    live.add(fake);
    expect(live.attach('fake')).toBeUndefined();
    expect(await live.stop('fake')).toBe(false);
    expect(live.get('fake')?.capabilities?.attach).toBe(false);
    let stops = 0;
    const { handle, settled } = live.add(running('real'), {
      terminalId: 'trm_1',
      stop: () => {
        stops++;
      },
    });
    expect(live.attach(handle.id)).toBe('trm_1');
    live.output(handle.id, 'hello');
    await Promise.all([
      live.stop(handle.id),
      live.stop(handle.id),
    ]);
    expect(stops).toBe(1);
    live.update(handle, {});
    expect(await live.stop(handle.id)).toBe(false);
    expect(live.attach(handle.id)).toBe('trm_1');
    live.settle({
      ...handle,
      status: 'stopped',
    });
    expect((await settled).capabilities).toEqual({
      stop: false,
      attach: false,
    });
    expect(live.attach(handle.id)).toBeUndefined();
    live.output(handle.id, 'late');
    unsubscribe();
    live.settle({
      ...fake,
      status: 'stale',
    });
    expect(events).toEqual([
      'started',
      'started',
      'hello',
      'updated',
      'settled',
    ]);
  });

  it('does not orphan settlement or transfer a pending stop to another handle', async () => {
    const live = createLiveHandles();
    let calls = 0;
    const stop = () => {
      calls++;
    };
    const { handle, settled } = live.add(running('one'), {
      stop,
    });
    expect(() => live.add(handle)).toThrow();
    const pending = live.stop('one');
    live.settle({
      ...handle,
      status: 'completed',
    });
    live.add(running('one'), {
      stop,
    });
    expect(await pending).toBe(false);
    expect((await settled).status).toBe('completed');
    expect(calls).toBe(0);
  });

  it('holds an added handle until it settles', () => {
    const live = createLiveHandles();
    const { handle } = live.add(running('a'));
    expect(handle.id).toBe('a');
    expect(live.get('a')).toBe(handle);
    expect([
      ...live.values(),
    ]).toEqual([
      handle,
    ]);
  });

  it('settle resolves the promise with the final handle and forgets it', async () => {
    const live = createLiveHandles();
    const { settled } = live.add(running('a'));
    const final: SubprocessHandle = {
      ...running('a'),
      status: 'completed',
      metadata: {
        result: 42,
      },
    };
    expect(live.settle(final)).toBe(true);
    expect(await settled).toEqual(final);
    expect(live.get('a')).toBeUndefined();
    expect([
      ...live.values(),
    ]).toEqual([]);
  });

  it('settle on an already settled or unknown handle changes nothing', async () => {
    const live = createLiveHandles();
    const { settled } = live.add(running('a'));
    live.settle({
      ...running('a'),
      status: 'stopped',
    });
    expect(
      live.settle({
        ...running('a'),
        status: 'completed',
      }),
    ).toBe(false);
    expect((await settled).status).toBe('stopped');
    expect(live.settle(running('unknown'))).toBe(false);
  });

  it('update replaces a running handle and ignores a settled one', () => {
    const live = createLiveHandles();
    live.add(running('a'));
    live.update({
      ...running('a'),
      status: 'paused',
    });
    expect(live.get('a')?.status).toBe('paused');
    live.settle({
      ...running('a'),
      status: 'completed',
    });
    live.update(running('a'));
    expect(live.get('a')).toBeUndefined();
  });
});
