/**
 * Whatever cuts a round short, the model is never sent what a provider refuses: reasoning without
 * what it led to, a call without a result, a result without a call (spec 08 § Valid history).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { history } from '@noetic-tools/context';
import type { ContextData, ContextLayer, DeliveryMode, Item, Step } from '@noetic-tools/types';
import { createMessage, frameworkCast, SteeringAction } from '@noetic-tools/types';
import { z } from 'zod';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { leaseKey } from '../../src/runtime/durable/turn-lease';
import { notRunResult } from '../../src/util/not-run';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import type { Storage } from './_worker';
import { gated, leaseElsewhere, STORAGES, storageOf, THREAD } from './_worker';

//#region Helpers

const RECORD = 'session:t';
const STORED = [
  'plain',
  'swap',
  'guarded',
] as const;
const NOT_RUN =
  'Not run: the turn was cut off before it started. Ask for it again if it is still needed.';
const MAY_HAVE_RUN = '=>c1 Interrupted while it was running. It may have taken effect.';

const reasoning = (id: string) => ({
  type: 'reasoning',
  id,
  summary: [],
});
const call = (id: string, name = 'act') => ({
  type: 'function_call',
  id: `fc_${id}`,
  call_id: id,
  name,
  arguments: '{}',
  status: 'completed',
});
const says = (text: string) => ({
  type: 'message',
  id: `msg_${text}`,
  role: 'assistant',
  status: 'completed',
  content: [
    {
      type: 'output_text',
      text,
      annotations: [],
    },
  ],
});

const PartsSchema = z.array(
  z.looseObject({
    text: z.string(),
  }),
);
const EntrySchema = z.looseObject({
  type: z.string().optional(),
  id: z.string().optional(),
  role: z.string().optional(),
  call_id: z.string().optional(),
  output: z.unknown().optional(),
  content: z.unknown().optional(),
});

/** An entry of a request, in short. */
function lineOf(raw: unknown): string {
  const { type, id, role, call_id, output, content } = EntrySchema.parse(raw);
  if (role) {
    const text =
      typeof content === 'string'
        ? content
        : PartsSchema.parse(content)
            .map((part) => part.text)
            .join('');
    return `${role}: ${text}`;
  }
  if (type === 'function_call') {
    return `calls ${call_id}`;
  }
  return type === 'function_call_output' ? `=>${call_id} ${output}` : `${id}`;
}

const worlds: World[] = [];
afterEach(() => {
  for (const world of worlds.splice(0)) {
    world.server.stop();
  }
});

async function sees(isSo: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let tries = 0; !(await isSo()); tries += 1) {
    assert(tries < 1e3, `never: ${what}`);
    await Bun.sleep(2);
  }
}

/** One thread, hosts that can die, and a model that says `replies`, one for each round. */
class World {
  readonly server: FakeOpenRouter;
  readonly storage;
  /** The calls whose tool ran, each time. */
  readonly runs: string[] = [];
  steerWhileHeld: 'apply' | 'defer' = 'apply';
  layers: ContextLayer[] = [];
  /** The flow that has the `agent` step in it. */
  around = (agent: Step<ContextData, string, string>): Step<ContextData, string, string> => agent;
  /** What `act` waits for. */
  gate: Promise<void> = Promise.resolve();

  constructor(
    kind: Storage,
    readonly replies: unknown[][],
  ) {
    this.storage = storageOf(kind);
    this.server = startFakeOpenRouter(
      () =>
        replies[this.server.rounds.length - 1] ?? [
          says(`re ${this.server.rounds.length}`),
        ],
    );
    worlds.push(this);
  }

  /** `round` pauses after `items`. Returns what lets it go on. */
  pause(items: number, round = 1): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.server.pauseAt.set(round, {
      items,
      until: promise,
    });
    return resolve;
  }

  /** `before` is waited for ahead of each storage operation. `next` is what it writes. */
  host(
    before: (key: string, next?: unknown) => unknown = () => undefined,
    flow?: Step<ContextData, string, string>,
  ): {
    harness: AgentHarness;
    die(): void;
  } {
    let isDead = false;
    const storage = this.storage && gated(this.storage, before);
    const adapter =
      storage &&
      new Proxy(storage, {
        get: (target, key) =>
          isDead ? () => new Promise(() => undefined) : Reflect.get(target, key),
      });
    const made = (name: string, needsApproval: boolean) =>
      tool({
        name,
        description: name,
        needsApproval,
        input: z.object({}),
        output: z.string(),
        execute: async (_input, { callId }) => {
          this.runs.push(String(callId));
          await this.gate;
          return 'ok';
        },
      });
    const harness = new AgentHarness({
      name: 'valid',
      params: {},
      agentGraph:
        flow ??
        this.around(
          callModel<ContextData, string, string>({
            id: 'agent',
            model: 'test/model',
            tools: [
              made('act', false),
              made('pay', true),
            ],
          }),
        ),
      contextLayers: this.layers,
      // A steer waits behind the question, as it does for a thread that says so.
      steerWhileHeld: this.steerWhileHeld,
      approveToolCall: () => ({
        action: SteeringAction.Hold,
      }),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: this.server.baseUrl,
      },
      ...(adapter && {
        environment: {
          storage: {
            adapter,
            park: {
              graceMs: 0,
              autoWake: false,
            },
          },
        },
      }),
    });
    return {
      harness,
      die: () => {
        isDead = true;
      },
    };
  }

  /** What the model was sent in `round`, the last one unless given. */
  asked(round = this.server.rounds.length): string[] {
    return (this.server.rounds[round - 1]?.input ?? []).map(lineOf);
  }

  /** What the thread's record has once the turn is over: it, too, has only what a provider takes. */
  async expectStored(): Promise<void> {
    const record = await this.storage?.get<{
      items: Array<{
        callId?: string;
      }>;
    }>(RECORD);
    if (!record) {
      expect(this.storage).toBeUndefined();
      return;
    }
    expect(
      record.items.map((item) =>
        lineOf({
          ...item,
          call_id: item.callId,
        }),
      ),
    ).toEqual([
      ...this.asked(),
      `assistant: re ${this.server.rounds.length}`,
    ]);
  }

  /** Whether the ledger has the item with this id. */
  async hasOnRecord(id: string): Promise<boolean> {
    const { storage } = this;
    assert(storage);
    const keys = (await storage.list('')).filter((key) => key.includes(':ledger:'));
    return JSON.stringify(await Promise.all(keys.map((key) => storage.get(key)))).includes(
      `"${id}"`,
    );
  }

  /** `one` runs on a host that dies once `isThen()`. Its lease is another's until `freed()`. */
  async cut(isThen: () => boolean | Promise<boolean>): Promise<void> {
    const { harness, die } = this.host();
    await send(harness, 'one');
    await sees(isThen, 'the turn got that far');
    die();
    await this.lease(Date.now() + 1e6);
  }

  async lease(heldUntil: number): Promise<void> {
    if (this.storage?.swap) {
      await leaseElsewhere(this.storage, heldUntil);
    }
  }
}

const send = (
  harness: AgentHarness,
  text: string,
  deliveryMode: DeliveryMode = 'next-turn',
): Promise<void> =>
  harness.execute(text, {
    ...THREAD,
    messageId: text,
    deliveryMode,
  });

/** Allows whatever waits for a person. */
async function allow(harness: AgentHarness): Promise<void> {
  for (const { callId, argsHash } of await harness.pending(THREAD)) {
    await harness.execute(
      {
        type: 'noetic:decision',
        callId,
        argsHash,
        action: 'allow',
      },
      THREAD,
    );
  }
}

/** A round whose stream can stop between reasoning and the call that it led to. */
const TWO_CALLS = [
  reasoning('rs_1'),
  call('c1'),
  reasoning('rs_2'),
  call('c2'),
];

//#endregion

describe.each([
  ...STORED,
])('a round that was cut after reasoning (%s)', (kind) => {
  it('keeps none of that reasoning in the turn of an interrupt', async () => {
    const world = new World(kind, [
      TWO_CALLS,
    ]);
    world.pause(3);
    await world.cut(() => world.hasOnRecord('rs_2'));
    const { harness } = world.host();
    const sent = [
      send(harness, 'one'),
      send(harness, 'stop', 'interrupt'),
    ];
    await Bun.sleep(5);
    await world.lease(0);
    await Promise.all(sent);
    await harness.waitForIdle();
    const kept = [
      'user: one',
      'rs_1',
      'calls c1',
      ...(world.runs.length > 0
        ? [
            '=>c1 ok',
          ]
        : [
            MAY_HAVE_RUN,
          ]),
      'user: stop',
    ];
    expect(world.asked(2)).toEqual(kept);
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      ...kept,
      'assistant: re 2',
      'user: later',
    ]);
    await world.expectStored();
  });

  it('keeps none of it when the turn goes on', async () => {
    const world = new World(kind, [
      TWO_CALLS,
    ]);
    world.pause(3);
    await world.cut(() => world.hasOnRecord('rs_2'));
    await world.lease(0);
    const { harness } = world.host();
    await send(harness, 'one');
    await harness.waitForIdle();
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      'user: one',
      'rs_1',
      'calls c1',
      '=>c1 ok',
      'assistant: re 2',
      'user: later',
    ]);
    expect(world.runs).toEqual([
      'c1',
    ]);
    await world.expectStored();
  });

  it('keeps none of it when the turn goes on and is interrupted in that round', async () => {
    const world = new World(kind, [
      TWO_CALLS,
    ]);
    world.pause(3);
    await world.cut(() => world.hasOnRecord('rs_2'));
    await world.lease(0);
    const { promise, resolve } = Promise.withResolvers<void>();
    world.gate = promise;
    const { harness } = world.host();
    await send(harness, 'one');
    await sees(() => world.runs.length === 1, 'the call runs');
    await send(harness, 'stop', 'interrupt');
    resolve();
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      'user: one',
      'rs_1',
      'calls c1',
      '=>c1 ok',
      'user: stop',
    ]);
    expect(world.runs).toEqual([
      'c1',
    ]);
    await world.expectStored();
  });
});

describe.each([
  ...STORED,
])('a call id that an earlier turn had too (%s)', (kind) => {
  it('is not taken for that one when its round is cut', async () => {
    const world = new World(kind, [
      [
        reasoning('rs_1'),
        call('c1'),
      ],
      [
        says('first'),
      ],
      [
        reasoning('rs_2'),
        call('c1'),
        reasoning('rs_3'),
        call('c2'),
      ],
    ]);
    const first = world.host();
    await send(first.harness, 'zero');
    await first.harness.waitForIdle();
    first.die();
    world.pause(3, 3);
    await world.cut(() => world.hasOnRecord('rs_3'));
    const { harness } = world.host();
    await send(harness, 'one');
    await Bun.sleep(5);
    await world.lease(0);
    await harness.waitForIdle();
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      'user: zero',
      'rs_1',
      'calls c1',
      '=>c1 ok',
      'assistant: first',
      'user: one',
      'rs_2',
      'calls c1',
      '=>c1 ok',
      'assistant: re 4',
      'user: later',
    ]);
    expect(world.runs).toEqual([
      'c1',
      'c1',
    ]);
    await world.expectStored();
  });
});

describe.each([
  ...STORAGES,
])('a stream that is still open after reasoning (%s)', (kind) => {
  it.each([
    1,
    3,
  ])('leaves a valid history when an interrupt stops it after %p items', async (items) => {
    const world = new World(kind, [
      TWO_CALLS,
    ]);
    const goOn = world.pause(items);
    const { harness } = world.host();
    await send(harness, 'one');
    await sees(() => world.server.rounds.length === 1, 'the model is asked');
    await Bun.sleep(10);
    await send(harness, 'stop', 'interrupt');
    goOn();
    await harness.waitForIdle();
    const kept = [
      'user: one',
      'user: stop',
    ];
    expect(world.asked()).toEqual(kept);
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      ...kept,
      'assistant: re 2',
      'user: later',
    ]);
    expect(world.runs).toEqual([]);
    await world.expectStored();
  });
});

/** The events of `harness` that finish an item of a stream, as they come. */
function finishedItems(harness: AgentHarness): string[] {
  const finished: string[] = [];
  const watch = async (): Promise<void> => {
    for await (const { type } of harness.getFullStream(THREAD)) {
      if (type === 'response.output_item.done') {
        finished.push(type);
      }
    }
  };
  void watch();
  return finished;
}

describe.each([
  ...STORAGES,
])('a steer that stops a stream (%s)', (kind) => {
  const steered = async (reply: unknown[], after: number): Promise<World> => {
    const world = new World(kind, [
      reply,
    ]);
    const goOn = world.pause(after);
    const { harness } = world.host();
    const finished = finishedItems(harness);
    await send(harness, 'one');
    await sees(() => world.server.rounds.length === 1, 'the model is asked');
    await sees(() => finished.length === after, 'the items before the pause have come');
    await Bun.sleep(10);
    await send(harness, 'steer', 'next-item');
    goOn();
    await harness.waitForIdle();
    expect(world.asked()).toEqual(world.asked(2));
    await send(harness, 'later');
    await harness.waitForIdle();
    return world;
  };

  it('leaves out reasoning that it stopped after, and keeps the rest in order', async () => {
    const world = await steered(TWO_CALLS, 2);
    const kept = [
      'user: one',
      'rs_1',
      'calls c1',
      '=>c1 ok',
      'user: steer',
    ];
    expect(world.asked(2)).toEqual(kept);
    expect(world.asked()).toEqual([
      ...kept,
      'assistant: re 2',
      'user: later',
    ]);
    expect(world.runs).toEqual([
      'c1',
    ]);
    await world.expectStored();
  });

  it('has each reasoning item ahead of what it led to', async () => {
    const world = await steered(
      [
        ...TWO_CALLS,
        reasoning('rs_3'),
      ],
      3,
    );
    const kept = [
      'user: one',
      'rs_1',
      'calls c1',
      'rs_2',
      'calls c2',
      '=>c1 ok',
      '=>c2 ok',
      'user: steer',
    ];
    expect(world.asked(2)).toEqual(kept);
    expect(world.runs).toEqual([
      'c1',
      'c2',
    ]);
  });

  it('leaves out all of a round that was only reasoning', async () => {
    const world = await steered(TWO_CALLS, 0);
    expect(world.asked(2)).toEqual([
      'user: one',
      'user: steer',
    ]);
    expect(world.asked()).toEqual([
      'user: one',
      'user: steer',
      'assistant: re 2',
      'user: later',
    ]);
    expect(world.runs).toEqual([]);
    await world.expectStored();
  });
});

const RoundEntrySchema = z.looseObject({
  kind: z.literal('callModel:round'),
  output: z.looseObject({
    items: z.array(z.unknown()),
  }),
});

/** A steer ends the first round behind `count` reasoning items, and the host dies in the next one. */
async function steerAndDie(world: World, count: number): Promise<void> {
  // It ends the round behind the item that comes next.
  const goOn = world.pause(count - 1);
  world.pause(0, 2);
  const { harness, die } = world.host();
  const finished = finishedItems(harness);
  await send(harness, 'one');
  await sees(() => world.server.rounds.length === 1, 'the model is asked');
  await sees(() => finished.length === count - 1, 'the items before the pause have come');
  await Bun.sleep(10);
  await send(harness, 'steer', 'next-item');
  goOn();
  await sees(() => world.server.rounds.length === 2, 'the model is asked again');
  die();
  await world.lease(0);
}

async function goOnWithoutSteer(world: World): Promise<AgentHarness> {
  const { harness } = world.host();
  await harness.execute('one', {
    ...THREAD,
    messageId: 'one',
    keptSteers: 'drop',
  });
  return harness;
}

/** How a round ends once its reasoning has come, and what becomes of its turn. */
const ENDS = {
  /** The host dies, and another one goes on. */
  dies: async (world: World, count: number): Promise<AgentHarness> => {
    await world.cut(() => world.hasOnRecord(`rs_${count}`));
    await world.lease(0);
    const { harness } = world.host();
    await send(harness, 'one');
    return harness;
  },
  /** The same, once a steer has ended the round. The one that goes on drops the steer. */
  'is steered and dies': async (world: World, count: number): Promise<AgentHarness> => {
    await steerAndDie(world, count);
    expect(await world.hasOnRecord(`rs_${count}`)).toBe(false);
    return goOnWithoutSteer(world);
  },
  /** The same, with the round recorded by a version that left the reasoning in it. */
  'is steered and dies in an earlier version': async (
    world: World,
    count: number,
  ): Promise<AgentHarness> => {
    await steerAndDie(world, count);
    const { storage } = world;
    assert(storage);
    for (const key of await storage.list('')) {
      const { success, data: entry } = RoundEntrySchema.safeParse(await storage.get(key));
      if (success) {
        const items = [
          'rs_1',
          'rs_2',
        ]
          .slice(0, count)
          .map(reasoning);
        await storage.set(key, {
          ...entry,
          output: {
            ...entry.output,
            items: [
              ...items,
              ...entry.output.items,
            ],
          },
        });
      }
    }
    expect(await world.hasOnRecord(`rs_${count}`)).toBe(true);
    return goOnWithoutSteer(world);
  },
  aborts: async (world: World, count: number): Promise<AgentHarness> => {
    const { harness } = world.host();
    await send(harness, 'one');
    await sees(() => world.hasOnRecord(`rs_${count}`), 'the reasoning is on record');
    await harness.abort(THREAD);
    return harness;
  },
  'loses its storage': async (world: World, count: number): Promise<AgentHarness> => {
    let isDown = false;
    const { harness } = world.host(() => {
      if (isDown) {
        throw new Error('storage is down');
      }
    });
    const goOn = world.pause(count);
    await send(harness, 'one');
    await sees(() => world.hasOnRecord(`rs_${count}`), 'the reasoning is on record');
    isDown = true;
    goOn();
    await harness.waitForIdle().catch(() => undefined);
    isDown = false;
    await send(harness, 'one');
    return harness;
  },
};

describe.each([
  ...STORED,
])('reasoning at the end of a round (%s)', (kind) => {
  const cases = Object.entries(ENDS).flatMap(([how, end]) =>
    [
      1,
      2,
    ].flatMap((count) =>
      [
        call('c1'),
        says('cut'),
      ].map((next) => ({
        what: `that ${how} after ${count}, before a ${next.type}`,
        end,
        count,
        next,
      })),
    ),
  );

  it.each(cases)('is in no request and not in the history: $what', async ({ end, count, next }) => {
    const cut = [
      reasoning('rs_1'),
      reasoning('rs_2'),
    ].slice(0, count);
    const world = new World(kind, [
      [
        ...cut,
        next,
      ],
      ...Array.from(
        {
          length: 4,
        },
        (_, at) => [
          reasoning(`rs_of_${at}`),
          says(`answer ${at}`),
        ],
      ),
    ]);
    world.pause(count);
    const harness = await end(world, count);
    await harness.waitForIdle();
    await send(harness, 'later');
    await harness.waitForIdle();
    const { storage } = world;
    assert(storage);
    expect(world.asked().at(-1)).toBe('user: later');
    const stored = JSON.stringify(await storage.get(RECORD));
    for (const { id } of cut) {
      expect(world.server.rounds.flatMap((_, at) => world.asked(at + 1))).not.toContain(id);
      expect(stored).not.toContain(`"${id}"`);
    }
  });

  it.each([
    call('c1'),
    says('whole'),
  ])('stays when it all came in one response, before a $type', async (next) => {
    const world = new World(kind, [
      [
        reasoning('rs_1'),
        reasoning('rs_2'),
        next,
      ],
    ]);
    const { harness } = world.host();
    await send(harness, 'one');
    await harness.waitForIdle();
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(world.asked().slice(0, 4)).toEqual([
      'user: one',
      'rs_1',
      'rs_2',
      next.type === 'message' ? 'assistant: whole' : 'calls c1',
    ]);
    await world.expectStored();
  });
});

describe.each([
  ...STORED,
])('a thread with a broken history on record (%s)', (kind) => {
  it('is sent without what no provider takes', async () => {
    const world = new World(kind, []);
    const { harness } = world.host();
    await send(harness, 'one');
    await harness.waitForIdle();
    const { storage } = world;
    assert(storage);
    const record = await storage.get<{
      items: unknown[];
    }>(RECORD);
    assert(record);
    await storage.set(RECORD, {
      ...record,
      items: [
        ...record.items,
        reasoning('rs_1'),
        {
          type: 'function_call',
          id: 'fc_c1',
          callId: 'c1',
          name: 'act',
          arguments: '{}',
          status: 'completed',
        },
        reasoning('rs_2'),
        {
          type: 'function_call_output',
          id: 'out',
          callId: 'c0',
          output: 'ok',
          status: 'completed',
        },
        reasoning('rs_3'),
      ],
    });
    const next = world.host().harness;
    await send(next, 'later');
    await next.waitForIdle();
    expect(world.asked()).toEqual([
      'user: one',
      'assistant: re 1',
      'user: later',
    ]);
  });
});

describe.each([
  ...STORED,
])('a call that waited for a person as its turn was cut (%s)', (kind) => {
  it.each(
    // Nothing keeps a decision apart from the turn that it lets go on without a park.
    kind === 'plain'
      ? [
          false,
        ]
      : [
          false,
          true,
        ],
  )('is asked for again after an interrupt, and runs once (approved before: %p)', async (isApproved) => {
    const world = new World(kind, [
      [
        reasoning('rs_1'),
        call('p1', 'pay'),
      ],
      [
        reasoning('rs_2'),
        call('p2', 'pay'),
      ],
    ]);
    const { storage } = world;
    assert(storage);
    // Without a lease no turn parks: its host dies as it waits.
    const isWaiting = async (): Promise<boolean> =>
      kind === 'plain'
        ? (await storage.list('execution:')).some((key) => key.includes(':held:'))
        : (
            await storage.get<{
              turn?: {
                parked?: unknown;
              };
            }>(RECORD)
          )?.turn?.parked !== undefined;
    await world.cut(isWaiting);
    if (isApproved) {
      const { harness, die } = world.host();
      await allow(harness);
      die();
    }
    // Its host died before it could park.
    const record = await storage.get<{
      turn: {
        parked?: unknown;
        answerReady?: unknown;
      };
    }>(RECORD);
    assert(record);
    const { parked: _parked, answerReady: _ready, ...turn } = record.turn;
    await storage.set(RECORD, {
      ...record,
      turn,
    });
    const { harness } = world.host();
    const sent = [
      send(harness, 'one'),
      send(harness, 'stop', 'interrupt'),
    ];
    await Bun.sleep(5);
    await world.lease(0);
    await Promise.all(sent);
    await sees(() => world.server.rounds.length === 2, 'the model is asked again');
    const isHeld = async (): Promise<boolean> =>
      (await harness.pending(THREAD)).some(({ callId }) => callId === 'p2');
    await sees(isHeld, 'the new call waits');
    expect(world.runs).toEqual([]);
    expect(world.asked()).toEqual([
      'user: one',
      'user: stop',
    ]);
    await allow(harness);
    await harness.waitForIdle();
    expect(world.runs).toEqual([
      'p2',
    ]);
  });
});

describe.each([
  ...STORAGES,
])('a steer that stopped the stream and was not heard yet (%s)', (kind) => {
  it('is heard in the turn of an interrupt, in its place', async () => {
    const world = new World(kind, [
      [
        call('c1'),
        call('c2'),
      ],
    ]);
    const goOn = world.pause(0);
    const { promise, resolve } = Promise.withResolvers<void>();
    world.gate = promise;
    const { harness } = world.host();
    await send(harness, 'one');
    await sees(() => world.server.rounds.length === 1, 'the model is asked');
    await Bun.sleep(10);
    await send(harness, 'steer', 'next-item');
    goOn();
    await sees(() => world.runs.length === 1, 'the call runs');
    await send(harness, 'after', 'between-rounds');
    await send(harness, 'stop', 'interrupt');
    resolve();
    await harness.waitForIdle();
    expect(world.runs).toEqual([
      'c1',
    ]);
    expect(world.asked()).toEqual([
      'user: one',
      'calls c1',
      '=>c1 ok',
      'user: stop',
      'user: steer',
      'user: after',
    ]);
  });
});

/** The thread's turn waits for a person when its host is gone, before the turn could park. */
async function cutWhileHeld(kind: (typeof STORED)[number], replies: unknown[][]): Promise<World> {
  const world = new World(kind, replies);
  const { storage } = world;
  assert(storage);
  const turnOf = async () =>
    (
      await storage.get<{
        turn?: Record<string, unknown>;
      }>(RECORD)
    )?.turn;
  // Without a lease no turn parks.
  await world.cut(async () =>
    kind === 'plain'
      ? (await storage.list('execution:')).some((key) => key.includes(':held:'))
      : (await turnOf())?.parked !== undefined,
  );
  const record = await storage.get<object>(RECORD);
  const { parked: _parked, answerReady: _ready, ...turn } = (await turnOf()) ?? {};
  await storage.set(RECORD, {
    ...record,
    turn,
  });
  return world;
}

/** `one` comes again to a new host with an interrupt behind it, before its turn can resume. */
async function interruptCut(world: World): Promise<AgentHarness> {
  const { harness } = world.host();
  const sent = [
    send(harness, 'one'),
    send(harness, 'stop', 'interrupt'),
  ];
  await Bun.sleep(5);
  await world.lease(0);
  await Promise.all(sent);
  return harness;
}

const refusal = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'taken',
    (error) => error?.noeticError?.kind,
  );

/** Every call of the group is there, and the one that did not run says so. */
const WHOLE = [
  'user: one',
  'rs_1',
  'calls p1',
  'calls c1',
  '=>c1 ok',
  `=>p1 ${NOT_RUN}`,
  'user: stop',
];
const HELD_FIRST = [
  reasoning('rs_1'),
  call('p1', 'pay'),
  call('c1'),
];

describe.each([
  ...STORED,
])('a call that waited beside others of the same reasoning (%s)', (kind) => {
  it('stays, and is said not to have run', async () => {
    const world = await cutWhileHeld(kind, [
      HELD_FIRST,
    ]);
    const harness = await interruptCut(world);
    await harness.waitForIdle();
    expect(world.asked()).toEqual(WHOLE);
    expect(world.runs).toEqual([
      'c1',
    ]);
    await world.expectStored();
    const stored = await harness.getStoredThread('t');
    if (kind !== 'plain') {
      expect(stored?.messages?.map(({ id, status }) => `${id} ${status}`)).toEqual([
        'one answered',
        'stop answered',
      ]);
    }
  });

  it('stays beside text too', async () => {
    const world = await cutWhileHeld(kind, [
      [
        reasoning('rs_1'),
        says('soon'),
        call('p1', 'pay'),
      ],
    ]);
    await (await interruptCut(world)).waitForIdle();
    expect(world.asked()).toEqual([
      'user: one',
      'rs_1',
      'assistant: soon',
      'calls p1',
      `=>p1 ${NOT_RUN}`,
      'user: stop',
    ]);
    await world.expectStored();
  });

  it('is left out when no reasoning led to it', async () => {
    const world = await cutWhileHeld(kind, [
      HELD_FIRST.slice(1),
    ]);
    await (await interruptCut(world)).waitForIdle();
    expect(world.asked()).toEqual([
      'user: one',
      'calls c1',
      '=>c1 ok',
      'user: stop',
    ]);
    await world.expectStored();
  });

  it('is held again when the model asks again, also with the same id, and runs once', async () => {
    const world = await cutWhileHeld(kind, [
      HELD_FIRST,
      [
        reasoning('rs_2'),
        call('p1', 'pay'),
      ],
    ]);
    const harness = await interruptCut(world);
    // Until then the old call can still be listed, and an approval of that one is not for the new.
    await sees(() => world.server.rounds.length === 2, 'the model asks again');
    await sees(async () => (await harness.pending(THREAD)).length === 1, 'the new call waits');
    expect(world.runs).toEqual([
      'c1',
    ]);
    await allow(harness);
    await harness.waitForIdle();
    expect(world.runs).toEqual([
      'c1',
      'p1',
    ]);
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      ...WHOLE,
      'rs_2',
      'calls p1',
      '=>p1 ok',
      'assistant: re 3',
      'user: later',
    ]);
    await world.expectStored();
  });

  it('takes no result and no decision later, so it never has two', async () => {
    const world = await cutWhileHeld(kind, [
      HELD_FIRST,
    ]);
    // What a person would answer, had the turn not been replaced.
    const { storage } = world;
    assert(storage);
    const harness = await interruptCut(world);
    await harness.waitForIdle();
    const result = {
      id: 'late',
      type: 'function_call_output',
      status: 'completed',
      callId: 'p1',
      output: 'paid',
    } as const;
    const decision = {
      type: 'noetic:decision',
      callId: 'p1',
    } as const;
    expect(
      await refusal(
        harness.execute(
          [
            result,
          ],
          THREAD,
        ),
      ),
    ).toBe('hold_refused');
    expect(
      await refusal(
        harness.execute(
          {
            ...decision,
            action: 'allow',
          },
          THREAD,
        ),
      ),
    ).toBe('hold_refused');
    expect(
      await refusal(
        harness.execute(
          {
            ...decision,
            output: 'paid',
          },
          THREAD,
        ),
      ),
    ).toBe('hold_refused');
    // A result for a call that has one, or for none, is taken: it leaves this call as it is.
    for (const callId of [
      'c1',
      'other',
    ]) {
      const other = {
        ...result,
        callId,
      };
      expect(
        await refusal(
          harness.execute(
            [
              other,
            ],
            THREAD,
          ),
        ),
      ).toBe('taken');
    }
    await harness.waitForIdle();
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(world.asked().filter((line) => line.startsWith('=>p1'))).toEqual([
      `=>p1 ${NOT_RUN}`,
    ]);
    const stored = JSON.stringify(await storage.get(RECORD));
    expect(stored.split('"type":"function_call_output","status":"incomplete"').length).toBe(2);
    expect(world.runs).toEqual([
      'c1',
    ]);
  });

  it('is said so once, also when the turn that has it is cut too', async () => {
    const world = await cutWhileHeld(kind, [
      HELD_FIRST,
      [
        reasoning('rs_2'),
        call('c2'),
      ],
    ]);
    const first = world.host();
    const goOn = world.pause(1, 2);
    const sent = [
      send(first.harness, 'one'),
      send(first.harness, 'stop', 'interrupt'),
    ];
    await Bun.sleep(5);
    await world.lease(0);
    await Promise.all(sent);
    await sees(() => world.server.rounds.length === 2, 'the second turn runs');
    await Bun.sleep(5);
    first.die();
    goOn();
    await world.lease(Date.now() + 1e6);
    const { harness } = world.host();
    const again = [
      send(harness, 'stop', 'interrupt'),
      send(harness, 'enough', 'interrupt'),
    ];
    await Bun.sleep(5);
    await world.lease(0);
    await Promise.all(again);
    await harness.waitForIdle();
    await send(harness, 'later');
    await harness.waitForIdle();
    const asked = world.asked();
    expect(asked.slice(0, WHOLE.length)).toEqual(WHOLE);
    expect(asked.filter((line) => line.startsWith('=>p1'))).toHaveLength(1);
    expect(asked.at(-1)).toBe('user: later');
    await world.expectStored();
  });

  /** A host dies as `c1` runs and `p1` waits. */
  const cutWhileRunning = async (): Promise<World> => {
    const world = new World(kind, [
      HELD_FIRST,
    ]);
    world.gate = new Promise(() => undefined);
    const { storage } = world;
    assert(storage);
    await world.cut(
      async () =>
        world.runs.length === 1 &&
        (await storage.list('execution:')).some((key) => key.includes(':held:')),
    );
    return world;
  };

  it('is said not to have run only of itself, beside one that may have', async () => {
    const world = await cutWhileRunning();
    await (await interruptCut(world)).waitForIdle();
    expect(world.asked()).toEqual([
      'user: one',
      'rs_1',
      'calls p1',
      'calls c1',
      `=>p1 ${NOT_RUN}`,
      MAY_HAVE_RUN,
      'user: stop',
    ]);
    await world.expectStored();
  });

  it('is said the same when the interrupt lands once the turn goes on', async () => {
    const world = await cutWhileRunning();
    const { promise, resolve } = Promise.withResolvers<void>();
    world.gate = promise;
    await world.lease(0);
    const { harness } = world.host();
    await send(harness, 'one');
    await sees(() => world.runs.length === 2, 'the call runs again');
    await send(harness, 'stop', 'interrupt');
    resolve();
    await harness.waitForIdle();
    expect(world.asked()).toEqual(WHOLE);
    await world.expectStored();
  });

  it('takes no result either while the turn that has it runs', async () => {
    const world = await cutWhileHeld(kind, [
      HELD_FIRST,
    ]);
    const goOn = world.pause(0, 2);
    const harness = await interruptCut(world);
    await sees(() => world.server.rounds.length === 2, 'the model is asked');
    expect(
      await refusal(
        harness.execute(
          [
            {
              id: 'late',
              type: 'function_call_output',
              status: 'completed',
              callId: 'p1',
              output: 'paid',
            },
          ],
          THREAD,
        ),
      ),
    ).toBe('hold_refused');
    goOn();
    await harness.waitForIdle();
    await world.expectStored();
  });

  it('is in no record that a rerun answers calls from', async () => {
    const world = await cutWhileHeld(kind, [
      HELD_FIRST,
    ]);
    await (await interruptCut(world)).waitForIdle();
    const { storage } = world;
    assert(storage);
    for (const key of await storage.list('')) {
      if (key !== RECORD) {
        expect(JSON.stringify(await storage.get(key))).not.toContain('not-run-');
      }
    }
  });
});

describe.each([
  ...STORAGES,
])('a stored call without a result beside one with (%s)', (kind) => {
  it('is sent with one, each time the same, and is not stored', async () => {
    const world = new World(kind, []);
    const { harness } = world.host();
    const item = (id: string) => ({
      type: 'function_call' as const,
      id: `fc_${id}`,
      callId: id,
      name: 'act',
      arguments: '{}',
      status: 'completed' as const,
    });
    await harness.execute(
      [
        frameworkCast<Item>(reasoning('rs_1')),
        item('c1'),
        item('c2'),
        {
          type: 'function_call_output',
          id: 'out',
          callId: 'c2',
          output: 'ok',
          status: 'completed',
        },
        frameworkCast<Item>(says('done')),
        {
          type: 'message',
          id: 'one',
          role: 'user',
          status: 'completed',
          content: [
            {
              type: 'input_text',
              text: 'one',
            },
          ],
        },
      ],
      THREAD,
    );
    await harness.waitForIdle();
    const sent = [
      'rs_1',
      'calls c1',
      'calls c2',
      '=>c1 No result is on record. It may have taken effect.',
      '=>c2 ok',
      'assistant: done',
      'user: one',
    ];
    expect(world.asked()).toEqual(sent);
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      ...sent,
      'assistant: re 1',
      'user: later',
    ]);
    expect(JSON.stringify((await world.storage?.get(RECORD)) ?? {})).not.toContain('no-result-');
    expect(world.runs).toEqual([]);
  });
});

const LATE = {
  id: 'late',
  type: 'function_call_output',
  status: 'completed',
  callId: 'p1',
  output: 'paid',
} as const;
const TOLD = 'user: A result for the call pay (p1) came after it was recorded as not run: paid';
/** `LATE` in a conversation that does not have its call. */
const UNKNOWN = 'user: A result for a call that is not in this conversation (p1): paid';

/** The results that `p1` has in the thread's record, by id. */
async function resultsStored(world: World): Promise<string[]> {
  const record = await world.storage?.get<{
    items: Array<{
      id: string;
      type: string;
      callId?: string;
    }>;
  }>(RECORD);
  return (record?.items ?? []).flatMap(({ type, callId, id }) =>
    type === 'function_call_output' && callId === 'p1' ? id : [],
  );
}

/** Whether `next` is the record as the turn with this message begins. */
const isTurnOf = (next: unknown, messageId: string): boolean =>
  TurnSchema.safeParse(next).data?.turn.messageIds.includes(messageId) === true;
const TurnSchema = z.object({
  turn: z.object({
    messageIds: z.array(z.string()),
  }),
});

/** No request had two results for `p1`. */
function expectOneInRequests(world: World): void {
  for (let round = 1; round <= world.server.rounds.length; round += 1) {
    expect(world.asked(round).filter((line) => line.startsWith('=>p1')).length).toBeLessThanOrEqual(
      1,
    );
  }
}

describe.each([
  'swap',
  'guarded',
] as const)("a caller's own result for a call that was not run (%s)", (kind) => {
  const sendLate = (harness: AgentHarness, deliveryMode: DeliveryMode): Promise<void> =>
    harness.execute(
      [
        LATE,
      ],
      {
        ...THREAD,
        messageId: 'late',
        deliveryMode,
      },
    );

  /** The turn of `one` was cut as `p1` waited. `early` was sent before anything knew of the call. */
  const cutAfter = async (
    early: (first: AgentHarness, world: World) => Promise<void>,
  ): Promise<World> => {
    const world = new World(kind, [
      HELD_FIRST,
    ]);
    world.steerWhileHeld = 'defer';
    const goOn = world.pause(0);
    const first = world.host();
    await send(first.harness, 'one');
    await sees(() => world.server.rounds.length === 1, 'the model is asked');
    await early(first.harness, world);
    goOn();
    const { storage } = world;
    assert(storage);
    const recordOf = () =>
      storage.get<{
        turn?: Record<string, unknown>;
      }>(RECORD);
    await sees(async () => (await recordOf())?.turn?.parked !== undefined, 'the turn parks');
    first.die();
    await world.lease(Date.now() + 1e6);
    const record = await recordOf();
    const { parked: _parked, answerReady: _ready, ...turn } = record?.turn ?? {};
    await storage.set(RECORD, {
      ...record,
      turn,
    });
    return world;
  };

  /** Another host sends the result before anything knew of the call, and then hears of nothing until `goOn()`. */
  const cutBesideOther = async (mode: DeliveryMode) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    let gate = Promise.resolve();
    let other: AgentHarness | undefined;
    const world = await cutAfter(async (_first, at) => {
      other = at.host(() => gate).harness;
      await sendLate(other, mode);
      gate = promise;
    });
    assert(other);
    return {
      world,
      other,
      goOn: resolve,
    };
  };

  it.each([
    'next-turn',
    'between-rounds',
    'interrupt',
  ] as const)('is told in a message when another host sent it and comes second (%s)', async (mode) => {
    const { world, other, goOn } = await cutBesideOther(mode);
    const answer = other.getAgentResponse(THREAD);
    const harness = await interruptCut(world);
    await harness.waitForIdle();
    expect(await resultsStored(world)).toEqual([
      'not-run-p1',
    ]);
    goOn();
    // Whoever sent it is not told, but hears the answer to the message.
    expect((await answer).text).toBe('re 3');
    await other.waitForIdle();
    expect(world.asked()).toEqual([
      ...WHOLE,
      'assistant: re 2',
      TOLD,
    ]);
    expect(await resultsStored(world)).toEqual([
      'not-run-p1',
    ]);
    expectOneInRequests(world);
    await world.expectStored();
  });

  it('is told as one without its call when it lands first, right at the write of the interrupt', async () => {
    const { world, other, goOn } = await cutBesideOther('next-turn');
    let isFirst = true;
    const { harness } = world.host(async (key, next) => {
      if (key !== RECORD || !isFirst || !isTurnOf(next, 'stop')) {
        return;
      }
      isFirst = false;
      // The lease is lost by now, and the other host takes it, in a later term, for its turn.
      await world.storage?.set(leaseKey(THREAD.threadId), {
        term: 99,
        holder: 'elsewhere',
        heldUntil: 0,
      });
      goOn();
      await other.waitForIdle();
      // Its turn is the only one on record: that of the call was cut, and is replaced by it.
      expect(world.asked()).toEqual([
        UNKNOWN,
      ]);
    });
    const sent = [
      send(harness, 'one'),
      send(harness, 'stop', 'interrupt'),
    ];
    await Bun.sleep(5);
    await world.lease(0);
    const answer = harness.getAgentResponse(THREAD);
    await Promise.all(sent);
    // Its write is refused, and it can be sent again.
    await expect(answer).rejects.toThrow('lost its lease');
    await harness.waitForIdle();
    await send(harness, 'stop', 'interrupt');
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      UNKNOWN,
      'assistant: re 2',
      'user: stop',
    ]);
    expect(isFirst).toBe(false);
    expect(await resultsStored(world)).toEqual([]);
    expect(JSON.stringify(await world.storage?.get(RECORD))).not.toContain('not-run-');
    expectOneInRequests(world);
  });

  it('is told in a message when the call is recorded as not run right at the write of its turn', async () => {
    const world = new World(kind, []);
    const goOn = world.pause(0);
    const { storage } = world;
    assert(storage);
    const call = {
      type: 'function_call',
      id: 'fc_p1',
      callId: 'p1',
      name: 'pay',
      arguments: '{}',
      status: 'completed',
    } as const;
    let isFirst = true;
    const { harness } = world.host(async (key, next) => {
      if (key !== RECORD || !isFirst || !isTurnOf(next, 'late')) {
        return;
      }
      isFirst = false;
      await storage.set(RECORD, {
        items: [
          call,
          notRunResult(call),
        ],
      });
    });
    // The call is open as the turn starts, so the result is one for it until then.
    await storage.set(RECORD, {
      items: [
        call,
      ],
    });
    await sendLate(harness, 'next-turn');
    await sees(() => world.server.rounds.length === 1, 'the model is asked');
    const record = await storage.get<{
      turn?: {
        inputItems?: Array<{
          type: string;
          id: string;
        }>;
      };
    }>(RECORD);
    expect(record?.turn?.inputItems?.map(({ type, id }) => `${type} ${id}`)).toEqual([
      'message late',
    ]);
    expect(JSON.stringify(record?.turn?.inputItems)).toContain(
      'came after it was recorded as not run',
    );
    goOn();
    await harness.waitForIdle();
  });

  it('is told in a message when the flow itself adds it', async () => {
    const world = await cutAfter(async () => undefined);
    await (await interruptCut(world)).waitForIdle();
    // A record with a named context has what was shown apart from what the model is sent.
    const { storage } = world;
    assert(storage);
    const cut = await storage.get<{
      items: unknown[];
    }>(RECORD);
    await storage.set(RECORD, {
      ...cut,
      responseItems: cut?.items,
    });
    const { harness } = world.host(
      undefined,
      runCode<ContextData, string, string>({
        id: 'adds',
        execute: async (_input, ctx) => {
          ctx.itemLog.append(LATE);
          return 'added';
        },
      }),
    );
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(await resultsStored(world)).toEqual([
      'not-run-p1',
    ]);
    const stored =
      await storage.get<
        Record<
          'items' | 'responseItems',
          Array<{
            id: string;
            type: string;
          }>
        >
      >(RECORD);
    for (const items of [
      stored?.items,
      stored?.responseItems,
    ]) {
      expect(items?.find(({ id }) => id === 'late')?.type).toBe('message');
    }
  });

  it.each([
    'next-turn',
    'between-rounds',
  ] as const)('is told in a message when the thread had kept it (%s)', async (mode) => {
    const world = await cutAfter((first) => sendLate(first, mode));
    const harness = await interruptCut(world);
    await harness.waitForIdle();
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(await resultsStored(world)).toEqual([
      'not-run-p1',
    ]);
    expect(world.asked().filter((line) => line === TOLD)).toHaveLength(1);
    expectOneInRequests(world);
    await world.expectStored();
  });
});

/** What the model may read of `p1`: the call, any result of it, and any message about one. */
const ofCall = (asked: ReadonlyArray<string>): string[] =>
  asked.filter((line) => /p1|paid/.test(line));

describe.each([
  ...STORED,
])("a caller's own result, sent before anything knew of its call (%s)", (kind) => {
  /**
   * The turn of `one` is cut before `p1` ran, which waits for a person when its tool is `pay`. Another
   * host was sent the result as an interrupt before the call was there, and gets no further.
   */
  const cutBesideResult = async (name: 'pay' | 'act') => {
    const world = new World(kind, [
      name === 'pay'
        ? HELD_FIRST
        : [
            reasoning('rs_1'),
            call('p1'),
            call('c1'),
          ],
    ]);
    const { storage } = world;
    assert(storage);
    const recordOf = () =>
      storage.get<{
        turn?: Record<string, unknown>;
      }>(RECORD);
    const isCut = async (): Promise<boolean> => {
      if (name === 'act') {
        return world.hasOnRecord('fc_p1');
      }
      // Without a lease no turn parks.
      return kind === 'plain'
        ? (await storage.list('execution:')).some((key) => key.includes(':held:'))
        : (await recordOf())?.turn?.parked !== undefined;
    };
    const asks = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    // For `act`, the round stops for good once the first call is on record, so no tool has begun.
    const goOn = world.pause(name === 'pay' ? 0 : 2);
    const { harness } = world.host((key, next) =>
      key === RECORD && next !== undefined ? gate.promise : undefined,
    );
    const first = world.host(async (_key, next) => {
      // Before the call is on record.
      if (JSON.stringify(next ?? '').includes('fc_p1')) {
        await asks.promise;
      }
    });
    await send(first.harness, 'one');
    await sees(() => world.server.rounds.length === 1, 'the model is asked');
    const late = harness.execute(
      [
        LATE,
      ],
      {
        ...THREAD,
        messageId: 'late',
        deliveryMode: 'interrupt',
      },
    );
    await Bun.sleep(5);
    asks.resolve();
    if (name === 'pay') {
      goOn();
    }
    await sees(isCut, 'the turn got that far');
    first.die();
    await world.lease(Date.now() + 1e6);
    const record = await recordOf();
    const { parked: _parked, answerReady: _ready, ...turn } = record?.turn ?? {};
    await storage.set(RECORD, {
      ...record,
      turn,
    });
    return {
      world,
      harness,
      late,
      goOn: gate.resolve,
    };
  };

  it.each([
    'pay',
    'act',
  ] as const)('is what the call has when the cut turn comes back behind it (%s)', async (name) => {
    const { world, harness, late, goOn } = await cutBesideResult(name);
    const sent = [
      late,
      send(harness, 'one'),
      send(harness, 'stop', 'interrupt'),
    ];
    await Bun.sleep(5);
    goOn();
    await world.lease(0);
    await Promise.all(sent);
    await harness.waitForIdle();
    // Told that it was not run, the model would ask for it once more.
    expect(ofCall(world.asked())).toEqual([
      'calls p1',
      '=>p1 paid',
    ]);
    expect(world.runs).toEqual(
      name === 'pay'
        ? [
            'c1',
          ]
        : [],
    );
    expect(world.server.rounds).toHaveLength(2);
    expectOneInRequests(world);
    await world.expectStored();
  });

  it('counts when the conversation has it in a message', async () => {
    const world = await cutWhileHeld(kind, [
      HELD_FIRST,
    ]);
    const { storage } = world;
    assert(storage);
    await storage.set(RECORD, {
      ...(await storage.get<object>(RECORD)),
      items: [
        createMessage(UNKNOWN.slice('user: '.length), 'user'),
      ],
    });
    await (await interruptCut(world)).waitForIdle();
    // That message stays as earlier requests had it, and is the only one to say what came of the call.
    expect(ofCall(world.asked())).toEqual([
      UNKNOWN,
      'calls p1',
      '=>p1 The result of this call came before it, in a message of the user.',
    ]);
    expect(world.runs).toEqual([
      'c1',
    ]);
  });
});

const ANOTHER = expect.stringMatching(
  /^user: A result for the call (act|pay) \(p1\) came after another was recorded: paid$/,
);

/** What a call can have for a result by the time that the caller's own comes, and how it got it. */
const ANSWERS: Record<string, (kind: Storage) => Promise<World>> = {
  'Skipped: a new message arrived before this tool call ran.': async (kind) => {
    const world = new World(kind, [
      [
        reasoning('rs_1'),
        call('p1', 'pay'),
      ],
    ]);
    const { harness } = world.host();
    await send(harness, 'one');
    await sees(async () => (await harness.pending(THREAD)).length === 1, 'the call waits');
    await send(harness, 'steer', 'between-rounds');
    await harness.waitForIdle();
    return world;
  },
  'Cancelled before it ran.': async (kind) => {
    const world = new World(kind, [
      [
        reasoning('rs_1'),
        call('c1'),
        call('p1'),
      ],
    ]);
    const { promise, resolve } = Promise.withResolvers<void>();
    world.gate = promise;
    const { harness } = world.host();
    await send(harness, 'one');
    await sees(() => world.runs.length === 1, 'the first call runs');
    await send(harness, 'stop', 'interrupt');
    resolve();
    await harness.waitForIdle();
    return world;
  },
  'Interrupted while it was running. It may have taken effect.': async (kind) => {
    const world = new World(kind, [
      [
        reasoning('rs_1'),
        call('p1'),
      ],
    ]);
    world.gate = new Promise(() => undefined);
    await world.cut(() => world.runs.length === 1);
    world.gate = Promise.resolve();
    await (await interruptCut(world)).waitForIdle();
    return world;
  },
  ok: async (kind) => {
    const world = new World(kind, [
      [
        reasoning('rs_1'),
        call('p1'),
      ],
    ]);
    const { harness } = world.host();
    await send(harness, 'one');
    await harness.waitForIdle();
    return world;
  },
};

describe.each(
  Object.entries(ANSWERS).flatMap(([text, answered]) =>
    STORED.map((kind) => ({
      text,
      answered,
      kind,
    })),
  ),
)("a caller's own result for a call that has one ($kind, $text)", ({ text, answered, kind }) => {
  // The host is a new one each time: what it knows is what the thread has on record.
  it.each([
    'next-turn',
    'between-rounds',
    'interrupt',
  ] as const)('is told in a message (%s)', async (deliveryMode) => {
    const world = await answered(kind);
    const { harness } = world.host();
    await harness.execute(
      [
        LATE,
      ],
      {
        ...THREAD,
        messageId: 'late',
        deliveryMode,
      },
    );
    await harness.waitForIdle();
    expect(world.asked().at(-1)).toEqual(ANOTHER);
    expect(world.asked().filter((line) => line.startsWith('=>p1'))).toEqual([
      `=>p1 ${text}`,
    ]);
    expect(await resultsStored(world)).toHaveLength(1);
    await world.expectStored();
  });

  it('is told in a message when it joins a turn between its rounds', async () => {
    const world = await answered(kind);
    world.replies[world.server.rounds.length] = [
      call('c9'),
    ];
    const { promise, resolve } = Promise.withResolvers<void>();
    world.gate = promise;
    const ran = world.runs.length;
    const { harness } = world.host();
    await send(harness, 'busy');
    await sees(() => world.runs.length > ran, 'a call runs');
    await harness.execute(
      [
        LATE,
      ],
      {
        ...THREAD,
        messageId: 'late',
        deliveryMode: 'between-rounds',
      },
    );
    resolve();
    await harness.waitForIdle();
    expect(world.asked().slice(-3)).toEqual([
      'calls c9',
      '=>c9 ok',
      ANOTHER,
    ]);
    expectOneInRequests(world);
    expect(await resultsStored(world)).toHaveLength(1);
    await world.expectStored();
  });
});

const RESULT = '=>p1 paid';

const deliver = (harness: AgentHarness, deliveryMode: DeliveryMode = 'next-turn'): Promise<void> =>
  harness.execute(
    [
      LATE,
    ],
    {
      ...THREAD,
      messageId: 'late',
      deliveryMode,
    },
  );

/** The result comes while a call of the turn `busy` runs, and joins the turn behind that call. */
async function joins(world: World): Promise<AgentHarness> {
  const { promise, resolve } = Promise.withResolvers<void>();
  world.gate = promise;
  const { harness } = world.host();
  await send(harness, 'busy');
  await sees(() => world.runs.length === 1, 'a call runs');
  await deliver(harness, 'between-rounds');
  resolve();
  await harness.waitForIdle();
  return harness;
}

describe.each([
  ...STORAGES,
])("a caller's own result for a call that is not in the conversation (%s)", (kind) => {
  it.each([
    'next-turn',
    'between-rounds',
    'interrupt',
  ] as const)('is told in a message (%s)', async (deliveryMode) => {
    const world = new World(kind, []);
    const { harness } = world.host();
    await deliver(harness, deliveryMode);
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      UNKNOWN,
    ]);
    await world.expectStored();
  });

  it('is told in a message when it joins a turn between its rounds, also once that is sent again', async () => {
    const world = new World(kind, [
      [
        call('c9'),
      ],
    ]);
    const harness = await joins(world);
    const joined = [
      'user: busy',
      'calls c9',
      '=>c9 ok',
      UNKNOWN,
    ];
    expect(world.asked()).toEqual(joined);
    await world.expectStored();
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      ...joined,
      'assistant: re 2',
      'user: later',
    ]);
  });

  it('is told in a message in the conversation of a child that takes it', async () => {
    const world = new World(kind, [
      [
        call('c9'),
      ],
    ]);
    world.around = (child) =>
      spawn({
        id: 'worker',
        child,
        steers: 'forward',
      });
    await joins(world);
    expect(world.asked().slice(-3)).toEqual([
      'calls c9',
      '=>c9 ok',
      UNKNOWN,
    ]);
  });

  it('says that the call has a result when a layer only keeps the call from the model', async () => {
    const world = new World(kind, [
      [
        call('p1'),
      ],
    ]);
    world.layers = [
      history({
        maxItems: 2,
      }),
    ];
    const { harness } = world.host();
    for (const text of [
      'one',
      'two',
      'three',
    ]) {
      await send(harness, text);
      await harness.waitForIdle();
    }
    expect(world.asked()).not.toContain('calls p1');
    await deliver(harness);
    await harness.waitForIdle();
    expect(world.asked()).not.toContain('calls p1');
    expect(world.asked().at(-1)).toEqual(ANOTHER);
  });
});

describe.each([
  ...STORAGES,
])('a seeded history (%s)', (kind) => {
  const seededCall = frameworkCast<Item>({
    type: 'function_call',
    id: 'fc_p1',
    callId: 'p1',
    name: 'pay',
    arguments: '{}',
    status: 'completed',
  });

  it('takes the result of a call that it leaves open', async () => {
    const world = new World(kind, []);
    const { harness } = world.host();
    harness.seedSessionHistory(THREAD.threadId, [
      createMessage('before', 'user'),
      seededCall,
    ]);
    await deliver(harness);
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      'user: before',
      'calls p1',
      RESULT,
    ]);
    await world.expectStored();
  });

  it('is not rewritten where it begins with a result', async () => {
    const world = new World(kind, []);
    const { harness } = world.host();
    harness.seedSessionHistory(THREAD.threadId, [
      LATE,
      createMessage('before', 'user'),
    ]);
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      'user: before',
      'user: later',
    ]);
    expect(await resultsStored(world)).toEqual(
      world.storage
        ? [
            'late',
          ]
        : [],
    );
  });
});

// With storage, a named context needs one whose `swap` takes a guard.
describe.each([
  'none',
  'guarded',
] as const)("a caller's own result for a call in a named context (%s)", (kind) => {
  it('says that the call has one', async () => {
    const world = new World(kind, [
      [
        call('p1'),
      ],
    ]);
    world.around = (agent) => {
      assert(agent.kind === 'callModel');
      return {
        ...agent,
        context: 'reviewer',
      };
    };
    const { harness } = world.host();
    await send(harness, 'one');
    await harness.waitForIdle();
    await deliver(harness);
    await harness.waitForIdle();
    expect(world.asked().at(-1)).toEqual(ANOTHER);
    expectOneInRequests(world);
  });
});

/** What a thread can have on record, or be seeded with. */
const storedCall = (id: string): Item => ({
  type: 'function_call',
  id,
  callId: 'p1',
  name: 'pay',
  arguments: '{}',
  status: 'completed',
});
const storedResult = (id: string): Item => ({
  type: 'function_call_output',
  id,
  callId: 'p1',
  output: id,
  status: 'completed',
});
const NOT_RUN_BEFORE = [
  createMessage('before', 'user'),
  storedCall('fc_1'),
  notRunResult({
    type: 'function_call',
    id: 'fc_1',
    callId: 'p1',
    name: 'pay',
    arguments: '{}',
    status: 'completed',
  }),
  createMessage('again', 'user'),
];

describe.each([
  ...STORAGES,
])('a call whose id an earlier one had, which was not run (%s)', (kind) => {
  it('takes its own result', async () => {
    const world = new World(kind, []);
    const { harness } = world.host();
    harness.seedSessionHistory(THREAD.threadId, [
      ...NOT_RUN_BEFORE,
      storedCall('fc_2'),
    ]);
    await send(harness, 'go');
    await harness.waitForIdle();
    await deliver(harness);
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      'user: before',
      'calls p1',
      `=>p1 ${NOT_RUN}`,
      'user: again',
      'calls p1',
      'user: go',
      'assistant: re 1',
      RESULT,
    ]);
    await world.expectStored();
  });

  it('has a second result told as one after its own', async () => {
    const world = new World(kind, []);
    const { harness } = world.host();
    harness.seedSessionHistory(THREAD.threadId, [
      ...NOT_RUN_BEFORE,
      storedCall('fc_2'),
      storedResult('ok'),
    ]);
    await send(harness, 'go');
    await harness.waitForIdle();
    await deliver(harness);
    await harness.waitForIdle();
    expect(world.asked().slice(-5)).toEqual([
      'calls p1',
      '=>p1 ok',
      'user: go',
      'assistant: re 1',
      ANOTHER,
    ]);
    await world.expectStored();
  });

  it('takes a result while its turn runs, and that is told as one after its own', async () => {
    const world = new World(kind, [
      [
        call('p1'),
      ],
    ]);
    const { promise, resolve } = Promise.withResolvers<void>();
    world.gate = promise;
    const { harness } = world.host();
    harness.seedSessionHistory(THREAD.threadId, NOT_RUN_BEFORE);
    await send(harness, 'busy');
    await sees(() => world.runs.length === 1, 'the later call runs');
    await deliver(harness, 'between-rounds');
    resolve();
    await harness.waitForIdle();
    expect(world.asked().slice(-3)).toEqual([
      'calls p1',
      '=>p1 ok',
      ANOTHER,
    ]);
    await world.expectStored();
  });
});

describe.each([
  ...STORED,
])('a call that was not run, and is the last with its id (%s)', (kind) => {
  it('takes no result, however many turns later', async () => {
    const world = new World(kind, []);
    const { harness } = world.host();
    harness.seedSessionHistory(THREAD.threadId, [
      createMessage('first', 'user'),
      storedCall('fc_0'),
      storedResult('ok'),
      ...NOT_RUN_BEFORE,
    ]);
    await send(harness, 'later');
    await harness.waitForIdle();
    expect(await refusal(deliver(harness))).toBe('hold_refused');
  });
});

describe.each([
  ...STORAGES,
])('a history with a second result for a call (%s)', (kind) => {
  const TWICE = [
    createMessage('before', 'user'),
    storedCall('fc_1'),
    storedResult('first'),
    storedResult('second'),
    createMessage('after', 'user'),
  ];

  it('is sent the same from the first request on, and stays as it is on record', async () => {
    const world = new World(kind, []);
    const { harness } = world.host();
    harness.seedSessionHistory(THREAD.threadId, TWICE);
    const sent = [
      'user: before',
      'calls p1',
      '=>p1 first',
      'user: after',
    ];
    for (const text of [
      'a',
      'b',
      'c',
    ]) {
      await send(harness, text);
      await harness.waitForIdle();
      sent.push(`user: ${text}`);
      expect(world.asked()).toEqual(sent);
      sent.push(`assistant: re ${world.server.rounds.length}`);
    }
    const record = await world.storage?.get<{
      items: unknown[];
    }>(RECORD);
    if (world.storage) {
      expect(record?.items.slice(0, TWICE.length)).toEqual(TWICE);
    }
  });

  it('stays so when an unanswered call before it had the same id', async () => {
    const world = new World(kind, []);
    const { harness } = world.host();
    harness.seedSessionHistory(THREAD.threadId, [
      storedCall('fc_0'),
      ...TWICE,
    ]);
    await send(harness, 'a');
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      'user: before',
      'calls p1',
      '=>p1 first',
      'user: after',
      'user: a',
    ]);
    await deliver(harness);
    await harness.waitForIdle();
    expect(world.asked().at(-1)).toEqual(ANOTHER);
  });
});

describe.each([
  ...STORED,
])('what was shown of a history with a second result for a call (%s)', (kind) => {
  it('stays as it is on record, and what a turn adds behind it is told', async () => {
    const world = new World(kind, []);
    const { storage } = world;
    assert(storage);
    const old = [
      storedCall('fc_1'),
      storedResult('first'),
      storedResult('second'),
    ];
    const shown = [
      createMessage('shown', 'user'),
      ...old,
    ];
    await storage.set(RECORD, {
      items: old,
      responseItems: shown,
    });
    const { harness } = world.host(
      undefined,
      runCode<ContextData, string, string>({
        id: 'adds',
        execute: async (_input, ctx) => {
          ctx.itemLog.append(LATE);
          return 'added';
        },
      }),
    );
    await send(harness, 'later');
    await harness.waitForIdle();
    const stored = await storage.get<Record<'items' | 'responseItems', Item[]>>(RECORD);
    assert(stored);
    expect(stored.items.slice(0, old.length)).toEqual(old);
    expect(stored.responseItems.slice(0, shown.length)).toEqual(shown);
    for (const items of [
      stored.items,
      stored.responseItems,
    ]) {
      expect(items.find((item) => 'id' in item && item.id === 'late')?.type).toBe('message');
    }
  });
});

describe('a thread with a named context (guarded)', () => {
  const inReviewer = (world: World): AgentHarness => {
    world.around = (agent) => {
      assert(agent.kind === 'callModel');
      return {
        ...agent,
        context: 'reviewer',
      };
    };
    return world.host().harness;
  };

  it('keeps what was shown before the first turn that has one as it is', async () => {
    const world = new World('guarded', []);
    const { storage } = world;
    assert(storage);
    const old = [
      storedCall('fc_1'),
      storedResult('first'),
      storedResult('second'),
    ];
    await storage.set(RECORD, {
      items: old,
    });
    const harness = inReviewer(world);
    await send(harness, 'later');
    await harness.waitForIdle();
    const stored = await storage.get<Record<'items' | 'responseItems', Item[]>>(RECORD);
    assert(stored);
    expect(stored.responseItems.length).toBeGreaterThan(old.length);
    expect(stored.responseItems.slice(0, old.length)).toEqual(old);
  });

  it('keeps the result of a call that is open there as one, on record too', async () => {
    const world = new World('guarded', []);
    const { storage } = world;
    assert(storage);
    await storage.set(RECORD, {
      items: [],
      namespaceItems: {
        ':reviewer': [
          storedCall('fc_1'),
        ],
      },
    });
    const harness = inReviewer(world);
    await deliver(harness);
    await harness.waitForIdle();
    expect(world.asked()).toEqual([
      'calls p1',
      RESULT,
    ]);
    const stored = await storage.get<{
      items: Item[];
    }>(RECORD);
    expect(stored?.items.map(({ type }) => type)).toEqual([
      'function_call_output',
    ]);
  });
});

describe.each([
  ...STORAGES,
])('a second result that a flow adds itself for a call (%s)', (kind) => {
  /** The turn of `adds` only adds the result. Any other runs the agent. */
  const adding =
    (context?: string) =>
    (agent: Step<ContextData, string, string>): Step<ContextData, string, string> =>
      runCode<ContextData, string, string>({
        id: 'flow',
        execute: async (input, ctx) => {
          if (JSON.stringify(ctx.itemLog.items.at(-1)).includes('adds')) {
            ctx.itemLog.append(LATE);
            return 'added';
          }
          assert(agent.kind === 'callModel');
          return ctx.harness.run(
            {
              ...agent,
              context,
            },
            input,
            ctx,
          );
        },
      });
  const SEEDED = [
    storedCall('fc_1'),
    storedResult('first'),
    storedResult('second'),
  ];

  it('is told in a message from the next turn on, and what was there before stays', async () => {
    const world = new World(kind, []);
    world.around = adding();
    const { harness } = world.host();
    harness.seedSessionHistory(THREAD.threadId, SEEDED);
    for (const text of [
      'adds',
      'one',
      'two',
    ]) {
      await send(harness, text);
      await harness.waitForIdle();
    }
    const sent = [
      'calls p1',
      '=>p1 first',
      'user: adds',
      ANOTHER,
      'user: one',
    ];
    expect(world.asked(1)).toEqual(sent);
    expect(world.asked(2)).toEqual([
      ...sent,
      'assistant: re 1',
      'user: two',
    ]);
  });

  // With storage, a named context needs one whose `swap` takes a guard.
  it.skipIf(kind === 'plain' || kind === 'swap')(
    'is shown so too once the thread has a named context',
    async () => {
      const world = new World(kind, []);
      world.around = adding('reviewer');
      const { harness } = world.host();
      harness.seedSessionHistory(THREAD.threadId, SEEDED);
      for (const text of [
        'one',
        'adds',
        'two',
      ]) {
        await send(harness, text);
        await harness.waitForIdle();
      }
      const { items } = await harness.getAgentResponse(THREAD);
      const typeOf = (id: string) => items.find((item) => 'id' in item && item.id === id)?.type;
      expect(typeOf('late')).toBe('message');
      expect(typeOf('second')).toBe('function_call_output');
    },
  );
});
