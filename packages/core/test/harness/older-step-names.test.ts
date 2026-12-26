/**
 * A turn that an earlier release began goes on under the names which that gave its steps: by the
 * order that code started them in, and not by their input (spec 23a § Steps that a tool runs).
 *
 * `records-5.22.0-next.40.json` has what core 5.22.0-next.40 had stored of these flows when their
 * host died: `b` and `pays` were in their call, or `pays` waited for approval. In
 * `records-of-both-releases.json` that release came first or in between: in `an earlier release had it
 * in between` it did the first step again, which this one had done with the second, and in the last
 * flow it did what this one had only begun. Do not write either anew with the code under test alone.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, HeldCall, Step, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { loop } from '../../src/builders/loop-builder';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { until } from '../../src/until/predicates';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import { leaseElsewhere, quickLooks, storageOf, THREAD } from './_worker';

quickLooks();

//#region Helpers

type Flow = Step<ContextData, string, string>;
type Run = (step: Flow, input: string) => Promise<string>;

const FixturesSchema = z.record(
  z.string(),
  z.array(
    z.tuple([
      z.string(),
      z.unknown(),
    ]),
  ),
);
const FIXTURES = [
  'records-5.22.0-next.40.json',
  'records-of-both-releases.json',
];

let ran: string[] = [];
const cleanups: Array<() => unknown> = [];
beforeEach(() => {
  ran = [];
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
  cleanups.push(() => warn.mockRestore());
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

const says = (id: string): Flow =>
  runCode<ContextData, string, string>({
    id,
    execute: async (input) => {
      ran.push(`${id}(${input})`);
      return id;
    },
  });
const paysTool = (options: { durable?: true; needsApproval?: boolean }) =>
  tool({
    name: 'pays',
    description: 'pays',
    input: z.object({}),
    output: z.string(),
    ...options,
    execute: async () => {
      ran.push('pays');
      return 'paid';
    },
  });
const pays = (options: Parameters<typeof paysTool>[0]): Flow =>
  frameworkCast<Flow>(
    invokeTool({
      id: 'pays',
      args: {},
      tool: paysTool(options),
    }),
  );
const agent = (options: Parameters<typeof paysTool>[0]): Flow =>
  callModel<ContextData, string, string>({
    id: 'agent',
    model: 'test/model',
    tools: [
      paysTool(options),
    ],
  });
const inOrder = (
  steps: [
    Flow,
    ...Flow[],
  ],
): Flow =>
  loop<ContextData, string, string>({
    id: 'l',
    steps,
    until: until.maxSteps(1),
  });
const child = (body: Flow): Flow =>
  spawn<ContextData, string, string>({
    id: 'c',
    child: body,
  });
const paths = (bodies: Flow[]): Flow =>
  inParallel<ContextData, string, string>({
    id: 'p',
    mode: 'all',
    paths: () => bodies,
    merge: (all) => all.join(),
  });
const code = (body: (run: Run) => Promise<string | string[]>): Flow =>
  runCode<ContextData, string, string>({
    id: 'code',
    execute: async (_input, ctx) =>
      String(await body((step, input) => ctx.harness.run(step, input, ctx))),
  });

const CUT = {
  durable: true,
} as const;
const WAITS = {
  needsApproval: true,
};

const FLOWS: Record<string, Flow> = {
  'step code, one step after the other': code(async (run) => [
    await run(says('a'), '1'),
    await run(says('a'), '2'),
    await run(says('b'), '3'),
  ]),
  'step code, a child': code((run) =>
    run(
      child(
        inOrder([
          says('a'),
          says('b'),
        ]),
      ),
      '1',
    ),
  ),
  'step code, parallel paths': code((run) =>
    run(
      paths([
        says('a'),
        inOrder([
          says('d'),
          says('b'),
        ]),
      ]),
      '1',
    ),
  ),
  'step code, finished child then a cut one': code(async (run) => [
    await run(child(says('a')), '1'),
    await run(child(says('b')), '2'),
  ]),
  'a child, no code above': child(
    inOrder([
      says('a'),
      says('b'),
    ]),
  ),
  'parallel paths, no code above': paths([
    says('a'),
    inOrder([
      says('d'),
      says('b'),
    ]),
  ]),
  'step code, a durable tool cut in its call': code((run) => run(pays(CUT), '1')),
  'step code, after a finished step, a durable tool cut in its call': code(async (run) => [
    await run(says('a'), '1'),
    await run(pays(CUT), '2'),
  ]),
  'step code, a durable tool cut in a child': code((run) => run(child(pays(CUT)), '1')),
  'step code, an approval that waits': code((run) => run(pays(WAITS), '1')),
  'step code, an approval that waits in a child': code((run) => run(child(pays(WAITS)), '1')),
  'step code, an agent in a child whose durable tool is cut': code((run) =>
    run(child(agent(CUT)), '1'),
  ),
  'step code, an agent in a child whose tool waits for approval': code((run) =>
    run(child(agent(WAITS)), '1'),
  ),
  'step code, an agent in a path whose tool waits for approval': code((run) =>
    run(
      paths([
        agent(WAITS),
        says('a'),
      ]),
      '1',
    ),
  ),
  'the second of three was done': code(async (run) => [
    await run(says('a'), '1'),
    await run(says('a'), '2'),
    await run(says('a'), '3'),
  ]),
  'an earlier release had it in between': code(async (run) => [
    await run(says('a'), '1'),
    await run(says('a'), '2'),
  ]),
  'an earlier release did what was cut off here': code((run) => run(pays(CUT), '1')),
};

let fixtures: z.infer<typeof FixturesSchema> = {};
beforeAll(async () => {
  for (const file of FIXTURES) {
    fixtures = {
      ...fixtures,
      ...FixturesSchema.parse(await Bun.file(`${import.meta.dir}/../fixtures/${file}`).json()),
    };
  }
});

/** The model asks for `pays` once more whenever it is given no result: one asked for anew has another id. */
function modelServer(): FakeOpenRouter {
  const server = startFakeOpenRouter((input) =>
    JSON.stringify(input).includes('function_call_output')
      ? [
          {
            type: 'message',
            id: 'msg_1',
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
      : [
          {
            type: 'function_call',
            id: 'fc_2',
            call_id: 'c2',
            name: 'pays',
            arguments: '{}',
            status: 'completed',
          },
        ],
  );
  cleanups.push(() => server.stop());
  return server;
}

/** What the earlier release left of the flow. */
async function storedBy(name: string): Promise<StorageAdapter> {
  const entries = fixtures[name];
  assert(entries);
  const storage = storageOf('swap');
  for (const [key, value] of entries) {
    await storage.set(key, value);
  }
  await leaseElsewhere(storage, 0);
  return storage;
}

function hostOf(name: string, storage: StorageAdapter): AgentHarness {
  const agentGraph = FLOWS[name];
  assert(agentGraph);
  const host = new AgentHarness({
    name: 'later',
    params: {},
    agentGraph,
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: modelServer().baseUrl,
    },
    environment: {
      storage: {
        adapter: storage,
        park: {
          graceMs: 0,
          autoWake: false,
        },
      },
    },
  });
  cleanups.push(() => host.close());
  return host;
}

/** The turn that the earlier release left of the flow goes on, on this one. */
async function goesOn(name: string): Promise<AgentHarness> {
  const host = hostOf(name, await storedBy(name));
  await host.execute('go', {
    ...THREAD,
    messageId: 'm-1',
  });
  return host;
}

const answer = (host: AgentHarness, { callId, argsHash }: HeldCall) =>
  host.execute(
    {
      type: 'noetic:decision',
      callId,
      argsHash,
      action: 'allow',
    },
    THREAD,
  );

//#endregion

describe('a turn that an earlier release left', () => {
  it.each([
    {
      name: 'step code, one step after the other',
      again: 'b(3)',
      end: 'a,a,b',
    },
    {
      name: 'step code, a child',
      again: 'b(a)',
      end: 'b',
    },
    {
      name: 'step code, parallel paths',
      again: 'b(d)',
      end: 'a,b',
    },
    {
      name: 'step code, finished child then a cut one',
      again: 'b(2)',
      end: 'a,b',
    },
    {
      name: 'a child, no code above',
      again: 'b(a)',
      end: 'b',
    },
    {
      name: 'parallel paths, no code above',
      again: 'b(d)',
      end: 'a,b',
    },
  ])('runs only the step that was cut off: $name', async ({ name, again, end }) => {
    const host = await goesOn(name);
    expect((await host.getAgentResponse(THREAD)).text).toBe(end);
    expect(ran).toEqual([
      again,
    ]);
  });

  it.each([
    {
      name: 'the second of three was done',
      again: [
        'a(1)',
        'a(3)',
      ],
      end: 'a,a,a',
    },
    {
      name: 'an earlier release had it in between',
      again: [],
      end: 'a,a',
    },
    {
      name: 'an earlier release did what was cut off here',
      again: [],
      end: 'paid',
    },
  ])('goes on with what either release has done: $name', async ({ name, again, end }) => {
    const host = await goesOn(name);
    expect((await host.getAgentResponse(THREAD)).text).toBe(end);
    expect(ran).toEqual([
      ...again,
    ]);
  });

  it.each([
    'step code, a durable tool cut in its call',
    'step code, after a finished step, a durable tool cut in its call',
    'step code, a durable tool cut in a child',
    'step code, an agent in a child whose durable tool is cut',
  ])('asks what became of a tool that was cut off, and does not run it: %s', async (name) => {
    const host = await goesOn(name);
    await host.waitForIdle();
    expect(await host.pending(THREAD)).toMatchObject([
      {
        name: 'pays',
        reason: 'outcome',
      },
    ]);
    expect(ran).toEqual([]);
  });

  it.each([
    {
      name: 'step code, an approval that waits',
      end: 'paid',
    },
    {
      name: 'step code, an approval that waits in a child',
      end: 'paid',
    },
    {
      name: 'step code, an agent in a child whose tool waits for approval',
      end: 'done',
    },
    {
      name: 'step code, an agent in a path whose tool waits for approval',
      end: 'done,a',
    },
  ])('goes on with the question that waits, and asks it once: $name', async ({ name, end }) => {
    const host = await goesOn(name);
    await host.waitForIdle();
    const open = await host.pending(THREAD);
    expect(open).toMatchObject([
      {
        name: 'pays',
        reason: 'approval',
      },
    ]);
    const [call] = open;
    assert(call);
    await answer(host, call);
    expect((await host.getAgentResponse(THREAD)).text).toBe(end);
    expect(ran).toEqual([
      'pays',
    ]);
  });

  it.each([
    'pending',
    'intent',
    'held',
  ])('goes on only once storage can say what had begun (%s)', async (kind) => {
    const name = 'step code, a durable tool cut in its call';
    const storage = await storedBy(name);
    let isBroken = true;
    const host = hostOf(name, {
      ...storage,
      list: async (prefix) => {
        if (isBroken && prefix.endsWith(`:${kind}:`)) {
          throw new Error('storage failed');
        }
        return storage.list(prefix);
      },
    });
    const flow = FLOWS[name];
    const [, executionId] =
      /^execution:([^:]+):/.exec((await storage.list('execution:'))[0] ?? '') ?? [];
    assert(flow && executionId);
    await expect(host.restore(executionId)).rejects.toThrow('storage failed');
    expect(ran).toEqual([]);

    isBroken = false;
    const ctx = await host.restore(executionId);
    assert(ctx);
    const running = host.run(flow, 'go', ctx).catch(() => 'stopped');
    const isAsked = async (): Promise<boolean> =>
      (
        await host.pending({
          executionId,
        })
      ).some(({ reason }) => reason === 'outcome');
    const end = Date.now() + 3e3;
    while (!(await isAsked())) {
      assert(Date.now() < end, 'nobody is asked');
      await Bun.sleep(2);
    }
    expect(ran).toEqual([]);
    ctx.abort('done');
    expect(await running).toBe('stopped');
  });
});
