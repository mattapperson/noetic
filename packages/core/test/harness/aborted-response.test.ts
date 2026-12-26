/**
 * Whoever awaits the response of a message whose turn is aborted is told `cancelled`, whenever the
 * abort comes, and so is whoever follows its events. A message that was set aside and then dropped
 * is no different (spec 08 § Delivery modes).
 */

import { describe, expect, it } from 'bun:test';
import type { Context, StorageAdapter, StreamEvent } from '@noetic-tools/types';
import { isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { leaseElsewhere } from './_worker';

//#region Fixtures

const THREAD = {
  threadId: 't',
};

const guarded = (): StorageAdapter =>
  createInMemoryStorage({
    swap: true,
  });

const LEASED = {
  swap: (): StorageAdapter => ({
    ...guarded(),
    swapGuarded: undefined,
  }),
  swapGuarded: guarded,
};

const STORAGES = {
  'no storage': () => undefined,
  'storage without swap': () => createInMemoryStorage(),
  ...LEASED,
} satisfies Record<string, () => StorageAdapter | undefined>;

/** Every read takes a while, so that a turn can be met as it opens. */
const slow = (storage: StorageAdapter): StorageAdapter => ({
  ...storage,
  get: <T>(key: string) => Bun.sleep(1).then(() => storage.get<T>(key)),
});

const pay = tool({
  name: 'pay',
  description: 'Pays.',
  input: z.object({}),
  output: z.string(),
  needsApproval: true,
  execute: async () => 'paid',
});

/** Notes the turn events of `stream`, with their messages or the kind of error. */
async function follow(stream: AsyncIterable<StreamEvent>, events: string[]): Promise<void> {
  for await (const { source, type, data } of stream) {
    const [, name] = type.split(':');
    if (source === 'framework' && name?.startsWith('turn_')) {
      events.push(`${name} ${data.messageIds ?? data.errorKind ?? ''}`.trim());
    }
  }
}

/** A host whose turns run until they are aborted, or wait for a person's decision. */
function hostOn(storage: StorageAdapter | undefined, waitsFor: 'abort' | 'person') {
  const events: string[] = [];
  let runs = 0;
  const harness = new AgentHarness({
    name: 'host',
    params: {},
    tools: [
      pay,
    ],
    agentGraph: runCode({
      id: 'work',
      execute: async (_input: string, ctx): Promise<string> => {
        runs += 1;
        if (waitsFor === 'person') {
          return ctx.harness.run(
            invokeTool({
              id: 'pay',
              tool: pay,
              args: {},
            }),
            {},
            ctx,
          );
        }
        while (!ctx.aborted) {
          await Bun.sleep(1);
        }
        return 'stopped';
      },
    }),
    environment: storage && {
      storage: {
        adapter: slow(storage),
        ...(storage.swap && {
          park: {
            graceMs: 5,
            autoWake: false,
          },
        }),
      },
    },
  });
  const stream = harness.getFullStream(THREAD);
  void follow(stream, events);
  return {
    harness,
    events,
    runs: () => runs,
    send: (id: string, deliveryMode?: 'interrupt') =>
      harness.execute(id, {
        ...THREAD,
        messageId: id,
        deliveryMode,
      }),
  };
}

async function until(isSo: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await isSo())) {
    await Bun.sleep(0);
  }
}

/** What whoever awaits the thread's response is told. */
const answerOf = (harness: AgentHarness): Promise<string> =>
  harness.getAgentResponse(THREAD).then(
    ({ text }) => `answered: ${text}`,
    (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
  );

const ABORTED = [
  'turn_started m',
  'turn_aborted cancelled',
];

//#endregion

for (const [kind, make] of Object.entries(STORAGES)) {
  describe(`the response of an aborted turn, on ${kind}`, () => {
    for (const [when, isReached] of [
      [
        'opens',
        (host: ReturnType<typeof hostOn>) => host.harness.getStatus(THREAD).kind !== 'idle',
      ],
      [
        'runs',
        (host: ReturnType<typeof hostOn>) => host.runs() > 0,
      ],
    ] as const) {
      it(`is cancelled when the abort comes as it ${when}`, async () => {
        const host = hostOn(make(), 'abort');
        const sent = host.send('m');
        await until(() => isReached(host));
        const early = answerOf(host.harness);
        await host.harness.abort(THREAD);
        await sent;
        expect(await early).toBe('cancelled');
        expect(await answerOf(host.harness)).toBe('cancelled');
        expect(host.events).toEqual(ABORTED);
      });
    }

    it('is cancelled when the abort comes as it waits for a person', async () => {
      const host = hostOn(make(), 'person');
      const sent = host.send('m');
      await until(() => host.runs() > 0);
      const early = answerOf(host.harness);
      await host.harness.abort(THREAD);
      await sent;
      expect(await early).toBe('cancelled');
      expect(host.events).toEqual(ABORTED);
    });
  });
}

/** Whether the message the turn is to answer has `text`. A session's flow is run with no input. */
const says = (ctx: Context, text: string): boolean =>
  JSON.stringify(ctx.itemLog.items.at(-1)).includes(text);

/** A host whose flow does `run`. */
function hostOf(storage: StorageAdapter | undefined, run: (ctx: Context) => Promise<string>) {
  const events: string[] = [];
  let runs = 0;
  const harness = new AgentHarness({
    name: 'host',
    params: {},
    agentGraph: runCode({
      id: 'work',
      execute: (_input: string, ctx): Promise<string> => {
        runs += 1;
        return run(ctx);
      },
    }),
    environment: storage && {
      storage: {
        adapter: {
          ...slow(storage),
          delete: (key) => Bun.sleep(1).then(() => storage.delete(key)),
          set: (key, value) => Bun.sleep(1).then(() => storage.set(key, value)),
        },
      },
    },
  });
  void follow(harness.getFullStream(THREAD), events);
  return {
    harness,
    events,
    runs: () => runs,
  };
}

const stopped = async (ctx: Context): Promise<void> => {
  while (!ctx.aborted) {
    await Bun.sleep(1);
  }
};

const ENDS: Record<string, () => string> = {
  'returns normally': () => 'done all the same',
  'throws an error of its own': () => {
    throw new Error('stopped');
  },
  'throws an AbortError': () => {
    throw new DOMException('The operation was aborted.', 'AbortError');
  },
};

for (const [kind, make] of Object.entries(STORAGES)) {
  describe(`what an aborted flow does last, on ${kind}`, () => {
    for (const [how, end] of Object.entries(ENDS)) {
      it(`leaves the response cancelled when it ${how}`, async () => {
        const { harness, events, runs } = hostOf(make(), async (ctx) => {
          await stopped(ctx);
          return end();
        });
        await harness.execute('go', {
          ...THREAD,
          messageId: 'm',
        });
        await until(() => runs() > 0);
        const early = answerOf(harness);
        await harness.abort(THREAD);
        expect(await early).toBe('cancelled');
        expect(await answerOf(harness)).toBe('cancelled');
        expect(events).toEqual(ABORTED);
      });
    }

    it('leaves the error it had thrown before the abort', async () => {
      const { harness, events } = hostOf(make(), async () => {
        throw new Error('broken');
      });
      // Called as the turn closes, with its error on the way to whoever waits.
      const { channelStore } = harness;
      const close = channelStore.closeExecution.bind(channelStore);
      const statuses: string[] = [];
      channelStore.closeExecution = (executionId) => {
        statuses.push(harness.getStatus(THREAD).kind);
        void harness.abort(THREAD);
        close(executionId);
      };
      await harness.execute('go', {
        ...THREAD,
        messageId: 'm',
      });
      expect(await answerOf(harness)).toBe('step_failed');
      expect(statuses[0]).toBe('generating');
      expect(events).toEqual([
        'turn_started m',
        'turn_aborted step_failed',
      ]);
    });

    it('leaves an interrupted turn to end as it did, and the interrupt to be answered', async () => {
      const { harness, events, runs } = hostOf(make(), async (ctx) => {
        if (says(ctx, 'now')) {
          return 'at once';
        }
        await stopped(ctx);
        throw new Error('stopped');
      });
      await harness.execute('go', {
        ...THREAD,
        messageId: 'm',
      });
      await until(() => runs() > 0);
      await harness.execute('now', {
        ...THREAD,
        messageId: 'n',
        deliveryMode: 'interrupt',
      });
      await until(() => events.length === 4);
      expect(await answerOf(harness)).toBe('answered: at once');
      expect(events[1]).toBe('turn_aborted step_failed');
    });
  });
}

for (const [kind, make] of Object.entries(LEASED)) {
  describe(`the response of a turn that is parked, on ${kind}`, () => {
    const parkOne = async (storage = make()) => {
      const host = hostOn(storage, 'person');
      await host.send('m');
      const { parked } = await host.harness.getAgentResponse(THREAD);
      expect(parked).toBeDefined();
      await until(() => host.events.length === 2);
      expect(host.events).toEqual([
        'turn_started m',
        'turn_parked',
      ]);
      return host;
    };

    it('is cancelled once the turn is aborted, and who follows it is told', async () => {
      const { harness, events } = await parkOne();
      await harness.abort(THREAD);
      expect(await answerOf(harness)).toBe('cancelled');
      await until(() => events.length === 4);
      expect(events.slice(2)).toEqual(ABORTED);
      await harness.abort(THREAD);
      expect(events).toHaveLength(4);
    });

    it('is that of the interrupt that replaces the turn, and who follows it is told', async () => {
      const { harness, events, send } = await parkOne();
      await send('n', 'interrupt');
      await until(() => events.length === 6);
      expect(events.slice(2)).toEqual([
        ...ABORTED,
        'turn_started n',
        'turn_parked',
      ]);
      expect((await harness.getAgentResponse(THREAD)).parked).toBeDefined();
    });

    it('is told once of the interrupt when a wake was bringing the turn back', async () => {
      const storage = make();
      const { harness, events, send } = await parkOne(storage);
      void harness.wake(THREAD);
      await leaseElsewhere(storage);
      await until(() => harness.getStatus(THREAD).kind === 'generating');
      await send('n', 'interrupt');
      await leaseElsewhere(storage, 0);
      await until(() => events.at(-1) === 'turn_parked' && events.length > 2);
      expect(events.filter((event) => event === 'turn_started m')).toHaveLength(2);
      expect(events.slice(-4)).toEqual([
        ...ABORTED,
        'turn_started n',
        'turn_parked',
      ]);
    });

    it('is not cancelled for its message that was sent again before that was told', async () => {
      // The turn of the interrupt begins within these ms, or the last one waits for it.
      const waits = [
        0,
        5,
        10,
        ...Array.from(
          {
            length: 20,
          },
          (_, at) => at + 15,
        ),
        undefined,
      ];
      const wrong: string[] = [];
      let hasTold = false;
      for (const after of waits) {
        const { harness, events, send } = await parkOne();
        const interrupting = send('n', 'interrupt');
        await (after === undefined ? until(() => events.length >= 6) : Bun.sleep(after));
        const isTold = events.length > 2;
        hasTold ||= isTold;
        await Promise.all([
          interrupting,
          send('m'),
        ]);
        await until(() => events.length >= 4);
        await harness.waitForIdle();
        await until(() => events.at(-1) === 'turn_parked');
        // It waits behind the turn of the interrupt.
        const expected = [
          ...(isTold ? ABORTED : []),
          'turn_started n',
          'turn_parked',
        ];
        if (events.slice(2).join() !== expected.join()) {
          wrong.push(`after ${after}: ${events.slice(2)}`);
        }
        await harness.close();
      }
      expect(wrong).toEqual([]);
      expect(hasTold).toBe(true);
    });

    it('is not cancelled for its message that comes as an interrupt too, and runs with the first', async () => {
      const { harness, events, send } = await parkOne();
      await Promise.all([
        send('n', 'interrupt'),
        send('m', 'interrupt'),
      ]);
      await until(() => events.length >= 4);
      await harness.waitForIdle();
      expect(events.slice(2)).toEqual([
        'turn_started n,m',
        'turn_parked',
      ]);
    });
  });

  describe(`the response of a turn that an interrupt finds opening, on ${kind}`, () => {
    it('is that of the turn that has both, and nobody is told that it was cancelled', async () => {
      const { harness, events, send } = hostOn(make(), 'person');
      const sent = send('m');
      await until(() => harness.getStatus(THREAD).kind === 'generating');
      const answer = harness.getAgentResponse(THREAD);
      await send('n', 'interrupt');
      await sent;
      await until(() => events.length >= 2);
      await harness.waitForIdle();
      expect(events).toEqual([
        'turn_started m,n',
        'turn_parked',
      ]);
      expect((await answer).parked).toBeDefined();
    });
  });

  describe(`the response of a message set aside behind another host's parked turn, on ${kind}`, () => {
    const setAside = async () => {
      const storage = make();
      const parked = hostOn(storage, 'person');
      await parked.send('m');
      await until(
        async () => (await parked.harness.getStoredThread('t'))?.turn?.parked !== undefined,
      );
      await parked.harness.waitForIdle();
      const here = hostOn(storage, 'abort');
      await here.send('n');
      await here.harness.waitForIdle();
      return {
        parked,
        here,
        answer: answerOf(here.harness),
      };
    };
    const DROPPED = [
      'turn_started n',
      'turn_aborted cancelled',
    ];

    it('is cancelled once this host closes, and the message stays for another', async () => {
      const { here, answer } = await setAside();
      await here.harness.close();
      expect(await answer).toBe('cancelled');
      expect(here.events).toEqual(DROPPED);
      expect((await here.harness.getStoredThread('t'))?.messages).toEqual([
        {
          id: 'n',
          status: 'waiting',
        },
      ]);
    });

    it('is cancelled once this host forgets the thread', async () => {
      const { here, answer } = await setAside();
      await here.harness.forget(THREAD);
      expect(await answer).toBe('cancelled');
      expect(here.events).toEqual(DROPPED);
    });

    it('is cancelled at the next wake once another host dropped it', async () => {
      const { parked, here, answer } = await setAside();
      await parked.harness.forget(THREAD);
      await here.harness.wake();
      expect(await answer).toBe('cancelled');
      expect(here.events).toEqual(DROPPED);
    });

    it('is still waited for at a wake that finds it kept', async () => {
      const { here, answer } = await setAside();
      await here.harness.wake();
      expect(
        await Promise.race([
          answer,
          Bun.sleep(30).then(() => 'waiting'),
        ]),
      ).toBe('waiting');
      expect(here.events).toEqual([]);
      await here.harness.close();
      await answer;
    });
  });
}
