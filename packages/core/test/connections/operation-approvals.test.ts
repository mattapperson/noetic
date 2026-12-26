/**
 * A connection's tool that a step or code runs, and no model. No pipeline is there to hold the call,
 * so it is asked about as any question of code is, and waits (spec 08 § Held tool calls).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  Context,
  ContextData,
  HeldCall,
  Step,
  StorageAdapter,
  Tool,
  ToolExecutionContext,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel, invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { AgentHarnessOpts } from '../../src/harness/harness-options';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import type { Storage } from '../harness/_worker';
import { STORAGES, storageOf, THREAD } from '../harness/_worker';

type Flow = Step<ContextData, string, string>;
type Args = {
  readonly to: string;
};

const open: AgentHarness[] = [];
const servers: FakeOpenRouter[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

/** The tool that the connection `bank` gives for its operation `pay`. */
function payToolIn(ctx: Context): Tool {
  return ctx.unifiedTools?.find(({ name }) => name === 'bank_pay') ?? assert.fail();
}

/** What became of each call: what the bank said, or that nobody allowed it. */
async function told(calls: ReadonlyArray<() => Promise<unknown>>, atOnce: boolean) {
  const outcome = (call: () => Promise<unknown>): Promise<string> =>
    call().then(String, (error: unknown) => {
      // Anything else ends the code: it is no answer, and a held call that nobody hears of is a bug.
      if (!isNoeticError(error) || error.noeticError.kind === 'cancelled') {
        throw error;
      }
      return 'refused';
    });
  if (atOnce) {
    return (await Promise.all(calls.map(outcome))).join(' ');
  }
  const said: string[] = [];
  for (const call of calls) {
    said.push(await outcome(call));
  }
  return said.join(' ');
}

type MakeFlow = (args: readonly Args[], atOnce: boolean) => Flow;

const shop = (args: readonly Args[], atOnce: boolean) =>
  tool({
    name: 'shop',
    description: 'Pays through the connection',
    input: z.string(),
    output: z.string(),
    // It hands its own context on, as a tool that wraps another does.
    execute: async (_input, toolCtx) => {
      const at = frameworkCast<ToolExecutionContext>(toolCtx);
      return told(
        args.map((one) => () => Promise.resolve(payToolIn(at.ctx).execute(one, at))),
        atOnce,
      );
    },
  });

const FLOWS: Record<string, MakeFlow> = {
  'a step': (args, atOnce) =>
    runCode({
      id: 'a',
      execute: (_input, ctx) =>
        told(
          args.map(
            (one, at) => () =>
              ctx.harness.run(
                invokeTool({
                  id: `pay-${at}`,
                  tool: payToolIn(ctx),
                }),
                one,
                ctx,
              ),
          ),
          atOnce,
        ),
    }),
  code: (args, atOnce) =>
    runCode({
      id: 'a',
      execute: (_input, ctx) => {
        const at = frameworkCast<ToolExecutionContext>({
          ctx,
          harness: ctx.harness,
        });
        return told(
          args.map((one) => () => Promise.resolve(payToolIn(ctx).execute(one, at))),
          atOnce,
        );
      },
    }),
  "a step's tool": (args, atOnce) =>
    invokeTool({
      id: 'a',
      tool: shop(args, atOnce),
    }),
  "a model's tool": (args, atOnce) =>
    callModel({
      id: 'a',
      model: 'test/model',
      tools: [
        shop(args, atOnce),
      ],
    }),
};

const OutputSchema = z.object({
  type: z.literal('function_call_output'),
  output: z.string(),
});

/** Calls `shop` once, and says what it gave. */
function reply(input: ReadonlyArray<unknown>): unknown[] {
  const output = input.map((item) => OutputSchema.safeParse(item).data?.output).find(Boolean);
  return output === undefined
    ? [
        {
          type: 'function_call',
          id: 'fc',
          call_id: 'own',
          name: 'shop',
          arguments: '"x"',
          status: 'completed',
        },
      ]
    : [
        {
          type: 'message',
          id: 'm',
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'output_text',
              text: output,
              annotations: [],
            },
          ],
        },
      ];
}

const EQUAL = [
  {
    to: 'ann',
  },
  {
    to: 'ann',
  },
];
const DIFFERENT = [
  {
    to: 'ann',
  },
  {
    to: 'bob',
  },
];

class Bank {
  readonly paid: string[] = [];
  /** What the payments were made under: the bank makes one per key. */
  readonly keys: string[] = [];
  readonly #server = startFakeOpenRouter(reply);
  readonly #provider = createInMemoryConnection({
    operations: {
      pay: {
        inputSchema: {
          type: 'object',
        },
        run: async (args, { idempotencyKey }) => {
          this.keys.push(idempotencyKey);
          this.paid.push(
            z
              .object({
                to: z.string(),
              })
              .parse(args).to,
          );
          return 'paid';
        },
      },
    },
  });

  constructor(
    private readonly flow: Flow,
    private readonly rest: Pick<AgentHarnessOpts, 'approveToolCall'> = {},
  ) {
    servers.push(this.#server);
  }

  host(storage: StorageAdapter | undefined, graceMs = 6e4): AgentHarness {
    const host = new AgentHarness({
      name: 'bank',
      params: {},
      agentGraph: this.flow,
      ...this.rest,
      connections: {
        bank: {
          provider: this.#provider,
          policy: {
            approve: [
              'pay',
            ],
          },
        },
      },
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: this.#server.baseUrl,
      },
      environment: {
        storage: {
          adapter: storage,
          park: {
            graceMs,
            autoWake: false,
          },
        },
      },
    });
    open.push(host);
    return host;
  }
}

async function until(isSo: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (await isSo()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error('it did not come to that');
}

async function questions(host: AgentHarness, count: number): Promise<HeldCall[]> {
  await until(async () => (await host.pending(THREAD)).length === count);
  return host.pending(THREAD);
}

const say = (host: AgentHarness, call: HeldCall, action: 'allow' | 'deny'): Promise<void> =>
  host.execute(
    {
      type: 'noetic:decision',
      callId: call.callId,
      questionId: call.questionId,
      action,
    },
    THREAD,
  );

const endOf = async (host: AgentHarness): Promise<string> =>
  (await host.getAgentResponse(THREAD)).text;

const CELLS = Object.keys(FLOWS).flatMap((kind) =>
  STORAGES.map((storage) => ({
    kind,
    storage,
  })),
);
/** Those whose turn can go on at another host. */
const KEPT = CELLS.filter(
  (
    cell,
  ): cell is {
    kind: string;
    storage: Exclude<Storage, 'none'>;
  } => cell.storage !== 'none',
);

const flowOf = (kind: string, args: readonly Args[], atOnce = false): Flow =>
  FLOWS[kind]?.(args, atOnce) ?? assert.fail();

describe("a connection's tool that no model calls", () => {
  it.each(
    CELLS.flatMap((cell) =>
      (
        [
          'allow',
          'deny',
        ] as const
      ).map((said) => ({
        ...cell,
        said,
      })),
    ),
  )('waits for a person, and does what they say: %j', async ({ kind, storage, said }) => {
    const bank = new Bank(
      flowOf(kind, [
        {
          to: 'ann',
        },
      ]),
    );
    const host = bank.host(storageOf(storage));
    await host.execute('go', THREAD);
    const [call] = await questions(host, 1);
    assert(call);
    expect(call.args).toEqual({
      to: 'ann',
    });
    expect(bank.paid).toEqual([]);
    await say(host, call, said);
    expect(await endOf(host)).toBe(said === 'allow' ? 'paid' : 'refused');
    expect(bank.paid).toEqual(
      said === 'allow'
        ? [
            'ann',
          ]
        : [],
    );
    expect(await host.pending(THREAD)).toEqual([]);
  });

  it.each(CELLS)('goes by the approver, which has a deadline: %j', async ({ kind, storage }) => {
    const bank = new Bank(flowOf(kind, DIFFERENT), {
      approveToolCall: async ({ toolArgs }) =>
        JSON.stringify(toolArgs).includes('ann')
          ? {
              action: 'allow',
            }
          : {
              action: 'hold',
              dueAt: Date.now() + 40,
            },
    });
    const host = bank.host(storageOf(storage));
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('paid refused');
    expect(bank.paid).toEqual([
      'ann',
    ]);
    expect(await host.pending(THREAD)).toEqual([]);
  });

  it.each(CELLS)('waits as long as nobody answers, and until the turn is aborted: %j', async ({
    kind,
    storage,
  }) => {
    const bank = new Bank(flowOf(kind, EQUAL));
    const host = bank.host(storageOf(storage));
    await host.execute('go', THREAD);
    const asked = await questions(host, 1);
    await Bun.sleep(50);
    expect(await host.pending(THREAD)).toEqual(asked);
    await host.abort(THREAD);
    await host.waitForIdle();
    expect(await host.pending(THREAD)).toEqual([]);
    expect(bank.paid).toEqual([]);
  });

  it.each(
    CELLS.flatMap((cell) =>
      [
        true,
        false,
      ].flatMap((atOnce) =>
        [
          true,
          false,
        ].map((isEqual) => ({
          ...cell,
          atOnce,
          isEqual,
        })),
      ),
    ),
  )('is asked about for each of two calls: %j', async ({ kind, storage, atOnce, isEqual }) => {
    const bank = new Bank(flowOf(kind, isEqual ? EQUAL : DIFFERENT, atOnce));
    const host = bank.host(storageOf(storage));
    await host.execute('go', THREAD);
    const [one] = await questions(host, atOnce ? 2 : 1);
    assert(one);
    await say(host, one, 'allow');
    await until(async () => {
      const [next] = await host.pending(THREAD);
      return next !== undefined && next.questionId !== one.questionId;
    });
    await Bun.sleep(20);
    const [other, ...more] = await host.pending(THREAD);
    assert(other);
    expect(more).toEqual([]);
    const { to } = z
      .object({
        to: z.string(),
      })
      .parse(one.args);
    expect(bank.paid).toEqual([
      to,
    ]);
    await say(host, other, 'deny');
    expect((await endOf(host)).split(' ').toSorted()).toEqual([
      'paid',
      'refused',
    ]);
    expect(bank.paid).toEqual([
      to,
    ]);
  });

  it.each(
    KEPT.flatMap((cell) =>
      [
        true,
        false,
      ].flatMap((isEqual) =>
        [
          true,
          false,
        ].map((atOnce) => ({
          ...cell,
          atOnce,
          isEqual,
        })),
      ),
    ),
  )('has its answers when the turn goes on at another host, and asks nothing twice: %j', async ({
    kind,
    storage,
    atOnce,
    isEqual,
  }) => {
    const adapter = storageOf(storage);
    const bank = new Bank(flowOf(kind, isEqual ? EQUAL : DIFFERENT, atOnce));
    const seen = new Set<string | undefined>();
    let host = bank.host(adapter, 20);
    await host.execute('go', THREAD);
    for (const said of [
      'allow',
      'deny',
    ] as const) {
      let next: HeldCall | undefined;
      await until(async () => {
        next = (await host.pending(THREAD)).find(({ questionId }) => !seen.has(questionId));
        const turn = (await host.getStoredThread(THREAD.threadId))?.turn;
        // Without `swap` no turn parks: its host stops, and the next one is told to go on.
        return next !== undefined && (storage === 'plain' || turn?.parked !== undefined);
      });
      assert(next);
      seen.add(next.questionId);
      await host.close();
      host = bank.host(adapter, 20);
      if (storage === 'plain') {
        void host.wake(THREAD).catch(() => undefined);
        await until(() => host.getStatus(THREAD).kind === 'generating');
      }
      await say(host, next, said);
      const { questionId } = next;
      await until(async () =>
        (await host.pending(THREAD)).every((call) => call.questionId !== questionId),
      );
      if (storage !== 'plain') {
        // It parks again, or ends.
        await host.waitForIdle();
      }
    }
    expect((await endOf(host)).split(' ').toSorted()).toEqual([
      'paid',
      'refused',
    ]);
    // The code ran again from its start, and what it was allowed with it. That was to one of them.
    expect(new Set(bank.paid).size).toBe(1);
    expect(new Set(bank.keys).size).toBe(1);
    expect(seen.size).toBe(2);
    expect(await host.pending(THREAD)).toEqual([]);
  });

  it.each(
    CELLS.flatMap((cell) =>
      [
        true,
        false,
      ].map((atOnce) => ({
        ...cell,
        atOnce,
      })),
    ),
  )('has a key of its own for each of two equal calls: %j', async ({ kind, storage, atOnce }) => {
    const bank = new Bank(flowOf(kind, EQUAL, atOnce), {
      approveToolCall: async () => ({
        action: 'allow',
      }),
    });
    const host = bank.host(storageOf(storage));
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('paid paid');
    expect(new Set(bank.keys).size).toBe(2);
  });
});
