/**
 * What a spawned child or a parallel path had finished when an `interrupt` replaced its turn, once the
 * message of that turn runs again (spec 23a § Children and paths of a replaced turn): no tool that had finished runs twice.
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import type {
  ContextData,
  ContextLayer,
  Step,
  StorageAdapter,
  Tool,
  ToolExecutionContext,
} from '@noetic-tools/types';
import { frameworkCast, SteeringAction } from '@noetic-tools/types';
import { z } from 'zod';
import { conditional, inParallel } from '../../src/builders/control-flow-builders';
import { loop } from '../../src/builders/loop-builder';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { ThreadRecord } from '../../src/harness/thread-record';
import { until } from '../../src/until/predicates';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';

import { faulty, gated, leaseElsewhere, storageOf, THREAD } from './_worker';

//#region Helpers

type Flow = Step<ContextData, string, string>;

/** The storages that keep a turn. */
const KINDS = [
  'plain',
  'swap',
  'guarded',
] as const;
type Kind = (typeof KINDS)[number];

const EntrySchema = z.looseObject({
  id: z.string().optional(),
  type: z.string().optional(),
  role: z.string().optional(),
  name: z.string().optional(),
  call_id: z.string().optional(),
  output: z.unknown().optional(),
  content: z.unknown().optional(),
});
type Entry = z.infer<typeof EntrySchema>;

const isA =
  (type: string) =>
  (entry: Entry): boolean =>
    entry.type === type;
const isCall = isA('function_call');
const isResult = isA('function_call_output');
const isReasoning = isA('reasoning');

/** The calls that a response has after each piece of its reasoning, by the id of that. */
function groupsOf(response: ReadonlyArray<Entry>): Array<
  [
    string | undefined,
    Array<string | undefined>,
  ]
> {
  return response.flatMap((entry, at) => {
    if (!isReasoning(entry)) {
      return [];
    }
    const rest = response.slice(at + 1);
    const end = rest.findIndex(isReasoning);
    const calls = rest.slice(0, end === -1 ? undefined : end).filter(isCall);
    return [
      [
        entry.id,
        calls.map(({ call_id: id }) => id),
      ],
    ];
  });
}

/** What a provider would refuse in a history, `groups` being those that it gave itself. */
function refused(
  input: ReadonlyArray<Entry>,
  groups: ReadonlyMap<string | undefined, ReadonlyArray<string | undefined>>,
): string[] {
  const calls = input.filter(isCall).map((entry) => entry.call_id);
  const results = input.filter(isResult).map((entry) => entry.call_id);
  return [
    ...calls.filter((id, at) => calls.indexOf(id) !== at).map((id) => `${id} is there twice`),
    ...calls.filter((id) => !results.includes(id)).map((id) => `${id} has no result`),
    ...results.filter((id) => !calls.includes(id)).map((id) => `${id} is the result of no call`),
    ...input
      .filter(isReasoning)
      .flatMap(({ id: reasoning }) =>
        (groups.get(reasoning) ?? [])
          .filter((id) => !calls.includes(id))
          .map((id) => `${id} is missing after ${reasoning}`),
      ),
    ...input.flatMap((entry, at) => {
      const next = input[at + 1];
      const isLed = next !== undefined && (isCall(next) || isReasoning(next));
      return isReasoning(entry) && !isLed ? `reasoning at ${at} led to nothing` : [];
    }),
  ];
}

async function sees(isSo: () => boolean | Promise<boolean>, within = 5e3): Promise<boolean> {
  const end = Date.now() + within;
  while (Date.now() < end) {
    if (await isSo()) {
      return true;
    }
    await Bun.sleep(1);
  }
  return false;
}

/** A call with the reasoning that led to it, as a provider streams them. */
function asks(name: string, round: number): object[] {
  return [
    {
      type: 'reasoning',
      id: `rs_${name}_${round}`,
      summary: [],
    },
    {
      type: 'function_call',
      id: `fc_${name}_${round}`,
      call_id: `${name}_${round}`,
      name,
      arguments: '{}',
      status: 'completed',
    },
  ];
}

const servers: FakeOpenRouter[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

/** What stops the turn of `pay` short: its call waits for approval, or its host dies as it runs. */
type Ending = 'parked' | 'cut';

/**
 * A thread whose flow runs a turn for `pay` on another host. A model step asks for each of its tools
 * that it knows no call of, all at once, and then answers.
 */
class World {
  readonly runs: string[] = [];
  readonly server: FakeOpenRouter;
  readonly refused: string[] = [];
  /** What each round was told of its calls. */
  readonly told: string[] = [];
  /** The first host, on which a tool that `waits` never ends. */
  isElsewhere = true;
  /** The tool that its model asks for again when it hears that a call was interrupted. */
  asksAgain: string | undefined;
  /** Whether the model asks for all of its tools after one piece of reasoning. */
  thinksOnce = false;
  /** The most bytes that an entry of the step ledger can have. */
  maxEntryBytes: number | undefined;
  /** What a tool that `waits` on the first host gives, once `stop` was called. */
  readonly #stopped = Promise.withResolvers<string>();
  readonly #flow: Flow;
  readonly #tools: Tool[] = [];
  #interrupts = 0;
  /** The calls that its model gave after each piece of reasoning. */
  readonly #groups = new Map<string | undefined, Array<string | undefined>>();

  constructor(
    readonly storage: StorageAdapter,
    readonly ending: Ending,
    flow: (world: World) => Flow,
  ) {
    this.server = startFakeOpenRouter((input) => this.#reply(input));
    servers.push(this.server);
    this.#flow = flow(this);
  }

  #reply(raw: ReadonlyArray<unknown>): unknown[] {
    const input = raw.map((entry) => EntrySchema.parse(entry));
    const response = this.#answer(input);
    for (const [reasoning, calls] of groupsOf(response.map((entry) => EntrySchema.parse(entry)))) {
      this.#groups.set(reasoning, calls);
    }
    return response;
  }

  #answer(input: ReadonlyArray<Entry>): unknown[] {
    const { length } = this.server.rounds;
    const calls = input.filter(isCall).map(({ name, call_id: id }) => {
      const result = input.find((entry) => isResult(entry) && entry.call_id === id);
      return `${name} => ${result?.output}`;
    });
    this.refused.push(...refused(input, this.#groups));
    this.told.push(calls.join(', '));
    const isKnown = (name: string): boolean =>
      calls.some(
        (call) =>
          call.startsWith(`${name} => `) &&
          !(name === this.asksAgain && call.includes('Interrupted')) &&
          !call.includes('Not run'),
      );
    const missing = (this.server.rounds.at(-1)?.instructions ?? '')
      .split(' ')
      .filter((name) => name !== '' && !isKnown(name));
    return missing.length > 0
      ? missing.flatMap((name, at) => asks(name, length).slice(this.thinksOnce && at > 0 ? 1 : 0))
      : [
          {
            type: 'message',
            id: `msg_${length}`,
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
  }

  #made(
    made: Pick<Tool, 'name' | 'needsApproval'> & {
      execute: (args: unknown, tool: ToolExecutionContext) => Promise<string>;
    },
  ): Tool {
    const built = tool({
      ...made,
      description: made.name,
      input: z.object({}),
      output: z.string(),
    });
    this.#tools.push(built);
    return built;
  }

  /** A tool that ends at once. */
  quick(
    name: string,
    run: (tool: ToolExecutionContext) => Promise<string> = async () => `${name}ed`,
  ): Tool {
    return this.#made({
      name,
      execute: async (_args, tool) => {
        this.runs.push(name);
        return run(tool);
      },
    });
  }

  /** The tool that the turn of `pay` does not get past on the other host. */
  waits(name: string): Tool {
    return this.#made({
      name,
      needsApproval: this.ending === 'parked',
      execute: async () => {
        this.runs.push(name);
        return this.isElsewhere ? this.#stopped.promise : `${name}ed`;
      },
    });
  }

  host(adapter = this.storage): AgentHarness {
    return new AgentHarness({
      name: 'children',
      params: {},
      agentGraph: this.#flow,
      tools: this.#tools,
      approveToolCall: () => ({
        action: SteeringAction.Hold,
      }),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: this.server.baseUrl,
      },
      environment: {
        storage: {
          adapter,
          stepLedgerRetention: {
            maxEntryBytes: this.maxEntryBytes,
          },
          park: {
            graceMs: 0,
            autoWake: false,
          },
        },
      },
    });
  }

  /** The tool that waits on the first host ends, as one does that heeds the end of its turn. */
  stop(): void {
    this.isElsewhere = false;
    this.#stopped.reject(new Error('stopped'));
  }

  record(): Promise<unknown> {
    return this.storage.get('session:t');
  }

  /** `pay` runs on another host, up to the tool that waits, and that host dies. */
  async stopElsewhere(waiting = 'refund'): Promise<void> {
    const link = faulty(this.storage, 'is the last of its host');
    const other = this.host(link.storage);
    await other.execute('pay', {
      ...THREAD,
      messageId: 'm-pay',
    });
    if (this.ending === 'parked') {
      await other.waitForIdle();
    } else {
      await sees(() => this.runs.includes(waiting));
    }
    // What had finished beside it is on record.
    await Bun.sleep(10);
    link.die();
    this.isElsewhere = false;
  }

  /**
   * `pay` opens a turn on `host`, an interrupt comes, and `pay` once more, before any of it runs. For
   * a turn that was cut, another message can open it. A parked one that has a message `host` had not
   * been sent before the interrupt is not the one that this is to stop, and goes on.
   */
  async interruptThenPay(mode: 'next-turn' | 'next-item', host: AgentHarness): Promise<void> {
    const isPay = mode === 'next-turn' || this.ending === 'parked';
    await host.execute(isPay ? 'pay' : 'zero', {
      ...THREAD,
      messageId: isPay ? 'm-pay' : 'm-0',
    });
    await sees(() => host.getStatus(THREAD).kind === 'generating');
    await host.execute('stop', {
      ...THREAD,
      // One sent again would be a copy of it, and replace nothing.
      messageId: `m-stop-${this.#interrupts++}`,
      deliveryMode: 'interrupt',
    });
    await host.execute('pay', {
      ...THREAD,
      messageId: 'm-pay',
      deliveryMode: mode,
    });
    await Bun.sleep(5);
  }

  /** `pay` runs again on `host`, in the turn of an `interrupt` that replaces its first one. */
  async runAgain(mode: 'next-turn' | 'next-item', host = this.host()): Promise<void> {
    const theirs = await this.record();
    await this.storage.delete('session:t');
    await leaseElsewhere(this.storage, Date.now() + 1e6);
    await this.interruptThenPay(mode, host);
    await this.storage.set('session:t', theirs);
    await leaseElsewhere(this.storage, 0);
    await host.waitForIdle();
  }

  /** Another interrupt comes to the turn that waits on record, and `pay` once more, before that runs. */
  async replaceAgain(host = this.host()): Promise<void> {
    await leaseElsewhere(this.storage, Date.now() + 1e6);
    await host.execute('stop', {
      ...THREAD,
      messageId: `m-stop-${this.#interrupts++}`,
      deliveryMode: 'interrupt',
    });
    await host.execute('pay', {
      ...THREAD,
      messageId: 'm-pay',
      // One for the next turn would not run in that of the interrupt, and start over.
      deliveryMode: 'next-item',
    });
    await Bun.sleep(5);
    await leaseElsewhere(this.storage, 0);
    await host.waitForIdle();
  }

  countOf(name: string): number {
    return this.runs.filter((ran) => ran === name).length;
  }

  async status(id: string): Promise<string | undefined> {
    const stored = await this.host().getStoredThread('t');
    return stored?.messages?.find((message) => message.id === id)?.status;
  }
}

/** Approves all that the thread waits for on `host`, until it waits for nothing. */
async function allowAll(host: AgentHarness): Promise<void> {
  for (let left = 6; left > 0; left -= 1) {
    for (const { callId, argsHash } of await host.pending(THREAD)) {
      await host.execute(
        {
          type: 'noetic:decision',
          callId,
          argsHash,
          action: 'allow',
        },
        THREAD,
      );
    }
    await host.waitForIdle();
  }
}

/** A step whose model asks for `tools`, which its instructions name. */
const model = (id: string, tools: Tool[]): Flow =>
  callModel<ContextData, string, string>({
    id,
    model: 'test/model',
    instructions: tools.map(({ name }) => name).join(' '),
  });
/** Hands `text` to the step after it. */
const says = (text: string): Flow =>
  runCode<ContextData, string, string>({
    id: 'says',
    execute: async () => text,
  });
const child = (id: string, body: Flow): Flow =>
  spawn<ContextData, string, string>({
    id,
    child: body,
  });
const paths = (id: string, bodies: Flow[]): Flow =>
  inParallel<ContextData, string, string>({
    id,
    mode: 'all',
    paths: () => bodies,
    merge: (all) => all.join(),
  });
/** `steps` one after the other, `times` over. */
const passes = (
  id: string,
  times: number,
  steps: [
    Flow,
    ...Flow[],
  ],
): Flow =>
  loop<ContextData, string, string>({
    id,
    steps,
    until: until.maxSteps(times),
  });

/** One model step, whose `lookup` ends beside a `refund` that waits. */
const agent = (world: World): Flow =>
  model('agent', [
    world.quick('lookup'),
    world.waits('refund'),
  ]);
/** One model step that is done, whose tool ended. */
const finds = (world: World): Flow =>
  model('finds', [
    world.quick('lookup'),
  ]);
const pays = (world: World): Flow =>
  model('pays', [
    world.waits('refund'),
  ]);

/** A child that a step's code starts, which it tells something else on another host or turn. */
const codeStarts = (world: World): Flow => {
  const started = child('c', agent(world));
  return runCode<ContextData, string, string>({
    id: 'code',
    execute: (input, ctx) => ctx.harness.run(started, `${input} ${world.isElsewhere}`, ctx),
  });
};

const FLOWS: Record<string, (world: World) => Flow> = {
  'the root': agent,
  'a child': (world) => child('c', agent(world)),
  'a path': (world) =>
    paths('p', [
      agent(world),
    ]),
  'a path in a child': (world) =>
    child(
      'c',
      paths('p', [
        agent(world),
      ]),
    ),
  'a child in a path': (world) =>
    paths('p', [
      child('c', agent(world)),
    ]),
  'a child in a child': (world) => child('c', child('d', agent(world))),
  'a finished child beside one that waits': (world) =>
    paths('p', [
      child('c', finds(world)),
      child('d', pays(world)),
    ]),
  'a finished child before one that waits': (world) =>
    passes('l', 1, [
      child('c', finds(world)),
      child('d', pays(world)),
    ]),
  'a finished path before a child that waits': (world) =>
    passes('l', 1, [
      paths('p', [
        finds(world),
      ]),
      child('d', pays(world)),
    ]),
  'a child that finished two levels down': (world) =>
    passes('l', 1, [
      child(
        'c',
        passes('m', 1, [
          child('e', finds(world)),
        ]),
      ),
      child('d', pays(world)),
    ]),
};

const CELLS = Object.keys(FLOWS).flatMap((where) =>
  (
    [
      'parked',
      'cut',
    ] as const
  ).map((ending) => ({
    where,
    ending,
  })),
);

const WAYS = (
  [
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  (
    [
      'next-turn',
      'next-item',
    ] as const
  ).map((mode) => ({
    kind,
    mode,
  })),
);

function worldOf(where: string, ending: Ending, storage: StorageAdapter): World {
  const flow = FLOWS[where];
  assert(flow);
  return new World(storage, ending, flow);
}

/** The kinds and texts of what the model was sent. */
function shapeOf(input: ReadonlyArray<unknown>): string[] {
  return input.map((raw) => {
    const { type, role, name, output, content } = EntrySchema.parse(raw);
    return role ? `${role}: ${JSON.stringify(content)}` : String(name ?? output ?? type);
  });
}

const CarriedSchema = z.object({
  turn: z.object({
    carriedCalls: z
      .array(
        z.object({
          path: z.string(),
          items: z.array(z.unknown()),
        }),
      )
      .optional(),
  }),
});

//#endregion

describe('a tool that finished before an interrupt replaced its turn', () => {
  it.each(CELLS)('does not run again in $where ($ending)', async ({ where, ending }) => {
    const came = await Promise.all(
      WAYS.map(async ({ kind, mode }) => {
        const world = worldOf(where, ending, storageOf(kind));
        await world.stopElsewhere();
        const before = world.runs.toSorted().join();
        const here = world.host();
        await world.runAgain(mode, here);
        const asked = (await here.pending(THREAD)).map(({ name }) => name).join();
        await allowAll(here);
        return {
          kind,
          mode,
          before,
          asked,
          runs: world.runs.toSorted().join(),
          status: await world.status('m-pay'),
          refused: world.refused,
          hasResult: world.told.some((told) => told.includes('lookup => lookuped')),
          // One that may have run is not repeated on its own, and the model hears of it.
          hearsOfOpen: world.told.some((told) => told.includes('refund => Interrupted')),
        };
      }),
    );
    const isParked = ending === 'parked';
    expect(came).toEqual(
      WAYS.map((way) => ({
        ...way,
        before: isParked ? 'lookup' : 'lookup,refund',
        asked: isParked ? 'refund' : '',
        runs: 'lookup,refund',
        status: 'answered',
        refused: [],
        hasResult: true,
        hearsOfOpen: !isParked,
      })),
    );
  });

  it.each(
    CELLS.filter(({ where }) => where === 'a child' || where === 'a path'),
  )('does not run again beside one that did not end, after the same reasoning, in $where ($ending)', async ({
    where,
    ending,
  }) => {
    const isParked = ending === 'parked';
    for (const { kind, mode } of WAYS) {
      const world = worldOf(where, ending, storageOf(kind));
      world.thinksOnce = true;
      await world.stopElsewhere();
      const here = world.host();
      await world.runAgain(mode, here);
      const asked = (await here.pending(THREAD)).map(({ name }) => name);
      // A call that had not started is no finished work: a person is asked, and it runs once.
      expect(asked).toEqual(
        isParked
          ? [
              'refund',
            ]
          : [],
      );
      expect(world.countOf('refund')).toBe(isParked ? 0 : 1);
      await allowAll(here);
      expect(world.runs.toSorted()).toEqual([
        'lookup',
        'refund',
      ]);
      expect(await world.status('m-pay')).toBe('answered');
      expect(world.refused).toEqual([]);
    }
  });

  it.each(
    Object.keys(FLOWS),
  )('does not run again in %s on storage that cannot compare and set', async (where) => {
    const world = worldOf(where, 'cut', storageOf('plain'));
    await world.stopElsewhere();
    const open = Promise.withResolvers<void>();
    const here = world.host(gated(world.storage, () => open.promise));
    const sent = world.interruptThenPay('next-turn', here);
    await Bun.sleep(10);
    open.resolve();
    await sent;
    await here.waitForIdle();
    expect(world.runs.toSorted()).toEqual([
      'lookup',
      'refund',
    ]);
    expect(world.refused).toEqual([]);
  });

  it.each([
    'a child',
    'a path',
    'a finished child beside one that waits',
  ])('does not run again in %s when two interrupts come one after the other', async (where) => {
    const world = worldOf(where, 'parked', storageOf('guarded'));
    await world.stopElsewhere();
    await world.runAgain('next-turn');
    await world.replaceAgain();
    const here = world.host();
    await allowAll(here);
    expect(world.runs.toSorted()).toEqual([
      'lookup',
      'refund',
    ]);
    expect(world.refused).toEqual([]);
  });

  it.each([
    'a child',
    'a finished child beside one that waits',
  ])('does not run again in %s when the host dies as it replaces the turn', async (where) => {
    const dieAt = async (
      at: number,
    ): Promise<{
      isHit: boolean;
      came: string;
    }> => {
      const world = worldOf(where, 'parked', storageOf('guarded'));
      await world.stopElsewhere();
      const theirs = await world.record();
      await world.storage.delete('session:t');
      await leaseElsewhere(world.storage, Date.now() + 1e6);
      const broken = faulty(world.storage, 'is the last of its host');
      const dying = world.host(broken.storage);
      await world.interruptThenPay('next-turn', dying);
      await world.storage.set('session:t', theirs);
      broken.arm(at);
      await leaseElsewhere(world.storage, 0);
      await sees(() => broken.isHit() || dying.getStatus(THREAD).kind === 'idle', 1e3);
      const isHit = broken.isHit();
      broken.die();
      await leaseElsewhere(world.storage, 0);
      const here = world.host();
      if ((await world.status('m-pay')) === 'retry') {
        await here.execute('pay', {
          ...THREAD,
          messageId: 'm-pay',
        });
      }
      await here.wake(THREAD).catch(() => undefined);
      await here.waitForIdle();
      await allowAll(here);
      const came = `${world.runs.toSorted().join()}, ${await world.status('m-pay')}, ${world.refused.join()}`;
      return {
        isHit,
        came,
      };
    };
    const wrong: string[] = [];
    let at = 0;
    for (let isHit = true; isHit; at += 10) {
      // Each has a world of its own, and mostly waits.
      const all = await Promise.all(
        Array.from(
          {
            length: 10,
          },
          (_, index) => dieAt(at + index + 1),
        ),
      );
      isHit = all.every((one) => one.isHit);
      wrong.push(
        ...all.flatMap(({ came }, index) =>
          came === 'lookup,refund, answered, ' ? [] : `operation ${at + index + 1}: ${came}`,
        ),
      );
    }
    expect(wrong).toEqual([]);
    expect(at).toBeGreaterThan(10);
  }, 6e4);
});

describe('the write with which an interrupt replaces a turn', () => {
  const ReplacingSchema = z.looseObject({
    turn: z.looseObject({
      messageIds: z.array(z.string()).refine((ids) => ids.some((id) => id.startsWith('m-stop'))),
    }),
  });

  /** `storage`, which fails the first write that has the interrupt in a turn. */
  function failsToReplace(storage: StorageAdapter): {
    adapter: StorageAdapter;
    hasFailed: () => boolean;
  } {
    let hasFailed = false;
    const check = (value: unknown): void => {
      if (!hasFailed && ReplacingSchema.safeParse(value).success) {
        hasFailed = true;
        throw new Error('disk');
      }
    };
    const { swap, swapGuarded } = storage;
    return {
      adapter: {
        ...storage,
        set: async (key, value) => {
          check(value);
          return storage.set(key, value);
        },
        ...(swap && {
          swap: async (key, prev, next) => {
            check(next);
            return swap(key, prev, next);
          },
        }),
        ...(swapGuarded && {
          swapGuarded: async (change) => {
            check(change.next);
            return swapGuarded(change);
          },
        }),
      },
      hasFailed: () => hasFailed,
    };
  }

  /** `pay` and then an interrupt come to a turn of `pay` that was cut, and that write fails once. */
  async function failOnce(kind: 'plain' | 'swap' | 'guarded'): Promise<{
    world: World;
    told: string[];
    send: (text: string, deliveryMode: 'next-turn' | 'interrupt') => Promise<void>;
  }> {
    const world = worldOf('the root', 'cut', storageOf(kind));
    await world.stopElsewhere();
    await leaseElsewhere(world.storage, 0);
    const { adapter, hasFailed } = failsToReplace(world.storage);
    const here = world.host(adapter);
    const told: string[] = [];
    const send = async (text: string, deliveryMode: 'next-turn' | 'interrupt'): Promise<void> => {
      await here.execute(text, {
        ...THREAD,
        messageId: `m-${text}`,
        deliveryMode,
      });
      here.getAgentResponse(THREAD).then(
        () => told.push(`${text}: answered`),
        (error: Error) => told.push(`${text}: ${error.message}`),
      );
    };
    await send('pay', 'next-turn');
    await send('stop', 'interrupt');
    expect(await sees(() => told.length === 2, 1e3)).toBe(true);
    expect(hasFailed()).toBe(true);
    return {
      world,
      told,
      send,
    };
  }

  it('has both senders told when it fails without a lease, and the interrupt run once more', async () => {
    const { world, told, send } = await failOnce('plain');
    expect(told.toSorted()).toEqual([
      expect.stringMatching(/^pay: .*disk/),
      expect.stringMatching(/^stop: .*disk/),
    ]);
    await send('stop', 'interrupt');
    expect(await sees(() => told.length === 3, 1e3)).toBe(true);
    expect(told[2]).toBe('stop: answered');
    expect(world.refused).toEqual([]);
  });

  it.each([
    'swap',
    'guarded',
  ] as const)('is made again when it fails under a lease, and both are answered (%s)', async (kind) => {
    const { world, told } = await failOnce(kind);
    expect(told.toSorted()).toEqual([
      'pay: answered',
      'stop: answered',
    ]);
    expect(world.runs).toEqual([
      'lookup',
      'refund',
    ]);
    expect(await world.status('m-pay')).toBe('answered');
    expect(world.refused).toEqual([]);
  });
});

describe('a tool that finished before an interrupt came to the harness that runs its turn', () => {
  const HERE: Record<string, (world: World) => Flow> = {
    ...FLOWS,
    'a child that code starts': codeStarts,
  };

  it.each(
    Object.keys(HERE).flatMap((where) =>
      (
        [
          'plain',
          'swap',
          'guarded',
        ] as const
      ).map((kind) => ({
        where,
        kind,
      })),
    ),
  )('does not run again in $where ($kind)', async ({ where, kind }) => {
    const came: string[] = [];
    for (const sends of [
      'never',
      'before',
      'after',
    ] as const) {
      const flow = HERE[where];
      assert(flow);
      const world = new World(storageOf(kind), 'cut', flow);
      const here = world.host();
      const pay = () =>
        here.execute('pay', {
          ...THREAD,
          messageId: 'm-pay',
        });
      await pay();
      await sees(() => world.runs.includes('refund'));
      await Bun.sleep(10);
      if (sends === 'before') {
        await pay();
      }
      await here.execute('stop', {
        ...THREAD,
        messageId: 'm-stop',
        deliveryMode: 'interrupt',
      });
      world.stop();
      if (sends === 'after') {
        await pay();
      }
      await here.waitForIdle();
      const isTold = /refund => (Interrupted|Error: stopped)/.test(world.told.at(-1) ?? '');
      came.push(`${sends}: ${world.runs.toSorted().join()} ${isTold} ${world.refused.join()}`);
    }
    // One that may have run is not repeated on its own, and the model hears of it.
    expect(came).toEqual([
      'never: lookup,refund true ',
      'before: lookup,refund true ',
      'after: lookup,refund true ',
    ]);
  });
});

describe('calls that the turn of an interrupt goes on from', () => {
  /** A turn for `pay` that is interrupted as `refund` runs, with a `ship` that its next model asks for. */
  async function interrupted(
    kind: (typeof KINDS)[number],
    {
      isDown = false,
    }: {
      isDown?: boolean;
    } = {},
  ) {
    let asked = 'lookup refund';
    const world = new World(storageOf(kind), 'cut', (made) => {
      made.quick('lookup');
      made.waits('refund');
      made.quick('ship').needsApproval = true;
      return child(
        'c',
        callModel<ContextData, string, string>({
          id: 'agent',
          model: 'test/model',
          instructions: () => asked,
        }),
      );
    });
    const here = world.host();
    await here.execute('pay', {
      ...THREAD,
      messageId: 'm-pay',
    });
    await sees(() => world.runs.includes('refund'));
    await Bun.sleep(10);
    asked = 'lookup refund ship';
    const callLive = here.callModel.bind(here);
    here.callModel = async (request) => {
      if (isDown) {
        throw new Error('down');
      }
      return callLive(request);
    };
    await here.execute('stop', {
      ...THREAD,
      messageId: 'm-stop',
      deliveryMode: 'interrupt',
    });
    world.stop();
    await (isDown ? here.waitForIdle() : sees(async () => (await here.pending(THREAD)).length > 0));
    isDown = false;
    return {
      world,
      here,
    };
  }

  const also = (here: AgentHarness, deliveryMode: 'interrupt' | 'next-turn') =>
    here.execute('also', {
      ...THREAD,
      messageId: 'm-also',
      deliveryMode,
    });

  it.each(KINDS)('are there for the interrupt that replaces it as it waits (%s)', async (kind) => {
    const { world, here } = await interrupted(kind);
    await also(here, 'interrupt');
    await sees(async () => world.told.length >= 3 && (await here.pending(THREAD)).length > 0);
    await allowAll(here);
    expect(world.runs).toEqual([
      'lookup',
      'refund',
      'ship',
    ]);
    expect(await world.status('m-also')).toBe('answered');
    expect(world.refused).toEqual([]);
  });

  it.each(
    KINDS.flatMap((kind) =>
      (
        [
          'interrupt',
          'next-turn',
        ] as const
      ).map((mode) => ({
        kind,
        mode,
      })),
    ),
  )('are there for the $mode message that comes once it failed ($kind)', async ({ kind, mode }) => {
    const { world, here } = await interrupted(kind, {
      isDown: true,
    });
    await also(here, mode);
    await sees(async () => (await here.pending(THREAD)).length > 0);
    await allowAll(here);
    expect(world.runs).toEqual([
      'lookup',
      'refund',
      'ship',
    ]);
    expect(await world.status('m-also')).toBe('answered');
    expect(world.refused).toEqual([]);
  });

  it.each(
    KINDS,
  )('are gone once a turn has answered, or the history is another (%s)', async (kind) => {
    const ListSchema = z.object({
      carriedCalls: z.array(z.unknown()).optional(),
    });
    const kept = async (world: World) =>
      ListSchema.parse(await world.record()).carriedCalls?.length ?? 0;
    const answered = await interrupted(kind, {
      isDown: true,
    });
    expect(await kept(answered.world)).toBe(1);
    await also(answered.here, 'interrupt');
    await sees(async () => (await answered.here.pending(THREAD)).length > 0);
    await allowAll(answered.here);
    expect(await kept(answered.world)).toBe(0);
    const seeded = await interrupted(kind, {
      isDown: true,
    });
    await seeded.here.seedSessionHistory('t', []);
    expect(await sees(async () => (await kept(seeded.world)) === 0)).toBe(true);
  });

  it.each(KINDS)('do not say that a call ran which was not started (%s)', async (kind) => {
    const world = new World(storageOf(kind), 'cut', (made) => {
      const tools = [
        made.quick('lookup'),
        made.waits('refund'),
        made.quick('ship'),
      ];
      Object.assign(tools[2] ?? {}, {
        needsApproval: true,
      });
      return child('c', model('agent', tools));
    });
    const here = world.host();
    await here.execute('pay', {
      ...THREAD,
      messageId: 'm-pay',
    });
    await sees(() => world.runs.includes('refund'));
    await Bun.sleep(10);
    await here.execute('stop', {
      ...THREAD,
      messageId: 'm-stop',
      deliveryMode: 'interrupt',
    });
    world.stop();
    // The model asks for it again, in the turn of the interrupt.
    await sees(() => world.told.length >= 2);
    await sees(async () => (await here.pending(THREAD)).length > 0);
    await allowAll(here);
    expect(world.told.join()).not.toMatch(/ship => Interrupted/);
    expect(world.runs).toEqual([
      'lookup',
      'refund',
      'ship',
    ]);
    expect(world.refused).toEqual([]);
  });

  it.each(
    KINDS,
  )('stay with their child when another comes to its place first (%s)', async (kind) => {
    let orders = [
      'o1',
      'o2',
    ];
    const world = new World(storageOf(kind), 'cut', (made) => {
      const lookup = made.quick('lookup');
      const looks = child(
        'c',
        model('agent', [
          lookup,
        ]),
      );
      const pays = child(
        'c',
        model('agent', [
          lookup,
          made.waits('refund'),
        ]),
      );
      return runCode<ContextData, string, string>({
        id: 'code',
        execute: async (_input, ctx) => {
          for (const order of orders) {
            await ctx.harness.run(order === 'o2' ? pays : looks, order, ctx);
          }
          return 'done';
        },
      });
    });
    const here = world.host();
    await here.execute('pay', {
      ...THREAD,
      messageId: 'm-pay',
    });
    await sees(() => world.runs.includes('refund'));
    await Bun.sleep(10);
    orders = [
      'o3',
      ...orders,
    ];
    await here.execute('o3 first', {
      ...THREAD,
      messageId: 'm-stop',
      deliveryMode: 'interrupt',
    });
    world.stop();
    await here.waitForIdle();
    expect(world.countOf('refund')).toBe(1);
    // Those of `o1` and `o2`. The model of `o3` is given what was done in its place.
    expect(world.countOf('lookup')).toBe(2);
  });
});

describe('a finished call, as storage fails once while its turn is replaced', () => {
  /** `world` on a host whose next operation fails once `method` of its thread's record is called. */
  async function interruptedAt(
    method: 'begin' | 'finishedApart' | 'notReplayed',
    {
      where,
      kind,
      isResumed = false,
    }: {
      where: string;
      kind: Kind;
      /** Whether another host had begun the turn. */
      isResumed?: boolean;
    },
  ): Promise<World> {
    const world = worldOf(where, 'cut', storageOf(kind));
    let isDown = false;
    const adapter = new Proxy(world.storage, {
      get: (target, prop) => {
        const value = target[frameworkCast<keyof StorageAdapter>(prop)];
        return typeof value !== 'function'
          ? value
          : (...args: unknown[]) => {
              if (isDown) {
                isDown = false;
                return Promise.reject(new Error('storage is down'));
              }
              return Reflect.apply(value, target, args);
            };
      },
    });
    const host = world.host(adapter);
    if (isResumed) {
      await world.stopElsewhere();
      world.isElsewhere = true;
      await leaseElsewhere(world.storage, 0);
    }
    await host.execute('pay', {
      ...THREAD,
      messageId: 'm-pay',
    });
    await sees(() => world.countOf('refund') === (isResumed ? 2 : 1));
    await Bun.sleep(10);
    const original = ThreadRecord.prototype[method];
    const spy = spyOn(ThreadRecord.prototype, method).mockImplementationOnce(function (
      this: ThreadRecord,
      ...args: unknown[]
    ) {
      isDown = true;
      return Reflect.apply(original, this, args);
    });
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await host.execute('stop', {
        ...THREAD,
        messageId: 'm-stop',
        deliveryMode: 'interrupt',
      });
      world.stop();
      await host.waitForIdle();
      expect(spy).toHaveBeenCalled();
      expect(isDown).toBe(false);
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    return world;
  }

  it.each(KINDS)('stays in the history that the turn leaves (%s)', async (kind) => {
    const world = await interruptedAt('finishedApart', {
      where: 'the root',
      kind,
    });
    expect(world.countOf('lookup')).toBe(1);
    expect(world.refused).toEqual([]);
  });

  it.each(
    KINDS.flatMap((kind) =>
      (
        [
          'notReplayed',
          'finishedApart',
        ] as const
      ).flatMap((method) =>
        [
          'the root',
          'a child',
        ].map((where) => ({
          kind,
          method,
          where,
        })),
      ),
    ),
  )('stays also when the turn had been resumed ($kind, $method, in $where)', async ({
    kind,
    method,
    where,
  }) => {
    const world = await interruptedAt(method, {
      where,
      kind,
      isResumed: true,
    });
    expect(world.countOf('lookup')).toBe(1);
    expect(world.countOf('refund')).toBe(2);
    expect(world.refused).toEqual([]);
  });

  it('is there for a turn that runs without its record, on storage without a lease', async () => {
    const world = await interruptedAt('begin', {
      where: 'a child',
      kind: 'plain',
    });
    expect(world.countOf('lookup')).toBe(1);
  });
});

describe('children of a list that changes with each interrupt', () => {
  it.each(KINDS)('get their own calls, also after another had them (%s)', async (kind) => {
    let list = [
      'o1',
      'o2',
    ];
    let hanging = 'hang2';
    let gate = Promise.withResolvers<void>();
    const world = new World(storageOf(kind), 'cut', (made) => {
      const children = new Map(
        [
          '1',
          '2',
          '3',
        ].map((nth) => [
          `o${nth}`,
          child(
            'c',
            model('agent', [
              made.quick(`lookup${nth}`),
              ...(nth === '1'
                ? []
                : [
                    made.quick(`hang${nth}`, async () => {
                      await (hanging === `hang${nth}` ? gate.promise : undefined);
                      return 'ok';
                    }),
                  ]),
            ]),
          ),
        ]),
      );
      return runCode<ContextData, string, string>({
        id: 'code',
        execute: async (_input, ctx) => {
          for (const name of list) {
            const started = children.get(name);
            assert(started);
            await ctx.harness.run(started, name, ctx);
          }
          return 'done';
        },
      });
    });
    const host = world.host();
    const send = (id: string, deliveryMode?: 'interrupt') =>
      host.execute(id, {
        ...THREAD,
        messageId: id,
        ...(deliveryMode && {
          deliveryMode,
        }),
      });
    /** Interrupts the tool that hangs, after which `next` does. */
    const interrupt = async (id: string, next: string): Promise<void> => {
      await sees(() => world.runs.includes(hanging));
      await Bun.sleep(10);
      const { resolve } = gate;
      gate = Promise.withResolvers<void>();
      hanging = next;
      await send(id, 'interrupt');
      resolve();
    };
    await send('m-1');
    await sees(() => world.runs.includes('hang2'));
    list = [
      'o3',
      'o1',
      'o2',
    ];
    // The new one comes to the place of the first, and is interrupted before that one's turn.
    await interrupt('m-2', 'hang3');
    await interrupt('m-3', '');
    await host.waitForIdle();
    for (const name of [
      'lookup1',
      'lookup2',
      'lookup3',
    ]) {
      expect(`${name}: ${world.countOf(name)}`).toBe(`${name}: 1`);
    }
    expect(world.refused).toEqual([]);
  });
});

describe('calls that are carried over', () => {
  it.each(WAYS)('go to a child that code starts, whatever it is told ($kind, $mode)', async ({
    kind,
    mode,
  }) => {
    const world = new World(storageOf(kind), 'parked', codeStarts);
    await world.stopElsewhere();
    const here = world.host();
    await world.runAgain(mode, here);
    await allowAll(here);
    expect(world.runs.toSorted()).toEqual([
      'lookup',
      'refund',
    ]);
    expect(await world.status('m-pay')).toBe('answered');
    expect(world.refused).toEqual([]);
  });

  it('count as rounds of the step when it fails and is tried again, whatever its budget', async () => {
    const world = new World(storageOf('guarded'), 'parked', (made) =>
      passes('l', 1, [
        says('refund order 7'),
        spawn<ContextData, string, string>({
          id: 'c',
          context: [
            {
              id: 'inert',
              slot: 100,
              scope: 'execution',
              hooks: {},
            },
          ],
          child: callModel<ContextData, string, string>({
            id: 'agent',
            model: 'test/model',
            instructions: [
              made.quick('lookup'),
              made.waits('refund'),
            ]
              .map(({ name }) => name)
              .join(' '),
            execution: {
              retry: {
                maxAttempts: 2,
                backoff: 'fixed',
                initialDelay: 1,
              },
            },
            projection: {
              tokenBudget: 1e3,
              responseReserve: 100,
              overflow: 'sliding_window',
              windowSize: 2,
            },
          }),
        }),
      ]),
    );
    await world.stopElsewhere();
    const here = world.host();
    const callModelOf = here.callModel.bind(here);
    let hasFailed = false;
    here.callModel = async (request) => {
      if (!hasFailed) {
        hasFailed = true;
        throw new Error('flaky');
      }
      return callModelOf(request);
    };
    await world.runAgain('next-turn', here);
    await allowAll(here);
    expect(hasFailed).toBe(true);
    expect(world.runs).toEqual([
      'lookup',
      'refund',
    ]);
  });

  it('are not kept for a child that a tool call started, whose place no step takes', async () => {
    const world = new World(storageOf('guarded'), 'parked', (made) => {
      const inner = child('c', agent(made));
      const ships = model('ships', [
        made.waits('ship'),
      ]);
      return paths('p', [
        child('d', ships),
        child(
          'boss',
          model('agent', [
            made.quick('delegate', ({ harness, ctx }) => harness.run(inner, 'go', ctx)),
            made.quick('note'),
          ]),
        ),
      ]);
    });
    await world.stopElsewhere();
    expect(world.runs).toContain('lookup');
    await world.runAgain('next-turn');
    const { turn } = CarriedSchema.parse(await world.record());
    expect(turn.carriedCalls?.map(({ path }) => path)).toEqual([
      expect.stringMatching(/\/agent#0$/),
    ]);
  });

  it('go to the same pass of a loop, and the next one makes its own', async () => {
    const world = new World(storageOf('guarded'), 'parked', (made) =>
      passes('l', 2, [
        child('c', finds(made)),
        child('d', pays(made)),
      ]),
    );
    await world.stopElsewhere();
    const here = world.host();
    await world.runAgain('next-turn', here);
    expect(world.countOf('lookup')).toBe(1);
    await allowAll(here);
    expect(world.runs).toEqual([
      'lookup',
      'refund',
      'lookup',
      'refund',
    ]);
    expect(world.refused).toEqual([]);
  });

  it('go nowhere when the flow takes another route', async () => {
    let route = 'c';
    const world = new World(storageOf('guarded'), 'parked', (made) => {
      const known = child('c', agent(made));
      const other = child(
        'other',
        model('agent', [
          made.quick('search'),
        ]),
      );
      return conditional<ContextData, string, string>({
        id: 'r',
        route: () => (route === 'c' ? known : other),
      });
    });
    await world.stopElsewhere();
    route = 'other';
    const { length } = world.told;
    await world.runAgain('next-turn');
    expect(world.runs).toEqual([
      'lookup',
      'search',
    ]);
    expect(world.told.slice(length)).toEqual([
      '',
      'search => searched',
    ]);
    expect(world.refused).toEqual([]);
  });

  it('do not go to a child that a tool call of the model starts: that is another call', async () => {
    const world = new World(storageOf('guarded'), 'cut', (made) => {
      const inner = child('c', agent(made));
      return model('boss', [
        made.quick('delegate', ({ harness, ctx }) => harness.run(inner, 'go', ctx)),
      ]);
    });
    world.asksAgain = 'delegate';
    await world.stopElsewhere();
    const here = world.host();
    await world.runAgain('next-turn', here);
    // Its model hears that the first `delegate` may have taken effect, and makes another call.
    expect(world.runs).toEqual([
      'delegate',
      'lookup',
      'refund',
      'delegate',
      'lookup',
      'refund',
    ]);
    expect(world.told.at(-1)).toBe(
      'delegate => Interrupted while it was running. It may have taken effect., delegate => done',
    );
    expect(world.refused).toEqual([]);
  });

  it('leave the task of the step in view, whatever the budget of its history', async () => {
    const world = new World(storageOf('guarded'), 'parked', (made) =>
      passes('l', 1, [
        says('refund order 7'),
        spawn<ContextData, string, string>({
          id: 'c',
          context: [
            {
              id: 'inert',
              slot: 100,
              scope: 'execution',
              hooks: {},
            },
          ],
          child: callModel<ContextData, string, string>({
            id: 'agent',
            model: 'test/model',
            instructions: [
              made.quick('lookup'),
              made.waits('refund'),
            ]
              .map(({ name }) => name)
              .join(' '),
            projection: {
              tokenBudget: 1e3,
              responseReserve: 100,
              overflow: 'sliding_window',
              windowSize: 2,
            },
          }),
        }),
      ]),
    );
    await world.stopElsewhere();
    const { length } = world.server.rounds;
    const here = world.host();
    await world.runAgain('next-turn', here);
    expect(shapeOf(world.server.rounds[length]?.input ?? [])).toEqual([
      'user: "refund order 7"',
      'reasoning',
      'lookup',
      'lookuped',
    ]);
    await allowAll(here);
    expect(world.runs).toEqual([
      'lookup',
      'refund',
    ]);
  });

  it.each([
    'settle',
    'race',
  ] as const)('are those of a path that did not finish too, beside one that did (%s)', async (mode) => {
    const world = new World(storageOf('guarded'), 'parked', (made) => {
      const lost = passes('lost', 1, [
        finds(made),
        runCode<ContextData, string, string>({
          id: 'fails',
          execute: async () => {
            throw new Error('no');
          },
        }),
      ]);
      const wins = runCode<ContextData, string, string>({
        id: 'wins',
        execute: async () => {
          await sees(() => made.countOf('lookup') === 1);
          await Bun.sleep(5);
          return 'won';
        },
      });
      const both = () => [
        lost,
        wins,
      ];
      return passes('l', 1, [
        mode === 'race'
          ? inParallel<ContextData, string, string>({
              id: 'p',
              mode,
              paths: both,
            })
          : inParallel<ContextData, string, string>({
              id: 'p',
              mode,
              paths: both,
              merge: (all) => String(all.length),
            }),
        child('d', pays(made)),
      ]);
    });
    await world.stopElsewhere();
    const here = world.host();
    await world.runAgain('next-turn', here);
    await allowAll(here);
    expect(world.runs).toEqual([
      'lookup',
      'refund',
    ]);
    expect(world.refused).toEqual([]);
  });

  it.each([
    true,
    false,
  ])('have a call that waited for approval as a path lost say so, or ask anew (one reasoning: %p)', async (thinksOnce) => {
    const world = new World(storageOf('guarded'), 'parked', (made) => {
      const charges = made.waits('charge');
      const lost = model('buys', [
        made.quick('lookup'),
        charges,
      ]);
      const wins = runCode<ContextData, string, string>({
        id: 'wins',
        execute: async () => {
          await sees(async () => {
            const isHeld = (await made.storage.list('execution:')).some((key) =>
              key.includes(':held:'),
            );
            return isHeld && made.countOf('lookup') === 1;
          });
          await Bun.sleep(5);
          return 'won';
        },
      });
      return passes('l', 1, [
        inParallel<ContextData, string, string>({
          id: 'p',
          mode: 'race',
          paths: () => [
            lost,
            wins,
          ],
        }),
        child('d', pays(made)),
      ]);
    });
    world.thinksOnce = thinksOnce;
    await world.stopElsewhere();
    const { length } = world.told;
    const here = world.host();
    await world.runAgain('next-turn', here);
    // Nothing says that a call which nobody approved may have taken effect.
    expect(world.told.slice(length).join()).not.toContain('Interrupted');
    expect(world.refused).toEqual([]);
    expect(world.countOf('lookup')).toBe(1);
    expect(world.countOf('charge')).toBe(0);
  });

  it.each([
    'the model step',
    'the child',
  ])('go to the pass that made them when %s has the same replay key in each', async (which) => {
    let count = 0;
    const world = new World(storageOf('guarded'), 'parked', (made) => {
      const key = {
        replayKey: () => 'same',
      };
      const looks = callModel<ContextData, string, string>({
        id: 'finds',
        model: 'test/model',
        instructions: made.quick('lookup', async () => {
          count += 1;
          return `found ${count}`;
        }).name,
        ...(which === 'the model step' && key),
      });
      return passes('l', 1, [
        passes('m', 2, [
          spawn<ContextData, string, string>({
            id: 'c',
            child: looks,
            ...(which === 'the child' && key),
          }),
        ]),
        child('d', pays(made)),
      ]);
    });
    await world.stopElsewhere();
    const { length } = world.told;
    await world.runAgain('next-turn');
    expect(world.countOf('lookup')).toBe(2);
    expect(world.told.slice(length, length + 2)).toEqual([
      'lookup => found 1',
      'lookup => found 2',
    ]);
  });

  it('are joined by those that the new turn made, when another interrupt replaces that one', async () => {
    let asked = 'lookup refund';
    const world = new World(storageOf('guarded'), 'parked', (made) => {
      made.quick('lookup');
      made.quick('search');
      made.waits('refund');
      return child(
        'c',
        callModel<ContextData, string, string>({
          id: 'agent',
          model: 'test/model',
          instructions: () => asked,
        }),
      );
    });
    await world.stopElsewhere();
    asked = 'lookup search refund';
    await world.runAgain('next-turn');
    await world.replaceAgain();
    const { turn } = CarriedSchema.parse(await world.record());
    expect(turn.carriedCalls?.map(({ items }) => shapeOf(items))).toEqual([
      [
        'reasoning',
        'lookup',
        'lookuped',
        'reasoning',
        'search',
        'searched',
      ],
    ]);
    await allowAll(world.host());
    expect(world.runs).toEqual([
      'lookup',
      'search',
      'refund',
    ]);
    expect(world.told.at(-1)).toBe('lookup => lookuped, search => searched, refund => refunded');
    expect(world.refused).toEqual([]);
  });

  it('stay before what the step did since, once a steer has its layers recall again', async () => {
    let asked = 'lookup refund';
    let here: AgentHarness | undefined;
    let recalls = 0;
    const world = new World(storageOf('guarded'), 'parked', (made) => {
      made.quick('lookup');
      made.quick('search', async () => {
        await here?.execute('and hurry', {
          ...THREAD,
          messageId: 'm-steer',
          deliveryMode: 'between-rounds',
        });
        return 'searched';
      });
      made.waits('refund');
      return spawn<ContextData, string, string>({
        id: 'c',
        steers: 'forward',
        context: [
          frameworkCast<ContextLayer>({
            id: 'recalling',
            slot: 0,
            scope: 'execution',
            hooks: {
              recall: async () => {
                recalls += 1;
                return 'a memory';
              },
              onSteer: async () => ({
                recall: true,
              }),
            },
          }),
        ],
        child: callModel<ContextData, string, string>({
          id: 'agent',
          model: 'test/model',
          instructions: () => asked,
        }),
      });
    });
    await world.stopElsewhere();
    asked = 'lookup search';
    here = world.host();
    recalls = 0;
    await world.runAgain('next-turn', here);
    await here.getAgentResponse(THREAD);
    expect(recalls).toBe(2);
    const shapes = shapeOf(world.server.rounds.at(-1)?.input ?? []);
    const places = [
      'lookup',
      'search',
      'and hurry',
    ].map((what) => shapes.findIndex((shape) => shape === what || shape.includes(`"${what}"`)));
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((one, other) => one - other));
    expect(world.refused).toEqual([]);
  });

  it('are there once when the step fails and is tried again', async () => {
    const world = new World(storageOf('guarded'), 'parked', (made) => {
      made.quick('lookup');
      return passes('l', 1, [
        child(
          'c',
          callModel<ContextData, string, string>({
            id: 'finds',
            model: 'test/model',
            instructions: 'lookup',
            execution: {
              retry: {
                maxAttempts: 2,
                backoff: 'fixed',
                initialDelay: 1,
              },
            },
          }),
        ),
        child('d', pays(made)),
      ]);
    });
    await world.stopElsewhere();
    const here = world.host();
    const callModelOf = here.callModel.bind(here);
    let hasFailed = false;
    here.callModel = async (request) => {
      if (!hasFailed) {
        hasFailed = true;
        throw new Error('flaky');
      }
      return callModelOf(request);
    };
    await world.runAgain('next-turn', here);
    await allowAll(here);
    expect(hasFailed).toBe(true);
    expect(world.runs).toEqual([
      'lookup',
      'refund',
    ]);
    expect(world.refused).toEqual([]);
  });

  it('take no more room on the record of the turn than an entry can have', async () => {
    const world = new World(storageOf('guarded'), 'parked', (made) => {
      const large = (name: string): Flow =>
        child(
          name,
          model('finds', [
            made.quick(name, async () => name.repeat(300)),
          ]),
        );
      return paths('p', [
        large('one'),
        large('two'),
        child('d', pays(made)),
      ]);
    });
    world.maxEntryBytes = 2e3;
    await world.stopElsewhere();
    const here = world.host();
    await world.runAgain('next-turn', here);
    const { turn } = CarriedSchema.parse(await world.record());
    expect(turn.carriedCalls?.length).toBe(1);
    expect(JSON.stringify(turn.carriedCalls?.[0]).length).toBeLessThanOrEqual(2e3);
    await allowAll(here);
    // Only the calls that did not fit are made again.
    expect(world.countOf('one') + world.countOf('two')).toBe(3);
    expect(world.countOf('refund')).toBe(1);
    expect(world.refused).toEqual([]);
  });

  it('are on the record of the turn, by the path of their model step', async () => {
    const world = worldOf('a finished child beside one that waits', 'parked', storageOf('swap'));
    await world.stopElsewhere();
    await world.runAgain('next-turn');
    const { turn } = CarriedSchema.parse(await world.record());
    expect(turn.carriedCalls).toEqual([
      {
        path: expect.stringMatching(/^\/p#0\[.*\/c#0\/finds#0$/),
        items: [
          expect.objectContaining({
            type: 'reasoning',
          }),
          expect.objectContaining({
            type: 'function_call',
            name: 'lookup',
          }),
          expect.objectContaining({
            type: 'function_call_output',
            output: 'lookuped',
          }),
        ],
      },
    ]);
  });

  it('are nowhere in storage for a turn without children and paths', async () => {
    const written: string[] = [];
    const storage = gated(storageOf('guarded'), (_key, next) => {
      written.push(JSON.stringify(next) ?? '');
    });
    const world = worldOf('the root', 'parked', storage);
    await world.stopElsewhere();
    await world.runAgain('next-turn');
    await allowAll(world.host());
    expect(world.countOf('refund')).toBe(1);
    expect(written.filter((value) => value.includes('carriedCalls'))).toEqual([]);
  });

  it('are missing from what an older version stored, which runs on all the same', async () => {
    const world = worldOf(
      'a finished child before one that waits',
      'parked',
      withoutField(storageOf('guarded')),
    );
    await world.stopElsewhere();
    const here = world.host();
    await world.runAgain('next-turn', here);
    await allowAll(here);
    expect(world.runs).toEqual([
      'lookup',
      'lookup',
      'refund',
    ]);
    expect(world.refused).toEqual([]);
    expect(await world.status('m-pay')).toBe('answered');
  });

  it('do not change how a turn that nothing replaced goes on', async () => {
    const world = worldOf('a finished child before one that waits', 'parked', storageOf('guarded'));
    await world.stopElsewhere();
    const { length } = world.told;
    await allowAll(world.host());
    expect(world.runs).toEqual([
      'lookup',
      'refund',
    ]);
    // Only the step that waited goes on: the finished child is not asked again.
    expect(world.told.slice(length)).toEqual([
      'refund => refunded',
    ]);
  });
});

/** `storage` as a host that does not know `carriedCalls` leaves it. */
function withoutField({ getMany: _getMany, ...storage }: StorageAdapter): StorageAdapter {
  return {
    ...storage,
    set: (key, value) => storage.set(key, unknowing(value)),
    swap: async (key, prev, next) => (await storage.swap?.(key, prev, unknowing(next))) === true,
    swapGuarded: async (change) =>
      (await storage.swapGuarded?.({
        ...change,
        next: unknowing(change.next),
      })) === true,
  };
}

function unknowing<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (name, held) => (name === 'carriedCalls' ? undefined : held)),
  );
}
