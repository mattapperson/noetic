/** A chat message whose turn a real `AgentHarness` aborts: its handler ends, and says so. */

import { describe, expect, it } from 'bun:test';
import type { Context, StorageAdapter, StreamEvent } from '@noetic-tools/core';
import { AgentHarness, createInMemoryStorage, runCode } from '@noetic-tools/core';
import { noeticAgent } from '../src/noetic-agent';
import { chatMessage, mockThread } from './_helpers';

const guarded = (): StorageAdapter =>
  createInMemoryStorage({
    swap: true,
  });

const STORAGES: Record<string, () => StorageAdapter | undefined> = {
  'no storage': () => undefined,
  'storage without swap': () => createInMemoryStorage(),
  'a plain swap': () => ({
    ...guarded(),
    swapGuarded: undefined,
  }),
  'a guarded swap': guarded,
};

async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) {
    await Bun.sleep(0);
  }
}

const THREAD = {
  threadId: 'thread-1',
};

/** Whether the message the turn is to answer has `text`. A session's flow is run with no input. */
const says = (ctx: Context, text: string): boolean =>
  JSON.stringify(ctx.itemLog.items.at(-1)).includes(text);

/** A harness whose turns run until they are aborted, but for the one for `last`. */
function hostOn(storage: StorageAdapter | undefined) {
  const started: boolean[] = [];
  const harness = new AgentHarness({
    name: 'chat',
    params: {},
    agentGraph: runCode({
      id: 'wait',
      execute: async (_input: string, ctx) => {
        const isLast = says(ctx, 'last');
        started.push(isLast);
        while (!ctx.aborted && !isLast) {
          await Bun.sleep(1);
        }
        if (ctx.aborted) {
          throw new Error('stopped');
        }
        return 'done';
      },
    }),
    environment: storage && {
      storage: {
        adapter: {
          ...storage,
          get: <T>(key: string) => Bun.sleep(1).then(() => storage.get<T>(key)),
        },
      },
    },
  });
  return {
    harness,
    started,
    handle: (id: string, deliveryMode?: 'interrupt') => {
      const thread = mockThread({});
      const handled = noeticAgent({
        harness,
        historyLimit: 0,
        deliveryMode,
      })(
        thread,
        chatMessage({
          id,
          text: id,
        }),
      );
      return handled.then(() => thread.posted);
    },
  };
}

const ABORTED = [
  '_(turn aborted)_',
];

/** The messages of the turn that completes. */
async function lastTurnOf(events: AsyncIterator<StreamEvent>): Promise<unknown> {
  let messageIds: unknown;
  for (;;) {
    const { value, done } = await events.next();
    if (done || value.type.endsWith(':turn_completed')) {
      return messageIds;
    }
    if (value.type.endsWith(':turn_started')) {
      messageIds = value.data.messageIds;
    }
  }
}

describe('a turn that is aborted', () => {
  for (const [kind, make] of Object.entries(STORAGES)) {
    for (const when of [
      'opens',
      'runs',
    ] as const) {
      const isReached = ({ harness, started }: ReturnType<typeof hostOn>): boolean =>
        when === 'opens' ? harness.getStatus(THREAD).kind !== 'idle' : started.length > 0;

      it(`as it ${when} ends its message's handler with the notice, on ${kind}`, async () => {
        const host = hostOn(make());
        const posted = host.handle('first');
        await until(() => isReached(host));
        await host.harness.abort(THREAD);
        expect(await posted).toEqual(ABORTED);
      });

      it(`as it ${when} by an interrupt ends both messages' handlers, on ${kind}`, async () => {
        const host = hostOn(make());
        const events = host.harness.getFullStream(THREAD)[Symbol.asyncIterator]();
        const first = host.handle('first');
        await until(() => isReached(host));
        const last = host.handle('last', 'interrupt');
        // A turn that only opens hands its message to the interrupt's turn, which answers both.
        // With no record to read first, a turn runs at once.
        const opens = when === 'opens' && kind !== 'no storage';
        expect(await first).toEqual(opens ? [] : ABORTED);
        expect(await last).toEqual([]);
        expect(host.started.at(-1)).toBe(true);
        expect(await lastTurnOf(events)).toEqual(
          opens
            ? [
                'first',
                'last',
              ]
            : [
                'last',
              ],
        );
      });
    }
  }
});
