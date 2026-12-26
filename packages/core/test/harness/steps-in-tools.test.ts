/**
 * What becomes of a tool call whose code runs steps of its own, such as a spawned child, when the
 * turn parks or is cut off in them (spec 23a § Steps that a tool runs).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, HeldCall, Step, Tool, ToolExecutionContext } from '@noetic-tools/types';
import { createMessage, frameworkCast, SteeringAction } from '@noetic-tools/types';
import { z } from 'zod';
import { channel } from '../../src/builders/channel-builder';
import { loop } from '../../src/builders/loop-builder';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { hold, tool } from '../../src/builders/tool-builder';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemorySubprocessAdapter } from '../../src/index';
import { REPEATED_AT } from '../../src/runtime/held-calls';
import { executeToolCall } from '../../src/runtime/tool-call';
import { until } from '../../src/until/predicates';
import type { AgentRun, FakeOpenRouter } from '../_helpers';
import { newRun, startFakeOpenRouter, toolCallingAgent } from '../_helpers';
import { textOf } from './_items';
import type { Storage } from './_worker';
import { faulty, leaseElsewhere, STORAGES, storageOf, THREAD } from './_worker';

//#region Helpers

type Flow = Step<ContextData, string, string>;
/** Runs the child that does `task`, as the code of the `delegate` tool does. */
type Child = (task: string) => Promise<string>;
type Shape = (child: Child, task: string, tool: ToolExecutionContext) => Promise<unknown>;

const EntrySchema = z.looseObject({
  type: z.string().optional(),
  role: z.string().optional(),
  name: z.string().optional(),
  call_id: z.string().optional(),
  output: z.unknown().optional(),
  content: z.unknown().optional(),
});
type Entry = z.infer<typeof EntrySchema>;

const isCall = (entry: Entry): boolean => entry.type === 'function_call';

/** `name => result` for each call in what the model was sent. */
function callsIn(input: ReadonlyArray<Entry>): string[] {
  return input.flatMap((call, at) => {
    if (!isCall(call)) {
      return [];
    }
    // An id may be that of an earlier call too.
    const result = input
      .slice(at)
      .find((entry) => entry.type === 'function_call_output' && entry.call_id === call.call_id);
    return [
      `${call.name} => ${result ? result.output : 'nothing'}`,
    ];
  });
}

const asks = (id: string, name: string, args: object = {}): object => ({
  type: 'function_call',
  id: `fc_${id}`,
  call_id: id,
  name,
  arguments: JSON.stringify(args),
  status: 'completed',
});

const says = (id: string, text: string): object => ({
  type: 'message',
  id,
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

async function sees(isSo: () => boolean | Promise<boolean>, within = 3e3): Promise<boolean> {
  const end = Date.now() + within;
  while (Date.now() < end) {
    if (await isSo()) {
      return true;
    }
    await Bun.sleep(2);
  }
  return false;
}

const servers: FakeOpenRouter[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

interface SceneOptions {
  readonly storage: Storage;
  /** What the `delegate` tool does with its child. By default it hands on what that said. */
  readonly shape?: Shape;
  /** The tasks the model gives to `delegate`, one call each. */
  readonly tasks?: ReadonlyArray<string>;
  /** The step `delegate` runs for a task. By default it spawns the model step. */
  readonly runs?: (agent: Flow) => Flow;
  readonly flow?: (scene: Scene) => Flow;
  readonly isDurable?: boolean;
  readonly graceMs?: number;
  /** Whether `refund` does not end on the first host. */
  readonly hangs?: boolean;
  /** Whether the model numbers its calls from 0 in each response, as some providers do. */
  readonly isNumbered?: boolean;
  /** Whether the model gives its tasks one after the other. */
  readonly inTurn?: boolean;
  /** Whether the model asks for `refund` itself once `delegate` is done. */
  readonly asksToo?: boolean;
  /** Whether the model asks for `refund` once more after a refusal. */
  readonly insists?: boolean;
}

/**
 * A model that gives each task to the `delegate` tool, whose code runs a child for it. The child
 * looks something up and, for a task that starts with `b`, asks for a refund, which a person allows.
 */
class Scene {
  /** What ran, in order. */
  readonly runs: string[] = [];
  /** What each model call was told of its calls, by the task it was for. */
  readonly told: string[] = [];
  readonly server: FakeOpenRouter;
  readonly agent: Flow = callModel<ContextData, string, string>({
    id: 'agent',
    model: 'test/model',
  });
  readonly delegate;
  readonly storage;
  /** Whether the first host is the one that runs. */
  isFirst = true;
  readonly tools: Tool[];
  readonly #link;

  constructor(readonly options: SceneOptions) {
    this.server = startFakeOpenRouter((input) => this.#reply(input));
    servers.push(this.server);
    this.storage = storageOf(options.storage);
    this.#link = this.storage && faulty(this.storage, 'is the last of its host');
    this.delegate = this.#delegate();
    this.tools = [
      this.delegate,
      tool({
        name: 'lookup',
        description: 'Look it up.',
        input: z.object({}),
        output: z.string(),
        execute: async () => {
          this.runs.push('lookup');
          return 'found';
        },
      }),
      tool({
        name: 'refund',
        description: 'Give it back.',
        input: z.looseObject({}),
        output: z.string(),
        needsApproval: true,
        execute: async () => {
          this.runs.push('refund');
          return options.hangs && this.isFirst ? new Promise<string>(() => undefined) : 'refunded';
        },
      }),
    ];
  }

  #delegate() {
    const { shape = (child, task) => child(task), runs, isDurable } = this.options;
    const child =
      runs?.(this.agent) ??
      spawn<ContextData, string, string>({
        id: 'child',
        child: this.agent,
      });
    return tool({
      name: 'delegate',
      description: 'Have a child do it.',
      input: z.object({
        task: z.string(),
      }),
      output: z.unknown(),
      durable: isDurable,
      execute: async ({ task }, toolCtx: ToolExecutionContext) => {
        const { harness, ctx } = toolCtx;
        this.runs.push(`start ${task}`);
        const result = await shape((of) => harness.run(child, `task ${of}`, ctx), task, toolCtx);
        this.runs.push(`end ${task}`);
        return result;
      },
    });
  }

  #reply(raw: ReadonlyArray<unknown>): unknown[] {
    const items = this.#answer(raw);
    return this.options.isNumbered
      ? items.map((item, at) =>
          'call_id' in item
            ? {
                ...item,
                call_id: `call_${at}`,
              }
            : item,
        )
      : items;
  }

  #answer(raw: ReadonlyArray<unknown>): object[] {
    const input = raw.map((entry) => EntrySchema.parse(entry));
    const round = this.server.rounds.length;
    const said = input.findLast(
      ({ role, content }) => role === 'user' && JSON.stringify(content).includes('task '),
    );
    const task = /task (\w+)/.exec(JSON.stringify(said?.content ?? ''))?.[1];
    const calls = callsIn(input);
    const has = (name: string): boolean => calls.some((call) => call.startsWith(`${name} =>`));
    this.told.push(`${task ?? 'boss'}: ${calls.join(', ')}`);
    if (task === undefined || task === 'deep') {
      const {
        tasks = [
          'b',
        ],
        asksToo,
        inTurn,
      } = this.options;
      const given = calls.filter((call) => call.startsWith('delegate =>')).length;
      const left =
        task === 'deep'
          ? [
              'b',
            ].slice(given)
          : tasks.slice(given);
      if (left.length > 0) {
        return (inTurn ? left.slice(0, 1) : left).map((next, at) =>
          asks(`delegate_${round}_${at}`, 'delegate', {
            task: next,
          }),
        );
      }
      return asksToo && !has('refund')
        ? [
            asks(`refund_${round}`, 'refund'),
          ]
        : [
            says(`msg_${round}`, 'all done'),
          ];
    }
    if (!has('lookup')) {
      return [
        asks(`lookup_${round}`, 'lookup'),
      ];
    }
    const isRefused = calls.at(-1)?.startsWith('refund => Tool call denied') ?? false;
    if (task.startsWith('b') && (!has('refund') || (this.options.insists && isRefused))) {
      return [
        asks(`refund_${round}`, 'refund'),
      ];
    }
    return [
      says(`msg_${round}`, `${task} has ${calls.at(-1)}`),
    ];
  }

  /** A host whose `desk` is busy until its connection is gone, when it is the first. */
  #host(adapter = this.storage): AgentHarness {
    const { isFirst } = this;
    const desk = createInMemoryConnection({
      instance: 'desk',
      operations: {
        ask: {
          effects: false,
          run: async () => {
            this.runs.push('desk');
            if (isFirst) {
              await sees(() => desk.connection.released, 6e4);
              throw inMemoryRefusal('unavailable', 'connection closed');
            }
            return 'asked';
          },
        },
      },
    });
    return new AgentHarness({
      name: 'steps-in-tools',
      params: {},
      agentGraph: this.options.flow?.(this) ?? this.agent,
      tools: this.tools,
      approveToolCall: () => ({
        action: SteeringAction.Hold,
      }),
      connections: {
        desk,
      },
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: this.server.baseUrl,
      },
      environment: {
        subprocess: createInMemorySubprocessAdapter(),
        ...(adapter && {
          storage: {
            adapter,
            park: {
              graceMs: this.options.graceMs ?? 0,
              autoWake: false,
            },
          },
        }),
      },
    });
  }

  /** The first host with the thread's turn begun. */
  async begin(text = 'go'): Promise<AgentHarness> {
    const host = this.#host(this.#link?.storage);
    await host.execute(text, {
      ...THREAD,
      messageId: 'm-1',
    });
    return host;
  }

  /** The first host once its turn waits for `count` approvals, and has parked if it can. */
  async waiting(count = 1, text?: string): Promise<AgentHarness> {
    const host = await this.begin(text);
    expect(await sees(async () => (await host.pending(THREAD)).length === count)).toBe(true);
    if (this.parks) {
      await host.waitForIdle();
    }
    return host;
  }

  get parks(): boolean {
    return this.options.storage === 'swap' || this.options.storage === 'guarded';
  }

  /** The first host dies, and another takes its thread. Without storage there is none: it goes on. */
  async elsewhere(first: AgentHarness): Promise<AgentHarness> {
    if (!this.storage || !this.#link) {
      return first;
    }
    this.#link.die();
    this.isFirst = false;
    await leaseElsewhere(this.storage, 0);
    return this.#host();
  }

  countOf(name: string): number {
    return this.runs.filter((ran) => ran === name).length;
  }

  /** What the model that asked for `delegate` heard last. */
  get toldBoss(): string | undefined {
    return this.told.findLast((line) => line.startsWith('boss: '));
  }

  async statusOf(host: AgentHarness): Promise<string | undefined> {
    const stored = await host.getStoredThread('t');
    return stored?.messages?.find(({ id }) => id === 'm-1')?.status;
  }
}

interface Answer {
  readonly action: 'allow' | 'deny';
  readonly guidance?: string;
}

/** Answers what the thread waits for until it waits for nothing, and gives what it was asked. */
async function decideAll(
  host: AgentHarness,
  answer: Answer | ((nth: number) => Answer) = {
    action: 'allow',
  },
  /** How often a person answers at most, each time once the turn has parked. */
  atMost?: number,
): Promise<string[]> {
  const asked: string[] = [];
  let open: ReadonlyArray<HeldCall> = await host.pending(THREAD);
  for (let left = atMost ?? REPEATED_AT; open.length > 0 && left > 0; left -= 1) {
    if (atMost !== undefined) {
      await host.waitForIdle();
    }
    for (const { callId, argsHash, name, reason } of open) {
      asked.push(`${name} ${reason}`);
      await host.execute(
        {
          type: 'noetic:decision',
          callId,
          argsHash,
          ...(reason === 'approval'
            ? typeof answer === 'function'
              ? answer(asked.length)
              : answer
            : {
                action: 'allow',
              }),
        },
        THREAD,
      );
    }
    await sees(async () => {
      const kind = host.getStatus(THREAD).kind;
      return kind === 'idle' || (await host.pending(THREAD)).length > 0;
    });
    open = await host.pending(THREAD);
  }
  if (atMost === undefined) {
    expect(open).toEqual([]);
  }
  return asked;
}

const CHILD_DONE = 'boss: delegate => b has refund => refunded';
const DURABLE = STORAGES.filter((kind) => kind !== 'none');
const LEASED = [
  'swap',
  'guarded',
] as const;

//#endregion

const SHAPES: Record<string, Omit<SceneOptions, 'storage'>> = {
  'spawns it': {},
  'runs the step on its own context': {
    runs: (agent) => agent,
  },
  'catches what it throws': {
    shape: (child, task) => child(task).catch((error: Error) => `caught ${error.message}`),
  },
  'settles it with Promise.allSettled': {
    shape: async (child, task) => {
      const [settled] = await Promise.allSettled([
        child(task),
      ]);
      return settled?.status === 'fulfilled' ? settled.value : 'it failed';
    },
  },
};

describe('a tool whose child waits for approval', () => {
  for (const storage of STORAGES) {
    for (const [name, shape] of Object.entries(SHAPES)) {
      it(`gives the model the child's result when it ${name} (${storage})`, async () => {
        const scene = new Scene({
          storage,
          ...shape,
        });
        const host = await scene.elsewhere(await scene.waiting());
        expect(await decideAll(host)).toEqual([
          'refund approval',
        ]);
        expect(await sees(() => scene.toldBoss === CHILD_DONE)).toBe(true);
        expect(scene.countOf('start b')).toBe(storage === 'none' ? 1 : 2);
        expect(scene.countOf('lookup')).toBe(1);
        expect(scene.countOf('refund')).toBe(1);
        if (scene.storage) {
          expect(await scene.statusOf(host)).toBe('answered');
        }
      });
    }

    it(`has the result of a child two tools down (${storage})`, async () => {
      const scene = new Scene({
        storage,
      });
      const host = await scene.elsewhere(await scene.waiting(1, 'task deep'));
      await decideAll(host);
      expect(scene.told.at(-1)).toBe('deep: delegate => b has refund => refunded');
      expect(scene.countOf('lookup')).toBe(1);
      expect(scene.countOf('refund')).toBe(1);
    });

    it(`goes on in an \`invokeTool\` step as it does for a model (${storage})`, async () => {
      const scene = new Scene({
        storage,
        shape: (child, task) => child(task).catch((error: Error) => `caught ${error.message}`),
        flow: ({ delegate }) =>
          frameworkCast<Flow>(
            invokeTool({
              id: 'call',
              tool: delegate,
              args: {
                task: 'b',
              },
            }),
          ),
      });
      const host = await scene.elsewhere(await scene.waiting());
      await decideAll(host);
      expect((await host.getAgentResponse(THREAD)).text).toBe('b has refund => refunded');
      expect(scene.countOf('lookup')).toBe(1);
      expect(scene.countOf('refund')).toBe(1);
    });
  }

  for (const storage of DURABLE) {
    const CASES: Array<
      [
        string[],
        Record<string, number>,
      ]
    > = [
      [
        [
          'a',
          'b',
        ],
        {
          'start a': 1,
          'start b': 2,
          lookup: 2,
          refund: 1,
        },
      ],
      [
        [
          'b',
          'a',
        ],
        {
          'start a': 1,
          'start b': 2,
          lookup: 2,
          refund: 1,
        },
      ],
      [
        [
          'b',
          'bb',
        ],
        {
          'start b': 2,
          lookup: 2,
          refund: 2,
        },
      ],
    ];
    for (const [tasks, counts] of CASES) {
      it(`finds the child of each of the calls ${tasks} of one response (${storage})`, async () => {
        const scene = new Scene({
          storage,
          tasks,
        });
        const host = await scene.elsewhere(await scene.waiting());
        await decideAll(host);
        expect(scene.toldBoss).not.toContain('Error');
        for (const [ran, count] of Object.entries(counts)) {
          expect([
            ran,
            scene.countOf(ran),
          ]).toEqual([
            ran,
            count,
          ]);
        }
        expect(await scene.statusOf(host)).toBe('answered');
      });
    }
  }

  for (const storage of LEASED) {
    it(`tells the child's model of a refusal (${storage})`, async () => {
      const scene = new Scene({
        storage,
      });
      const host = await scene.elsewhere(await scene.waiting());
      await decideAll(host, {
        action: 'deny',
        guidance: 'no way',
      });
      expect(scene.toldBoss).toBe('boss: delegate => b has refund => Tool call denied: no way');
      expect(scene.countOf('refund')).toBe(0);
      expect(scene.countOf('lookup')).toBe(1);
    });

    it(`runs nothing more once the turn is aborted (${storage})`, async () => {
      const scene = new Scene({
        storage,
      });
      const host = await scene.elsewhere(await scene.waiting());
      const before = scene.runs.length;
      await host.abort(THREAD);
      await host.waitForIdle();
      expect(scene.runs.length).toBe(before);
      expect(await host.pending(THREAD)).toEqual([]);
      expect(await scene.statusOf(host)).toBe('dropped');
    });

    it(`leaves no question of a turn that an interrupt replaces (${storage})`, async () => {
      const scene = new Scene({
        storage,
      });
      const host = await scene.elsewhere(await scene.waiting());
      const [first] = await host.pending(THREAD);
      await host.execute('stop', {
        ...THREAD,
        messageId: 'm-2',
        deliveryMode: 'interrupt',
      });
      await host.waitForIdle();
      expect((await host.pending(THREAD)).map(({ callId }) => callId)).not.toContain(first?.callId);
      await decideAll(host);
      expect(scene.countOf('refund')).toBe(1);
      expect(await scene.statusOf(host)).toBe('dropped');
    });

    it(`goes on where the turn parked, on the same host (${storage})`, async () => {
      const scene = new Scene({
        storage,
      });
      const host = await scene.waiting();
      await decideAll(host);
      expect(scene.runs).toEqual([
        'start b',
        'lookup',
        'start b',
        'refund',
        'end b',
      ]);
      expect(scene.toldBoss).toBe(CHILD_DONE);
    });

    it(`asks what came of a durable tool too (${storage})`, async () => {
      const scene = new Scene({
        storage,
        isDurable: true,
      });
      const host = await scene.elsewhere(await scene.waiting());
      const asked = await decideAll(host);
      expect(asked.toSorted()).toEqual([
        'delegate outcome',
        'refund approval',
      ]);
      expect(scene.countOf('lookup')).toBe(1);
      expect(scene.countOf('refund')).toBe(1);
      expect(scene.toldBoss).toBe(CHILD_DONE);
    });
  }
});

describe('a tool that does more than wait for its child', () => {
  for (const storage of LEASED) {
    it(`gets both results when one child waits and one had finished (${storage})`, async () => {
      const scene = new Scene({
        storage,
        shape: async (child) =>
          (
            await Promise.all([
              child('a'),
              child('b'),
            ])
          ).join(' + '),
      });
      const host = await scene.elsewhere(await scene.waiting());
      await decideAll(host);
      expect(scene.toldBoss).toBe(
        'boss: delegate => a has lookup => found + b has refund => refunded',
      );
      expect(scene.countOf('start b')).toBe(2);
      expect(scene.countOf('lookup')).toBe(2);
      expect(scene.countOf('refund')).toBe(1);
    });

    it(`gets both results when both children wait (${storage})`, async () => {
      const scene = new Scene({
        storage,
        shape: async (child) =>
          (
            await Promise.all([
              child('b'),
              child('bb'),
            ])
          ).join(' + '),
      });
      const host = await scene.elsewhere(await scene.waiting(2));
      await decideAll(host);
      expect(scene.toldBoss).toBe(
        'boss: delegate => b has refund => refunded + bb has refund => refunded',
      );
      expect(scene.countOf('lookup')).toBe(2);
      expect(scene.countOf('refund')).toBe(2);
    });

    it(`starts its own timeout again when the turn goes on (${storage})`, async () => {
      const scene = new Scene({
        storage,
        shape: (child, task) =>
          Promise.race([
            child(task),
            Bun.sleep(300).then(() => 'timed out'),
          ]),
      });
      const host = await scene.elsewhere(await scene.waiting());
      await decideAll(host);
      expect(scene.toldBoss).toBe(CHILD_DONE);
      expect(scene.countOf('refund')).toBe(1);
    });

    for (const [name, shape] of [
      [
        'gave up on after a timeout',
        (child, task) =>
          Promise.race([
            child(task),
            Bun.sleep(40).then(() => 'timed out'),
          ]),
      ],
      [
        'started and did not await',
        async (child, task) => {
          void child(task).catch(() => undefined);
          await Bun.sleep(40);
          return 'timed out';
        },
      ],
    ] satisfies Array<
      [
        string,
        Shape,
      ]
    >) {
      it(`leaves no question open of a child it ${name} (${storage})`, async () => {
        const scene = new Scene({
          storage,
          shape,
          graceMs: 1e3,
        });
        const host = await scene.begin();
        await host.waitForIdle();
        expect(scene.toldBoss).toBe('boss: delegate => timed out');
        expect(await scene.statusOf(host)).toBe('answered');
        expect(await host.pending(THREAD)).toEqual([]);
        expect(scene.countOf('refund')).toBe(0);
      });

      it(`answers the turn that waits for more than a child it ${name} (${storage})`, async () => {
        const scene = new Scene({
          storage,
          shape,
          graceMs: 100,
          asksToo: true,
        });
        const first = await scene.begin();
        await sees(() => (scene.toldBoss ?? '').includes('timed out'));
        await first.waitForIdle();
        const host = await scene.elsewhere(first);
        await decideAll(host);
        expect(scene.toldBoss).toBe('boss: delegate => timed out, refund => refunded');
        expect(scene.countOf('start b')).toBe(1);
        expect(await scene.statusOf(host)).toBe('answered');
        expect(await host.pending(THREAD)).toEqual([]);
      });
    }
  }
});

describe('a tool whose calls have the ids of others', () => {
  for (const storage of LEASED) {
    for (const [tasks, isDurable] of [
      [
        [
          'a',
          'b',
        ],
        false,
      ],
      [
        [
          'b',
          'bb',
        ],
        false,
      ],
      [
        [
          'b',
        ],
        true,
      ],
      [
        [
          'a',
          'b',
        ],
        true,
      ],
    ] satisfies Array<
      [
        string[],
        boolean,
      ]
    >) {
      const name = `${isDurable ? 'durable ' : ''}${tasks}`;
      it(`asks once for each approval, for ${name} (${storage})`, async () => {
        const scene = new Scene({
          storage,
          tasks,
          isDurable,
          isNumbered: true,
        });
        const host = await scene.elsewhere(await scene.waiting());
        const refunds = tasks.filter((task) => task.startsWith('b')).length;
        const asked = await decideAll(host);
        expect(asked.filter((question) => question === 'refund approval').length).toBe(refunds);
        expect(asked.length).toBe(isDurable ? refunds * 2 : refunds);
        expect(scene.countOf('refund')).toBe(refunds);
        expect(scene.countOf('lookup')).toBe(tasks.length);
        expect(await scene.statusOf(host)).toBe('answered');
      });
    }

    it(`gives each of two children its own answer (${storage})`, async () => {
      const scene = new Scene({
        storage,
        isNumbered: true,
        shape: async (child) =>
          (
            await Promise.all([
              child('b'),
              child('bb'),
            ])
          ).join(' + '),
      });
      const host = await scene.elsewhere(await scene.waiting(2));
      await decideAll(host);
      expect(scene.countOf('refund')).toBe(2);
      expect(scene.countOf('lookup')).toBe(2);
    });
  }

  it('finds the child of a later round of a step that keeps no records', async () => {
    const scene = new Scene({
      storage: 'plain',
      tasks: [
        'a',
        'b',
      ],
      inTurn: true,
      isNumbered: true,
      flow: () =>
        callModel<ContextData, string, string>({
          id: 'agent',
          model: 'test/model',
          durable: false,
        }),
    });
    const host = await scene.elsewhere(await scene.waiting());
    await host.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    await sees(async () => (await host.pending(THREAD)).length > 0);
    await decideAll(host);
    expect(scene.countOf('lookup')).toBe(2);
    expect(scene.countOf('refund')).toBe(1);
  });

  it('holds the call of a child under a short id of its own', async () => {
    const scene = new Scene({
      storage: 'guarded',
    });
    const host = await scene.waiting();
    const [held] = await host.pending(THREAD);
    expect(held?.callId).toMatch(/^refund_\d+@\w{1,12}$/);
  });
});

describe('a tool that waits for more than a step', () => {
  /** Asks the model itself, with the tools of the host, for as many answers as there are tasks. */
  const asksItself =
    (scene: () => Scene, tasks: ReadonlyArray<string>): Shape =>
    async (_child, _task, { harness, ctx }) => {
      const said: string[] = [];
      for (const task of tasks) {
        const { items } = await harness.callModel({
          model: 'test/model',
          items: [
            // With a new id each time, as an application makes them.
            createMessage(`task ${task}`, 'user'),
          ],
          tools: scene().tools,
          ctx,
        });
        said.push(...items.filter((item) => item.type === 'message').map(textOf));
      }
      return said.join(' + ');
    };

  for (const storage of DURABLE) {
    for (const isNumbered of [
      false,
      true,
    ]) {
      const ids = isNumbered ? 'numbered' : 'own';
      it(`goes on with model calls that it makes itself (${storage}, ${ids} ids)`, async () => {
        const scene: Scene = new Scene({
          storage,
          isNumbered,
          shape: asksItself(
            () => scene,
            [
              'a',
              'b',
              'bb',
            ],
          ),
        });
        const host = await scene.elsewhere(await scene.waiting());
        const asked = await decideAll(host);
        expect(asked).toEqual([
          'refund approval',
          'refund approval',
        ]);
        expect(scene.toldBoss).toBe(
          'boss: delegate => a has lookup => found + b has refund => refunded + bb has refund => refunded',
        );
        expect(scene.countOf('lookup')).toBe(3);
        expect(scene.countOf('refund')).toBe(2);
      });
    }

    it(`keeps the model calls of an \`invokeTool\` step's tool apart (${storage})`, async () => {
      const scene: Scene = new Scene({
        storage,
        shape: asksItself(
          () => scene,
          [
            'a',
            'b',
            'bb',
          ],
        ),
        flow: ({ delegate }) =>
          frameworkCast<Flow>(
            invokeTool({
              id: 'call',
              tool: delegate,
              args: {
                task: 'b',
              },
            }),
          ),
      });
      const host = await scene.elsewhere(await scene.waiting());
      await decideAll(host);
      expect((await host.getAgentResponse(THREAD)).text).toBe(
        'a has lookup => found + b has refund => refunded + bb has refund => refunded',
      );
      expect(scene.countOf('lookup')).toBe(3);
      expect(scene.countOf('refund')).toBe(2);
    });
  }

  /** What the outer model hears of the `work` that a step on the tool's own context had begun. */
  const interrupted = async (storage: Storage, isDead: boolean): Promise<string[]> => {
    const scene = new Scene({
      storage,
      runs: (agent) => agent,
    });
    const first = await scene.waiting();
    const host = isDead ? await scene.elsewhere(first) : first;
    if (isDead) {
      await host.execute('go', {
        ...THREAD,
        messageId: 'm-1',
      });
      await sees(async () => host.getStatus(THREAD).kind === 'generating');
      await Bun.sleep(20);
    }
    const heard = scene.told.length;
    await host.execute('stop', {
      ...THREAD,
      messageId: 'm-2',
      deliveryMode: 'interrupt',
    });
    await sees(() => scene.told.length > heard);
    return scene.told.slice(heard);
  };

  for (const [storage, isDead] of [
    [
      'none',
      false,
    ],
    [
      'plain',
      false,
    ],
    [
      'plain',
      true,
    ],
  ] satisfies Array<
    [
      Storage,
      boolean,
    ]
  >) {
    it(`knows that its approved call had not begun at an interrupt (${storage}, ${isDead ? 'resumed' : 'live'})`, async () => {
      const told = await interrupted(storage, isDead);
      expect(told.join()).not.toContain('refund => Interrupted');
    });
  }

  for (const storage of LEASED) {
    it(`asks nothing of its own when it catches that the turn parks (${storage})`, async () => {
      const scene = new Scene({
        storage,
        shape: (child, task) =>
          child(task).catch(() =>
            hold({
              request: 'help',
            }),
          ),
      });
      const host = await scene.elsewhere(await scene.waiting());
      expect(await decideAll(host)).toEqual([
        'refund approval',
      ]);
      expect(scene.toldBoss).toBe(CHILD_DONE);
    });
  }
});

describe('a question that comes back once a person has answered it', () => {
  const fresh = (): string => crypto.randomUUID();
  const forgets = callModel<ContextData, string, string>({
    id: 'agent',
    model: 'test/model',
    durable: false,
  });

  /** Work that starts over each time the turn goes on, and how often a person is asked. */
  const LOOPS: Record<string, Omit<SceneOptions, 'storage'>> = {
    'of a child that is told something new each time': {
      shape: (child, task) => child(`${task} ${fresh()}`),
    },
    'of such a child two tools down': {
      tasks: [
        'deep',
      ],
      shape: (child, task) => child(`${task} ${fresh()}`),
    },
    "of the tool's own model call with something new": {
      shape: async (_child, task, { harness, ctx }) => {
        const { items } = await harness.callModel({
          model: 'test/model',
          items: [
            createMessage(`task ${task} ${fresh()}`, 'user'),
          ],
          tools: ctx.unifiedTools
            ? [
                ...ctx.unifiedTools,
              ]
            : [],
          ctx,
        });
        return items.length;
      },
    },
    'of the tool itself, about something else each time': {
      shape: async (_child, _task, { harness, ctx }) => {
        assert(harness.approve);
        const { action } = await harness.approve({
          toolName: 'refund',
          toolArgs: {
            at: fresh(),
          },
          callId: 'own',
          ctx,
        });
        return action;
      },
    },
  };

  for (const storage of LEASED) {
    for (const [name, options] of Object.entries(LOOPS)) {
      it(`does not end the turn: ${name} (${storage})`, async () => {
        const scene = new Scene({
          storage,
          ...options,
        });
        const host = await scene.elsewhere(await scene.waiting());
        expect(await decideAll(host, undefined, REPEATED_AT + 2)).toHaveLength(REPEATED_AT + 2);
        await host.waitForIdle();
        // It asks on, and no answer started a tool.
        expect(await host.pending(THREAD)).toHaveLength(1);
        expect(scene.countOf('refund')).toBe(0);
        expect(scene.told.filter((line) => line.includes('delegate =>'))).toEqual([]);
        await host.abort(THREAD);
        expect(await host.pending(THREAD)).toEqual([]);
      });
    }

    it(`takes no first question for one that came back, beside calls whose answers wait (${storage})`, async () => {
      const tasks = [
        'b',
        'bb',
        'bbb',
        'bbbb',
      ];
      const scene = new Scene({
        storage,
        tasks,
        // Each call waits for a person to say what came of it, so its child's answer waits too.
        isDurable: true,
      });
      const host = await scene.elsewhere(await scene.waiting());
      const answer = async (reason: HeldCall['reason']): Promise<void> => {
        const call = (await host.pending(THREAD)).find((held) => held.reason === reason);
        assert(call);
        await host.execute(
          {
            type: 'noetic:decision',
            callId: call.callId,
            argsHash: call.argsHash,
            action: 'allow',
          },
          THREAD,
        );
        await host.waitForIdle();
      };
      for (const _task of tasks) {
        await answer('approval');
      }
      for (const _task of tasks) {
        await answer('outcome');
      }
      await host.getAgentResponse(THREAD);
      expect(await scene.statusOf(host)).toBe('answered');
      expect(scene.countOf('refund')).toBe(tasks.length);
    });

    it(`takes no first question for one that came back, before its tool makes the call that was answered (${storage})`, async () => {
      const slow = [
        90,
        60,
        30,
        0,
      ];
      const scene = new Scene({
        storage,
        shape: async (_child, _task, { harness, ctx }) => {
          const ask = async (startsAt: number, at: number): Promise<number> => {
            await Bun.sleep(startsAt);
            const { items } = await harness.callModel({
              model: 'test/model',
              items: [
                createMessage(`task b${at}`, 'user'),
              ],
              tools: [
                ...(ctx.unifiedTools ?? []),
              ],
              ctx,
            });
            return items.length;
          };
          return Promise.all(slow.map(ask));
        },
      });
      const host = await scene.elsewhere(await scene.waiting());
      for (let left = 2 * slow.length; left > 0; left -= 1) {
        const [call] = await host.pending(THREAD);
        if (!call) {
          break;
        }
        await host.execute(
          {
            type: 'noetic:decision',
            callId: call.callId,
            argsHash: call.argsHash,
            action: 'allow',
          },
          THREAD,
        );
        await host.waitForIdle();
      }
      await host.getAgentResponse(THREAD);
      expect(scene.countOf('refund')).toBe(slow.length);
    });

    it(`takes no first question for one that came back, whichever of its tool's calls an approval lets go first (${storage})`, async () => {
      const names = [
        'b1',
        'b2',
        'b3',
      ];
      const scene = new Scene({
        storage,
        shape: (_child, _task, { harness, ctx }) =>
          Promise.all(
            names.map(async (name) => {
              assert(harness.approve);
              await harness.approve({
                toolName: 'plan',
                toolArgs: {
                  name,
                },
                callId: `plan-${name}`,
                ctx,
              });
              const { items } = await harness.callModel({
                model: 'test/model',
                items: [
                  createMessage(`task ${name}`, 'user'),
                ],
                tools: [
                  ...(ctx.unifiedTools ?? []),
                ],
                ctx,
              });
              return items.length;
            }),
          ),
      });
      const host = await scene.elsewhere(await scene.waiting(names.length));
      // Refunds first, and then the plans that were not approved yet: each time another call goes first.
      const planned = new Set<string>();
      let asked = 0;
      for (let left = 30; left > 0; left -= 1) {
        const open = await host.pending(THREAD);
        const call =
          open.find(({ name }) => name === 'refund') ??
          open.find(({ callId }) => !planned.has(callId)) ??
          open[0];
        if (!call) {
          break;
        }
        planned.add(call.callId);
        asked += 1;
        await host.execute(
          {
            type: 'noetic:decision',
            callId: call.callId,
            argsHash: call.argsHash,
            action: 'allow',
          },
          THREAD,
        );
        await host.waitForIdle();
      }
      await host.getAgentResponse(THREAD);
      expect(scene.countOf('refund')).toBe(names.length);
      // Nor is anything asked again that was answered.
      expect(asked).toBe(2 * names.length);
    });

    it(`has each of its tool's own approvals once, answered one at a time (${storage})`, async () => {
      const scene = new Scene({
        storage,
        shape: async (_child, _task, { harness, ctx }) => {
          const { approve } = harness;
          assert(approve);
          const said = await Promise.all(
            [
              'x',
              'y',
              'z',
            ].map((callId, at) =>
              approve.call(harness, {
                toolName: 'plan',
                toolArgs: {
                  at,
                },
                callId,
                ctx,
              }),
            ),
          );
          return said.map(({ action }) => action).join();
        },
      });
      const host = await scene.elsewhere(await scene.waiting(3));
      for (const action of [
        'allow',
        'deny',
        'allow',
      ] as const) {
        const [call] = await host.pending(THREAD);
        assert(call);
        await host.execute(
          {
            type: 'noetic:decision',
            callId: call.callId,
            argsHash: call.argsHash,
            action,
          },
          THREAD,
        );
        await host.waitForIdle();
      }
      await host.getAgentResponse(THREAD);
      expect(await host.pending(THREAD)).toEqual([]);
      expect(scene.toldBoss).toBe('boss: delegate => allow,deny,allow');
    });

    for (const [where, options] of Object.entries({
      'of the turn': {
        tasks: [],
        asksToo: true,
        flow: () => forgets,
      },
      'in a tool': {
        runs: () => forgets,
      },
    })) {
      it(`asks once more in a step ${where} that keeps no records, once its host died (${storage})`, async () => {
        const scene = new Scene({
          storage,
          ...options,
        });
        const first = await scene.begin();
        expect(await sees(async () => (await first.pending(THREAD)).length > 0)).toBe(true);
        const host = await scene.elsewhere(first);
        expect(await decideAll(host)).toHaveLength(2);
        await host.getAgentResponse(THREAD);
        expect(scene.countOf('refund')).toBe(1);
      });
    }

    it(`asks again after a refusal (${storage})`, async () => {
      const scene = new Scene({
        storage,
        insists: true,
      });
      const host = await scene.elsewhere(await scene.waiting());
      const asked = await decideAll(host, (nth) => ({
        action: nth === 1 ? 'deny' : 'allow',
      }));
      expect(asked).toHaveLength(2);
      expect(scene.toldBoss).toBe(CHILD_DONE);
      expect(scene.countOf('refund')).toBe(1);
    });

    it(`asks again in the next pass of a loop (${storage})`, async () => {
      const scene = new Scene({
        storage,
        flow: ({ agent }) =>
          loop<ContextData, string, string>({
            id: 'passes',
            steps: [
              spawn<ContextData, string, string>({
                id: 'pass',
                child: agent,
              }),
            ],
            until: until.maxSteps(2),
            prepareNext: () => 'task b',
          }),
      });
      const host = await scene.elsewhere(await scene.waiting(1, 'task b'));
      expect(await decideAll(host)).toHaveLength(2);
      await host.getAgentResponse(THREAD);
      expect(scene.countOf('refund')).toBe(2);
    });

    it(`asks again once a tool step was given other arguments (${storage})`, async () => {
      const scene = new Scene({
        storage,
        flow: ({ tools, isFirst }) =>
          frameworkCast<Flow>(
            invokeTool({
              id: 'refund',
              tool: frameworkCast<Tool>(tools.find(({ name }) => name === 'refund')),
              args: {
                build: isFirst ? 1 : 2,
              },
            }),
          ),
      });
      const host = await scene.elsewhere(await scene.waiting());
      expect(await decideAll(host)).toHaveLength(2);
      await host.getAgentResponse(THREAD);
      expect(scene.countOf('refund')).toBe(1);
    });

    it(`gives its answer to a tool that was redeployed again and again, each time after an answer (${storage})`, async () => {
      let build = 0;
      const scene = new Scene({
        storage,
        flow: ({ tools }) =>
          frameworkCast<Flow>(
            invokeTool({
              id: 'refund',
              tool: frameworkCast<Tool>(tools.find(({ name }) => name === 'refund')),
              args: {
                build,
              },
            }),
          ),
      });
      let host = await scene.waiting();
      for (build = 1; build <= REPEATED_AT + 1; build += 1) {
        const [held] = await host.pending(THREAD);
        assert(held);
        host = await scene.elsewhere(host);
        await host.execute(
          {
            type: 'noetic:decision',
            callId: held.callId,
            argsHash: held.argsHash,
            action: 'allow',
          },
          THREAD,
        );
        await host.waitForIdle();
      }
      expect(scene.countOf('refund')).toBe(0);
      build -= 1;
      expect(await decideAll(host)).toEqual([
        'refund approval',
      ]);
      await host.getAgentResponse(THREAD);
      expect(scene.countOf('refund')).toBe(1);
    });

    it(`asks again after an interrupt that came with the answer (${storage})`, async () => {
      const scene = new Scene({
        storage,
      });
      const host = await scene.elsewhere(await scene.waiting());
      const [held] = await host.pending(THREAD);
      assert(held);
      await host.execute(
        {
          type: 'noetic:decision',
          callId: held.callId,
          argsHash: held.argsHash,
          action: 'allow',
        },
        THREAD,
      );
      await host.execute('stop', {
        ...THREAD,
        messageId: 'm-2',
        deliveryMode: 'interrupt',
      });
      await sees(async () => (await host.pending(THREAD)).length > 0, 200);
      await decideAll(host);
      await host.getAgentResponse(THREAD);
      expect(scene.countOf('refund')).toBeGreaterThan(0);
    });
  }
});

describe('a tool whose child runs as its host dies', () => {
  for (const storage of DURABLE) {
    for (const tasks of [
      [
        'b',
      ],
      [
        'a',
        'b',
      ],
    ]) {
      it(`runs no finished tool of the child again, for ${tasks} (${storage})`, async () => {
        const scene = new Scene({
          storage,
          tasks,
          hangs: true,
        });
        const first = await scene.waiting();
        for (const { callId, argsHash } of await first.pending(THREAD)) {
          await first.execute(
            {
              type: 'noetic:decision',
              callId,
              argsHash,
              action: 'allow',
            },
            THREAD,
          );
        }
        expect(await sees(() => scene.countOf('refund') === 1)).toBe(true);
        const host = await scene.elsewhere(first);
        await host.execute('go', {
          ...THREAD,
          messageId: 'm-1',
        });
        await sees(() => host.getStatus(THREAD).kind === 'idle');
        await decideAll(host);
        expect(scene.toldBoss).toContain('delegate => b has refund => refunded');
        // The refund had begun, and is not marked as durable.
        expect(scene.countOf('refund')).toBe(2);
        expect(scene.countOf('lookup')).toBe(tasks.length);
      });
    }
  }
});

describe('a call that is running as its turn is cut off', () => {
  /** Makes one call of a tool with this body, whose turn is cut off once the body says so. */
  async function callOf(
    reason: string,
    body: (
      cut: () => void,
      child: () => Promise<unknown>,
      toolCtx: ToolExecutionContext,
    ) => Promise<string>,
  ): Promise<string> {
    const harness = new AgentHarness({
      name: 'cut',
      params: {},
    });
    const work = tool({
      name: 'work',
      description: 'Work.',
      input: z.object({}),
      output: z.string(),
      execute: (_args, toolCtx) => {
        const { ctx, harness: inner } = toolCtx;
        return body(
          () => ctx.abort(reason),
          () =>
            inner.run(
              runCode({
                id: 'inner',
                execute: async () => 'inner is done',
              }),
              '',
              ctx,
            ),
          toolCtx,
        );
      },
    });
    const flow = runCode<ContextData, string, string>({
      id: 'step',
      execute: async (_input, ctx) => {
        const { output } = await executeToolCall({
          toolName: 'work',
          args: {},
          tools: [
            work,
          ],
          context: ctx,
          harness,
          callId: 'c-1',
        });
        return output;
      },
    });
    return harness
      .run(flow, '', harness.createContext())
      .catch((error: Error) => `threw ${error.message}`);
  }

  it('has its result when the tool finished, and none of its steps was stopped', async () => {
    const result = callOf('turn_cut', async (cut, child) => {
      await child();
      cut();
      return 'worked';
    });
    expect(await result).toBe('worked');
  });

  it('has none when the tool caught that one of its steps was stopped', async () => {
    const result = callOf('turn_cut', async (cut, child) => {
      cut();
      return child().then(
        () => 'worked',
        () => 'went without',
      );
    });
    expect(await result).toBe('threw Cancelled: turn_cut');
  });

  it('has none when a step of the tool still ran', async () => {
    const result = callOf('turn_cut', async (cut, _child, { harness, ctx }) => {
      const endless = runCode({
        id: 'endless',
        execute: () => new Promise(() => undefined),
      });
      void harness.run(endless, '', ctx).catch(() => undefined);
      await Bun.sleep(1);
      cut();
      return 'gave up';
    });
    expect(await result).toBe('threw Cancelled: turn_cut');
  });

  it('has none when the tool caught that it stopped listening to a channel', async () => {
    const answers = channel('answers', {
      schema: z.string(),
      mode: 'queue',
    });
    const result = callOf('turn_cut', async (cut, _child, { ctx }) => {
      setTimeout(cut, 1);
      return ctx.recv(answers).catch(() => 'went without');
    });
    expect(await result).toBe('threw Cancelled: turn_cut');
  });

  it('has none when the tool caught that its own question was stopped', async () => {
    const result = callOf('turn_cut', async (cut, _child, { harness, ctx }) => {
      setTimeout(cut, 10);
      assert(harness.approve);
      return harness
        .approve({
          toolName: 'work',
          toolArgs: {},
          callId: 'own',
          ctx,
        })
        .then(
          () => 'worked',
          () => 'went without',
        );
    });
    expect(await result).toBe('threw Cancelled: turn_cut');
  });

  it('has none when the tool threw', async () => {
    const result = callOf('turn_cut', async (cut) => {
      cut();
      throw new Error('stopped');
    });
    expect(await result).toBe('threw Cancelled: turn_cut');
  });

  for (const reason of [
    'parked',
    'lease_lost: taken',
  ]) {
    it(`has none once its turn is another's to go on with (${reason})`, async () => {
      const result = callOf(reason, async (cut) => {
        cut();
        return 'worked';
      });
      expect(await result).toBe(`threw Cancelled: ${reason}`);
    });
  }

  for (const storage of DURABLE) {
    for (const [how, shape] of Object.entries({
      waits: (child, task) => child(task),
      'catches it': (child, task) => child(task).catch(() => 'went without'),
    } satisfies Record<string, Shape>)) {
      it(`has none when closing the harness took its child's connection and it ${how} (${storage})`, async () => {
        const scene = new Scene({
          storage,
          shape,
          runs: () =>
            frameworkCast<Flow>(
              step.call<ContextData, string>({
                id: 'ask',
                connection: 'desk',
                op: 'ask',
                args: {},
              }),
            ),
        });
        const first = await scene.begin();
        expect(await sees(() => scene.countOf('desk') === 1)).toBe(true);
        await first.close();
        expect(scene.toldBoss).toBe('boss: ');
        const host = await scene.elsewhere(first);
        await host.execute('go', {
          ...THREAD,
          messageId: 'm-1',
        });
        await host.getAgentResponse(THREAD);
        expect(scene.toldBoss).toBe('boss: delegate => asked');
        expect(scene.countOf('desk')).toBe(2);
      });
    }
  }

  it('has what the tool made of it when the turn is over', async () => {
    const result = callOf('interrupted', async (cut) => {
      cut();
      throw new Error('stopped');
    });
    expect(await result).toBe('Error: stopped');
  });
});

describe('a tool that an ACP agent calls', () => {
  for (const storage of STORAGES) {
    it(`gives the agent the child's result, and the turn stays live (${storage})`, async () => {
      const run: AgentRun = newRun();
      const scene = new Scene({
        storage,
        flow: ({ delegate }) =>
          step.acpAgent<ContextData, string, string>({
            id: 'code',
            agent: toolCallingAgent(
              [
                'a',
                'b',
              ].map((task) => ({
                name: 'delegate',
                agentCallId: `call-${task}`,
                args: {
                  task,
                },
              })),
              run,
            ),
            prompt: 'go',
            tools: [
              delegate,
            ],
          }),
      });
      const host = await scene.begin();
      expect(await sees(async () => (await host.pending(THREAD)).length === 1)).toBe(true);
      await Bun.sleep(30);
      expect(host.getStatus(THREAD).kind).toBe('generating');
      await decideAll(host);
      expect(run.results.map(({ output }) => output)).toEqual([
        'a has lookup => found',
        'b has refund => refunded',
      ]);
      expect(scene.countOf('start b')).toBe(1);
      expect(scene.countOf('lookup')).toBe(2);
      expect(scene.countOf('refund')).toBe(1);
    });
  }
});
