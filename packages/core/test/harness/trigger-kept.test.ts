/** An event of a trigger is delivered once its message is on record (spec 35 § Triggers). */

import { afterEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { defineSource } from '../../src/connections/sources';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, hear, send, statusOf, until } from './_counted';
import { THREAD } from './_worker';

//#region Helpers

const PARKED = 'hold h';
const threads: CountedThread[] = [];

afterEach(() => {
  for (const thread of threads.splice(0)) {
    thread.stop();
  }
});

function openWithTrigger(thread: CountedThread) {
  const source = defineSource({
    events: {
      received: z.object({}),
    },
  });
  const host = thread.open(thread.storage, {
    connections: {
      mail: source,
    },
    triggerTurnOn: [
      {
        id: 'inbox',
        connection: 'mail',
        event: 'received',
        input: 'event.id',
        thread: `"${THREAD.threadId}"`,
      },
    ],
  });
  const emit = (id: string): Promise<void> =>
    source.emit({
      id,
      type: 'received',
      payload: {},
    });
  return {
    host,
    emit,
  };
}

const isIdle = (host: AgentHarness): Promise<boolean> =>
  Promise.race([
    host.waitForIdle().then(() => true),
    Bun.sleep(2e3).then(() => false),
  ]);

const outcomesOf = async (host: AgentHarness): Promise<string[]> =>
  (await host.getTriggerOutcomes('inbox')).map(({ eventId, status }) => `${eventId} ${status}`);

//#endregion

describe('events for a thread whose turn another host parked', () => {
  it.each([
    'swap',
    'guarded',
  ] as const)('are delivered once they are kept, and answered after it: %s', async (kind) => {
    const thread = new CountedThread(kind);
    threads.push(thread);
    const first = thread.open();
    await send(first, PARKED);
    expect(await hear(first)).toBe('parked');
    await first.close();

    const { host, emit } = openWithTrigger(thread);
    await host.start();
    await emit('e1');
    await emit('e2');
    expect(await isIdle(host)).toBe(true);
    expect((await outcomesOf(host)).sort()).toEqual([
      'e1 delivered',
      'e2 delivered',
    ]);
    expect(await statusOf(host, 'mail:inbox:e2')).toBe('waiting');

    await approve(host);
    expect(await until(() => thread.countOf('e2') > 0, 2e3)).toBe(true);
    await host.waitForIdle();
    expect(
      [
        PARKED,
        'e1',
        'e2',
      ].map((text) => thread.countOf(text)),
    ).toEqual([
      1,
      1,
      1,
    ]);
    await host.close();
  });

  it('are answered at once on a thread with nothing else to do', async () => {
    const thread = new CountedThread('plain');
    threads.push(thread);
    const { host, emit } = openWithTrigger(thread);
    await host.start();
    await emit('e1');
    expect(await isIdle(host)).toBe(true);
    expect(thread.countOf('e1')).toBe(1);
    expect(await outcomesOf(host)).toEqual([
      'e1 delivered',
    ]);
    await host.close();
  });
});
