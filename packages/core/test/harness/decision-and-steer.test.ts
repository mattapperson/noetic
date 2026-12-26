/**
 * A steer skips the held calls that nobody has decided, and no others: "What was decided is
 * therefore always acted on" (spec 08 § Sessions and the Message Queue).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextLayer } from '@noetic-tools/context';
import type {
  ContextData,
  DecisionItem,
  DeliveryMode,
  Item,
  StorageAdapter,
} from '@noetic-tools/types';
import { frameworkCast, SteerAction, SteerPoint } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel } from '../../src/builders/step-builders';
import { hold, tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import { durable, LEASE, swapOnly, THREAD, userText, within } from './_two-holds';

//#region Fixtures

const servers: FakeOpenRouter[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

/** Each is a tool, and the one call to it. `tell` leaves its result to a person. */
type Name = 'a' | 'b' | 'tell';

const SKIPPED = 'Skipped: a new message arrived before this tool call ran.';
const DENIED = expect.stringMatching(/^Tool call denied/);
const HURRY = 'and hurry';
/** Long enough that no turn parks. */
const LIVE = 6e4;

const OutputSchema = z.object({
  type: z.literal('function_call_output'),
  call_id: z.string(),
  output: z.string(),
});

const callId = (name: Name): string => `call_${name}`;

const say = (action: 'allow' | 'deny', name: Name): DecisionItem => ({
  type: 'noetic:decision',
  callId: callId(name),
  action,
});

const tell = (output: string): DecisionItem => ({
  type: 'noetic:decision',
  callId: callId('tell'),
  output,
});

interface Fixture {
  readonly runs: string[];
  open(storage: StorageAdapter, graceMs: number, layers?: ContextLayer[]): AgentHarness;
  /** What the model was told of each call. */
  outputs(): Record<string, unknown>;
  /** The texts of the last request. */
  lastRequest(): string;
}

/** An agent that calls `names` in its first round and then answers. */
function asking(names: ReadonlyArray<Name>, onRun: (name: Name) => void = () => {}): Fixture {
  const server = startFakeOpenRouter((input) =>
    input.some((entry) => OutputSchema.safeParse(entry).success)
      ? [
          {
            type: 'message',
            id: 'msg_done',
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
        ]
      : names.map((name) => ({
          type: 'function_call',
          id: `fc_${name}`,
          call_id: callId(name),
          name,
          arguments: '{}',
          status: 'completed',
        })),
  );
  servers.push(server);
  const runs: string[] = [];
  const tools = names.map((name) =>
    tool({
      name,
      description: name,
      input: z.object({}),
      output: z.string(),
      needsApproval: name !== 'tell',
      execute: async () => {
        runs.push(name);
        onRun(name);
        await Bun.sleep(5);
        return name === 'tell' ? hold({}) : `ran ${name}`;
      },
    }),
  );
  return {
    runs,
    open: (storage, graceMs, contextLayers) =>
      new AgentHarness({
        name: 'decision-and-steer',
        params: {},
        contextLayers,
        agentGraph: callModel<ContextData, string, string>({
          id: 'agent',
          model: 'test/model',
          tools,
        }),
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: server.baseUrl,
        },
        environment: {
          storage: {
            adapter: storage,
            park: {
              graceMs,
            },
          },
        },
      }),
    outputs: () =>
      Object.fromEntries(
        (server.rounds.at(-1)?.input ?? []).flatMap((entry) => {
          const { data } = OutputSchema.safeParse(entry);
          return data
            ? [
                [
                  data.call_id.replace('call_', ''),
                  data.output,
                ],
              ]
            : [];
        }),
      ),
    lastRequest: () => JSON.stringify(server.rounds.at(-1)?.input),
  };
}

/** Start the turn, and wait until every call is held, and the turn parked if it is to park. */
async function holdAll(harness: AgentHarness, count: number, parks: boolean): Promise<void> {
  await harness.execute('go', THREAD);
  if (parks) {
    assert((await harness.getAgentResponse(THREAD)).parked);
  }
  while ((await harness.pending(THREAD)).length < count) {
    await Bun.sleep(1);
  }
}

const STORAGES = [
  {
    kind: 'none',
    make: () => createInMemoryStorage(),
    // Without `swap` no other process can answer, so the turn does not park.
    waits: [
      'in process',
    ],
  },
  {
    kind: 'swap',
    make: swapOnly,
    waits: [
      'in process',
      'parked',
    ],
  },
  {
    kind: 'swapGuarded',
    make: durable,
    waits: [
      'in process',
      'parked',
    ],
  },
] as const;

const MODES = [
  'between-rounds',
  'next-item',
] as const satisfies ReadonlyArray<DeliveryMode>;

const CASES: ReadonlyArray<{
  what: string;
  names: ReadonlyArray<Name>;
  decisions: ReadonlyArray<DecisionItem>;
  runs: ReadonlyArray<Name>;
  outputs: Record<string, unknown>;
}> = [
  {
    what: 'runs both calls that were allowed',
    names: [
      'a',
      'b',
    ],
    decisions: [
      say('allow', 'b'),
      say('allow', 'a'),
    ],
    runs: [
      'a',
      'b',
    ],
    outputs: {
      a: 'ran a',
      b: 'ran b',
    },
  },
  {
    what: 'denies both calls that were denied',
    names: [
      'a',
      'b',
    ],
    decisions: [
      say('deny', 'b'),
      say('deny', 'a'),
    ],
    runs: [],
    outputs: {
      a: DENIED,
      b: DENIED,
    },
  },
  {
    what: 'runs the call that was allowed and skips the one nobody decided',
    names: [
      'a',
      'b',
    ],
    decisions: [
      say('allow', 'b'),
    ],
    runs: [
      'b',
    ],
    outputs: {
      a: SKIPPED,
      b: 'ran b',
    },
  },
  {
    what: 'denies the call that was denied and skips the one nobody decided',
    names: [
      'a',
      'b',
    ],
    decisions: [
      say('deny', 'a'),
    ],
    runs: [],
    outputs: {
      a: DENIED,
      b: SKIPPED,
    },
  },
  {
    what: 'passes on the answer to a question and skips the call nobody decided',
    names: [
      'a',
      'tell',
    ],
    decisions: [
      tell('the new address'),
    ],
    runs: [
      'tell',
    ],
    outputs: {
      a: SKIPPED,
      tell: 'the new address',
    },
  },
];

/** `storage`, which copies what it holds to `left` when it first stores an answer to a call. */
function copiedOnAnswer(storage: StorageAdapter, left: StorageAdapter) {
  const copied = Promise.withResolvers<void>();
  let hasCopied = false;
  const copy = async (key: string, value: unknown): Promise<void> => {
    const isAnswer = z
      .looseObject({
        resolution: z.unknown(),
      })
      .safeParse(value);
    if (hasCopied || !key.includes(':held:') || isAnswer.data?.resolution === undefined) {
      return;
    }
    hasCopied = true;
    for (const each of await storage.list('')) {
      // The lease of the host that dies here has run out.
      if (each !== LEASE) {
        await left.set(each, structuredClone(await storage.get(each)));
      }
    }
    copied.resolve();
  };
  const { swap, swapGuarded } = storage;
  const adapter: StorageAdapter = {
    ...storage,
    set: async (key, value) => {
      await storage.set(key, value);
      await copy(key, value);
    },
    swap:
      swap &&
      (async (key, prev, next) => {
        const isDone = await swap(key, prev, next);
        await (isDone && copy(key, next));
        return isDone;
      }),
    swapGuarded:
      swapGuarded &&
      (async (params) => {
        const isDone = await swapGuarded(params);
        await (isDone && copy(params.key, params.next));
        return isDone;
      }),
  };
  return {
    adapter,
    copied: copied.promise,
  };
}

function steerLayer(points: ReadonlyArray<SteerPoint>, seen: string[][]): ContextLayer {
  return frameworkCast<ContextLayer>({
    id: 'steer-policy',
    slot: 0,
    scope: 'execution',
    hooks: {
      onSteer: async ({
        point,
        pendingCalls,
      }: {
        point: SteerPoint;
        pendingCalls: ReadonlyArray<{
          callId: string;
        }>;
      }) => {
        if (points.includes(point)) {
          seen.push(pendingCalls.map((call) => call.callId));
          return {
            action: SteerAction.Apply,
          };
        }
        return {
          action: SteerAction.Defer,
        };
      },
    },
  });
}

//#endregion

for (const { kind, make, waits } of STORAGES) {
  for (const wait of waits) {
    for (const mode of MODES) {
      describe(`a decision and a ${mode} steer (storage: ${kind}, turn ${wait})`, () => {
        const isParked = wait === 'parked';
        const steer = {
          ...THREAD,
          deliveryMode: mode,
        };

        for (const { what, names, decisions, runs, outputs } of CASES) {
          const check = async (
            send: (harness: AgentHarness, message: Item) => Promise<unknown>,
          ): Promise<void> => {
            const fixture = asking(names);
            const harness = fixture.open(make(), isParked ? 0 : LIVE);
            await holdAll(harness, names.length, isParked);
            await send(harness, userText(HURRY));
            const response = await within(harness.getAgentResponse(THREAD), 'the turn');
            expect(response.text).toBe('done');
            expect(
              [
                ...fixture.runs,
              ].sort(),
            ).toEqual([
              ...runs,
            ]);
            expect(fixture.outputs()).toEqual(outputs);
            expect(fixture.lastRequest()).toContain(HURRY);
            expect(await harness.pending(THREAD)).toEqual([]);
          };

          it(`${what}, in one execute()`, () =>
            check((harness, message) =>
              harness.execute(
                [
                  ...decisions,
                  message,
                ],
                steer,
              ),
            ));

          it(`${what}, the steer just after`, () =>
            check((harness, message) =>
              Promise.all([
                harness.execute(
                  [
                    ...decisions,
                  ],
                  THREAD,
                ),
                harness.execute(
                  [
                    message,
                  ],
                  steer,
                ),
              ]),
            ));
        }

        for (const action of [
          'allow',
          'deny',
        ] as const) {
          it(`acts on '${action}' on the next host when the first dies before the steer`, async () => {
            const names: Name[] = [
              'a',
              'b',
            ];
            const left = make();
            const { adapter, copied } = copiedOnAnswer(make(), left);
            const first = asking(names);
            const dying = first.open(adapter, isParked ? 0 : LIVE);
            await holdAll(dying, 2, isParked);
            const accepted = dying.execute(say(action, 'b'), THREAD);
            await copied;

            const second = asking(names);
            const next = second.open(left, isParked ? 0 : LIVE);
            // A message on its own replaces a turn that did not park when its host died, so it
            // comes with the decision again. A parked turn is resumed for the steer alone.
            await next.execute(
              [
                ...(isParked
                  ? []
                  : [
                      say(action, 'b'),
                    ]),
                userText(HURRY),
              ],
              steer,
            );
            const response = await within(next.getAgentResponse(THREAD), 'the turn');

            expect(response.text).toBe('done');
            expect(second.runs).toEqual(
              action === 'allow'
                ? [
                    'b',
                  ]
                : [],
            );
            expect(second.outputs()).toEqual({
              a: SKIPPED,
              b: action === 'allow' ? 'ran b' : DENIED,
            });
            expect(second.lastRequest()).toContain(HURRY);

            await accepted;
            await dying.abort(THREAD);
          });
        }
      });
    }
  }
}

describe('a steer that a layer applies before a tool call', () => {
  it('skips the calls of a resumed round that nobody decided, and offers only those', async () => {
    const seen: string[][] = [];
    const fixture = asking([
      'a',
      'b',
    ]);
    const harness = fixture.open(durable(), 0, [
      steerLayer(
        [
          SteerPoint.BeforeToolCall,
        ],
        seen,
      ),
    ]);
    await holdAll(harness, 2, true);

    await harness.execute(
      [
        say('allow', 'b'),
        userText(HURRY),
      ],
      {
        ...THREAD,
        deliveryMode: 'between-rounds',
      },
    );
    await within(harness.getAgentResponse(THREAD), 'the turn');

    expect(seen).toEqual([
      [
        'call_a',
      ],
    ]);
    expect(fixture.runs).toEqual([
      'b',
    ]);
    expect(fixture.outputs()).toEqual({
      a: SKIPPED,
      b: 'ran b',
    });
  });

  it('is not asked about a round whose calls were all decided', async () => {
    const seen: string[][] = [];
    const fixture = asking([
      'a',
      'b',
    ]);
    const harness = fixture.open(durable(), 0, [
      steerLayer(
        [
          SteerPoint.BeforeToolCall,
          SteerPoint.Held,
          SteerPoint.BeforeRound,
        ],
        seen,
      ),
    ]);
    await holdAll(harness, 2, true);

    await harness.execute(
      [
        say('allow', 'b'),
        say('deny', 'a'),
        userText(HURRY),
      ],
      {
        ...THREAD,
        deliveryMode: 'between-rounds',
      },
    );
    await within(harness.getAgentResponse(THREAD), 'the turn');

    // The round is over by then: no call is left for the steer to skip.
    expect(seen).toEqual([
      [],
    ]);
    expect(fixture.outputs()).toEqual({
      a: DENIED,
      b: 'ran b',
    });
    expect(fixture.lastRequest()).toContain(HURRY);
  });
});
