/**
 * A message kept in storage behind a turn, as another message or its own second delivery
 * comes (spec 23 § A message for a parked thread).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Context, ContextData, DeliveryMode, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { flowFrom } from '../../src/builders/flow-source';
import { runCode } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { holding, runToEnd } from './_delivery';
import type { Saved } from './_two-holds';
import {
  allow,
  as,
  durable,
  LEASED,
  park,
  sentTexts,
  settle,
  stopServers,
  THREAD,
  twoHolds,
  within,
  writing,
} from './_two-holds';
import { gated } from './_worker';

const RECORD = 'session:t';

const ParkedSchema = z.object({
  turn: z.object({
    parked: z.object({}),
  }),
});

afterEach(stopServers);

describe('a message sent again as its host closes out its parked turn', () => {
  for (const isReplaced of [
    false,
    true,
  ]) {
    const what = isReplaced
      ? 'runs, as another host has taken that turn off the record'
      : 'goes with that turn, which is there';
    it(what, async () => {
      const storage = durable();
      const { server, open } = twoHolds();
      const harness = open(storage);
      let isSent = false;
      harness.onWakeTimeChange(async () => {
        const record = await storage.get<{
          turn?: {
            parked?: unknown;
          };
        }>(RECORD);
        if (isSent || !record?.turn?.parked) {
          return;
        }
        isSent = true;
        if (isReplaced) {
          await storage.set(RECORD, {
            ...record,
            turn: undefined,
          });
        }
        await harness.execute('start', {
          ...THREAD,
          messageId: 'start',
        });
        if (isReplaced) {
          await harness.execute('later', {
            ...THREAD,
            messageId: 'later',
          });
        }
      });
      await harness.execute('start', {
        ...THREAD,
        messageId: 'start',
      });
      await within(harness.waitForIdle(), 'the thread');
      expect(isSent).toBe(true);
      expect(server.rounds).toHaveLength(isReplaced ? 2 : 1);
      // In the order sent.
      expect(sentTexts(server)).toEqual(
        isReplaced
          ? [
              'start',
              'later',
            ]
          : [
              'start',
            ],
      );
    });
  }
});

it('messages run in the order kept behind one of a turn that goes as they wait for it', async () => {
  const { server, open } = twoHolds();
  const storage = durable();
  let hasTheirs = false;
  let isGone = false;
  const harness = open(
    writing(storage, async (key) => {
      const record = await storage.get<
        Saved & {
          done?: unknown[];
        }
      >(RECORD);
      if (key !== RECORD || hasTheirs || record?.turn || !record?.done?.length) {
        return;
      }
      hasTheirs = true;
      // Another host's turn has the message, and was decided.
      await storage.set(RECORD, {
        ...record,
        turn: {
          executionId: 'theirs',
          messageIds: [
            'theirs',
          ],
          answerReady: true,
        },
      });
    }),
    1e4,
    {
      turnOptions: async () => {
        const record = await storage.get<{
          steers?: unknown[];
        }>(RECORD);
        if (hasTheirs && !isGone) {
          isGone = true;
          // This host has kept `one` by now. The other keeps `two`, and its turn goes.
          await storage.set(RECORD, {
            ...record,
            turn: undefined,
            steers: [
              ...(record?.steers ?? []),
              {
                id: 'two',
                input: 'two',
                deliveryMode: 'next-turn',
                enqueuedAt: 1,
              },
            ],
          });
        }
        return {};
      },
    },
  );
  await harness.execute('start', as('start'));
  await holding(harness);
  await harness.execute('theirs', as('theirs'));
  await harness.execute('one', as('one'));
  await runToEnd(harness);
  expect(isGone).toBe(true);
  expect(sentTexts(server)).toEqual([
    'start',
    'theirs',
    'one',
    'two',
  ]);
});

describe('a message kept behind a turn', () => {
  it('runs once when it is delivered again as the turn is resumed', async () => {
    let raced = 0;
    for (let at = 1; at <= 40; at += 1) {
      const { server, open } = twoHolds();
      const storage = durable();
      let reads = 0;
      let isResuming = false;
      let again: Promise<void> | undefined;
      const adapter: StorageAdapter = {
        ...storage,
        getMany: undefined,
        async get<T>(key: string) {
          const value = await storage.get<T>(key);
          reads += isResuming && key === RECORD ? 1 : 0;
          if (reads === at && !again) {
            again = send();
          }
          await Bun.sleep(0);
          return value;
        },
      };
      const harness = open(adapter);
      const send = () =>
        harness.execute('later', {
          ...THREAD,
          messageId: 'later',
        });
      await park(harness);
      await send();
      isResuming = true;
      await harness.execute(
        [
          allow('a'),
          allow('b'),
        ],
        THREAD,
      );
      await within(harness.waitForIdle(), `the thread (${at})`);
      if (!again) {
        break;
      }
      raced += 1;
      await again;
      await harness.waitForIdle();
      expect([
        at,
        ...sentTexts(server),
      ]).toEqual([
        at,
        'start',
        'later',
      ]);
    }
    expect(raced).toBeGreaterThan(5);
  }, 2e4);

  for (const [sent, input] of [
    [
      'later',
      'later',
    ],
    [
      'next',
      'next',
    ],
    [
      'later',
      '',
    ],
  ] as const) {
    it(`is not lost with the turn of a host that died, when ${sent} comes again as '${input}'`, async () => {
      const storage = durable();
      await storage.set(RECORD, {
        items: [],
        steers: [
          {
            id: 'later',
            input: 'later',
            deliveryMode: 'next-turn',
            enqueuedAt: 1,
          },
        ],
      });
      const heard: string[] = [];
      const hostOn = (adapter: StorageAdapter, run: () => Promise<void>) =>
        new AgentHarness({
          name: 'kept',
          params: {},
          agentGraph: runCode<ContextData, string, string>({
            id: 'flow',
            execute: async (_input, ctx) => {
              await run();
              heard.push(JSON.stringify(ctx.itemLog.items));
              return 'done';
            },
          }),
          environment: {
            storage: {
              adapter,
              lease: {
                ttlMs: 150,
                waitMs: 2e3,
              },
            },
          },
        });
      // One host has the kept message in hand, and has yet to take the lease.
      const waits = Promise.withResolvers<void>();
      const free = Promise.withResolvers<void>();
      const live = hostOn(
        {
          ...storage,
          swap: async (key, prev, next) => {
            if (key === 'turn-lease:t') {
              waits.resolve();
              await free.promise;
            }
            return (await storage.swap?.(key, prev, next)) ?? false;
          },
        },
        async () => {},
      );
      await live.wake(THREAD);
      await waits.promise;
      // Another takes it, with a message of its own, and dies.
      let isDead = false;
      const alive = <T>(work: () => Promise<T>): Promise<T> =>
        isDead ? new Promise<T>(() => {}) : work();
      const runs = Promise.withResolvers<void>();
      const dying = hostOn(
        {
          ...storage,
          swap: (key, prev, next) =>
            alive(async () => (await storage.swap?.(key, prev, next)) ?? false),
          swapGuarded: (write) => alive(async () => (await storage.swapGuarded?.(write)) ?? false),
        },
        async () => {
          runs.resolve();
          await new Promise(() => {});
        },
      );
      await dying.execute('next', {
        ...THREAD,
        messageId: 'next',
      });
      await runs.promise;
      isDead = true;
      await live.execute(input, {
        ...THREAD,
        messageId: sent,
      });
      free.resolve();
      await within(live.waitForIdle(), 'the thread');
      expect(heard).toEqual([
        expect.stringMatching(/later.*next/),
      ]);
    });
  }

  /** Messages behind a turn that waits for a person to settle it. */
  const keep = (storage: StorageAdapter, ...ids: string[]): Promise<void> =>
    storage.set(RECORD, {
      items: [],
      turn: {
        executionId: 'exec-1',
        messageIds: [
          'first',
        ],
        stuck: {
          path: '/x',
          from: '1',
          to: '2',
        },
      },
      steers: ids.map((id) => ({
        id,
        input: id === 'blank' ? '' : id,
        deliveryMode: 'next-turn',
        enqueuedAt: 1,
      })),
    });

  const abandon = (harness: AgentHarness): Promise<void> =>
    harness.execute(
      {
        type: 'noetic:decision',
        action: 'abandon',
      },
      THREAD,
    );

  /** A message whose turn is gone, kept in storage. */
  const leave = async (deliveryMode: DeliveryMode): Promise<StorageAdapter> => {
    const storage = durable();
    await storage.set(RECORD, {
      items: [],
      steers: [
        {
          id: 'later',
          input: 'later',
          deliveryMode,
          enqueuedAt: 1,
        },
      ],
    });
    return storage;
  };
  const sendAgain = (harness: AgentHarness, deliveryMode: DeliveryMode): Promise<void> =>
    harness.execute('later', {
      ...THREAD,
      messageId: 'later',
      deliveryMode,
    });
  /** Storage whose lease is not to be had before `free`. */
  const stalling = (storage: StorageAdapter) => {
    const waits = Promise.withResolvers<void>();
    const free = Promise.withResolvers<void>();
    const adapter: StorageAdapter = {
      ...storage,
      swap: async (key, prev, next) => {
        if (key === 'turn-lease:t') {
          waits.resolve();
          await free.promise;
        }
        return (await storage.swap?.(key, prev, next)) ?? false;
      },
    };
    return {
      adapter,
      waits: waits.promise,
      free: free.resolve,
    };
  };

  for (const mode of [
    'between-rounds',
    'next-item',
  ] as const) {
    it(`is taken once when it comes again as its turn waits for the lease (${mode})`, async () => {
      const { server, open } = twoHolds();
      const { adapter, waits, free } = stalling(await leave(mode));
      const harness = open(adapter);
      await harness.wake(THREAD);
      await within(waits, 'the lease');
      await sendAgain(harness, mode);
      free();
      await within(harness.waitForIdle(), 'the thread');
      expect(sentTexts(server)).toEqual([
        'later',
      ]);
      expect(harness.getQueueSize(THREAD)).toBe(0);
    });

    it(`is taken once when it comes again just after its turn began (${mode})`, async () => {
      const { server, open } = twoHolds();
      const storage = await leave(mode);
      const harness = open(storage);
      let hasCome = false;
      harness.onWakeTimeChange(async () => {
        const record = await storage.get<{
          turn?: unknown;
        }>(RECORD);
        if (record?.turn && !hasCome) {
          hasCome = true;
          void sendAgain(harness, mode);
          await Bun.sleep(20);
        }
      });
      await harness.wake(THREAD);
      await within(harness.waitForIdle(), 'the thread');
      expect(hasCome).toBe(true);
      expect(sentTexts(server)).toEqual([
        'later',
      ]);
    });
  }

  it('is not run again by a copy that came as its turn waited for the lease, when the turn fails', async () => {
    const { adapter, waits, free } = stalling(await leave('next-turn'));
    let runs = 0;
    const harness = new AgentHarness({
      name: 'kept',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'flow',
        execute: async () => {
          runs += 1;
          throw new Error('broken');
        },
      }),
      environment: {
        storage: {
          adapter,
        },
      },
    });
    await harness.wake(THREAD);
    await within(waits, 'the lease');
    await sendAgain(harness, 'next-turn');
    free();
    await within(harness.waitForIdle(), 'the thread');
    expect(runs).toBe(1);
  });

  for (const { mode, again: againMode = mode, next } of [
    {
      mode: 'next-turn',
    },
    {
      mode: 'next-item',
    },
    // Its turn is then that of another message.
    {
      mode: 'next-turn',
      next: 'next',
    },
    {
      mode: 'next-turn',
      again: 'interrupt',
    },
  ] satisfies ReadonlyArray<{
    mode: DeliveryMode;
    again?: DeliveryMode;
    next?: string;
  }>) {
    const how = [
      mode,
      againMode,
      ...(next
        ? [
            next,
          ]
        : []),
    ].join(', then ');
    it(`is taken whenever it comes again as its turn opens (${how})`, async () => {
      let raced = 0;
      for (let at = 1; at <= 60; at += 1) {
        const { server, open } = twoHolds();
        const storage = await leave(mode);
        let operations = 0;
        let again: Promise<void> | undefined;
        const counted = async <T>(work: () => Promise<T>): Promise<T> => {
          operations += 1;
          if (operations === at) {
            again = sendAgain(harness, againMode);
          }
          const value = await work();
          await Bun.sleep(0);
          return value;
        };
        const harness = open({
          ...storage,
          getMany: undefined,
          get: <T>(key: string) => counted(() => storage.get<T>(key)),
          swap: (key, prev, next) =>
            counted(async () => (await storage.swap?.(key, prev, next)) ?? false),
          swapGuarded: (write) =>
            counted(async () => (await storage.swapGuarded?.(write)) ?? false),
        });
        await (next === undefined ? harness.wake(THREAD) : harness.execute(next, THREAD));
        await within(harness.waitForIdle(), `the thread (${at})`);
        if (!again) {
          break;
        }
        raced += 1;
        await again;
        await within(harness.waitForIdle(), `the thread again (${at})`);
        const texts = sentTexts(server);
        if (againMode === 'interrupt') {
          // The turn that it cancels can have been asked about it already.
          expect(texts.at(-1)).toBe('later');
        } else {
          expect([
            at,
            ...texts,
          ]).toEqual([
            at,
            'later',
            ...(next
              ? [
                  next,
                ]
              : []),
          ]);
        }
        expect(harness.getQueueSize(THREAD)).toBe(0);
        expect(await storage.get(RECORD)).toMatchObject({
          steers: [],
        });
      }
      expect(raced).toBeGreaterThan(5);
    }, 2e4);
  }

  for (const [kind, limited] of [
    [
      'swap',
      {
        swapGuarded: undefined,
      },
    ],
    [
      'swapGuarded',
      {},
    ],
  ] as const) {
    const hostOn = (
      adapter: StorageAdapter,
      run: (heard: string, ctx: Context<ContextData>) => Promise<void>,
    ): AgentHarness =>
      new AgentHarness({
        name: 'kept',
        params: {},
        agentGraph: runCode<ContextData, string, string>({
          id: 'flow',
          execute: async (_input, ctx) => {
            await run(JSON.stringify(ctx.itemLog.items), ctx);
            return 'done';
          },
        }),
        environment: {
          storage: {
            adapter,
            lease: {
              ttlMs: 150,
              waitMs: 2e3,
            },
          },
        },
      });

    it(`runs once when another host's turn took it and was interrupted (${kind})`, async () => {
      const storage: StorageAdapter = {
        ...durable(),
        ...limited,
      };
      await keep(storage, 'later');
      const waits = Promise.withResolvers<void>();
      const free = Promise.withResolvers<void>();
      const again: string[] = [];
      const late = hostOn(
        {
          ...storage,
          swap: async (key, prev, next) => {
            const record = await storage.get<{
              turn?: unknown;
            }>(RECORD);
            if (key === 'turn-lease:t' && !record?.turn) {
              waits.resolve();
              await free.promise;
            }
            return (await storage.swap?.(key, prev, next)) ?? false;
          },
        },
        async (heard) => {
          again.push(heard);
        },
      );
      const events: string[] = [];
      const watch = async (): Promise<void> => {
        for await (const { type } of late.getFullStream(THREAD)) {
          events.push(type);
        }
      };
      void watch();
      // It has the message in hand, and has yet to take the lease.
      await abandon(late);
      await within(waits.promise, 'the lease');
      const taken: string[] = [];
      const runs = Promise.withResolvers<void>();
      const other = hostOn(storage, async (heard, ctx) => {
        taken.push(heard);
        runs.resolve();
        while (taken.length === 1 && !ctx.aborted) {
          await Bun.sleep(1);
        }
        if (ctx.aborted) {
          throw new Error('interrupted');
        }
      });
      await other.execute('next', THREAD);
      await within(runs.promise, 'the turn');
      await other.execute('now', {
        ...THREAD,
        deliveryMode: 'interrupt',
      });
      await within(other.waitForIdle(), 'the interrupt');
      expect(taken[0]).toMatch(/later.*next/);
      expect(taken).toHaveLength(2);
      free.resolve();
      await within(late.waitForIdle(), 'the late host');
      expect(again).toEqual([]);
      // Nothing it was asked to do has failed.
      await Bun.sleep(5);
      expect(events.filter((type) => type.includes('turn_'))).toEqual([]);
    });

    it(`runs without a blank one kept with it (${kind})`, async () => {
      const storage: StorageAdapter = {
        ...durable(),
        ...limited,
      };
      await keep(storage, 'blank', 'later');
      const taken: string[] = [];
      const harness = hostOn(storage, async (heard) => {
        taken.push(heard);
      });
      await abandon(harness);
      await within(harness.waitForIdle(), 'the thread');
      expect(taken).toEqual([
        expect.stringContaining('later'),
      ]);
      expect(await storage.get(RECORD)).toMatchObject({
        steers: [],
      });
    });
  }

  it('runs after an interrupt that replaces the turn, in a turn of its own', async () => {
    const { server, open } = twoHolds();
    const harness = open(durable());
    await park(harness);
    await harness.execute('later', THREAD);
    await harness.execute('now', {
      ...THREAD,
      deliveryMode: 'interrupt',
    });
    await within(harness.waitForIdle(), 'the interrupt');
    const texts = sentTexts(server);
    expect(texts).toContain('now');
    expect(texts).not.toContain('later');
    await harness.execute(
      [
        allow('a'),
        allow('b'),
      ],
      THREAD,
    );
    await within(harness.waitForIdle(), 'the thread');
    expect(sentTexts(server).at(-1)).toBe('later');
  });

  it('runs in front of the next message with the options of that one', async () => {
    const storage = durable();
    await storage.set(RECORD, {
      items: [],
      steers: [
        {
          id: 'older',
          input: 'older',
          deliveryMode: 'next-turn',
          enqueuedAt: 1,
          resourceId: 'theirs',
        },
      ],
    });
    const seen: unknown[] = [];
    const harness = new AgentHarness({
      name: 'kept',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'flow',
        execute: async (_input, ctx) => {
          seen.push([
            ctx.resourceId,
            JSON.stringify(ctx.itemLog.items),
          ]);
          return 'done';
        },
      }),
      environment: {
        storage: {
          adapter: storage,
        },
      },
    });
    await harness.execute('newer', {
      ...THREAD,
      resourceId: 'ours',
    });
    await harness.waitForIdle();
    expect(seen).toEqual([
      [
        'ours',
        expect.stringMatching(/older.*newer/),
      ],
    ]);
  });

  for (const [kind, limited] of [
    [
      'none',
      {
        swap: undefined,
        swapGuarded: undefined,
      },
    ],
    [
      'swap',
      {
        swapGuarded: undefined,
      },
    ],
    [
      'swapGuarded',
      {},
    ],
  ] as const) {
    /** A thread at rest that keeps `kept`, and has answered `old`. */
    const atRest = async (
      kept: ReadonlyArray<{
        id: string;
        input?: string;
        deliveryMode?: DeliveryMode;
        resourceId?: string;
      }>,
    ): Promise<StorageAdapter> => {
      const storage: StorageAdapter = {
        ...durable(),
        ...limited,
      };
      await storage.set(RECORD, {
        items: [],
        done: [
          {
            messageIds: [
              'old',
            ],
            text: 'done',
            executionId: 'exec-0',
          },
        ],
        steers: kept.map((message) => ({
          input: message.id,
          deliveryMode: 'next-turn',
          enqueuedAt: 1,
          ...message,
        })),
      });
      return storage;
    };
    /** A host whose turns say what the record had as they ran. */
    const watched = (storage: StorageAdapter, adapter = storage, isStuck = false) => {
      const turns: unknown[] = [];
      const harness = new AgentHarness({
        name: 'kept',
        params: {},
        // A flow with a source: a turn stores it under its execution.
        agentGraph: flowFrom('flow', () =>
          runCode<ContextData, string, string>({
            id: 'flow',
            execute: async (_input, ctx) => {
              const record = await storage.get<{
                turn?: {
                  messageIds: string[];
                };
                steers?: Array<{
                  id: string;
                }>;
              }>(RECORD);
              turns.push({
                took: record?.turn?.messageIds,
                left: record?.steers?.map(({ id }) => id) ?? [],
                resourceId: ctx.resourceId,
              });
              if (isStuck) {
                await new Promise(() => {});
              }
              return 'done';
            },
          }),
        ),
        environment: {
          storage: {
            adapter,
          },
        },
      });
      return {
        harness,
        turns,
      };
    };

    for (const [what, kept] of [
      [
        'was answered by a finished turn',
        {
          id: 'old',
        },
      ],
      [
        'was a steer of a finished turn',
        {
          id: 'old',
          deliveryMode: 'between-rounds',
        },
      ],
      [
        'has nothing in it',
        {
          id: 'blank',
          input: '',
        },
      ],
    ] as const) {
      for (const deliveryMode of [
        'next-turn',
        'interrupt',
      ] as const) {
        it(`leaves storage as the next turn begins, not run, when it ${what} (${kind}, ${deliveryMode})`, async () => {
          const { harness, turns } = watched(
            await atRest([
              kept,
            ]),
          );
          await harness.execute('next', {
            ...THREAD,
            messageId: 'next',
            deliveryMode,
          });
          await within(harness.waitForIdle(), 'the thread');
          expect(turns).toEqual([
            expect.objectContaining({
              took: [
                'next',
              ],
              left: [],
            }),
          ]);
        });
      }
    }

    if (kind === 'none') {
      continue;
    }
    for (const deliveryMode of [
      'next-turn',
      'between-rounds',
    ] as const) {
      it(`keeps its place when it comes again behind a newer one (${kind}, ${deliveryMode})`, async () => {
        const storage = await atRest([
          {
            id: 'later',
            deliveryMode,
            resourceId: 'theirs',
          },
          {
            id: 'last',
          },
        ]);
        // Another host has the thread, for a little longer than it takes to give one message up.
        await storage.set('turn-lease:t', {
          term: 1,
          holder: 'other',
          heldUntil: Date.now() + 100,
        });
        const { harness, turns } = watched(storage);
        const send = (
          id: string,
          resourceId: string,
          mode: DeliveryMode = 'next-turn',
        ): Promise<void> =>
          harness.execute(id, {
            ...THREAD,
            messageId: id,
            resourceId,
            deliveryMode: mode,
          });
        const sent = [
          send('given up', 'theirs'),
        ];
        await Bun.sleep(10);
        sent.push(send('newer', 'ours'), send('later', 'theirs', deliveryMode));
        await Bun.sleep(10);
        await harness.abort(THREAD);
        await Promise.all(sent);
        await within(harness.waitForIdle(), 'the thread');
        expect(turns).toEqual([
          {
            took: [
              'later',
              'last',
              'newer',
            ],
            left: [],
            resourceId: 'ours',
          },
        ]);
        expect(harness.getQueueSize(THREAD)).toBe(0);
      });
    }

    for (const how of [
      'by a new message',
      'by a new message that is given up',
      'by a wake',
    ] as const) {
      // Such storage leaves it for the next message to bring.
      if (how === 'by a wake' && kind === 'swap') {
        continue;
      }
      it(`is not run by a turn that finds it gone as it begins, brought ${how} (${kind})`, async () => {
        const storage = await atRest([
          {
            id: 'later',
          },
        ]);
        let isGone = false;
        /** Another host takes the message just before the turn is on record. */
        const take = async (next: unknown): Promise<void> => {
          if (isGone || !JSON.stringify(next).includes('"turn":{')) {
            return;
          }
          isGone = true;
          if (how === 'by a new message that is given up') {
            void harness.abort(THREAD);
          }
          await storage.set(RECORD, {
            ...(await storage.get<object>(RECORD)),
            steers: [],
          });
        };
        const { harness, turns } = watched(storage, {
          ...storage,
          swap: async (key, prev, next) => {
            await take(next);
            return (await storage.swap?.(key, prev, next)) ?? false;
          },
          swapGuarded:
            storage.swapGuarded &&
            (async (write) => {
              await take(write.next);
              return (await storage.swapGuarded?.(write)) ?? false;
            }),
        });
        await (how === 'by a wake'
          ? harness.wake(THREAD)
          : harness.execute('next', {
              ...THREAD,
              messageId: 'next',
            }));
        await within(harness.waitForIdle(), 'the thread');
        expect(isGone).toBe(true);
        expect(turns).toEqual(
          how === 'by a new message'
            ? [
                expect.objectContaining({
                  took: [
                    'next',
                  ],
                }),
              ]
            : [],
        );
      });
    }

    it(`is not dropped by a turn that drops kept steers while its sender waits here (${kind})`, async () => {
      const storage = await atRest([]);
      const { harness, turns } = watched(storage);
      await keep(storage);
      const steer = (id: string): Promise<void> =>
        harness.execute(id, {
          ...THREAD,
          messageId: id,
          deliveryMode: 'between-rounds',
        });
      await steer('here');
      const isKept = async (): Promise<boolean> => {
        const kept = await storage.get<{
          steers?: Array<{
            id: string;
          }>;
        }>(RECORD);
        return kept?.steers?.some(({ id }) => id === 'here') === true;
      };
      // `execute()` resolves before the record has it, and what is written below must not undo that.
      for (let look = 0; look < 200 && !(await isKept()); look += 1) {
        await Bun.sleep(1);
      }
      // The turn goes, and leaves this steer behind, and one of a host that is gone.
      const record = await storage.get<{
        steers?: object[];
      }>(RECORD);
      await storage.set(RECORD, {
        ...record,
        turn: undefined,
        steers: [
          ...(record?.steers ?? []),
          {
            id: 'there',
            input: 'there',
            deliveryMode: 'between-rounds',
            enqueuedAt: Date.now(),
          },
        ],
      });
      await storage.set('turn-lease:t', {
        term: 1,
        holder: 'other',
        heldUntil: Date.now() + 100,
      });
      const next = harness.execute('next', {
        ...THREAD,
        messageId: 'next',
        keptSteers: 'drop',
      });
      await next;
      await within(harness.waitForIdle(), 'the thread');
      expect(turns[0]).toMatchObject({
        took: [
          'next',
        ],
        left: [
          'here',
        ],
      });
      const { messages = [] } = (await harness.getStoredThread('t')) ?? {};
      expect(
        Object.fromEntries(
          messages.map(({ id, status }) => [
            id,
            status,
          ]),
        ),
      ).toMatchObject({
        here: 'answered',
        next: 'answered',
        there: 'dropped',
      });
    });

    for (const [how, own] of [
      [
        'to start the turn that drops kept steers',
        true,
      ],
      [
        'as a turn that drops kept steers waits for the lease',
        false,
      ],
    ] as const) {
      it(`is not said to be dropped when it comes again ${how} (${kind})`, async () => {
        const storage = await atRest([
          {
            id: 'later',
            deliveryMode: 'between-rounds',
          },
        ]);
        await storage.set('turn-lease:t', {
          term: 1,
          holder: 'other',
          heldUntil: Date.now() + 100,
        });
        const { harness, turns } = watched(storage);
        const events: string[] = [];
        const watch = async (): Promise<void> => {
          for await (const { type } of harness.getFullStream(THREAD)) {
            events.push(type);
          }
        };
        void watch();
        const sent = [
          own
            ? undefined
            : harness.execute('next', {
                ...THREAD,
                messageId: 'next',
                keptSteers: 'drop',
              }),
        ];
        await Bun.sleep(10);
        sent.push(
          harness.execute('later', {
            ...THREAD,
            messageId: 'later',
            deliveryMode: 'between-rounds',
            keptSteers: own ? 'drop' : undefined,
          }),
        );
        await Promise.all(sent);
        await within(harness.waitForIdle(), 'the thread');
        await Bun.sleep(5);
        expect(events.some((type) => type.endsWith('turn_started'))).toBe(true);
        expect(events.filter((type) => type.endsWith('steer_dropped'))).toEqual([]);
        expect(turns.map((turn) => JSON.stringify(turn)).join()).toContain('later');
      });
    }

    /** Another host has the thread, for a little longer than it takes to set up what comes then. */
    const holdElsewhere = (storage: StorageAdapter): Promise<void> =>
      storage.set('turn-lease:t', {
        term: 1,
        holder: 'other',
        heldUntil: Date.now() + 100,
      });
    const dropped = (harness: AgentHarness): string[] => {
      const ids: string[] = [];
      const watch = async (): Promise<void> => {
        for await (const event of harness.getFullStream(THREAD)) {
          if (event.type.endsWith('steer_dropped')) {
            ids.push(JSON.stringify(event));
          }
        }
      };
      void watch();
      return ids;
    };
    /** `storage`, with `change` run after each write of the lease that lets it go. */
    const onRelease = (storage: StorageAdapter, change: () => Promise<void>): StorageAdapter => {
      const isRelease = (key: string, next: unknown): boolean =>
        key === 'turn-lease:t' && JSON.stringify(next).includes('"heldUntil":0');
      return {
        ...storage,
        swap: async (key, prev, next) => {
          const saved = (await storage.swap?.(key, prev, next)) ?? false;
          if (isRelease(key, next)) {
            await change();
          }
          return saved;
        },
      };
    };

    it(`runs after all when it came again with another message, and its decided turn is replaced (${kind})`, async () => {
      const storage = await atRest([]);
      await storage.set(RECORD, {
        ...(await storage.get<object>(RECORD)),
        turn: {
          executionId: 'exec-1',
          messageIds: [
            'ask',
          ],
          answerReady: true,
        },
      });
      await holdElsewhere(storage);
      const { harness, turns } = watched(
        storage,
        onRelease(storage, async () => {
          const record = await storage.get<{
            turn?: {
              executionId: string;
            };
            steers?: unknown[];
          }>(RECORD);
          if (record?.turn?.executionId === 'exec-1' && record.steers?.length) {
            await storage.set(RECORD, {
              ...record,
              turn: undefined,
            });
          }
        }),
      );
      const send = (id: string): Promise<void> =>
        harness.execute(id, {
          ...THREAD,
          messageId: id,
        });
      const sent = [
        send('given up'),
      ];
      await Bun.sleep(10);
      sent.push(send('ask'), send('say'));
      await Bun.sleep(10);
      await harness.abort(THREAD);
      await Promise.all(sent);
      await within(harness.waitForIdle(), 'the thread');
      expect(turns).toEqual([
        expect.objectContaining({
          took: [
            'ask',
            'say',
          ],
        }),
      ]);
    });

    it(`keeps its place, a steer that comes again with a word to drop kept steers (${kind})`, async () => {
      const { harness, turns } = watched(
        await atRest([
          {
            id: 'later',
            deliveryMode: 'between-rounds',
          },
          {
            id: 'last',
          },
        ]),
      );
      await harness.execute('later', {
        ...THREAD,
        messageId: 'later',
        deliveryMode: 'between-rounds',
        keptSteers: 'drop',
      });
      await within(harness.waitForIdle(), 'the thread');
      expect(turns).toEqual([
        expect.objectContaining({
          took: [
            'later',
            'last',
          ],
        }),
      ]);
    });

    it(`lends no option to the turn of a message that came without it (${kind})`, async () => {
      const { harness, turns } = watched(
        await atRest([
          {
            id: 'later',
            resourceId: 'theirs',
          },
        ]),
      );
      await harness.execute('next', {
        ...THREAD,
        messageId: 'next',
      });
      await within(harness.waitForIdle(), 'the thread');
      expect(turns).toEqual([
        {
          took: [
            'later',
            'next',
          ],
          left: [],
          resourceId: undefined,
        },
      ]);
    });

    it(`runs for its own resource when the turn before it is abandoned for another (${kind})`, async () => {
      const storage = await atRest([]);
      await keep(storage, 'later');
      const { harness, turns } = watched(storage);
      await harness.execute(
        {
          type: 'noetic:decision',
          action: 'abandon',
        },
        {
          ...THREAD,
          resourceId: 'theirs',
        },
      );
      await within(harness.waitForIdle(), 'the thread');
      expect(turns).toEqual([
        {
          took: [
            'later',
          ],
          left: [],
          resourceId: undefined,
        },
      ]);
    });

    it(`goes without a word when it is blank and no steer (${kind})`, async () => {
      const storage = await atRest([
        {
          id: 'blank',
          input: '',
        },
      ]);
      const { harness, turns } = watched(storage);
      const events = dropped(harness);
      await harness.execute('next', THREAD);
      await within(harness.waitForIdle(), 'the thread');
      // The same, as the messages that a turn left behind.
      await keep(storage, 'blank', 'later');
      await abandon(harness);
      await within(harness.waitForIdle(), 'the thread');
      await Bun.sleep(5);
      expect(turns).toHaveLength(2);
      expect(events).toEqual([]);
    });

    for (const isAborted of [
      false,
      true,
    ]) {
      const what = isAborted
        ? 'does not start one if it is given up meanwhile'
        : 'starts one and leaves no flow of the first behind';
      it(`is gone as its turn begins: the message sent with it ${what} (${kind})`, async () => {
        const storage = await atRest([
          {
            id: 'later',
          },
        ]);
        let isGone = false;
        let aborted: Promise<unknown> | undefined;
        const adapter = onRelease(storage, async () => {
          if (isAborted && isGone && !aborted) {
            aborted = harness.abort(THREAD);
            await Bun.sleep(5);
          }
        });
        const { harness, turns } = watched(storage, {
          ...adapter,
          swap: async (key, prev, next) => {
            if (!isGone && JSON.stringify(next).includes('"turn":{')) {
              isGone = true;
              await storage.set(RECORD, {
                ...(await storage.get<object>(RECORD)),
                steers: [],
              });
            }
            return (await adapter.swap?.(key, prev, next)) ?? false;
          },
        });
        await harness.execute('next', {
          ...THREAD,
          messageId: 'next',
        });
        await within(harness.waitForIdle(), 'the thread');
        await aborted;
        expect(isGone).toBe(true);
        expect(turns).toHaveLength(isAborted ? 0 : 1);
        await harness.forget(THREAD);
        const flows = (await storage.list?.('execution:'))?.filter((key) => key.endsWith(':flow'));
        expect(flows).toEqual([]);
      });
    }

    /** A host that died in a turn of `ids`, with nobody else on the thread. */
    const diedIn = async (...ids: string[]): Promise<StorageAdapter> => {
      const storage = await atRest([]);
      await holdElsewhere(storage);
      const { harness, turns } = watched(storage, storage, true);
      const send = (id: string): void => {
        void harness.execute(id, {
          ...THREAD,
          messageId: id,
        });
      };
      send('given up');
      await Bun.sleep(10);
      for (const id of ids) {
        send(id);
      }
      await Bun.sleep(10);
      void harness.abort(THREAD);
      while (turns.length === 0) {
        await Bun.sleep(5);
      }
      const lease = await storage.get<object>('turn-lease:t');
      await storage.set('turn-lease:t', {
        ...lease,
        holder: 'dead',
        heldUntil: Date.now() + 100,
      });
      return storage;
    };

    if (kind === 'swapGuarded') {
      for (const [how, mark] of [
        [
          'decided',
          {
            answerReady: true,
          },
        ],
        [
          'parked',
          {
            parked: {},
          },
        ],
        [
          'cut off',
          {},
        ],
      ] as const) {
        it(`runs with one that was sent again after its ${how} turn was aborted`, async () => {
          const storage = await diedIn('ask', 'more');
          const record = await storage.get<{
            turn: {
              executionId: string;
            };
          }>(RECORD);
          assert(record);
          await storage.set(RECORD, {
            ...record,
            turn: {
              ...record.turn,
              ...mark,
              // What the abort left: the turn is given up, and nothing was sent since.
              sentAgain: [],
            },
          });
          await storage.set('turn-lease:t', {
            ...(await storage.get<object>('turn-lease:t')),
            cancelled: {
              executionId: record.turn.executionId,
            },
          });
          const { harness, turns } = watched(storage);
          const send = (id: string): Promise<void> =>
            harness.execute(id, {
              ...THREAD,
              messageId: id,
            });
          const sent = [
            send('given up too'),
          ];
          await Bun.sleep(10);
          sent.push(send('ask'), send('say'));
          await Bun.sleep(10);
          await harness.abort(THREAD);
          await Promise.all(sent);
          await within(harness.waitForIdle(), 'the thread');
          expect(turns).toEqual([
            expect.objectContaining({
              took: [
                'ask',
                'say',
              ],
            }),
          ]);
        });
      }
    }

    it(`waits behind the whole turn that had it, when only that one comes again with another (${kind})`, async () => {
      const storage = await diedIn('ask', 'more');
      const record = await storage.get<{
        turn: object;
      }>(RECORD);
      await storage.set(RECORD, {
        ...record,
        turn: {
          ...record?.turn,
          answerReady: true,
        },
      });
      const { harness, turns } = watched(storage);
      const send = (id: string): Promise<void> =>
        harness.execute(id, {
          ...THREAD,
          messageId: id,
        });
      const sent = [
        send('given up too'),
      ];
      await Bun.sleep(10);
      sent.push(send('ask'), send('say'));
      await Bun.sleep(10);
      await harness.abort(THREAD);
      await Promise.all(sent);
      await within(harness.waitForIdle(), 'the thread');
      expect(turns).toEqual([
        expect.objectContaining({
          took: [
            'ask',
            'more',
          ],
          left: [
            'say',
          ],
        }),
        expect.objectContaining({
          took: [
            'say',
          ],
        }),
      ]);
    });

    it(`leaves the flow of a turn that is told to restart as it is resumed (${kind})`, async () => {
      const storage = await diedIn('ask');
      let isTold = false;
      const tell = async (key: string): Promise<void> => {
        // The first write of the record is the one that begins the turn.
        if (isTold || key !== RECORD) {
          return;
        }
        isTold = true;
        const record = await storage.get<{
          turn: object;
        }>(RECORD);
        await storage.set(RECORD, {
          ...record,
          turn: {
            ...record?.turn,
            restart: true,
          },
        });
      };
      const { harness, turns } = watched(storage, {
        ...storage,
        swap: async (key, prev, next) => {
          await tell(key);
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
      });
      await Bun.sleep(110);
      await harness.execute('ask', {
        ...THREAD,
        messageId: 'ask',
      });
      await within(harness.waitForIdle(), 'the thread');
      expect(isTold).toBe(true);
      expect(turns).toEqual([]);
      const keys = await storage.list?.('execution:');
      expect(keys?.filter((key) => key.endsWith(':flow'))).toHaveLength(1);
    });
  }
});

interface Kept {
  steers?: ReadonlyArray<unknown>;
}

for (const { kind, make } of LEASED) {
  describe(`getAgentResponse() for a message set aside behind another host's turn (${kind})`, () => {
    /** `host` has sent `later`, which waited for the lease until the turn of `other` parked. */
    async function setAside(deliveryMode: DeliveryMode, isKept?: () => Promise<void>) {
      const storage = make();
      const { open, server } = twoHolds();
      const parks = Promise.withResolvers<void>();
      const other = open(
        gated(storage, async (_key, next) => {
          if (JSON.stringify(next)?.includes('"parked"')) {
            await parks.promise;
          }
        }),
      );
      const keptIds = async (): Promise<string> =>
        JSON.stringify((await storage.get<Kept>(RECORD))?.steers ?? []);
      const host: AgentHarness = open(
        gated(storage, async () => {
          // Its delivery is over, so the lease is free.
          const isIdle = isKept !== undefined && host.getStatus(THREAD).kind === 'idle';
          if (isIdle && (await keptIds()).includes('later')) {
            await isKept();
          }
        }),
      );
      const started = other.execute('start', as('start'));
      while ((await other.pending(THREAD)).length < 2) {
        await Bun.sleep(1);
      }
      const sent = host.execute('later', as('later', deliveryMode));
      await settle();
      let isSettled = false;
      const asked = host.getAgentResponse(THREAD).then(
        ({ text }) => text,
        (error: unknown) => String(error),
      );
      void asked.finally(() => {
        isSettled = true;
      });
      parks.resolve();
      await started;
      await within(other.waitForIdle(), 'the other host');
      return {
        host,
        other,
        server,
        sent,
        asked,
        isSettled: () => isSettled,
      };
    }

    it('waits for the turn that a steer wakes', async () => {
      const { sent, asked, server } = await setAside('between-rounds');
      await sent;
      expect(await within(asked, 'the answer')).toBe('done');
      expect(sentTexts(server)).toContain('later');
    });

    it('waits for a turn of its own, and not for good', async () => {
      const { host, other, sent, asked, server, isSettled } = await setAside('next-turn');
      await sent;
      await within(host.waitForIdle(), 'the host');
      await settle();
      expect(isSettled()).toBe(false);
      let isLateSettled = false;
      const late = host.getAgentResponse(THREAD).finally(() => {
        isLateSettled = true;
      });
      await settle();
      expect(isLateSettled).toBe(false);
      await host.execute(
        [
          allow('a'),
          allow('b'),
        ],
        THREAD,
      );
      await within(host.waitForIdle(), 'the thread');
      await within(other.waitForIdle(), 'the other host');
      expect(await within(asked, 'the answer')).toBe('done');
      expect((await within(late, 'the late answer')).text).toBe('done');
      expect(sentTexts(server).at(-1)).toBe('later');
    });

    it('has the answer that the other host gave to a steer', async () => {
      const kept = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      // The host gets no further, and does not wake the turn, before the other has answered.
      const { other, sent, asked, server } = await setAside('between-rounds', () => {
        kept.resolve();
        return gate.promise;
      });
      await within(kept.promise, 'the steer');
      await other.execute(
        [
          allow('a'),
          allow('b'),
        ],
        THREAD,
      );
      await within(other.waitForIdle(), 'the other host');
      expect(JSON.stringify(server.rounds.at(-1)?.input)).toContain('later');
      gate.resolve();
      await sent;
      expect(await within(asked, 'the answer')).toBe('done');
    });
  });
}

describe('a queued message sent again as an interrupt while the turn ahead of it parks', () => {
  for (const { kind, make } of LEASED) {
    it(`runs once when the park is not stored (${kind})`, async () => {
      const { server, open } = twoHolds();
      let sent: Promise<void> | undefined;
      const harness: AgentHarness = open(
        gated(make(), async (key, next) => {
          if (sent || key !== RECORD || !ParkedSchema.safeParse(next).success) {
            return;
          }
          // The turn has taken the queue to store it with the park.
          sent = harness.execute('later', as('later', 'interrupt'));
          await settle();
          throw new Error('storage is out');
        }),
      );
      await Promise.all([
        harness.execute('start', as('start')),
        harness.execute('later', as('later')),
      ]);
      await harness.getAgentResponse(THREAD).catch(() => undefined);
      await within(sent ?? expect.unreachable(), 'the interrupt');
      await within(harness.waitForIdle(), 'the thread');
      expect(sentTexts(server).filter((text) => text === 'later')).toHaveLength(1);
    });
  }
});
