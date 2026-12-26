/**
 * An `interrupt` that lands while a turn is still opening keeps that turn's messages
 * (spec 08 § Delivery Modes).
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  CallModelRequest,
  ContextData,
  DeliveryMode,
  LLMResponse,
  StorageAdapter,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { startFakeOpenRouter, textOnlyResponse } from '../_helpers';
import { until } from './_counted';
import { textOf } from './_items';
import { gated, leaseElsewhere, storageOf, THREAD, waitingAt } from './_worker';

//#region Helpers

const INTERRUPT = {
  ...THREAD,
  deliveryMode: 'interrupt' as const,
};

interface Setup {
  readonly harness: AgentHarness;
  readonly requests: CallModelRequest[];
  /** The message ids of each turn that started. */
  readonly turns: string[][];
  readonly events: string[];
}

function open(storage?: StorageAdapter, onCall?: () => Promise<void>): Setup {
  const requests: CallModelRequest[] = [];
  const harness = new AgentHarness({
    name: 'opening',
    params: {},
    ...(storage
      ? {
          environment: {
            storage: {
              adapter: storage,
              lease: {
                holder: 'here',
              },
            },
          },
        }
      : {}),
    agentGraph: callModel<ContextData, string, string>({
      id: 'answer',
      model: 'test/model',
    }),
    _testCallModel: async (request: CallModelRequest): Promise<LLMResponse> => {
      requests.push({
        ...request,
        items: [
          ...request.items,
        ],
      });
      await onCall?.();
      return textOnlyResponse('ok');
    },
  });
  const turns: string[][] = [];
  const events: string[] = [];
  const listen = async (): Promise<void> => {
    for await (const event of harness.getFullStream(THREAD)) {
      const type = event.type.split(':').at(-1) ?? '';
      if (!type.startsWith('turn_')) {
        continue;
      }
      events.push(type);
      if (type === 'turn_started') {
        turns.push(
          frameworkCast<{
            data: {
              messageIds: string[];
            };
          }>(event).data.messageIds,
        );
      }
    }
  };
  void listen();
  return {
    harness,
    requests,
    turns,
    events,
  };
}

/** Every message sent that the last model call saw, in order. */
function seen({ requests }: Setup): string[] {
  const last = requests.at(-1);
  assert(last);
  return last.items
    .filter((item) => !('role' in item && item.role === 'assistant'))
    .map(textOf)
    .filter((text) => text !== '');
}

/** Storage on which another host, dead or alive, has the thread. */
async function heldStorage(guarded: boolean): Promise<{
  storage: StorageAdapter;
  /** Hand the lease back, with what else its record says. */
  free: (rest?: Record<string, unknown>) => Promise<void>;
  /** Have the other host take it again. */
  take: () => Promise<void>;
}> {
  const storage = storageOf(guarded ? 'guarded' : 'swap');
  const take = (): Promise<void> => leaseElsewhere(storage);
  await take();
  return {
    storage,
    take,
    free: (rest) => leaseElsewhere(storage, 0, rest),
  };
}

/** Long enough for a delivery to reach the wait for the lease. */
function settle(): Promise<void> {
  return Bun.sleep(5);
}

/** Wait for a turn that a wake brings back to reach the wait for the lease. */
async function untilOpening(harness: AgentHarness): Promise<void> {
  for (let tries = 0; harness.getStatus(THREAD).kind !== 'generating'; tries++) {
    assert(tries < 200, 'no turn opened');
    await settle();
  }
  await settle();
}

/** What another host's turn started with, as the record keeps it. */
const THEIR_INPUT = [
  {
    id: 'u-1',
    type: 'message',
    role: 'user',
    status: 'completed',
    content: [
      {
        type: 'input_text',
        text: 'theirs',
      },
    ],
  },
];

//#endregion

describe.each([
  [
    'swap',
    false,
  ],
  [
    'swapGuarded',
    true,
  ],
] satisfies Array<
  [
    string,
    boolean,
  ]
>)('an interrupt while a turn waits for the lease (%s)', (_name, guarded) => {
  const modes: DeliveryMode[] = [
    'next-turn',
    'between-rounds',
    'next-item',
    'interrupt',
  ];
  for (const deliveryMode of modes) {
    it(`runs a ${deliveryMode} message in the same turn, ahead of it`, async () => {
      const { storage, free } = await heldStorage(guarded);
      const setup = open(storage);
      const { harness, turns, events } = setup;
      await harness.execute('first', {
        ...THREAD,
        deliveryMode,
        messageId: 'm-1',
      });
      await untilOpening(harness);
      const response = harness.getAgentResponse(THREAD);
      let isIdle = false;
      const idle = harness.waitForIdle().then(() => {
        isIdle = true;
      });
      await harness.execute('second', {
        ...INTERRUPT,
        messageId: 'm-2',
      });
      await settle();
      expect(isIdle).toBe(false);
      await free();
      await idle;
      expect((await response).text).toBe('ok');
      expect(seen(setup)).toEqual([
        'first',
        'second',
      ]);
      expect(turns).toEqual([
        [
          'm-1',
          'm-2',
        ],
      ]);
      expect(events).toEqual([
        'turn_started',
        'turn_completed',
      ]);
    });
  }

  it('keeps what the turn had ahead of a later interrupt, as a running turn does', async () => {
    const { storage, free } = await heldStorage(guarded);
    const setup = open(storage);
    const { harness } = setup;
    await harness.execute('first', THREAD);
    await settle();
    await harness.execute('queued', THREAD);
    await harness.execute('second', INTERRUPT);
    await settle();
    await harness.execute('third', INTERRUPT);
    await settle();
    await free();
    await harness.waitForIdle();
    expect(seen(setup)).toEqual([
      'first',
      'second',
      'queued',
      'third',
    ]);
    expect(setup.requests).toHaveLength(1);
  });

  it('runs an interrupt once when it is delivered again meanwhile', async () => {
    const { storage, free } = await heldStorage(guarded);
    const setup = open(storage);
    const { harness, turns } = setup;
    const second = {
      ...INTERRUPT,
      messageId: 'm-2',
    };
    await harness.execute('first', {
      ...THREAD,
      messageId: 'm-1',
    });
    await settle();
    await harness.execute('second', second);
    await settle();
    await harness.execute('second', second);
    await settle();
    await free();
    await harness.waitForIdle();
    expect(seen(setup)).toEqual([
      'first',
      'second',
    ]);
    expect(turns).toEqual([
      [
        'm-1',
        'm-2',
      ],
    ]);
  });

  it('answers the kept message, and does not run it, when it is delivered again later', async () => {
    const { storage, free } = await heldStorage(guarded);
    const { harness, requests, events } = open(storage);
    const first = {
      ...THREAD,
      messageId: 'm-1',
    };
    await harness.execute('first', first);
    await settle();
    await harness.execute('second', INTERRUPT);
    await free();
    await harness.waitForIdle();
    await harness.execute('first', first);
    await harness.waitForIdle();
    expect(requests).toHaveLength(1);
    await settle();
    expect(events.at(-1)).toBe('turn_replayed');
  });

  it('leaves a stored message to the turn that another host began with it since, and waits', async () => {
    const { storage, free } = await heldStorage(guarded);
    const setup = open(storage);
    const { harness } = setup;
    await harness.execute('first', {
      ...THREAD,
      messageId: 'm-first',
    });
    await settle();
    await harness.execute('steer', {
      ...THREAD,
      deliveryMode: 'between-rounds',
      messageId: 'm-steer',
    });
    await harness.execute('second', {
      ...INTERRUPT,
      messageId: 'm-second',
    });
    await settle();
    // The other host took the steer from storage as the input of its own turn, and parked it.
    await storage.set('session:t', {
      items: [],
      steers: [],
      turn: {
        executionId: 'theirs',
        messageIds: [
          'm-steer',
        ],
        parked: {},
      },
    });
    await free();
    await harness.waitForIdle();
    expect(setup.requests).toEqual([]);
    const stored = await harness.getStoredThread('t');
    expect(stored?.turn?.messageIds).toEqual([
      'm-steer',
    ]);
    expect(stored?.messages?.map(({ id, status }) => `${id} ${status}`)).toEqual([
      'm-first waiting',
      'm-second waiting',
    ]);
  });

  it('does not run again a stored message whose turn on another host had failed', async () => {
    const { storage, free } = await heldStorage(guarded);
    const setup = open(storage);
    const { harness } = setup;
    await harness.execute('first', THREAD);
    await settle();
    await harness.execute('steer', {
      ...THREAD,
      deliveryMode: 'between-rounds',
      messageId: 'm-steer',
    });
    await harness.execute('second', INTERRUPT);
    await settle();
    await storage.set('session:t', {
      items: [],
      steers: [],
      turn: {
        executionId: 'theirs',
        messageIds: [
          'm-steer',
        ],
        stopped: {
          at: 1,
          reason: 'boom',
        },
      },
    });
    await free();
    await harness.waitForIdle();
    expect(seen(setup)).toEqual([
      'first',
      'second',
    ]);
  });

  for (const how of [
    'an empty message',
    'a wake',
  ]) {
    it(`replaces a turn that ${how} was bringing back, which does not count as answered`, async () => {
      const { storage, free, take } = await heldStorage(guarded);
      const setup = open(storage);
      const { harness, turns } = setup;
      const first = {
        ...THREAD,
        messageId: 'm-1',
      };
      await storage.set('session:t', {
        items: [],
        turn: {
          executionId: 'theirs',
          messageIds: [
            'm-1',
          ],
          inputItems: THEIR_INPUT,
        },
      });
      if (how === 'a wake') {
        await free();
        const waking = harness.wake(THREAD);
        await take();
        void waking;
      } else {
        await harness.execute('', first);
      }
      await untilOpening(harness);
      await harness.execute('second', {
        ...INTERRUPT,
        messageId: 'm-2',
      });
      await free();
      await harness.waitForIdle();
      expect(seen(setup)).toEqual([
        'second',
      ]);
      await harness.execute('first', first);
      await harness.waitForIdle();
      expect(seen(setup)).toEqual([
        'second',
        'first',
      ]);
      expect(turns).toEqual([
        // It is told that its turn was cancelled.
        [
          'm-1',
        ],
        [
          'm-2',
        ],
        [
          'm-1',
        ],
      ]);
    });
  }

  for (const rest of [
    {
      name: 'was cut off',
      state: {},
    },
    {
      name: 'is parked',
      state: {
        parked: {},
      },
    },
  ]) {
    it(`resumes its own turn that ${rest.name} when it comes again, then runs what waited`, async () => {
      const { storage, free } = await heldStorage(guarded);
      const setup = open(storage);
      const { harness, requests, turns } = setup;
      await harness.execute('first', {
        ...THREAD,
        messageId: 'm-1',
        resourceId: 'of-first',
      });
      await settle();
      await harness.execute('theirs', {
        ...INTERRUPT,
        messageId: 'm-2',
      });
      await settle();
      await storage.set('session:t', {
        items: [],
        steers: [],
        turn: {
          executionId: 'theirs',
          messageIds: [
            'm-2',
          ],
          inputItems: THEIR_INPUT,
          ...rest.state,
        },
      });
      await free();
      await harness.waitForIdle();
      expect(requests[0]?.ctx?.id).toBe('theirs');
      expect(requests).toHaveLength(2);
      expect(requests[1]?.ctx?.resourceId).toBe('of-first');
      expect(turns).toEqual([
        [
          'm-2',
        ],
        [
          'm-1',
        ],
      ]);
      expect(seen(setup)).toEqual([
        'theirs',
        'first',
      ]);
    });
  }

  it('resumes its own turn ahead of an interrupt sent before it here, which was for no turn', async () => {
    const { storage, free } = await heldStorage(guarded);
    const setup = open(storage);
    const { harness, requests, turns } = setup;
    await harness.execute('first', {
      ...INTERRUPT,
      messageId: 'm-1',
    });
    await settle();
    await harness.execute('theirs', {
      ...INTERRUPT,
      messageId: 'm-2',
    });
    await settle();
    await storage.set('session:t', {
      items: [],
      steers: [],
      turn: {
        executionId: 'theirs',
        messageIds: [
          'm-2',
        ],
        inputItems: THEIR_INPUT,
        parked: {},
      },
    });
    await free();
    await harness.waitForIdle();
    expect(requests[0]?.ctx?.id).toBe('theirs');
    expect(turns).toEqual([
      [
        'm-2',
      ],
      [
        'm-1',
      ],
    ]);
    expect(seen(setup)).toEqual([
      'theirs',
      'first',
    ]);
  });

  it.each([
    {},
    {
      stuck: {
        path: 'x',
        from: '1',
        to: '2',
      },
    },
  ])('runs only what waited when its own turn was aborted and it comes again (%j)', async (state) => {
    const { storage, free } = await heldStorage(guarded);
    const setup = open(storage);
    const { harness, turns, events } = setup;
    await harness.execute('first', {
      ...THREAD,
      messageId: 'm-1',
    });
    await settle();
    const response = harness.getAgentResponse(THREAD);
    await harness.execute('theirs', {
      ...INTERRUPT,
      messageId: 'm-2',
    });
    await settle();
    await storage.set('session:t', {
      items: [],
      steers: [],
      turn: {
        executionId: 'theirs',
        messageIds: [
          'm-2',
        ],
        inputItems: THEIR_INPUT,
        ...state,
      },
    });
    await free({
      cancelled: {
        executionId: 'theirs',
      },
    });
    await harness.waitForIdle();
    expect((await response).text).toBe('ok');
    expect(events).not.toContain('turn_aborted');
    expect(turns).toEqual([
      [
        'm-1',
      ],
    ]);
    expect(seen(setup)).toEqual([
      'first',
    ]);
  });

  // On `swap` alone a wake does not bring back a kept message.
  for (const isAnswered of guarded
    ? [
        false,
        true,
      ]
    : []) {
    it(`runs a kept message ahead of it (interrupt answered elsewhere: ${isAnswered})`, async () => {
      const { storage, free } = await heldStorage(guarded);
      const setup = open(storage);
      const { harness, turns, events } = setup;
      const kept = {
        items: [],
        steers: [
          {
            id: 'k',
            input: 'kept',
            deliveryMode: 'next-turn',
            enqueuedAt: 1,
          },
        ],
      };
      await storage.set('session:t', kept);
      void harness.wake(THREAD);
      await untilOpening(harness);
      const response = harness.getAgentResponse(THREAD);
      await harness.execute('second', {
        ...INTERRUPT,
        messageId: 'm-2',
      });
      await settle();
      if (isAnswered) {
        await storage.set('session:t', {
          ...kept,
          done: [
            {
              messageIds: [
                'm-2',
              ],
              text: 'answered elsewhere',
            },
          ],
        });
      }
      await free();
      await harness.waitForIdle();
      expect((await response).text).toBe(isAnswered ? 'answered elsewhere' : 'ok');
      expect(events).not.toContain('turn_aborted');
      expect(turns).toEqual([
        isAnswered
          ? [
              'k',
            ]
          : [
              'k',
              'm-2',
            ],
      ]);
      expect(seen(setup)).toEqual(
        isAnswered
          ? [
              'kept',
            ]
          : [
              'kept',
              'second',
            ],
      );
    });
  }

  it("runs the turn with the interrupt's options", async () => {
    const { storage, free } = await heldStorage(guarded);
    const { harness, requests } = open(storage);
    await harness.execute('first', {
      ...THREAD,
      resourceId: 'of-first',
    });
    await settle();
    await harness.execute('second', {
      ...INTERRUPT,
      resourceId: 'of-second',
    });
    await free();
    await harness.waitForIdle();
    expect(requests.map(({ ctx }) => ctx?.resourceId)).toEqual([
      'of-second',
    ]);
  });

  it('stores the turn as started by the interrupt, for a host that resumes it', async () => {
    const { storage, free } = await heldStorage(guarded);
    let turn: unknown;
    const { harness } = open(storage, async () => {
      turn = (await harness.getStoredThread('t'))?.turn;
    });
    await harness.execute('first', {
      ...THREAD,
      messageId: 'm-1',
      resourceId: 'of-first',
    });
    await settle();
    await harness.execute('second', {
      ...INTERRUPT,
      messageId: 'm-2',
      resourceId: 'of-second',
    });
    await free();
    await harness.waitForIdle();
    expect(turn).toMatchObject({
      messageIds: [
        'm-1',
        'm-2',
      ],
      startedBy: 'm-2',
      resourceId: 'of-second',
    });
  });

  it('runs once, for all, when a second interrupt comes as the first ends a start, whichever of its operations waits', async () => {
    const wrong: string[] = [];
    let tried = 0;
    for (let at = 1; at < 100; at += 1) {
      const { storage, free } = await heldStorage(guarded);
      const waits = waitingAt(storage);
      const lease = Promise.withResolvers<void>();
      let isLeaseHeld = false;
      let isAsked = false;
      const setup = open(
        gated(waits.storage, async (key) => {
          if (isLeaseHeld && key.startsWith('turn-lease:')) {
            isAsked = true;
            await lease.promise;
          }
        }),
      );
      const { harness, requests, turns } = setup;
      await harness.execute('first', {
        ...THREAD,
        messageId: 'm-1',
      });
      await untilOpening(harness);
      isLeaseHeld = true;
      await until(() => isAsked, 5e3);
      // The start that the first interrupt ends still waits for storage.
      const second = harness.execute('second', {
        ...INTERRUPT,
        messageId: 'm-2',
      });
      await until(() => harness.getStatus(THREAD).kind === 'aborting');
      await settle();
      waits.arm(at);
      const third = harness.execute('third', {
        ...INTERRUPT,
        messageId: 'm-3',
      });
      const isHit = await Promise.race([
        waits.reached,
        settle().then(() => false),
      ]);
      isLeaseHeld = false;
      lease.resolve();
      await settle();
      waits.goOn();
      await Promise.all([
        second,
        third,
      ]);
      await free();
      await harness.waitForIdle();
      const came = `${requests.length}: ${turns.map((ids) => ids.join()).join(' then ')}`;
      if (came !== '1: m-1,m-2,m-3') {
        wrong.push(`operation ${at}, ${came}`);
      }
      if (!isHit) {
        break;
      }
      tried = at;
    }
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(1);
  });

  it('tells whoever follows a message that another host dropped as it waited', async () => {
    const { storage, free } = await heldStorage(guarded);
    const { harness, turns, events } = open(storage);
    await harness.execute('first', {
      ...THREAD,
      messageId: 'm-1',
    });
    await untilOpening(harness);
    await storage.set('session:t', {
      items: [],
      unanswered: [
        {
          id: 'm-1',
          status: 'dropped',
        },
      ],
    });
    await harness.execute('second', {
      ...INTERRUPT,
      messageId: 'm-2',
    });
    await free();
    await harness.waitForIdle();
    expect(turns).toEqual([
      [
        'm-1',
      ],
      [
        'm-2',
      ],
    ]);
    expect(events).toEqual([
      'turn_started',
      'turn_aborted',
      'turn_started',
      'turn_completed',
    ]);
  });

  it('has its own sender when the interrupt was refused, and not that of a message behind it', async () => {
    const { storage, free } = await heldStorage(guarded);
    const lease = Promise.withResolvers<void>();
    let isLeaseHeld = false;
    let isAsked = false;
    let isFailing = false;
    const { harness, requests } = open(
      gated(storage, async (key) => {
        if (isLeaseHeld && key.startsWith('turn-lease:')) {
          isAsked = true;
          await lease.promise;
        }
        if (isFailing && key.startsWith('session:')) {
          throw new Error('disk');
        }
      }),
    );
    await harness.execute('first', {
      ...THREAD,
      messageId: 'm-1',
      resourceId: 'alice',
    });
    await untilOpening(harness);
    await harness.execute('second', {
      ...THREAD,
      messageId: 'm-2',
      resourceId: 'bob',
    });
    isLeaseHeld = true;
    await until(() => isAsked, 5e3);
    isFailing = true;
    await expect(
      harness.execute('stop', {
        ...INTERRUPT,
        messageId: 'm-3',
      }),
    ).rejects.toThrow();
    isFailing = false;
    isLeaseHeld = false;
    lease.resolve();
    await free();
    await harness.waitForIdle();
    expect(requests[0]?.ctx?.resourceId).toBe('alice');
    expect(requests.flatMap(({ items }) => items.map(textOf))).not.toContain('stop');
  });

  it.each([
    'next-turn',
    'between-rounds',
  ] satisfies DeliveryMode[])('leaves a message that waits as a %s where it was, when it comes again as an interrupt that is refused', async (deliveryMode) => {
    let isFailing = false;
    const gate = Promise.withResolvers<void>();
    const setup = open(
      gated(storageOf(guarded ? 'guarded' : 'swap'), (key) => {
        if (isFailing && key === 'session:t') {
          throw new Error('disk');
        }
      }),
      () => gate.promise,
    );
    const { harness, requests, turns } = setup;
    await harness.execute('zero', {
      ...THREAD,
      messageId: 'm-0',
    });
    await until(() => requests.length > 0, 5e3);
    await harness.execute('one', {
      ...THREAD,
      messageId: 'm-1',
      deliveryMode,
    });
    await harness.execute('two', {
      ...THREAD,
      messageId: 'm-2',
    });
    isFailing = true;
    await expect(
      harness.execute('one', {
        ...INTERRUPT,
        messageId: 'm-1',
      }),
    ).rejects.toThrow('disk');
    isFailing = false;
    gate.resolve();
    await harness.waitForIdle();
    expect(turns.slice(1).flat()).toEqual([
      'm-1',
      'm-2',
    ]);
    expect(seen(setup).slice(-2)).toEqual([
      'one',
      'two',
    ]);
  });

  it.each([
    'parked',
    'dropped',
  ] as const)('tells whoever follows a copy of a %s message once, whenever a second interrupt comes', async (what) => {
    const wrong: string[] = [];
    let isHit = true;
    let at = 0;
    while (isHit && at < 60) {
      at += 1;
      isHit = false;
      const { storage, free } = await heldStorage(guarded);
      let left = Number.POSITIVE_INFINITY;
      let sending: Promise<void> | undefined;
      const setup = open(
        gated(storage, () => {
          left -= 1;
          if (left === 0) {
            isHit = true;
            sending = setup.harness.execute('third', {
              ...INTERRUPT,
              messageId: 'm-3',
            });
          }
        }),
      );
      const { harness, turns, requests } = setup;
      if (what === 'parked') {
        await storage.set('session:t', {
          items: [],
          turn: {
            executionId: 'theirs',
            messageIds: [
              'm-1',
            ],
            inputItems: [],
            parked: {
              at: 1,
            },
          },
        });
      }
      await harness.execute('first', {
        ...THREAD,
        messageId: 'm-1',
      });
      await untilOpening(harness);
      await harness.execute('second', {
        ...INTERRUPT,
        messageId: 'm-2',
      });
      if (what === 'dropped') {
        await storage.set('session:t', {
          items: [],
          unanswered: [
            {
              id: 'm-1',
              status: 'dropped',
            },
          ],
        });
      }
      await settle();
      left = at;
      await free();
      await harness.waitForIdle();
      left = Number.POSITIVE_INFINITY;
      await sending;
      await harness.waitForIdle();
      await settle();
      const told = turns.filter((ids) => ids.includes('m-1')).length;
      const isRun = requests.some(({ items }) => items.map(textOf).includes('second'));
      if (told !== 1 || !isRun) {
        wrong.push(`${at}: told ${told} times, ${isRun ? 'ran' : 'lost'} the interrupt`);
      }
    }
    expect(wrong).toEqual([]);
    expect(at).toBeGreaterThan(5);
  }, 3e4);

  it('has the options of the last interrupt when a second one comes', async () => {
    const { storage, free } = await heldStorage(guarded);
    const setup = open(storage);
    const { harness, requests } = setup;
    await harness.execute('first', {
      ...THREAD,
      resourceId: 'of-first',
    });
    await settle();
    for (const name of [
      'second',
      'third',
    ]) {
      await harness.execute(name, {
        ...INTERRUPT,
        resourceId: `of-${name}`,
      });
      await settle();
    }
    await free();
    await harness.waitForIdle();
    expect(seen(setup)).toEqual([
      'first',
      'second',
      'third',
    ]);
    expect(requests.map(({ ctx }) => ctx?.resourceId)).toEqual([
      'of-third',
    ]);
  });

  it('runs what waited with options of its own when another host answered the interrupt', async () => {
    const { storage, free } = await heldStorage(guarded);
    const setup = open(storage);
    const { harness, requests } = setup;
    await harness.execute('first', {
      ...THREAD,
      messageId: 'm-1',
      resourceId: 'of-first',
    });
    await settle();
    await harness.execute('second', {
      ...INTERRUPT,
      messageId: 'm-2',
      resourceId: 'of-second',
    });
    await settle();
    await storage.set('session:t', {
      items: [],
      steers: [],
      done: [
        {
          messageIds: [
            'm-2',
          ],
          text: 'answered elsewhere',
        },
      ],
    });
    await free();
    await harness.waitForIdle();
    expect(seen(setup)).toEqual([
      'first',
    ]);
    expect(requests.map(({ ctx }) => ctx?.resourceId)).toEqual([
      'of-first',
    ]);
  });

  it('gives up what the host aborted as well on every host, also a copy that waits on another', async () => {
    const { storage, free } = await heldStorage(guarded);
    const { harness } = open(storage);
    const other = open(storage);
    const first = {
      ...THREAD,
      messageId: 'm-1',
    };
    await harness.execute('first', first);
    await other.harness.execute('first', first);
    await settle();
    const sending = harness.execute('second', {
      ...INTERRUPT,
      messageId: 'm-2',
    });
    for (let i = 0; i < 1e4 && harness.getStatus(THREAD).kind !== 'aborting'; i += 1) {
      await Promise.resolve();
    }
    expect(harness.getStatus(THREAD).kind).toBe('aborting');
    await Promise.all([
      harness.abort(THREAD),
      sending,
    ]);
    await free();
    await harness.waitForIdle();
    await other.harness.waitForIdle();
    expect(other.requests).toEqual([]);
    expect((await harness.getStoredThread('t'))?.messages).toContainEqual({
      id: 'm-1',
      status: 'dropped',
    });
  });

  it('leaves out what the host aborted as well, and says so', async () => {
    const { storage, free } = await heldStorage(guarded);
    const setup = open(storage);
    const { harness, turns, events } = setup;
    await harness.execute('first', {
      ...THREAD,
      messageId: 'm-1',
    });
    await settle();
    const response = harness.getAgentResponse(THREAD).catch((error: unknown) => error);
    const sending = harness.execute('second', {
      ...INTERRUPT,
      messageId: 'm-2',
    });
    // It comes as the interrupt ends the start, and not once that leads the turn.
    for (let i = 0; i < 1e4 && harness.getStatus(THREAD).kind !== 'aborting'; i += 1) {
      await Promise.resolve();
    }
    expect(harness.getStatus(THREAD).kind).toBe('aborting');
    const aborting = harness.abort(THREAD);
    await sending;
    await free();
    await aborting;
    await harness.waitForIdle();
    const error = await response;
    assert(isNoeticError(error));
    expect(error.noeticError.kind).toBe('cancelled');
    expect(seen(setup)).toEqual([
      'second',
    ]);
    expect(turns).toEqual([
      [
        'm-1',
      ],
      [
        'm-2',
      ],
    ]);
    expect(events.slice(0, 3)).toEqual([
      'turn_started',
      'turn_aborted',
      'turn_started',
    ]);
  });
});

it('does not store a kept message again, which another host ran, when its own turn is cut', async () => {
  const { storage, free } = await heldStorage(true);
  const { swap, swapGuarded } = storage;
  assert(swap && swapGuarded);
  let isFailing = false;
  const refuse = (key: string): void => {
    if (isFailing && key.includes(':ledger:')) {
      throw new Error('storage unavailable');
    }
  };
  const { harness, turns } = open(
    {
      ...storage,
      swapGuarded: async (write) => {
        refuse(write.key);
        return swapGuarded(write);
      },
      swap: async (key, prev, next) => {
        refuse(key);
        return swap(key, prev, next);
      },
      set: async (key, value) => {
        refuse(key);
        await storage.set(key, value);
      },
    },
    async () => {
      isFailing = true;
    },
  );
  await storage.set('session:t', {
    items: [],
    steers: [
      {
        id: 'k',
        input: 'kept',
        deliveryMode: 'next-turn',
        enqueuedAt: 1,
      },
    ],
  });
  void harness.wake(THREAD);
  await untilOpening(harness);
  await harness.execute('second', {
    ...INTERRUPT,
    messageId: 'm-2',
  });
  await settle();
  await storage.set('session:t', {
    items: [],
    steers: [],
  });
  await free();
  await harness.waitForIdle();
  const stored = await harness.getStoredThread('t');
  expect(turns).toEqual([
    [
      'm-2',
    ],
  ]);
  expect(stored?.turn?.messageIds).toEqual([
    'm-2',
  ]);
  expect(await storage.get('session:t')).not.toHaveProperty('steers.0');
});

it.each([
  'another host ran it',
  'it was sent again here',
])('gives the model a kept steer once when %s while the interrupt waited', async (how) => {
  let calls = 0;
  const server = startFakeOpenRouter((input) => {
    calls++;
    const hasResult = JSON.stringify(input).includes('function_call_output');
    return [
      hasResult
        ? {
            type: 'message',
            id: `msg-${calls}`,
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'done',
                annotations: [],
              },
            ],
          }
        : {
            type: 'function_call',
            id: `fc-${calls}`,
            call_id: `call-${calls}`,
            name: 'lookup',
            arguments: '{}',
            status: 'completed',
          },
    ];
  });
  try {
    const { storage, free, take } = await heldStorage(true);
    const harness = new AgentHarness({
      name: 'opening',
      params: {},
      agentGraph: callModel<ContextData, string, string>({
        id: 'answer',
        model: 'test/model',
        tools: [
          tool({
            name: 'lookup',
            description: 'Look it up.',
            input: z.object({}),
            output: z.string(),
            execute: async () => 'found',
          }),
        ],
      }),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'key',
        baseUrl: server.baseUrl,
      },
      environment: {
        storage: {
          adapter: storage,
          lease: {
            holder: 'here',
          },
        },
      },
    });
    await storage.set('session:t', {
      items: [],
      steers: [
        {
          id: 'k',
          input: 'kept',
          deliveryMode: 'between-rounds',
          enqueuedAt: 1,
        },
      ],
    });
    await free();
    const waking = harness.wake(THREAD);
    await take();
    void waking;
    await untilOpening(harness);
    await harness.execute('second', INTERRUPT);
    await settle();
    if (how === 'it was sent again here') {
      await harness.execute('kept', {
        ...THREAD,
        messageId: 'k',
        deliveryMode: 'between-rounds',
      });
    } else {
      await storage.set('session:t', {
        items: [
          {
            ...THEIR_INPUT[0],
            content: [
              {
                type: 'input_text',
                text: 'kept',
              },
            ],
          },
        ],
        steers: [],
        done: [
          {
            messageIds: [
              'k',
            ],
            text: 'answered elsewhere',
          },
        ],
      });
    }
    await free();
    await harness.waitForIdle();
    const last = JSON.stringify(server.rounds.at(-1)?.input);
    expect(last.split('"kept"').length - 1).toBe(1);
  } finally {
    server.stop();
  }
});

it('has the options of a new interrupt when its own turn went away as it came again', async () => {
  const { storage, free } = await heldStorage(true);
  let isGoing = false;
  const setup = open({
    ...storage,
    get: async <T>(key: string): Promise<T | null> => {
      if (isGoing && key.includes('theirs')) {
        isGoing = false;
        await storage.set('session:t', {
          items: [],
          steers: [],
        });
        // It waits for this read, as the turn does.
        void setup.harness.execute('third', {
          ...INTERRUPT,
          messageId: 'm-3',
          resourceId: 'of-third',
        });
        await settle();
      }
      return storage.get<T>(key);
    },
  });
  const { harness, requests, turns } = setup;
  await harness.execute('first', {
    ...THREAD,
    messageId: 'm-1',
    resourceId: 'of-first',
  });
  await settle();
  await harness.execute('second', {
    ...INTERRUPT,
    messageId: 'm-2',
    resourceId: 'of-second',
  });
  await settle();
  await storage.set('session:t', {
    items: [],
    steers: [],
    turn: {
      executionId: 'theirs',
      messageIds: [
        'm-2',
      ],
      inputItems: THEIR_INPUT,
      resourceId: 'of-second',
      parked: {},
    },
  });
  isGoing = true;
  await free();
  await harness.waitForIdle();
  expect(isGoing).toBe(false);
  expect(turns.at(-1)).toEqual([
    'm-1',
    'm-2',
    'm-3',
  ]);
  expect(requests.at(-1)?.ctx?.resourceId).toBe('of-third');
});

const FAILED = {
  stopped: {
    at: 1,
    reason: 'boom',
  },
};

it.each([
  {},
  FAILED,
])('runs with it a steer sent after it, which another host took and left (%j)', async (state) => {
  const { storage, free } = await heldStorage(true);
  const setup = open(storage);
  const { harness, requests, turns } = setup;
  await harness.execute('second', {
    ...INTERRUPT,
    messageId: 'm-2',
    resourceId: 'of-second',
  });
  await settle();
  await harness.execute('steer', {
    ...THREAD,
    deliveryMode: 'between-rounds',
    messageId: 'm-steer',
    resourceId: 'of-steer',
  });
  await settle();
  await storage.set('session:t', {
    items: [],
    steers: [],
    turn: {
      executionId: 'theirs',
      messageIds: [
        'm-steer',
      ],
      inputItems: THEIR_INPUT,
      ...state,
    },
  });
  await free();
  await harness.waitForIdle();
  expect(turns).toEqual([
    [
      'm-2',
      'm-steer',
    ],
  ]);
  expect(seen(setup)).toEqual([
    'second',
    // Its turn goes along as it is on record, unless that had failed.
    'stopped' in state ? 'steer' : 'theirs',
  ]);
  expect(requests.map(({ ctx }) => ctx?.resourceId)).toEqual([
    'of-second',
  ]);
});

it.each([
  {},
  FAILED,
])('does not lose a steer sent before it and again after it, which another host took and left (%j)', async (state) => {
  const { storage, free } = await heldStorage(true);
  const setup = open(storage);
  const { harness } = setup;
  const steer = (): Promise<void> =>
    harness.execute('steer', {
      ...THREAD,
      deliveryMode: 'between-rounds',
      messageId: 'm-steer',
    });
  await harness.execute('first', THREAD);
  await settle();
  await steer();
  await harness.execute('second', INTERRUPT);
  await settle();
  await steer();
  await settle();
  await storage.set('session:t', {
    items: [],
    steers: [],
    turn: {
      executionId: 'theirs',
      messageIds: [
        'm-steer',
      ],
      inputItems: THEIR_INPUT,
      ...state,
    },
  });
  await free();
  await harness.waitForIdle();
  expect(seen(setup)).toEqual([
    'first',
    'second',
    // Its turn goes along as it is on record, unless that had failed.
    'stopped' in state ? 'steer' : 'theirs',
  ]);
  const { messages = [] } = (await harness.getStoredThread('t')) ?? {};
  expect(messages.find(({ id }) => id === 'm-steer')?.status).toBe('answered');
});

it('runs after the turn that another host parked since with a steer sent after it, which wakes that', async () => {
  const { storage, free } = await heldStorage(true);
  const setup = open(storage);
  const { harness, requests, turns } = setup;
  await harness.execute('second', {
    ...INTERRUPT,
    messageId: 'm-2',
    resourceId: 'of-second',
  });
  await settle();
  await harness.execute('steer', {
    ...THREAD,
    deliveryMode: 'between-rounds',
    messageId: 'm-steer',
    resourceId: 'of-steer',
  });
  await settle();
  await storage.set('session:t', {
    items: [],
    steers: [],
    turn: {
      executionId: 'theirs',
      messageIds: [
        'm-steer',
      ],
      inputItems: THEIR_INPUT,
      resourceId: 'of-steer',
      parked: {},
    },
  });
  await free();
  await harness.waitForIdle();
  expect(turns).toEqual([
    [
      'm-steer',
    ],
    [
      'm-2',
    ],
  ]);
  expect(seen(setup)).toEqual([
    'theirs',
    'second',
  ]);
  expect(requests.map(({ ctx }) => ctx?.resourceId)).toEqual([
    'of-steer',
    'of-second',
  ]);
});

it('does not run a steer sent after it, whose turn a host aborted', async () => {
  const server = startFakeOpenRouter(() => [
    {
      type: 'message',
      id: 'msg-1',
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
  try {
    const { storage, free } = await heldStorage(true);
    const harness = new AgentHarness({
      name: 'opening',
      params: {},
      agentGraph: callModel<ContextData, string, string>({
        id: 'answer',
        model: 'test/model',
      }),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'key',
        baseUrl: server.baseUrl,
      },
      environment: {
        storage: {
          adapter: storage,
          lease: {
            holder: 'here',
          },
        },
      },
    });
    await harness.execute('second', INTERRUPT);
    await settle();
    await harness.execute('steer', {
      ...THREAD,
      deliveryMode: 'between-rounds',
      messageId: 'm-steer',
    });
    await settle();
    await storage.set('session:t', {
      items: [],
      steers: [],
      turn: {
        executionId: 'theirs',
        messageIds: [
          'm-steer',
        ],
        inputItems: THEIR_INPUT,
      },
    });
    await free({
      cancelled: {
        executionId: 'theirs',
      },
    });
    await harness.waitForIdle();
    const inputs = JSON.stringify(server.rounds.map(({ input }) => input));
    expect(inputs).toContain('"second"');
    expect(inputs).not.toContain('"steer"');
  } finally {
    server.stop();
  }
});

it('drops a kept steer as the wake asked, though an interrupt ended its wait', async () => {
  const { storage, free, take } = await heldStorage(true);
  const { harness, turns } = open(storage);
  await storage.set('session:t', {
    items: [],
    steers: [
      {
        id: 'k',
        input: 'kept',
        deliveryMode: 'between-rounds',
        enqueuedAt: 1,
      },
    ],
  });
  await free();
  const waking = harness.wake({
    ...THREAD,
    options: {
      keptSteers: 'drop',
    },
  });
  await take();
  void waking;
  await untilOpening(harness);
  await harness.execute('second', {
    ...INTERRUPT,
    messageId: 'm-2',
  });
  await settle();
  await free();
  await harness.waitForIdle();
  expect(turns).toEqual([
    [
      'm-2',
    ],
  ]);
  expect(await storage.get('session:t')).not.toHaveProperty('steers.0');
});

it.each([
  {
    own: undefined,
    left: [],
  },
  {
    own: 'apply' as const,
    left: [
      'k',
    ],
  },
])('drops the kept steer of a parked turn as its wake asked, unless the interrupt that replaces it says $own', async ({
  own,
  left,
}) => {
  const { storage, free, take } = await heldStorage(true);
  const setup = open(storage);
  const { harness, turns } = setup;
  await storage.set('session:t', {
    items: [],
    steers: [
      {
        id: 'k',
        input: 'kept',
        deliveryMode: 'between-rounds',
        enqueuedAt: 1,
      },
    ],
    turn: {
      executionId: 'theirs',
      messageIds: [
        'm-1',
      ],
      inputItems: THEIR_INPUT,
      parked: {},
      answerReady: true,
    },
  });
  await free();
  const waking = harness
    .wake({
      ...THREAD,
      options: {
        keptSteers: 'drop',
      },
    })
    .catch(() => undefined);
  await take();
  await untilOpening(harness);
  await harness.execute('second', {
    ...INTERRUPT,
    messageId: 'm-2',
    keptSteers: own,
  });
  await settle();
  await free();
  await harness.waitForIdle();
  await waking;
  expect(turns.flat()).toEqual([
    // The turn that the wake was bringing back, which is cancelled.
    'm-1',
    'm-2',
    ...left,
  ]);
  expect(await storage.get('session:t')).not.toHaveProperty('steers.0');
});

it('drops a kept steer as a message that waited asked, though an interrupt ended its wait', async () => {
  const { storage, free } = await heldStorage(true);
  const { harness, turns } = open(storage);
  await harness.execute('first', {
    ...THREAD,
    messageId: 'm-1',
    keptSteers: 'drop',
  });
  await untilOpening(harness);
  await storage.set('session:t', {
    items: [],
    steers: [
      {
        id: 'k',
        input: 'kept',
        deliveryMode: 'between-rounds',
        enqueuedAt: 1,
      },
    ],
  });
  await harness.execute('second', {
    ...INTERRUPT,
    messageId: 'm-2',
  });
  await settle();
  await free();
  await harness.waitForIdle();
  expect(turns).toEqual([
    [
      'm-1',
      'm-2',
    ],
  ]);
});

it.each([
  'm-1',
  'm-2',
])('aborts the turn on record of %s, of a message that waited and an interrupt', async (own) => {
  const { storage, free } = await heldStorage(true);
  const { harness, requests } = open(storage);
  await harness.execute('first', {
    ...THREAD,
    messageId: 'm-1',
  });
  await settle();
  await harness.execute('theirs', {
    ...INTERRUPT,
    messageId: 'm-2',
  });
  await settle();
  await storage.set('session:t', {
    items: [],
    steers: [],
    turn: {
      executionId: 'theirs',
      messageIds: [
        own,
      ],
      inputItems: THEIR_INPUT,
    },
  });
  await harness.abort(THREAD);
  const cancelled = {
    executionId: 'theirs',
  };
  expect(await storage.get('turn-lease:t')).toMatchObject({
    cancelled,
  });
  await free({
    cancelled,
  });
  await harness.wake(THREAD);
  await harness.waitForIdle();
  expect(requests).toHaveLength(0);
});

it('does not run again a stored message whose turn a host aborted', async () => {
  const { storage, free } = await heldStorage(true);
  const setup = open(storage);
  const { harness } = setup;
  await harness.execute('first', THREAD);
  await settle();
  await harness.execute('steer', {
    ...THREAD,
    deliveryMode: 'between-rounds',
    messageId: 'm-steer',
  });
  await harness.execute('second', INTERRUPT);
  await settle();
  // The host that ran it died. An abort then marks the lease, and leaves the turn on record.
  await storage.set('session:t', {
    items: [],
    steers: [],
    turn: {
      executionId: 'theirs',
      messageIds: [
        'm-steer',
      ],
    },
  });
  await free({
    cancelled: {
      executionId: 'theirs',
    },
  });
  await harness.waitForIdle();
  expect(seen(setup)).toEqual([
    'first',
    'second',
  ]);
});

describe('an interrupt while a turn opens with nothing to wait for', () => {
  it('keeps the message in the conversation without storage', async () => {
    const setup = open();
    const { harness } = setup;
    await Promise.all([
      harness.execute('first', THREAD),
      harness.execute('second', INTERRUPT),
    ]);
    await harness.waitForIdle();
    expect(seen(setup)).toEqual([
      'first',
      'second',
    ]);
  });

  for (const swap of [
    false,
    true,
  ]) {
    it(`keeps the message in the conversation while storage is slow (swap: ${swap})`, async () => {
      const gate = Promise.withResolvers<void>();
      const writing = Promise.withResolvers<void>();
      const setup = open(
        gated(storageOf(swap ? 'swap' : 'plain'), async (key, next) => {
          if (key === 'session:t' && next !== undefined) {
            writing.resolve();
            await gate.promise;
          }
        }),
      );
      const { harness } = setup;
      await harness.execute('first', THREAD);
      await writing.promise;
      // It is sent once storage has said which turn it is to stop.
      const sent = harness.execute('second', INTERRUPT);
      while (harness.getStatus(THREAD).kind !== 'aborting') {
        await Bun.sleep(1);
      }
      gate.resolve();
      await sent;
      await harness.waitForIdle();
      expect(seen(setup)).toEqual([
        'first',
        'second',
      ]);
      expect(setup.requests).toHaveLength(1);
    });
  }
});
