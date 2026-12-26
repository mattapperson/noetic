/**
 * Whose options a turn runs with, when the messages of a thread come from different people
 * (spec 23 § Which options a turn runs with). One test for each way a turn starts or resumes.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  ContextData,
  DecisionItem,
  DeliveryMode,
  ExecuteOptions,
  StorageAdapter,
  StoredTurn,
} from '@noetic-tools/types';
import { createMessage } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { defineSource } from '../../src/connections/sources';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { FakeOpenRouter } from '../_helpers';
import { makeLayer, startFakeOpenRouter } from '../_helpers';
import { allow, durable, THREAD, within } from './_two-holds';
import { leaseElsewhere } from './_worker';

//#region Fixtures

/** Starts a turn on the thread for each event. */
function ticks() {
  return defineSource({
    events: {
      tick: z.object({}),
    },
  });
}

type Person = 'alice' | 'bob' | 'host';

const RECORD = 'session:t';
const StateSchema = z.object({
  who: z.string(),
});

/** The layers asked since the last answer. */
const recalled = new Set<string>();

/** Every option that says how a turn runs, each with the person's name in it. */
function optionsOf(who: Person): ExecuteOptions {
  return {
    resourceId: who,
    state: {
      who,
    },
    tools: [
      tool({
        name: `${who}_tool`,
        description: who,
        input: z.object({}),
        output: z.string(),
        execute: async () => who,
      }),
    ],
    contextLayers: [
      makeLayer(`${who}-layer`, {
        hooks: {
          recall: async () => {
            recalled.add(who);
            return null;
          },
        },
      }),
    ],
    connections: {
      [who]: createInMemoryConnection({
        operations: {
          'app.look': {
            run: () => who,
          },
        },
      }),
    },
  };
}

interface Ran {
  /** The messages of the turn on record as the model was asked. */
  readonly took: ReadonlyArray<string>;
  readonly resourceId: string | undefined;
  readonly state: string | undefined;
  readonly tools: ReadonlyArray<string>;
  readonly layers: ReadonlyArray<string>;
}

/** A turn of `took` for the person `resourceId`, with all the other options of `who`. */
function ran(took: ReadonlyArray<string>, resourceId?: Person, who?: Person): Ran {
  return {
    took,
    resourceId,
    state: who,
    tools: who
      ? [
          `${who}_app_look`,
          `${who}_tool`,
        ]
      : [],
    layers: who
      ? [
          who,
        ]
      : [],
  };
}

const TurnSchema = z.looseObject({
  turn: z
    .looseObject({
      executionId: z.string(),
      messageIds: z.array(z.string()),
      parked: z.unknown().optional(),
    })
    .optional(),
});

const servers: FakeOpenRouter[] = [];
afterEach(() => {
  recalled.clear();
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

/**
 * Hosts on one storage. The model asks for a call that needs approval when a message starts
 * with "ask", and answers otherwise. `runs` says what each answer was given with.
 */
function thread(storage: StorageAdapter = durable()) {
  const runs: Ran[] = [];
  const asked: string[] = [];
  const seen: StoredTurn[] = [];
  let current: Pick<Ran, 'resourceId' | 'state'> | undefined;
  let took: string[] = [];
  const server = startFakeOpenRouter((input) => {
    const text = JSON.stringify(input);
    if (text.includes('"ask') && !text.includes('function_call_output')) {
      recalled.clear();
      return [
        {
          type: 'function_call',
          id: 'fc_a',
          call_id: 'call_a',
          name: 'a',
          arguments: '{}',
          status: 'completed',
        },
      ];
    }
    assert(current);
    runs.push({
      took,
      ...current,
      tools: (server.rounds.at(-1)?.tools ?? []).filter((name) => name !== 'a').toSorted(),
      layers: [
        ...recalled,
      ],
    });
    recalled.clear();
    return [
      {
        type: 'message',
        id: `msg_${runs.length}`,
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
    ];
  });
  servers.push(server);
  const open = ({
    adapter = storage,
    hasHook = true,
    autoWake = true,
    source,
    beforeHook,
  }: {
    beforeHook?: () => Promise<void>;
    adapter?: StorageAdapter;
    hasHook?: boolean;
    autoWake?: boolean;
    source?: ReturnType<typeof ticks>;
  } = {}): AgentHarness =>
    new AgentHarness({
      name: 'options',
      params: {},
      agentGraph: callModel<ContextData, string, string>({
        id: 'agent',
        model: 'test/model',
        tools: [
          tool({
            name: 'a',
            description: 'a',
            input: z.object({}),
            output: z.string(),
            needsApproval: true,
            execute: async () => 'a',
          }),
        ],
        instructions: async (ctx) => {
          const state = StateSchema.safeParse(ctx.state);
          current = {
            resourceId: ctx.resourceId,
            state: state.success ? state.data.who : undefined,
          };
          took = TurnSchema.parse(await storage.get(RECORD)).turn?.messageIds ?? [];
          return undefined;
        },
      }),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: server.baseUrl,
      },
      turnOptions: hasHook
        ? async (turn) => {
            await beforeHook?.();
            asked.push(...turn.messageIds);
            seen.push(turn);
            return optionsOf('host');
          }
        : undefined,
      ...(source && {
        connections: {
          clock: source,
        },
        triggerTurnOn: [
          {
            id: 'ticks',
            connection: 'clock',
            event: 'tick',
            input: () => 'tick',
            thread: () => THREAD.threadId,
          },
        ],
      }),
      environment: {
        storage: {
          adapter,
          park: {
            graceMs: 0,
            autoWake,
          },
        },
      },
    });
  return {
    storage,
    runs,
    asked,
    seen,
    open,
  };
}

type Thread = ReturnType<typeof thread>;

const sendAs = (
  harness: AgentHarness,
  deliveryMode: DeliveryMode,
  {
    who,
    id,
  }: {
    who: Person;
    id: string;
  },
): Promise<void> =>
  harness.execute(id, {
    ...THREAD,
    ...optionsOf(who),
    messageId: id,
    deliveryMode,
  });

const send = (harness: AgentHarness, who: Person, id: string): Promise<void> =>
  sendAs(harness, 'next-turn', {
    who,
    id,
  });

const settled = (harness: AgentHarness): Promise<void> =>
  within(harness.waitForIdle(), 'the thread');

/** Alice's turn waits for an approval. */
async function parkAlice(harness: AgentHarness): Promise<void> {
  await send(harness, 'alice', 'ask');
  assert((await harness.getAgentResponse(THREAD)).parked);
  await settled(harness);
}

/** Changes the turn on record, as another host would leave it. */
async function mark(storage: StorageAdapter, change: Record<string, unknown>): Promise<void> {
  const record = TurnSchema.parse(await storage.get(RECORD));
  assert(record.turn);
  const { parked: _parked, ...turn } = record.turn;
  await storage.set(RECORD, {
    ...record,
    turn: {
      ...turn,
      ...change,
    },
  });
}

/** The host that ran it is gone, and has Alice's turn on record as `change` says. */
async function leftByAlice(
  { open, storage }: Thread,
  change?: Record<string, unknown>,
): Promise<void> {
  const first = open({
    autoWake: false,
  });
  await parkAlice(first);
  await first.close();
  if (change) {
    await mark(storage, change);
  }
}

const STUCK = {
  stuck: {
    path: 'x',
    from: 'v1',
    to: 'v2',
  },
};

const settle = (action: 'continue' | 'restart' | 'abandon'): DecisionItem => ({
  type: 'noetic:decision',
  action,
});

//#endregion

describe('a turn that starts', () => {
  it('has the options of its first message, also when one of another person goes with it', async () => {
    const { open, runs } = thread();
    const harness = open();
    await Promise.all([
      send(harness, 'alice', 'first'),
      send(harness, 'bob', 'second'),
      send(harness, 'alice', 'third'),
    ]);
    await settled(harness);
    expect(runs).toEqual([
      ran(
        [
          'first',
        ],
        'alice',
        'alice',
      ),
      ran(
        [
          'second',
          'third',
        ],
        'bob',
        'bob',
      ),
    ]);
  });

  it('has those of an interrupt that replaces a parked turn', async () => {
    const { open, runs, asked } = thread();
    const harness = open();
    await parkAlice(harness);
    await sendAs(harness, 'interrupt', {
      who: 'bob',
      id: 'instead',
    });
    await settled(harness);
    expect(runs).toEqual([
      ran(
        [
          'instead',
        ],
        'bob',
        'bob',
      ),
    ]);
    expect(asked).toEqual([]);
  });

  it('has those of the message sent, not of one kept before it', async () => {
    const storage = durable();
    await storage.set(RECORD, {
      items: [],
      steers: [
        {
          id: 'kept',
          input: 'kept',
          deliveryMode: 'next-turn',
          enqueuedAt: 1,
          resourceId: 'alice',
        },
      ],
    });
    const { open, runs } = thread(storage);
    const harness = open();
    await send(harness, 'bob', 'sent');
    await settled(harness);
    expect(runs).toEqual([
      ran(
        [
          'kept',
          'sent',
        ],
        'bob',
        'bob',
      ),
    ]);
  });

  it('has them again when it is refused, as the kept message it began with is gone', async () => {
    const storage = durable();
    await storage.set(RECORD, {
      items: [],
      steers: [
        {
          id: 'kept',
          input: 'kept',
          deliveryMode: 'next-turn',
          enqueuedAt: 1,
          resourceId: 'alice',
        },
      ],
    });
    let isGone = false;
    const { open, runs } = thread(storage);
    const harness = open({
      adapter: {
        ...storage,
        swap: async (key, prev, next) => {
          if (!isGone && key === RECORD && JSON.stringify(next).includes('"turn":{')) {
            isGone = true;
            await storage.set(RECORD, {
              items: [],
              steers: [],
            });
          }
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
      },
    });
    await send(harness, 'bob', 'sent');
    await settled(harness);
    expect(isGone).toBe(true);
    expect(runs).toEqual([
      ran(
        [
          'sent',
        ],
        'bob',
        'bob',
      ),
    ]);
  });
});

describe('a turn of messages kept behind another person’s turn', () => {
  /** Alice's turn waits, and Bob's message behind it. */
  const keepBob = async (kept: Thread, isSameHost: boolean): Promise<AgentHarness> => {
    const first = kept.open({
      autoWake: false,
    });
    await parkAlice(first);
    await send(first, 'bob', 'later');
    await settled(first);
    if (isSameHost) {
      return first;
    }
    await first.close();
    return kept.open();
  };

  for (const [where, isSameHost, who] of [
    [
      'the host it was sent to',
      true,
      'bob',
    ],
    [
      'another host, which has the resourceId only',
      false,
      undefined,
    ],
  ] as const) {
    const bobs = ran(
      [
        'later',
      ],
      'bob',
      who,
    );

    it(`has its own when Alice abandons hers, on ${where}`, async () => {
      const kept = thread();
      const harness = await keepBob(kept, isSameHost);
      await mark(kept.storage, STUCK);
      await harness.execute(settle('abandon'), {
        ...THREAD,
        ...optionsOf('alice'),
      });
      await settled(harness);
      expect(kept.runs).toEqual([
        bobs,
      ]);
    });

    it(`has its own when hers is aborted while it is parked, on ${where}`, async () => {
      const kept = thread();
      const harness = await keepBob(kept, isSameHost);
      await harness.abort(THREAD);
      await settled(harness);
      expect(kept.runs).toEqual([
        bobs,
      ]);
    });

    for (const isRoutine of [
      true,
      false,
    ]) {
      const wake = (harness: AgentHarness): Promise<string[]> =>
        harness.wake(
          isRoutine
            ? {
                options: optionsOf('alice'),
              }
            : {
                ...THREAD,
                options: optionsOf('alice'),
              },
        );
      const how = isRoutine ? 'routine wake' : 'wake of the thread';

      for (const [state, change] of [
        [
          'parked',
          undefined,
        ],
        [
          'cut off',
          {},
        ],
      ] as const) {
        it(`has its own when a ${how} finds hers aborted, ${state}, on ${where}`, async () => {
          const kept = thread();
          const harness = await keepBob(kept, isSameHost);
          if (change) {
            await mark(kept.storage, change);
          }
          const lease = await kept.storage.get<object>('turn-lease:t');
          const { turn } = TurnSchema.parse(await kept.storage.get(RECORD));
          await kept.storage.set('turn-lease:t', {
            ...lease,
            cancelled: {
              executionId: turn?.executionId,
            },
          });
          await wake(harness);
          await settled(harness);
          expect(kept.runs).toEqual([
            bobs,
          ]);
        });
      }

      it(`has its own when a ${how} finds no turn, on ${where}`, async () => {
        const kept = thread();
        const harness = await keepBob(kept, isSameHost);
        await kept.storage.set(RECORD, {
          ...(await kept.storage.get<object>(RECORD)),
          turn: undefined,
        });
        await wake(harness);
        await settled(harness);
        expect(kept.runs).toEqual([
          bobs,
        ]);
      });
    }
  }
});

describe('a turn that resumes', () => {
  const alices = (who: Person | undefined): Ran =>
    ran(
      [
        'ask',
      ],
      'alice',
      who,
    );
  const bobs = ran(
    [
      'say',
    ],
    'bob',
    'bob',
  );

  it('has the options of its first message when that comes again', async () => {
    const left = thread();
    await answeredByAlice(left);
    const harness = left.open();
    await send(harness, 'alice', 'ask');
    await settled(harness);
    expect(left.runs).toEqual([
      alices('alice'),
    ]);
  });

  it('has the options of the wake that names some, and those of the host when it names none', async () => {
    for (const [options, who] of [
      [
        optionsOf('bob'),
        'bob',
      ],
      [
        undefined,
        'host',
      ],
    ] as const) {
      for (const scope of [
        THREAD,
        {},
      ]) {
        const left = thread();
        await leftByAlice(left);
        await answerInStorage(left);
        const harness = left.open();
        await harness.wake({
          ...scope,
          options,
        });
        await settled(harness);
        expect(left.runs).toEqual([
          alices(who),
        ]);
      }
    }
  });

  /** The same, of a turn that is not parked: one that was stuck, say, and told to go on. */
  async function answeredByAlice(left: Thread): Promise<void> {
    await leftByAlice(left);
    await answerInStorage(left);
    await mark(left.storage, {
      answerReady: true,
    });
  }

  /** Alice's call is allowed, by a host that dies before it resumes the turn. */
  async function answerInStorage(left: Thread): Promise<void> {
    const dying = left.open({
      hasHook: false,
      adapter: {
        ...left.storage,
        swap: async (key, prev, next) =>
          key === 'turn-lease:t'
            ? await new Promise<never>(() => {})
            : ((await left.storage.swap?.(key, prev, next)) ?? false),
      },
    });
    void dying.execute(allow('a'), THREAD);
    for (let i = 0; i < 400; i += 1) {
      if (JSON.stringify(await left.storage.get(RECORD)).includes('answerReady')) {
        return;
      }
      await Bun.sleep(1);
    }
    expect.unreachable('the answer was not stored');
  }

  for (const [what, isSameHost, options, who] of [
    [
      'its own when the decision brings none',
      true,
      THREAD,
      'alice',
    ],
    [
      'those of the host when the decision brings none and it ran elsewhere',
      false,
      {
        ...THREAD,
        resourceId: 'bob',
      },
      'host',
    ],
    [
      'those of the decision that brings some',
      false,
      {
        ...THREAD,
        ...optionsOf('bob'),
      },
      'bob',
    ],
  ] as const) {
    it(`has ${what}`, async () => {
      const left = thread();
      let harness = left.open();
      if (isSameHost) {
        await parkAlice(harness);
      } else {
        await leftByAlice(left);
        harness = left.open();
      }
      await harness.execute(allow('a'), options);
      await settled(harness);
      expect(left.runs).toEqual([
        alices(who),
      ]);
    });
  }

  for (const action of [
    'continue',
    'restart',
  ] as const) {
    it(`has the options of the person who settles it with ${action}, or else the host's`, async () => {
      for (const [options, who] of [
        [
          optionsOf('bob'),
          'bob',
        ],
        [
          {},
          'host',
        ],
      ] as const) {
        const left = thread();
        await leftByAlice(left, STUCK);
        const harness = left.open();
        await harness.execute(settle(action), {
          ...THREAD,
          ...options,
        });
        await settled(harness);
        // A turn that runs from the top has its first message's round again, and waits again.
        if (left.runs.length === 0) {
          await harness.execute(allow('a'), {
            ...THREAD,
            ...options,
          });
          await settled(harness);
        }
        expect(
          left.runs.map(({ state, tools }) => [
            state,
            tools,
          ]),
        ).toEqual([
          [
            who,
            alices(who).tools,
          ],
        ]);
      }
    });
  }

  it('has none of a message that only finds it decided, which then runs with its own', async () => {
    const left = thread();
    await answeredByAlice(left);
    const harness = left.open();
    await send(harness, 'bob', 'say');
    await settled(harness);
    expect(left.runs).toEqual([
      alices('host'),
      bobs,
    ]);
    expect(left.asked).toEqual([
      'ask',
    ]);
  });

  it('has none of a trigger, whose turn after it has none but the harness’s', async () => {
    const left = thread();
    await answeredByAlice(left);
    const source = ticks();
    const harness = left.open({
      source,
    });
    await harness.start();
    await source.emit({
      type: 'tick',
      id: 'e1',
      payload: {},
    });
    for (let i = 0; i < 400 && left.runs.length < 2; i += 1) {
      await Bun.sleep(1);
    }
    await settled(harness);
    expect(left.runs).toEqual([
      alices('host'),
      ran([
        expect.any(String),
      ]),
    ]);
    await harness.close();
  });

  it('has those of the host when it is woken where it ran, with none named', async () => {
    const left = thread();
    const harness = left.open();
    await parkAlice(harness);
    await answerInStorage(left);
    await within(harness.wake(THREAD), 'the wake');
    await settled(harness);
    // A wake asks the host, which may have fresh credentials by now.
    expect(left.runs).toEqual([
      alices('host'),
    ]);
  });

  for (const deliveryMode of [
    'between-rounds',
    'next-item',
  ] as const) {
    for (const [where, isSameHost, hasHook, who] of [
      [
        'its own, where it ran here',
        true,
        true,
        'alice',
      ],
      [
        "the host's, where it ran elsewhere",
        false,
        true,
        'host',
      ],
      [
        'only what storage has, where the host gives none',
        false,
        false,
        undefined,
      ],
    ] as const) {
      it(`has ${where}, and not those of a steer that wakes it (${deliveryMode})`, async () => {
        const left = thread();
        let harness = left.open({
          hasHook,
        });
        if (isSameHost) {
          await parkAlice(harness);
        } else {
          await leftByAlice(left);
          harness = left.open({
            hasHook,
          });
        }
        await sendAs(harness, deliveryMode, {
          who: 'bob',
          id: 'say',
        });
        await settled(harness);
        expect(left.runs).toEqual([
          {
            ...alices(who),
            // The checkpoint has the state.
            state: who ?? 'alice',
          },
        ]);
      });
    }
  }

  for (const [again, who] of [
    [
      'kept',
      'host',
    ],
    [
      'ask',
      'alice',
    ],
  ] as const) {
    it(`has those of the ${who} when '${again}' comes again, of a kept message and the one that started it`, async () => {
      const storage = durable();
      await storage.set(RECORD, {
        items: [],
        steers: [
          {
            id: 'kept',
            input: 'kept',
            deliveryMode: 'next-turn',
            enqueuedAt: 1,
            resourceId: 'bob',
          },
        ],
      });
      const left = thread(storage);
      await leftByAlice(left);
      // It resumes once before, with nothing decided, and parks again.
      const between = left.open({
        autoWake: false,
      });
      await between.wake(THREAD);
      await settled(between);
      await between.close();
      recalled.clear();
      await answerInStorage(left);
      await mark(left.storage, {
        answerReady: true,
      });
      // What a host is told of it: who it is for, though a message of Bob's comes first.
      const told = {
        messageIds: [
          'kept',
          'ask',
        ],
        startedBy: 'ask',
        resourceId: 'alice',
      };
      const harness = left.open();
      expect(left.seen.at(-1)).toMatchObject(told);
      expect((await harness.getStoredThread(THREAD.threadId))?.turn).toMatchObject(told);
      await send(harness, again === 'kept' ? 'bob' : 'alice', again);
      await settled(harness);
      expect(left.runs).toEqual([
        ran(
          [
            'kept',
            'ask',
          ],
          'alice',
          who,
        ),
      ]);
    });
  }

  it('has those of a decision without a message that comes as another message opens', async () => {
    const left = thread();
    await leftByAlice(left);
    // Its host died after it took the turn up.
    await mark(left.storage, {});
    const gate = Promise.withResolvers<void>();
    let isWaiting = false;
    const harness = left.open({
      hasHook: false,
      adapter: {
        ...left.storage,
        swap: async (key, prev, next) => {
          if (key === 'turn-lease:t' && !isWaiting) {
            isWaiting = true;
            await gate.promise;
          }
          return (await left.storage.swap?.(key, prev, next)) ?? false;
        },
      },
    });
    await send(harness, 'bob', 'say');
    for (let i = 0; i < 400 && !isWaiting; i += 1) {
      await Bun.sleep(1);
    }
    const decided = harness.execute(allow('a'), {
      ...THREAD,
      ...optionsOf('alice'),
    });
    await Bun.sleep(5);
    gate.resolve();
    await decided;
    await settled(harness);
    expect(left.runs).toEqual([
      alices('alice'),
      bobs,
    ]);
  });

  it('has those of a decision that comes while the host is asked', async () => {
    const left = thread();
    await answeredByAlice(left);
    let decided: Promise<void> | undefined;
    const harness = left.open({
      beforeHook: async () => {
        decided ??= harness.execute(allow('a'), {
          ...THREAD,
          ...optionsOf('bob'),
        });
        await Bun.sleep(10);
      },
    });
    // It opens the turn itself, so the host is asked then. A wake asks before it is queued.
    await harness.execute('ask', {
      ...THREAD,
      messageId: 'ask',
    });
    await decided;
    await settled(harness);
    expect(left.runs).toEqual([
      alices('bob'),
    ]);
  });

  it('has those of a decision once: a wake after that asks the host', async () => {
    const left = thread();
    await leftByAlice(left);
    await mark(left.storage, STUCK);
    const harness = left.open({
      autoWake: false,
    });
    // It goes on, and parks again on the call.
    await harness.execute(
      [
        settle('continue'),
      ],
      {
        ...THREAD,
        ...optionsOf('bob'),
      },
    );
    await settled(harness);
    await answerInStorage(left);
    recalled.clear();
    await harness.wake(THREAD);
    await settled(harness);
    expect(left.runs).toEqual([
      alices('host'),
    ]);
  });

  for (const isFirst of [
    true,
    false,
  ]) {
    it(`has those of the decision that brings some, of two (${isFirst ? 'first' : 'second'})`, async () => {
      const left = thread();
      await leftByAlice(left);
      await mark(left.storage, STUCK);
      const harness = left.open({
        hasHook: false,
      });
      const bare = {
        ...THREAD,
        resourceId: 'bob',
      };
      const full = {
        ...THREAD,
        ...optionsOf('bob'),
      };
      await Promise.all([
        harness.execute(
          [
            settle('continue'),
          ],
          isFirst ? full : bare,
        ),
        harness.execute(allow('a'), isFirst ? bare : full),
      ]);
      await settled(harness);
      expect(left.runs).toEqual([
        alices('bob'),
      ]);
    });
  }

  it('keeps its own when a message that was to replace it cannot start', async () => {
    const left = thread();
    let isBroken = false;
    const harness = left.open({
      hasHook: false,
      adapter: {
        ...left.storage,
        swapGuarded: undefined,
        swap: async (key, prev, next) => {
          if (isBroken && key === RECORD) {
            throw new Error('storage is down');
          }
          return (await left.storage.swap?.(key, prev, next)) ?? false;
        },
      },
    });
    await parkAlice(harness);
    isBroken = true;
    await sendAs(harness, 'interrupt', {
      who: 'bob',
      id: 'stop',
    });
    await settled(harness);
    isBroken = false;
    expect(left.runs).toEqual([]);
    await harness.execute(allow('a'), THREAD);
    await settled(harness);
    expect(left.runs).toEqual([
      alices('alice'),
    ]);
  });

  it('has none of another person’s message with the id of the one that started it', async () => {
    const left = thread();
    await answeredByAlice(left);
    const harness = left.open();
    await send(harness, 'bob', 'ask');
    await settled(harness);
    expect(left.runs).toEqual([
      alices('host'),
    ]);
  });

  it('has those of a decision that comes as another message opens', async () => {
    const left = thread();
    await answeredByAlice(left);
    const harness = left.open();
    await Promise.all([
      send(harness, 'bob', 'say'),
      harness.execute(
        [
          allow('a'),
          createMessage('go', 'user'),
        ],
        {
          ...THREAD,
          ...optionsOf('alice'),
          messageId: 'go',
        },
      ),
    ]);
    await settled(harness);
    expect(left.runs[0]).toEqual(alices('alice'));
  });

  for (const [keptSteers, isDecision] of [
    [
      'apply',
      false,
    ],
    [
      'drop',
      false,
    ],
    [
      'drop',
      true,
    ],
  ] as const) {
    const who = isDecision ? 'decision' : 'steer';
    it(`does what a ${who} that wakes it says of the steers on record (${keptSteers})`, async () => {
      const left = thread();
      await leftByAlice(left);
      const record = z.looseObject({}).parse(await left.storage.get(RECORD));
      await left.storage.set(RECORD, {
        ...record,
        steers: [
          {
            id: 'old',
            input: 'an old steer',
            deliveryMode: 'between-rounds',
            enqueuedAt: 1,
          },
        ],
      });
      const harness = left.open();
      await (isDecision
        ? harness.execute(allow('a'), {
            ...THREAD,
            keptSteers,
          })
        : harness.execute('say', {
            ...THREAD,
            ...optionsOf('bob'),
            messageId: 'say',
            deliveryMode: 'between-rounds',
            keptSteers,
          }));
      await settled(harness);
      expect(left.runs.map(({ tools }) => tools)).toEqual([
        alices('host').tools,
      ]);
      expect(JSON.stringify(await left.storage.get(RECORD)).includes('an old steer')).toBe(
        keptSteers === 'apply',
      );
    });
  }

  it.each([
    [
      undefined,
      false,
    ],
    [
      'apply',
      true,
    ],
  ] as const)('leaves what a decision says of the steers on record to an interrupt that replaces it and says %s', async (own, isLeft) => {
    const left = thread();
    await leftByAlice(left);
    const record = z.looseObject({}).parse(await left.storage.get(RECORD));
    await left.storage.set(RECORD, {
      ...record,
      steers: [
        {
          id: 'old',
          input: 'an old steer',
          deliveryMode: 'between-rounds',
          enqueuedAt: 1,
        },
      ],
    });
    const harness = left.open();
    await leaseElsewhere(left.storage);
    const deciding = harness.execute(allow('a'), {
      ...THREAD,
      keptSteers: 'drop',
    });
    for (let tries = 0; harness.getStatus(THREAD).kind !== 'generating'; tries++) {
      assert(tries < 200, 'the turn did not open');
      await Bun.sleep(5);
    }
    await harness.execute('stop', {
      ...THREAD,
      deliveryMode: 'interrupt',
      messageId: 'stop',
      keptSteers: own,
    });
    await leaseElsewhere(left.storage, 0);
    await deciding;
    await settled(harness);
    expect(left.runs[0]?.took).toEqual([
      'stop',
    ]);
    expect(JSON.stringify(await left.storage.get(RECORD)).includes('an old steer')).toBe(isLeft);
  });

  it('has none of another of its messages that comes again', async () => {
    const left = thread();
    const first = left.open({
      autoWake: false,
    });
    // The first message fills the queue up behind it.
    await Promise.all([
      send(first, 'alice', 'hello'),
      send(first, 'alice', 'ask'),
      send(first, 'bob', 'say'),
    ]);
    await settled(first);
    await first.close();
    left.runs.length = 0;
    await answerInStorage(left);
    const harness = left.open();
    await send(harness, 'bob', 'say');
    await settled(harness);
    expect(left.runs).toEqual([
      ran(
        [
          'ask',
          'say',
        ],
        'alice',
        'host',
      ),
    ]);
  });
});
