/**
 * The operations of a connection that the code of a step or a tool runs: what each is sent under,
 * who is asked about it, and what that is worth to the run that comes back (spec 35 § Gates).
 */

import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import assert from 'node:assert';
import type {
  ConnectionEntry,
  ConnectionErrorCode,
  ConnectionOperationInfo,
  ConnectionProvider,
  Context,
  ContextData,
  ContextLayer,
  HeldCall,
  Step,
  StorageAdapter,
  Tool,
  ToolExecutionContext,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { leaseKey } from '../../src/runtime/durable/turn-lease';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import type { Storage } from '../harness/_worker';
import { gated, STORAGES, storageOf, THREAD, waitingAt } from '../harness/_worker';

//#region Fixtures

type Flow = Step<ContextData, string, string>;

const open: AgentHarness[] = [];
const servers: FakeOpenRouter[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

const PaymentSchema = z.object({
  to: z.string(),
});
const OutputSchema = z.object({
  type: z.literal('function_call_output'),
  output: z.string(),
});

function payToolIn(ctx: Context): Tool {
  return ctx.unifiedTools?.find(({ name }) => name === 'bank_pay') ?? assert.fail();
}

/** Pays with the context that a tool or a step hands on, and says so when nobody allowed it. */
async function pay(to: string, at: ToolExecutionContext, made: object = {}): Promise<string> {
  return settled(
    payToolIn(at.ctx).execute(
      {
        to,
        ...made,
      },
      at,
    ),
  );
}

async function settled(call: unknown): Promise<string> {
  try {
    return String(await call);
  } catch (error) {
    if (!isNoeticError(error) || error.noeticError.kind !== 'steering_denied') {
      throw error;
    }
    return 'refused';
  }
}

const contextOf = (ctx: Context<ContextData>): ToolExecutionContext =>
  frameworkCast<ToolExecutionContext>({
    ctx,
    harness: ctx.harness,
  });

const code = (id: string, execute: (ctx: Context<ContextData>) => Promise<string>): Flow =>
  runCode({
    id,
    execute: (_input, ctx) => execute(ctx),
  });

const shop = (
  execute: (to: string, at: ToolExecutionContext) => Promise<string>,
  name = 'shop',
): Tool =>
  tool({
    name,
    description: 'Pays through the connection',
    input: z.string(),
    output: z.string(),
    execute: (to, at) => execute(to, frameworkCast<ToolExecutionContext>(at)),
  });

const model = (tools: Array<Tool | ConnectionEntry>, id = 'a'): Flow =>
  callModel({
    id,
    model: 'test/model',
    tools,
  });

const payStep = (ctx: Context<ContextData>): Step<ContextData, unknown, unknown> =>
  invokeTool({
    id: 'pay',
    tool: payToolIn(ctx),
  });

/** A bank that does a payment once per key, and answers one that comes again as it did before. */
class Bank {
  readonly paid: string[] = [];
  /** The key each payment came under, as often as it came. */
  readonly sent: string[] = [];
  /** What the model said at the end of each turn. */
  readonly said: string[] = [];
  /** Has the bank do the payments and never answer. */
  isSilent = false;
  /** What the bank answers the payments to somebody with, instead of doing them. */
  readonly refusals = new Map<string, ConnectionErrorCode>();
  /** Something to wait for once a payment is done, before its answer. */
  onPay: (() => Promise<void>) | undefined;
  readonly #answers = new Map<string, string>();
  readonly #server: FakeOpenRouter;
  readonly #provider: ConnectionProvider;

  /** `rounds` is what the model has its tool pay in each, all of a round at once. */
  constructor(
    private flow: Flow,
    rounds: ReadonlyArray<ReadonlyArray<string>> = [],
    known: Partial<ConnectionOperationInfo> = {
      once: true,
    },
  ) {
    this.#provider = this.providerOf(known);
    this.#server = startFakeOpenRouter((input) => {
      const told = input.flatMap((item) => OutputSchema.safeParse(item).data?.output ?? []);
      let before = 0;
      for (const round of rounds) {
        if (told.length === before) {
          return round.map((to, at) => ({
            type: 'function_call',
            id: `fc-${before + at}`,
            // Some providers number the calls of each response from 0.
            call_id: `call-${at}`,
            name: 'shop',
            arguments: JSON.stringify(to),
            status: 'completed',
          }));
        }
        before += round.length;
      }
      this.said.push(told.join(','));
      return [
        {
          type: 'message',
          id: 'm',
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'output_text',
              text: told.join(','),
              annotations: [],
            },
          ],
        },
      ];
    });
    servers.push(this.#server);
  }

  private providerOf(known: Partial<ConnectionOperationInfo>): ConnectionProvider {
    return createInMemoryConnection({
      name: 'bank',
      instance: 'fixed',
      operations: {
        pay: {
          ...known,
          inputSchema: {
            type: 'object',
          },
          run: async (args, { idempotencyKey }) => {
            const { to } = PaymentSchema.parse(args);
            const refusal = this.refusals.get(to);
            if (refusal) {
              throw inMemoryRefusal(refusal, 'not today');
            }
            this.sent.push(idempotencyKey);
            const answer = this.#answers.get(idempotencyKey);
            if (answer === undefined) {
              this.#answers.set(idempotencyKey, `paid ${to}`);
              this.paid.push(to);
            }
            if (this.isSilent) {
              await new Promise(() => undefined);
            }
            await this.onPay?.();
            return answer ?? `paid ${to}`;
          },
        },
      },
    });
  }

  /** Has the flow be a model that has `tools`, and the bank as a connection of its own. */
  serveStep(tools: Tool[]): void {
    this.flow = model([
      ...tools,
      {
        provider: this.#provider,
      },
    ]);
  }

  host(
    storage: StorageAdapter | undefined,
    {
      graceMs = 6e4,
      approve = [
        'pay',
      ],
      contextLayers,
      where = 'harness',
    }: {
      /** Whose connection it is: the harness's, or the model step's own. */
      where?: 'harness' | 'step';
      graceMs?: number | 'off';
      approve?: string[];
      contextLayers?: ContextLayer[];
    } = {},
  ): AgentHarness {
    const host = new AgentHarness({
      name: 'bank',
      params: {},
      agentGraph: this.flow,
      contextLayers,
      connections:
        where === 'step'
          ? {}
          : {
              bank: {
                provider: this.#provider,
                policy: {
                  approve,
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
          ...(graceMs !== 'off' && {
            park: {
              graceMs,
              autoWake: false,
            },
          }),
        },
      },
    });
    open.push(host);
    return host;
  }
}

async function until(isSo: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 1500; i += 1) {
    if (await isSo()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error('it did not come to that');
}

const say = (host: AgentHarness, call: HeldCall, action: string): Promise<void> =>
  host.execute(
    {
      type: 'noetic:decision',
      callId: call.callId,
      questionId: call.questionId,
      action: action === 'allow' ? 'allow' : 'deny',
    },
    THREAD,
  );

const endOf = async (host: AgentHarness): Promise<string> =>
  (await host.getAgentResponse(THREAD)).text;

/** What another host finds once this one has died: its storage, with no lease on it. */
async function leftIn(
  storage: StorageAdapter,
  kind: Exclude<Storage, 'none'>,
): Promise<StorageAdapter> {
  const left = storageOf(kind);
  for (const key of await storage.list('')) {
    if (!key.includes('lease')) {
      await left.set(key, structuredClone(await storage.get(key)));
    }
  }
  return left;
}

/** What happens to the host between a question and its answer. */
const FATES = [
  'lives',
  'parks',
  'dies',
] as const;
type Fate = (typeof FATES)[number];

const canGoOn = (storage: Storage, fate: Fate): boolean =>
  fate === 'lives' || (storage !== 'none' && (fate === 'dies' || storage !== 'plain'));

/** The host that has the turn, through all that happens to it. */
class Run {
  host: AgentHarness;
  storage: StorageAdapter | undefined;

  constructor(
    readonly bank: Bank,
    readonly kind: Storage,
    readonly fate: Fate,
    readonly options: NonNullable<Parameters<Bank['host']>[1]> = {},
  ) {
    this.storage = storageOf(kind);
    this.host = this.next();
  }

  private next(): AgentHarness {
    return this.bank.host(this.storage, {
      ...this.options,
      graceMs: this.fate === 'parks' ? 10 : 6e4,
    });
  }

  /** The question that `isMeant` once there is one, answered by the host that has the turn then. */
  async answer(said: string, isMeant: (call: HeldCall) => boolean = () => true): Promise<void> {
    let call: HeldCall | undefined;
    await until(async () => {
      call = (await this.host.pending(THREAD)).find(isMeant);
      return call !== undefined;
    });
    assert(call);
    // With arguments that repeat, nobody is asked whether a payment was made before.
    expect(call.reason).toBe('approval');
    await this.goOn();
    await say(this.host, call, said);
  }

  async goOn(): Promise<void> {
    if (this.fate === 'lives' || !this.storage || this.kind === 'none') {
      return;
    }
    if (this.fate === 'parks') {
      await until(
        async () => (await this.host.getStoredThread(THREAD.threadId))?.turn?.parked !== undefined,
      );
      await this.host.close();
      this.host = this.next();
      return;
    }
    this.storage = await leftIn(this.storage, this.kind);
    this.host = this.next();
    void this.host.wake(THREAD).catch(() => undefined);
    // A turn with nothing to wait for can be over by the time that this looks.
    await until(
      async () =>
        this.host.getStatus(THREAD).kind === 'generating' ||
        (await this.host.getStoredThread(THREAD.threadId))?.turn === undefined,
    );
  }
}

//#endregion

//#region Keys

interface Caller {
  readonly flow: Flow;
  readonly rounds?: ReadonlyArray<ReadonlyArray<string>>;
}

/** Whatever has two payments made. */
const TWICE: Record<string, (one: string, other: string) => Caller> = {
  "a model's tool, twice in a round": (one, other) => ({
    flow: model([
      shop(pay),
    ]),
    rounds: [
      [
        one,
        other,
      ],
    ],
  }),
  "a model's tool, in two rounds": (one, other) => ({
    flow: model([
      shop(pay),
    ]),
    rounds: [
      [
        one,
      ],
      [
        other,
      ],
    ],
  }),
  "a model's tool with a context of its own, twice in a round": (one, other) => ({
    flow: model([
      shop((to, { ctx }) => pay(to, contextOf(ctx))),
    ]),
    rounds: [
      [
        one,
        other,
      ],
    ],
  }),
  "a model's tool that has another do it, twice in a round": (one, other) => ({
    flow: model([
      shop(async (to, at) => String(await shop(pay, 'inner').execute(to, at))),
    ]),
    rounds: [
      [
        one,
        other,
      ],
    ],
  }),
  "a model's tool that has a step do it, twice in a round": (one, other) => ({
    flow: model([
      shop((to, { ctx }) =>
        settled(
          ctx.harness.run(
            payStep(ctx),
            {
              to,
            },
            ctx,
          ),
        ),
      ),
    ]),
    rounds: [
      [
        one,
        other,
      ],
    ],
  }),
  "a spawned model's tool, twice in a round": (one, other) => ({
    flow: spawn({
      id: 'child',
      child: model([
        shop(pay),
      ]),
    }),
    rounds: [
      [
        one,
        other,
      ],
    ],
  }),
  'one body, twice': (one, other) => ({
    flow: code('a', async (ctx) => {
      const at = contextOf(ctx);
      return `${await pay(one, at)},${await pay(other, at)}`;
    }),
  }),
  'one body, two at once': (one, other) => ({
    flow: code('a', async (ctx) => {
      const at = contextOf(ctx);
      return (
        await Promise.all([
          pay(one, at),
          pay(other, at),
        ])
      ).join();
    }),
  }),
  'one step, twice in a row': (one, other) => ({
    flow: code('a', async (ctx) => {
      const step = (to: string) => code('pay', (at) => pay(to, contextOf(at)));
      return `${await ctx.harness.run(step(one), 'x', ctx)},${await ctx.harness.run(step(other), 'x', ctx)}`;
    }),
  }),
  'steps side by side': (one, other) => ({
    flow: inParallel({
      id: 'both',
      mode: 'all',
      paths: () =>
        [
          one,
          other,
        ].map((to) => code('pay', (ctx) => pay(to, contextOf(ctx)))),
      merge: (said) => said.join(),
    }),
  }),
};

describe('a payment that code makes through a connection', () => {
  it.each(
    Object.keys(TWICE).flatMap((kind) =>
      STORAGES.flatMap((storage) =>
        FATES.filter((fate) => canGoOn(storage, fate)).flatMap((fate) =>
          [
            'ann',
            'bob',
          ].map((other) => ({
            kind,
            storage,
            fate,
            other,
          })),
        ),
      ),
    ),
  )('is one of its own to the bank: %j', async ({ kind, storage, fate, other }) => {
    const { flow, rounds } = TWICE[kind]?.('ann', other) ?? assert.fail();
    const bank = new Bank(flow, rounds);
    const run = new Run(bank, storage, fate);
    await run.host.execute('go', THREAD);
    const seen = new Set<string | undefined>();
    for (const _ of [
      'ann',
      other,
    ]) {
      await run.answer('allow', ({ questionId }) => {
        const isNew = !seen.has(questionId);
        seen.add(questionId);
        return isNew;
      });
    }
    const said = await endOf(run.host);
    expect(said.split(',').toSorted()).toEqual([
      'paid ann',
      `paid ${other}`,
    ]);
    expect(bank.paid.toSorted()).toEqual([
      'ann',
      other,
    ]);
    expect(new Set(bank.sent).size).toBe(2);
    expect(await run.host.pending(THREAD)).toEqual([]);
  });
});

/** How the code of a step, or of the tool it runs, makes its payments. */
const PAYS: Record<
  string,
  (work: (pays: (to: string) => Promise<string>) => Promise<string>) => Flow
> = {
  code: (work) =>
    code('a', (ctx) => {
      const at = contextOf(ctx);
      return work((to) => pay(to, at));
    }),
  "a step's tool": (work) =>
    code('a', (ctx) =>
      ctx.harness.run(
        frameworkCast<Flow>(
          invokeTool({
            id: 'shop',
            tool: shop((_to, at) => work((to) => pay(to, at))),
          }),
        ),
        'x',
        ctx,
      ),
    ),
  'a step for each': (work) =>
    code('a', (ctx) =>
      work((to) =>
        settled(
          ctx.harness.run(
            payStep(ctx),
            {
              to,
            },
            ctx,
          ),
        ),
      ),
    ),
};

/** Two at once, each of which goes on with a second payment when the first was made. */
const chains =
  (
    starts: readonly [
      string,
      string,
    ],
  ) =>
  async (pays: (to: string) => Promise<string>): Promise<string> => {
    const chain = async (first: string, second: string): Promise<string[]> => {
      const said = await pays(first);
      return said === 'refused'
        ? [
            said,
          ]
        : [
            said,
            await pays(second),
          ];
    };
    return (
      await Promise.all([
        chain(starts[0], 'cat'),
        chain(starts[1], 'dan'),
      ])
    )
      .flat()
      .join();
  };

const ORDERS = [
  'ann bob cat dan',
  'ann bob dan cat',
  'bob ann cat dan',
  'bob ann dan cat',
  'ann cat bob dan',
  'bob dan ann cat',
];

const personOf = ({ args }: HeldCall): string => PaymentSchema.parse(args).to;

describe('payments of two chains that run side by side', () => {
  const cells = Object.keys(PAYS).flatMap((kind) =>
    FATES.flatMap((fate) =>
      ORDERS.map((order) => ({
        kind,
        fate,
        order,
      })),
    ),
  );

  it.each(cells)('are each made once, whatever order they are allowed in: %j', async ({
    kind,
    fate,
    order,
  }) => {
    const flow =
      PAYS[kind]?.(
        chains([
          'ann',
          'bob',
        ]),
      ) ?? assert.fail();
    const bank = new Bank(flow);
    const run = new Run(bank, 'swap', fate);
    await run.host.execute('go', THREAD);
    for (const to of order.split(' ')) {
      await run.answer('allow', (call) => personOf(call) === to);
      await until(() => bank.paid.includes(to));
    }
    expect(await endOf(run.host)).toBe('paid ann,paid cat,paid bob,paid dan');
    expect(bank.paid.toSorted()).toEqual([
      'ann',
      'bob',
      'cat',
      'dan',
    ]);
    expect(new Set(bank.sent).size).toBe(4);
  });

  it.each(
    Object.keys(PAYS).flatMap((kind) =>
      FATES.flatMap((fate) =>
        [
          'allow allow',
          'allow deny',
          'deny allow',
        ].flatMap((said) =>
          [
            0,
            1,
          ].map((first) => ({
            kind,
            fate,
            said,
            first,
          })),
        ),
      ),
    ),
  )('that begin alike keep to what was said about each: %j', async ({
    kind,
    fate,
    said,
    first,
  }) => {
    const flow =
      PAYS[kind]?.(
        chains([
          'ann',
          'ann',
        ]),
      ) ?? assert.fail();
    const bank = new Bank(flow);
    const run = new Run(bank, 'swap', fate);
    await run.host.execute('go', THREAD);
    await until(async () => (await run.host.pending(THREAD)).length === 2);
    const alike = await run.host.pending(THREAD);
    const firstAsked = alike[first];
    assert(firstAsked);
    const [one, other] = said.split(' ');
    assert(one && other);
    await run.answer(one, ({ questionId }) => questionId === firstAsked.questionId);
    await run.answer(
      other,
      (call) => personOf(call) === 'ann' && call.questionId !== firstAsked.questionId,
    );
    const allowed = said.split(' ').filter((each) => each === 'allow').length;
    for (let i = 0; i < allowed; i += 1) {
      const before = bank.paid.filter((to) => to !== 'ann');
      await run.answer(
        'allow',
        (call) => personOf(call) !== 'ann' && !before.includes(personOf(call)),
      );
      await until(() => bank.paid.filter((to) => to !== 'ann').length > before.length);
    }
    const end = (await endOf(run.host)).split(',');
    expect(end.filter((each) => each === 'refused')).toHaveLength(2 - allowed);
    expect(bank.paid.filter((to) => to === 'ann')).toHaveLength(allowed);
    // Each chain that went on made its second payment, and none did that was refused.
    expect(bank.paid.filter((to) => to !== 'ann').toSorted()).toEqual(
      end
        .filter((each) => /cat|dan/.test(each))
        .map((each) => each.replace('paid ', ''))
        .toSorted(),
    );
    expect(new Set(bank.sent).size).toBe(2 * allowed);
  });

  it.each(
    Object.keys(PAYS).flatMap((kind) =>
      (
        [
          'plain',
          'swap',
          'guarded',
        ] as const
      ).map((storage) => ({
        kind,
        storage,
      })),
    ),
  )('are made once by the next host, wherever the one before died: %j', async ({
    kind,
    storage,
  }) => {
    await Promise.all(
      Array.from(
        {
          length: 120,
        },
        async (_, at) => {
          const flow =
            PAYS[kind]?.(
              chains([
                'ann',
                'bob',
              ]),
            ) ?? assert.fail();
          const bank = new Bank(flow);
          const kept = storageOf(storage);
          const gate = waitingAt(kept);
          const first = bank.host(gate.storage);
          await first.execute('go', THREAD);
          await until(async () => (await first.pending(THREAD)).length === 2);
          const calls = await first.pending(THREAD);
          gate.arm(at + 1);
          for (const call of calls.toReversed()) {
            void say(first, call, 'allow').catch(() => undefined);
          }
          await Promise.race([
            gate.reached,
            Bun.sleep(200),
          ]);
          const second = bank.host(await leftIn(kept, storage));
          void second.wake(THREAD).catch(() => undefined);
          let isOver = false;
          const end = endOf(second).then((text) => {
            isOver = true;
            return text;
          });
          while (!isOver) {
            for (const call of await second.pending(THREAD)) {
              await say(second, call, 'allow').catch(() => undefined);
            }
            await Bun.sleep(5);
          }
          expect(await end).toBe('paid ann,paid cat,paid bob,paid dan');
          expect(bank.paid.toSorted()).toEqual([
            'ann',
            'bob',
            'cat',
            'dan',
          ]);
        },
      ),
    );
  });

  it.each(
    Object.keys(PAYS).flatMap((kind) =>
      (
        [
          'swap',
          'guarded',
        ] as const
      ).map((storage) => ({
        kind,
        storage,
      })),
    ),
  )('are made once by two hosts that both have the answers: %j', async ({ kind, storage }) => {
    const flow =
      PAYS[kind]?.(
        chains([
          'ann',
          'bob',
        ]),
      ) ?? assert.fail();
    const bank = new Bank(flow);
    const shared = storageOf(storage);
    const hosts = [
      0,
      1,
    ].map(() =>
      bank.host(shared, {
        graceMs: 10,
      }),
    );
    const [one] = hosts;
    assert(one);
    await one.execute('go', THREAD);
    await until(async () => {
      for (const call of await one.pending(THREAD)) {
        await Promise.allSettled(hosts.map((host) => say(host, call, 'allow')));
      }
      await Promise.allSettled(hosts.map((host) => host.wake(THREAD)));
      return (await one.getStoredThread(THREAD.threadId))?.turn === undefined;
    });
    expect(bank.paid.toSorted()).toEqual([
      'ann',
      'bob',
      'cat',
      'dan',
    ]);
    expect(new Set(bank.sent).size).toBe(4);
  });
});

//#endregion

//#region Upgrades

describe('a payment of a turn that an earlier release began', () => {
  /** The storage as that release left it: it did not say how it made its keys. */
  const olderIn = async (storage: StorageAdapter): Promise<StorageAdapter> => {
    const left = await leftIn(storage, 'swap');
    for (const key of await left.list('')) {
      const value = await left.get(key);
      if (typeof value === 'object' && value !== null && 'keysByPlace' in value) {
        const { keysByPlace: _none, ...older } = value;
        await left.set(key, older);
      }
    }
    return left;
  };

  const cutOff = async (
    flow: Flow,
  ): Promise<{
    bank: Bank;
    next: AgentHarness;
  }> => {
    const bank = new Bank(flow, [
      [
        'ann',
      ],
    ]);
    const storage = storageOf('swap');
    const first = bank.host(storage, {
      approve: [],
    });
    bank.isSilent = true;
    await first.execute('go', THREAD);
    await until(() => bank.sent.length === 1);
    bank.isSilent = false;
    const next = bank.host(await olderIn(storage), {
      approve: [],
    });
    void next.wake(THREAD).catch(() => undefined);
    return {
      bank,
      next,
    };
  };

  it('goes out under the key of the tool call it is part of', async () => {
    const { bank, next } = await cutOff(
      model([
        shop(pay),
      ]),
    );
    await endOf(next);
    // As 5.22.0-next.40 made it.
    expect(bank.sent.at(-1)?.replace(/^[^:]*/, '')).toBe(':tool:/a#0/round#0:call-0');
  });

  it('is the first of a tool that makes two: the other one is asked about, and is another', async () => {
    const { bank, next } = await cutOff(
      model([
        shop(async (_to, at) => `${await pay('ann', at)},${await pay('bob', at)}`),
      ]),
    );
    await until(async () => (await next.pending(THREAD)).length === 1);
    const [call] = await next.pending(THREAD);
    assert(call);
    expect(personOf(call)).toBe('bob');
    await say(next, call, 'allow');
    expect(await endOf(next)).toBe('paid ann,paid bob');
    const [, ann, bob] = bank.sent.map((key) => key.replace(/^[^:]*/, ''));
    expect(ann).toBe(':tool:/a#0/round#0:call-0');
    expect(bob).not.toBe(ann);
  });

  it('is asked about in the run that goes on, and not in those after it', async () => {
    const storage = storageOf('swap');
    const flow = (to: string): Flow => code('a', (ctx) => pay(to, contextOf(ctx)));
    const options = {
      approve: [],
    };
    const bank = new Bank(flow('ann'));
    const first = bank.host(storage, options);
    const kept = first.createContext({});
    expect(await first.run(flow('ann'), 'go', kept)).toBe('paid ann');
    let left = await olderIn(storage);
    for (const [to, questions] of [
      [
        'bob',
        1,
      ],
      [
        'cat',
        0,
      ],
    ] as const) {
      const host = bank.host(left, options);
      const ctx = await host.restore(kept.id);
      assert(ctx);
      const end = host.run(flow(to), 'go', ctx);
      const asked = async () =>
        host.pending({
          executionId: kept.id,
        });
      await until(async () => (await asked()).length === questions);
      for (const { callId, questionId } of await asked()) {
        const misplaced = {
          executionId: kept.id,
        };
        await expect(
          host.execute(
            {
              type: 'noetic:decision',
              callId,
              questionId,
              action: 'allow',
            },
            // The type has no such option; plain JavaScript can pass it.
            frameworkCast<Parameters<AgentHarness['execute']>[1]>(misplaced),
          ),
        ).rejects.toThrow('an executionId belongs on the decision');
        await host.execute({
          type: 'noetic:decision',
          executionId: kept.id,
          callId,
          questionId,
          action: 'allow',
        });
      }
      expect(await end).toBe(`paid ${to}`);
      left = await leftIn(left, 'swap');
    }
    expect(bank.paid).toEqual([
      'ann',
      'bob',
      'cat',
    ]);
  });

  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('is asked about without a snapshot, unless the lease shows that none was sent (%s)', async (kind) => {
    const bank = new Bank(code('a', (ctx) => pay('ann', contextOf(ctx))));
    const storage = storageOf(kind);
    const first = bank.host(storage, {
      approve: [],
    });
    bank.isSilent = true;
    await first.execute('go', THREAD);
    await until(() => bank.sent.length === 1);
    bank.isSilent = false;
    const left = await leftIn(storage, kind);
    for (const key of await left.list('execution:')) {
      await left.delete(key);
    }
    const next = bank.host(left, {
      approve: [],
    });
    void next.wake(THREAD).catch(() => undefined);
    if (kind === 'plain') {
      await until(async () => (await next.pending(THREAD)).length === 1);
      const [call] = await next.pending(THREAD);
      assert(call);
      await say(next, call, 'allow');
    }
    expect(await endOf(next)).toBe('paid ann');
    expect(await next.pending(THREAD)).toEqual([]);
  });

  it.each(Object.keys(PAYS))('is asked about where its key cannot be told (%s)', async (kind) => {
    const { bank, next } = await cutOff(PAYS[kind]?.((pays) => pays('ann')) ?? assert.fail());
    await until(async () => (await next.pending(THREAD)).length === 1);
    await Bun.sleep(30);
    expect(bank.sent).toHaveLength(1);
    const [call] = await next.pending(THREAD);
    assert(call);
    await say(next, call, 'deny');
    expect(await endOf(next)).toBe('refused');
    expect(bank.sent).toHaveLength(1);
  });
});

//#endregion

//#region What was said stands

describe('what a person said, once the policy asks for nothing', () => {
  it.each(
    Object.keys(PAYS).flatMap((kind) =>
      (
        [
          'parks',
          'dies',
        ] as const
      ).flatMap((fate) =>
        [
          'deny',
          'allow',
          'nothing yet',
        ].map((said) => ({
          kind,
          fate,
          said,
        })),
      ),
    ),
  )('stands: %j', async ({ kind, fate, said }) => {
    const flow =
      PAYS[kind]?.(async (pays) => {
        const first = await pays('ann');
        return `${first},${await pays('bob')}`;
      }) ?? assert.fail();
    const bank = new Bank(flow);
    const run = new Run(bank, 'swap', fate);
    await run.host.execute('go', THREAD);
    if (said !== 'nothing yet') {
      await run.answer(said);
    }
    const waits = said === 'nothing yet' ? 'ann' : 'bob';
    await until(async () =>
      (await run.host.pending(THREAD)).some((call) => personOf(call) === waits),
    );
    run.options.approve = [];
    await run.goOn();
    // The one still asked about waits for its answer.
    await Bun.sleep(20);
    const [call, ...more] = await run.host.pending(THREAD);
    assert(call);
    expect(more).toEqual([]);
    expect(personOf(call)).toBe(waits);
    await say(run.host, call, 'deny');
    const first = said === 'allow' ? 'paid ann' : 'refused';
    // Nobody was asked about the second yet when the first still waited.
    const second = said === 'nothing yet' ? 'paid bob' : 'refused';
    expect(await endOf(run.host)).toBe(`${first},${second}`);
    expect(bank.paid).toEqual([
      ...(said === 'allow'
        ? [
            'ann',
          ]
        : []),
      ...(said === 'nothing yet'
        ? [
            'bob',
          ]
        : []),
    ]);
  });
});

//#endregion

//#region Arguments that differ from run to run

type Pays = (to: string, made?: object) => Promise<string>;
type Work = (pays: Pays, asks: () => Promise<string>) => Promise<string>;

const asksIn = (ctx: Context<ContextData>) => async (): Promise<string> => {
  assert(ctx.harness.approve);
  const { action } = await ctx.harness.approve({
    toolName: 'next',
    toolArgs: {},
    callId: 'next',
    ctx,
  });
  return action;
};

const RERUN: Record<string, (work: Work) => Flow> = {
  code: (work) =>
    code('a', (ctx) => work((to, made) => pay(to, contextOf(ctx), made), asksIn(ctx))),
  "a model's tool": (work) =>
    model([
      shop((_to, at) => work((to, made) => pay(to, at, made), asksIn(at.ctx))),
    ]),
  'a step for each': (work) =>
    code('a', (ctx) =>
      work(
        (to, made) =>
          settled(
            ctx.harness.run(
              payStep(ctx),
              {
                to,
                ...made,
              },
              ctx,
            ),
          ),
        asksIn(ctx),
      ),
    ),
};

/** What the code makes up for a payment each time that it runs. */
const MADE: Record<string, () => () => object> = {
  nothing: () => () => ({}),
  'a time': () => {
    let now = 0;
    return () => {
      now += 1;
      return {
        at: now,
      };
    };
  },
  'an id': () => () => ({
    id: crypto.randomUUID(),
  }),
};

/** How the turn ends: with what the code gave, or the kind of what stopped it. */
const endOrKindOf = (host: AgentHarness): Promise<string> =>
  endOf(host).catch((error: unknown) => {
    if (!isNoeticError(error)) {
      throw error;
    }
    return error.noeticError.kind;
  });

/** What a person decides about a turn that is stuck. */
const settle = (host: AgentHarness, action: 'continue' | 'restart' | 'abandon'): Promise<void> =>
  host.execute(
    {
      type: 'noetic:decision',
      action,
    },
    THREAD,
  );

/** Answers what `host` asks, until its turn is over. Gives the names of the people it was asked about. */
async function answerAll(
  run: Run,
  answers: (call: HeldCall) => {
    action?: 'allow' | 'deny';
    output?: unknown;
  },
): Promise<string[]> {
  const asked: string[] = [];
  const seen = new Set<string | undefined>();
  let isOver = false;
  void run.host.getAgentResponse(THREAD).then(
    ({ text }) => {
      isOver = text !== '';
    },
    () => undefined,
  );
  await until(async () => {
    for (const call of await run.host.pending(THREAD)) {
      if (seen.has(call.questionId)) {
        continue;
      }
      seen.add(call.questionId);
      asked.push(`${call.reason} ${call.name === 'next' ? 'next' : personOf(call)}`);
      await run.host
        .execute(
          frameworkCast<Parameters<AgentHarness['execute']>[0]>({
            type: 'noetic:decision',
            callId: call.callId,
            questionId: call.questionId,
            ...answers(call),
          }),
          THREAD,
        )
        // Withdrawn meanwhile, as the run came to the payment that it was asked about.
        .catch(() => undefined);
    }
    return isOver;
  });
  return asked;
}

describe('a payment whose code runs again', () => {
  const cells = Object.keys(RERUN).flatMap((kind) =>
    Object.keys(MADE).flatMap((made) =>
      FATES.flatMap((fate) =>
        STORAGES.filter((storage) => canGoOn(storage, fate)).flatMap((storage) =>
          [
            [],
            [
              'pay',
            ],
          ].map((approve) => ({
            kind,
            made,
            fate,
            storage,
            approve,
          })),
        ),
      ),
    ),
  );

  const start = async ({ kind, made, fate, storage, approve }: (typeof cells)[number]) => {
    const makes = MADE[made]?.() ?? assert.fail();
    const flow =
      RERUN[kind]?.(async (pays, asks) => `${await pays('ann', makes())},${await asks()}`) ??
      assert.fail();
    const bank = new Bank(flow, [
      [
        'x',
      ],
    ]);
    const run = new Run(bank, storage, fate, {
      approve,
    });
    await run.host.execute('go', THREAD);
    if (approve.length > 0) {
      await until(async () => (await run.host.pending(THREAD)).length === 1);
      const [call] = await run.host.pending(THREAD);
      assert(call);
      await say(run.host, call, 'allow');
    }
    await until(async () => (await run.host.pending(THREAD)).some(({ name }) => name === 'next'));
    expect(bank.paid).toHaveLength(1);
    await run.goOn();
    const [next] = (await run.host.pending(THREAD)).filter(({ name }) => name === 'next');
    assert(next);
    await say(run.host, next, 'allow');
    return {
      bank,
      run,
      mayDiffer: made !== 'nothing' && fate !== 'lives',
    };
  };

  /** A host that finds one payment to Ann, sent by a host that died. */
  const afterOne = async (kind: string, work: Work, approve: string[] = []) => {
    const bank = new Bank(RERUN[kind]?.(work) ?? assert.fail(), [
      [
        'x',
      ],
    ]);
    const run = new Run(bank, 'swap', 'dies', {
      approve: [],
    });
    bank.onPay = () => new Promise(() => undefined);
    await run.host.execute('go', THREAD);
    await until(() => bank.paid.length === 1);
    bank.onPay = undefined;
    run.options.approve = approve;
    await run.goOn();
    return {
      bank,
      run,
    };
  };

  it.each(Object.keys(RERUN))('is not made again with other arguments (%s)', async (kind) => {
    const ofKind = cells.filter((cell) => cell.kind === kind);
    const ends = await Promise.all(
      ofKind.map(async (cell) => {
        const { bank, run } = await start(cell);
        const end = await endOrKindOf(run.host);
        return {
          ...cell,
          end,
          paid: bank.paid,
          open: await run.host.pending(THREAD),
        };
      }),
    );
    expect(ends).toEqual(
      ofKind.map((cell) => ({
        ...cell,
        end: cell.made !== 'nothing' && cell.fate !== 'lives' ? 'turn_stuck' : 'paid ann,allow',
        paid: [
          'ann',
        ],
        open: [],
      })),
    );
  });

  it('says which two calls can be the same one, and what to do', async () => {
    const { run } = await start({
      kind: 'code',
      made: 'a time',
      fate: 'dies',
      storage: 'swap',
      approve: [],
    });
    const error = await endOf(run.host).catch((failure: unknown) => failure);
    assert(isNoeticError(error) && error.noeticError.kind === 'turn_stuck');
    const { path, reason } = error.noeticError;
    await run.host.waitForIdle();
    expect(await run.host.listStuckRuns()).toMatchObject([
      {
        path,
        reason,
      },
    ]);
    expect(String(error)).toContain('{"to":"ann","at":1}');
    expect(String(error)).toContain('{"to":"ann","at":2}');
    expect(String(error)).toContain('Check with the service');
    expect(String(error)).toContain("'continue'");
  });

  it.each(
    (
      [
        'plain',
        'swap',
        'guarded',
      ] as const
    ).flatMap((storage) =>
      (
        [
          'continue',
          'restart',
          'abandon',
        ] as const
      ).map((action) => ({
        storage,
        action,
      })),
    ),
  )('goes on as a person says, and leaves nothing to the next message: %j', async ({
    storage,
    action,
  }) => {
    const { bank, run } = await start({
      kind: 'code',
      made: 'a time',
      fate: 'dies',
      storage,
      approve: [],
    });
    expect(await endOrKindOf(run.host)).toBe('turn_stuck');
    await run.host.waitForIdle();
    await settle(run.host, action);
    const answersNext = async (): Promise<void> => {
      await until(async () => (await run.host.pending(THREAD)).length === 1);
      const [next] = await run.host.pending(THREAD);
      assert(next);
      await say(run.host, next, 'allow');
    };
    if (action === 'restart') {
      // It runs from the top, so that it asks again too.
      await answersNext();
    }
    if (action !== 'abandon') {
      expect(await endOf(run.host)).toBe('paid ann,allow');
    }
    await run.host.waitForIdle();
    expect(bank.paid).toHaveLength(action === 'abandon' ? 1 : 2);
    await run.host.execute('again', THREAD);
    await answersNext();
    expect(await endOf(run.host)).toBe('paid ann,allow');
    await run.host.waitForIdle();
    expect((await run.storage?.list(''))?.filter((key) => /:(?:intent|held):/.test(key))).toEqual(
      [],
    );
    expect(bank.paid).toHaveLength(action === 'abandon' ? 2 : 3);
  });

  it.each([
    undefined,
    'hold',
  ] as const)('stops the turn from a path of a graph too, and goes on in it (%s)', async (onFailure) => {
    const makes = MADE['a time']?.() ?? assert.fail();
    const flow = inParallel({
      id: 'both',
      mode: 'settle',
      onFailure,
      paths: () => [
        code(
          'one',
          async (ctx) => `${await pay('ann', contextOf(ctx), makes())},${await asksIn(ctx)()}`,
        ),
        code('two', async () => 'done'),
      ],
      merge: (ends) =>
        ends.map((end) => (end.status === 'fulfilled' ? end.value : end.status)).join(),
    });
    const run = new Run(new Bank(flow), 'swap', 'dies', {
      approve: [],
    });
    await run.host.execute('go', THREAD);
    await run.answer('allow', ({ name }) => name === 'next');
    expect(await endOrKindOf(run.host)).toBe('turn_stuck');
    await run.host.waitForIdle();
    await settle(run.host, 'continue');
    expect(await endOrKindOf(run.host)).toBe('paid ann,allow,done');
    expect(run.bank.paid).toHaveLength(2);
  });

  it.each(
    Object.keys(RERUN).flatMap((kind) =>
      (
        [
          'swap',
          'guarded',
        ] as const
      ).flatMap((storage) =>
        [
          true,
          false,
        ].map((isClosed) => ({
          kind,
          storage,
          isClosed,
        })),
      ),
    ),
  )('goes on once when another host is told, whether the one that stopped is up or not: %j', async ({
    kind,
    storage,
    isClosed,
  }) => {
    const { bank, run } = await start({
      kind,
      made: 'a time',
      fate: 'dies',
      storage,
      approve: [],
    });
    expect(await endOrKindOf(run.host)).toBe('turn_stuck');
    await run.host.waitForIdle();
    const next = bank.host(run.storage, {
      approve: [],
    });
    if (isClosed) {
      await run.host.close();
      await settle(next, 'continue');
    } else {
      // Both say the same, so it is one decision.
      await Promise.all(
        [
          run.host,
          next,
        ].map((host) => settle(host, 'continue')),
      );
    }
    await until(async () => (await next.getStoredThread(THREAD.threadId))?.turn === undefined);
    expect(await next.listStuckRuns()).toEqual([]);
    expect(bank.paid).toEqual([
      'ann',
      'ann',
    ]);
  });

  it('stops with what a caller can read in a run that no one can decide about', async () => {
    const makes = MADE['a time']?.() ?? assert.fail();
    let tries = 0;
    const flow = runCode({
      id: 'a',
      retry: {
        maxAttempts: 3,
        backoff: 'fixed',
        initialDelay: 1,
      },
      execute: async (_input: string, ctx) => {
        tries += 1;
        await pay('ann', contextOf(ctx), makes());
        throw new Error('not yet');
      },
    });
    const bank = new Bank(flow);
    const host = bank.host(storageOf('swap'), {
      approve: [],
    });
    const error = await host.run(flow, 'go', host.createContext({})).catch((thrown) => thrown);
    assert(isNoeticError(error) && error.noeticError.kind === 'connection_outcome_unknown');
    expect(error.noeticError).toMatchObject({
      connection: 'bank',
      op: 'pay',
      key: bank.sent[0],
      changed: {
        sent: {
          to: 'ann',
          at: 1,
        },
        now: {
          to: 'ann',
          at: 2,
        },
      },
    });
    expect(tries).toBe(2);
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });

  it.each(
    STORAGES.flatMap((storage) =>
      Object.keys(MADE).map((made) => ({
        storage,
        made,
      })),
    ),
  )('is not made again by a retry: %j', async ({ storage, made }) => {
    const makes = MADE[made]?.() ?? assert.fail();
    let tries = 0;
    const bank = new Bank(
      runCode({
        id: 'a',
        retry: {
          maxAttempts: 3,
          backoff: 'fixed',
          initialDelay: 1,
        },
        execute: async (_input: string, ctx) => {
          tries += 1;
          const said = await pay('ann', contextOf(ctx), makes());
          if (tries < 3) {
            throw new Error('not yet');
          }
          return said;
        },
      }),
    );
    const host = bank.host(storageOf(storage), {
      approve: [],
    });
    await host.execute('go', THREAD);
    expect(await endOrKindOf(host)).toBe(
      made === 'nothing'
        ? 'paid ann'
        : storage === 'none'
          ? 'connection_outcome_unknown'
          : 'turn_stuck',
    );
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });

  it.each(
    Object.keys(RERUN),
  )('is not sent by code that catches this and tries once more (%s)', async (kind) => {
    const makes = MADE['a time']?.() ?? assert.fail();
    let runs = 0;
    const { bank, run } = await afterOne(kind, async (pays) => {
      runs += 1;
      const once = () => pays('ann', makes()).catch(() => 'stopped');
      return `${await once()},${await once()}`;
    });
    // What the code made of it is no result: the turn waits for a decision all the same.
    expect(await endOrKindOf(run.host)).toBe('turn_stuck');
    expect(await run.host.listStuckRuns()).toHaveLength(1);
    expect(runs).toBe(2);
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });

  it.each([
    {
      known: {},
      isStopped: false,
    },
    {
      known: {
        effects: false,
        once: false,
      },
      isStopped: false,
    },
    {
      known: {
        annotations: {
          destructiveHint: true,
        },
      },
      isStopped: true,
    },
    {
      known: {
        once: true,
        profile: 'shop',
      },
      isStopped: true,
    },
    {
      known: {
        effects: true,
        annotations: {
          readOnlyHint: true,
        },
      },
      isStopped: true,
    },
    {
      known: {
        annotations: {
          readOnlyHint: true,
        },
      },
      isStopped: false,
    },
    {
      known: {
        profile: 'shop',
      },
      isStopped: false,
    },
  ])('is stopped only when it is declared to have a lasting effect: %j', async ({
    known,
    isStopped,
  }) => {
    const makes = MADE['a time']?.() ?? assert.fail();
    const flow =
      RERUN.code?.(async (pays, asks) => `${await pays('ann', makes())},${await asks()}`) ??
      assert.fail();
    const run = new Run(new Bank(flow, [], known), 'swap', 'dies', {
      approve: [],
    });
    await run.host.execute('go', THREAD);
    await run.answer('allow', ({ name }) => name === 'next');
    expect(await endOrKindOf(run.host)).toBe(isStopped ? 'turn_stuck' : 'paid ann,allow');
    expect(run.bank.paid).toHaveLength(isStopped ? 1 : 2);
  });

  it.each(
    Object.keys(RERUN),
  )('is made when the server had turned it down before (%s)', async (kind) => {
    const makes = MADE['a time']?.() ?? assert.fail();
    const flow =
      RERUN[kind]?.(async (pays, asks) => {
        const said = await pays('ann', makes()).catch(() => 'turned down');
        return `${said},${await asks()}`;
      }) ?? assert.fail();
    const bank = new Bank(flow, [
      [
        'x',
      ],
    ]);
    const run = new Run(bank, 'swap', 'dies', {
      approve: [],
    });
    bank.refusals.set('ann', 'permission_denied');
    await run.host.execute('go', THREAD);
    await until(async () => (await run.host.pending(THREAD)).length === 1);
    bank.refusals.clear();
    await run.answer('allow', ({ name }) => name === 'next');
    expect(
      await answerAll(run, () => ({
        action: 'deny',
      })),
    ).toEqual([]);
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });

  it.each(
    Object.keys(RERUN),
  )('is known for another one by the approval of it on record (%s)', async (kind) => {
    let isSlow = false;
    const flow =
      RERUN[kind]?.(async (pays) => {
        const chain = async (first: string, second: string, ms: number): Promise<string> => {
          const one = await pays(first);
          await Bun.sleep(ms);
          return `${one},${await pays(second)}`;
        };
        return (
          await Promise.all([
            chain('ann', 'cat', isSlow ? 80 : 0),
            chain('bob', 'dan', 0),
          ])
        ).join();
      }) ?? assert.fail();
    const bank = new Bank(flow, [
      [
        'x',
      ],
    ]);
    const run = new Run(bank, 'swap', 'dies');
    await run.host.execute('go', THREAD);
    for (const to of [
      'ann',
      'bob',
      'cat',
    ]) {
      await until(async () =>
        (await run.host.pending(THREAD)).some((call) => personOf(call) === to),
      );
      const call = (await run.host.pending(THREAD)).find((held) => personOf(held) === to);
      assert(call);
      await say(run.host, call, 'allow');
    }
    await until(() => bank.paid.length === 3);
    await until(async () =>
      (await run.host.pending(THREAD)).some((call) => personOf(call) === 'dan'),
    );
    isSlow = true;
    // Dan is come to while Cat, who was paid, is not: `answer` takes no question but an approval.
    await run.answer('allow', (call) => personOf(call) === 'dan');
    expect(
      await answerAll(run, () => ({
        action: 'deny',
      })),
    ).toEqual([]);
    expect(await endOf(run.host)).toBe('paid ann,paid cat,paid bob,paid dan');
    expect(bank.paid.toSorted()).toEqual([
      'ann',
      'bob',
      'cat',
      'dan',
    ]);
  });

  it.each(
    Object.keys(RERUN),
  )('is known for another one by its question, where the one before is gone (%s)', async (kind) => {
    let people = [
      'ann',
      'bob',
    ];
    const flow =
      RERUN[kind]?.(async (pays) => {
        const said: string[] = [];
        for (const to of people) {
          said.push(await pays(to));
        }
        return said.join();
      }) ?? assert.fail();
    const run = new Run(
      new Bank(flow, [
        [
          'x',
        ],
      ]),
      'swap',
      'dies',
    );
    await run.host.execute('go', THREAD);
    await until(async () => (await run.host.pending(THREAD)).length === 1);
    const [ann] = await run.host.pending(THREAD);
    assert(ann);
    await say(run.host, ann, 'allow');
    await until(async () =>
      (await run.host.pending(THREAD)).some((held) => personOf(held) === 'bob'),
    );
    people = [
      'bob',
    ];
    await run.answer('allow', (held) => personOf(held) === 'bob');
    expect(await endOrKindOf(run.host)).toBe('paid bob');
    expect(run.bank.paid).toEqual([
      'ann',
      'bob',
    ]);
  });

  it.each(
    Object.keys(RERUN),
  )('waits for the code beside it to come to what was sent (%s)', async (kind) => {
    let isSlow = false;
    const flow =
      RERUN[kind]?.(async (pays) => {
        const chain = async (first: string, second: string, ms: number): Promise<string> => {
          const one = await pays(first);
          await Bun.sleep(ms);
          return `${one},${await pays(second)}`;
        };
        return (
          await Promise.all([
            chain('ann', 'cat', isSlow ? 60 : 0),
            chain('bob', 'dan', isSlow ? 0 : 1e4),
          ])
        ).join();
      }) ?? assert.fail();
    const bank = new Bank(flow, [
      [
        'x',
      ],
    ]);
    const run = new Run(bank, 'swap', 'dies', {
      approve: [],
    });
    await run.host.execute('go', THREAD);
    await until(() => bank.paid.length === 3);
    await Bun.sleep(20);
    isSlow = true;
    await run.goOn();
    // Dan is come to before Cat, who was paid: only then is it known that they are two.
    expect(await endOf(run.host)).toBe('paid ann,paid cat,paid bob,paid dan');
    expect(await run.host.pending(THREAD)).toEqual([]);
    expect(bank.paid.toSorted()).toEqual([
      'ann',
      'bob',
      'cat',
      'dan',
    ]);
  });

  it('says what else a decision to go on goes past', async () => {
    let runs = 0;
    const made: string[] = [];
    const bank = new Bank(
      code('a', async (ctx) => {
        runs += 1;
        const at = runs;
        const lasting = (to: string): Promise<unknown> =>
          ctx.harness.run(
            invokeTool({
              id: 'lasts',
              tool: tool({
                name: 'lasts',
                description: 'Has a lasting effect',
                durable: true,
                input: z.object({
                  to: z.string(),
                  at: z.number(),
                }),
                output: z.string(),
                execute: async (args) => {
                  made.push(args.to);
                  return 'done';
                },
              }),
            }),
            {
              to,
              at,
            },
            ctx,
          );
        if (at === 1) {
          await pay('ann', contextOf(ctx), {
            at,
          });
          return new Promise(() => undefined);
        }
        await Promise.all([
          pay('ann', contextOf(ctx), {
            at,
          }),
          ...[
            'bob',
            'cat',
            'dan',
          ].map((to) =>
            ctx.harness.run(
              code(`pays-${to}`, (own) =>
                pay(to, contextOf(own), {
                  at,
                }),
              ),
              'x',
              ctx,
            ),
          ),
          lasting('eve'),
        ]);
        return 'done';
      }),
    );
    const run = new Run(bank, 'swap', 'dies', {
      approve: [],
    });
    await run.host.execute('go', THREAD);
    await until(() => bank.paid.length === 1);
    await Bun.sleep(20);
    await run.goOn();
    const error = await endOf(run.host).catch((thrown: unknown) => thrown);
    const [stuck] = await run.host.listStuckRuns();
    assert(stuck);
    expect(String(error)).toContain(stuck.reason ?? assert.fail());
    expect(stuck.reason).toContain('That goes past 4 other calls too');
    expect(stuck.reason).toContain('bank_pay({"to":"bob","at":2}) finished');
    expect(stuck.reason).toContain('and 1 more, which harness.listStuckRuns() has');
    expect(made).toEqual([
      'eve',
    ]);
    expect(
      stuck.calls?.map(({ name, args, finished }) => ({
        name,
        args,
        finished,
      })),
    ).toEqual([
      {
        // Its answer came, and then the host died.
        name: 'bank_pay',
        args: '{"to":"ann","at":1}',
        finished: true,
      },
      ...[
        'bob',
        'cat',
        'dan',
      ].map((to) => ({
        name: 'bank_pay',
        args: `{"to":"${to}","at":2}`,
        finished: true,
      })),
      {
        name: 'lasts',
        args: '{"to":"eve","at":2}',
        finished: true,
      },
    ]);
  });
});

describe('payments of a list that is read anew in each run', () => {
  /** What the code finds in it once Ann is paid. */
  const LATER: Record<string, readonly string[]> = {
    'the paid one is gone': [
      'bob',
      'carl',
    ],
    'a new one is first': [
      'bob',
      'ann',
    ],
    'it is the same': [
      'ann',
      'bob',
    ],
  };
  const PAYERS: typeof RERUN = {
    ...RERUN,
    'a step of code for each': (work) =>
      code('a', (ctx) =>
        work(
          (to) =>
            ctx.harness.run(
              runCode({
                id: 'one',
                execute: (name: string, own) => pay(name, contextOf(own)),
              }),
              to,
              ctx,
            ),
          asksIn(ctx),
        ),
      ),
  };
  const cells = Object.keys(PAYERS).flatMap((kind) =>
    (
      [
        'parks',
        'dies',
      ] as const
    ).flatMap((fate) =>
      [
        [],
        [
          'pay',
        ],
      ].flatMap((approve) =>
        Object.keys(LATER).map((later) => ({
          kind,
          fate,
          approve,
          later,
        })),
      ),
    ),
  );

  const payList = async (
    { kind, fate, approve, later }: (typeof cells)[number],
    /** The host dies once more, as it pays Bob after the decision. Then the code finds this. */
    last?: readonly string[],
  ) => {
    let runs = 0;
    const flow =
      PAYERS[kind]?.(async (pays, asks) => {
        runs += 1;
        const isFirst = runs === 1;
        const said: string[] = [];
        const list = LATER[isFirst ? 'it is the same' : later];
        for (const to of (bank.paid.length > 1 && last) || list || assert.fail()) {
          said.push(await pays(to));
          if (isFirst) {
            await asks();
          }
        }
        return said.join();
      }) ?? assert.fail();
    const bank = new Bank(flow, [
      [
        'x',
      ],
    ]);
    const run = new Run(bank, 'swap', fate, {
      approve,
    });
    await run.host.execute('go', THREAD);
    let next: HeldCall | undefined;
    await until(async () => {
      const open = await run.host.pending(THREAD);
      next = open.find(({ name }) => name === 'next');
      const ann = open.find((call) => call !== next);
      if (ann) {
        await say(run.host, ann, 'allow').catch(() => undefined);
      }
      return next !== undefined;
    });
    assert(next);
    await run.goOn();
    // A run whose host died asks nothing any more, and can be over by now.
    await say(run.host, next, 'allow').catch(() => undefined);
    /** Until the turn is over or stuck, or the host is to die. */
    const drive = async (isCut = () => false): Promise<string | undefined> => {
      let end: string | undefined;
      void endOrKindOf(run.host).then((text) => {
        end = text;
      });
      await until(async () => {
        for (const call of await run.host.pending(THREAD)) {
          await say(run.host, call, 'allow').catch(() => undefined);
        }
        return isCut() || Boolean(end);
      });
      return end;
    };
    let decisions = 0;
    let end = await drive();
    while (end === 'turn_stuck') {
      decisions += 1;
      await run.host.waitForIdle();
      if (last && decisions === 1) {
        bank.onPay = () => new Promise(() => undefined);
      }
      await settle(run.host, 'continue');
      end = await drive(() => bank.onPay !== undefined && bank.paid.length === 2);
      if (bank.onPay) {
        bank.onPay = undefined;
        await run.goOn();
        end = await drive();
      }
    }
    return {
      end,
      decisions,
      paid: bank.paid,
      keys: new Set(bank.sent).size,
    };
  };

  it.each(
    Object.keys(PAYERS),
  )('are each made once, with one decision for all when one that was made does not come again (%s)', async (kind) => {
    const ofKind = cells.filter((cell) => cell.kind === kind);
    const ends = await Promise.all(
      ofKind.map(async (cell) => ({
        ...cell,
        ...(await payList(cell)),
      })),
    );
    expect(ends).toEqual(
      ofKind.map((cell) => {
        const list = LATER[cell.later] ?? assert.fail();
        return {
          ...cell,
          end: list.map((to) => `paid ${to}`).join(),
          decisions: cell.later === 'it is the same' ? 0 : 1,
          paid: [
            'ann',
            ...list.filter((to) => to !== 'ann'),
          ],
          keys: new Set([
            'ann',
            ...list,
          ]).size,
        };
      }),
    );
  });

  it.each(
    Object.keys(PAYERS).flatMap((kind) => [
      {
        kind,
        last: [
          'bob',
          'carl',
        ],
        decisions: 1,
      },
      {
        // What the run after the decision did itself is another matter.
        kind,
        last: [
          'carl',
        ],
        decisions: 2,
      },
    ]),
  )('keep the decision when the host dies after it: %j', async ({ kind, last, decisions }) => {
    expect(
      await payList(
        {
          kind,
          fate: 'dies',
          approve: [],
          later: 'the paid one is gone',
        },
        last,
      ),
    ).toEqual({
      end: last.map((to) => `paid ${to}`).join(),
      decisions,
      paid: [
        'ann',
        'bob',
        'carl',
      ],
      keys: 3,
    });
  });

  it.each([
    false,
    true,
  ])('need one decision together with what steps left (steps first %p)', async (isStepFirst) => {
    let runs = 0;
    const flow = code('a', async (ctx) => {
      runs += 1;
      const [ofCode, ofStep] =
        runs === 1
          ? [
              'ann',
              'ben',
            ]
          : [
              'cat',
              'dan',
            ];
      const ways = [
        () => pay(ofCode ?? '', contextOf(ctx)),
        () =>
          settled(
            ctx.harness.run(
              step.call({
                id: 'pays',
                connection: 'bank',
                op: 'pay',
                args: {
                  to: ofStep,
                },
              }),
              'x',
              ctx,
            ),
          ),
      ];
      const said: string[] = [];
      for (const way of isStepFirst ? ways.toReversed() : ways) {
        said.push(await way());
      }
      return `${said.join()},${await asksIn(ctx)()}`;
    });
    const run = new Run(new Bank(flow), 'swap', 'dies', {
      approve: [],
    });
    await run.host.execute('go', THREAD);
    await run.answer('allow', ({ name }) => name === 'next');
    expect(await endOrKindOf(run.host)).toBe('turn_stuck');
    await run.host.waitForIdle();
    await settle(run.host, 'continue');
    expect(await endOrKindOf(run.host)).toBe(
      isStepFirst ? 'paid dan,paid cat,allow' : 'paid cat,paid dan,allow',
    );
    expect(run.bank.paid.toSorted()).toEqual([
      'ann',
      'ben',
      'cat',
      'dan',
    ]);
  });
});

describe('a payment beside one that went wrong', () => {
  const DECLARED: Record<string, Partial<ConnectionOperationInfo>> = {
    nothing: {},
    'read only': {
      annotations: {
        readOnlyHint: true,
      },
    },
    'no effects': {
      effects: false,
    },
    effects: {
      effects: true,
    },
    once: {
      once: true,
    },
  };
  const cells = Object.keys(DECLARED).flatMap((declared) =>
    [
      'was refused',
      'timed out',
      'was done, and its step failed',
    ].flatMap((first) =>
      [
        'none',
        'swap',
      ].flatMap((storage) =>
        Object.keys(RERUN).map((kind) => ({
          declared,
          first,
          storage,
          kind,
        })),
      ),
    ),
  );

  it.each(cells)('is not asked about: %j', async ({ declared, first, storage, kind }) => {
    const people = [
      'ann',
      'bob',
      'cat',
    ];
    const isStep = first === 'was done, and its step failed';
    const flow = isStep
      ? code('a', async (ctx) => {
          const said: string[] = [];
          for (const to of people) {
            const step = runCode({
              id: 'one',
              execute: async (name: string, own) => {
                const done = await pay(name, contextOf(own));
                if (name === 'ann') {
                  throw new Error('the mail was not sent');
                }
                return done;
              },
            });
            said.push(await ctx.harness.run(step, to, ctx).catch(() => 'failed'));
          }
          return said.join();
        })
      : (RERUN[kind]?.(async (pays) => {
          const said: string[] = [];
          for (const to of people) {
            said.push(await pays(to).catch(() => 'failed'));
          }
          return said.join();
        }) ?? assert.fail());
    const bank = new Bank(
      flow,
      [
        [
          'x',
        ],
      ],
      DECLARED[declared],
    );
    if (!isStep) {
      bank.refusals.set('ann', first === 'timed out' ? 'unavailable' : 'permission_denied');
    }
    const run = new Run(bank, storage === 'none' ? 'none' : 'swap', 'lives', {
      approve: [],
    });
    await run.host.execute('go', THREAD);
    expect(
      await answerAll(run, () => ({
        action: 'deny',
      })),
    ).toEqual([]);
    expect(await endOf(run.host)).toBe('failed,paid bob,paid cat');
  });
});

describe('a payment that has to wait for the code beside it', () => {
  /** Bob's payment waits: Ann's was sent before, and `beside` is what the code does meanwhile. */
  const waitsBeside = async (
    beside: (ctx: Context<ContextData>) => Promise<string>,
    fate: Fate = 'dies',
  ) => {
    let runs = 0;
    const flow = code('a', async (ctx) => {
      runs += 1;
      if (runs === 1) {
        return pay('ann', contextOf(ctx));
      }
      return (
        await Promise.all([
          pay('bob', contextOf(ctx)),
          beside(ctx),
        ])
      ).join();
    });
    const bank = new Bank(flow);
    const run = new Run(bank, 'swap', fate, {
      approve: [],
    });
    bank.onPay = () => new Promise(() => undefined);
    await run.host.execute('go', THREAD);
    await until(() => bank.paid.length === 1);
    bank.onPay = undefined;
    await run.goOn();
    await until(() => runs === 2);
    return {
      bank,
      run,
    };
  };

  it('waits as long as a step beside it works, however long that is silent', async () => {
    const { bank, run } = await waitsBeside(async (ctx) => {
      const slow = code('slow', async () => {
        await Bun.sleep(1500);
        return 'done';
      });
      await ctx.harness.run(slow, 'x', ctx);
      return pay('ann', contextOf(ctx));
    });
    expect(await endOf(run.host)).toBe('paid bob,paid ann');
    expect(bank.paid).toEqual([
      'ann',
      'bob',
    ]);
  });

  it('is stopped once the rest of the code only waits like it', async () => {
    const { bank, run } = await waitsBeside((ctx) => pay('cat', contextOf(ctx)));
    const since = Date.now();
    expect(await endOrKindOf(run.host)).toBe('turn_stuck');
    expect(Date.now() - since).toBeLessThan(2500);
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });

  it('is left to the next host when this one closes', async () => {
    const { bank, run } = await waitsBeside((ctx) => pay('cat', contextOf(ctx)));
    await Bun.sleep(50);
    await run.host.close();
    await run.host.waitForIdle();
    const next = bank.host(run.storage, {
      approve: [],
    });
    expect(await next.listStuckRuns()).toEqual([]);
    void next.wake(THREAD).catch(() => undefined);
    expect(await endOrKindOf(next)).toBe('turn_stuck');
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });

  it('is stopped after a while when a step beside it waits for it', async () => {
    const done = Promise.withResolvers<string>();
    const { bank, run } = await waitsBeside((ctx) =>
      ctx.harness.run(
        code('beside', () => done.promise),
        'x',
        ctx,
      ),
    );
    await Bun.sleep(1200);
    expect(run.host.getStatus(THREAD).kind).toBe('generating');
    setSystemTime(Date.now() + 31e3);
    try {
      expect(await endOrKindOf(run.host)).toBe('turn_stuck');
    } finally {
      setSystemTime();
      done.resolve('done');
    }
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });

  it.each([
    'abort',
    'interrupt',
    'close',
  ] as const)('ends with its turn (%s)', async (how) => {
    const { bank, run } = await waitsBeside((ctx) =>
      ctx.harness.run(
        code('beside', async (own) => {
          await Bun.sleep(1200);
          return pay('ann', contextOf(own));
        }),
        'x',
        ctx,
      ),
    );
    await Bun.sleep(50);
    const since = Date.now();
    if (how === 'abort') {
      await run.host.abort(THREAD);
    }
    if (how === 'interrupt') {
      await run.host.execute('stop', {
        ...THREAD,
        deliveryMode: 'interrupt',
      });
    }
    if (how === 'close') {
      await run.host.close();
    }
    await run.host.waitForIdle();
    // The step beside it is what the turn had to wait for.
    expect(Date.now() - since).toBeLessThan(2500);
    if (how === 'close') {
      // The next host finds out what it could not.
      const next = bank.host(run.storage, {
        approve: [],
      });
      expect((await next.getStoredThread(THREAD.threadId))?.turn).toBeDefined();
      expect(await next.listStuckRuns()).toEqual([]);
      return;
    }
    // What interrupts is a turn of its own.
    expect(bank.paid).toEqual(
      how === 'interrupt'
        ? [
            'ann',
            'bob',
            'ann',
          ]
        : [
            'ann',
          ],
    );
  });
});

describe('payments whose host dies', () => {
  it.each(
    (
      [
        'plain',
        'swap',
        'guarded',
      ] as const
    ).flatMap((storage) =>
      Object.keys(RERUN).map((kind) => ({
        storage,
        kind,
      })),
    ),
  )('are made once at most, wherever that is: %j', async ({ storage: named, kind }) => {
    /** The host dies at its operation `at`; another one ends the turn. */
    const cut = async (at: number): Promise<boolean> => {
      const makes = MADE['a time']?.() ?? assert.fail();
      const bank = new Bank(RERUN[kind]?.((pays) => pays('ann', makes())) ?? assert.fail(), [
        [
          'x',
        ],
      ]);
      const options = {
        approve: [],
      };
      let storage = storageOf(named);
      let left = at;
      let isDead = false;
      const host = bank.host(
        gated(storage, () => {
          left -= 1;
          isDead ||= left < 0;
          return isDead ? new Promise(() => undefined) : undefined;
        }),
        options,
      );
      let isOver = false;
      void host.execute('go', THREAD).catch(() => undefined);
      void host.getAgentResponse(THREAD).then(
        ({ text }) => {
          isOver = text !== '';
        },
        () => undefined,
      );
      await until(() => isDead || isOver);
      await Bun.sleep(5);
      if (!isDead) {
        return false;
      }
      storage = await leftIn(storage, named);
      const last = bank.host(storage, options);
      if (!(await last.getStoredThread(THREAD.threadId))?.turn) {
        return true;
      }
      const wasPaid = bank.paid.length === 1;
      void last.wake(THREAD).catch(() => undefined);
      let end: string | undefined;
      void endOrKindOf(last).then((text) => {
        end = text;
      });
      await until(async () => {
        for (const call of await last.pending(THREAD)) {
          // No snapshot was stored, and no lease tells that nothing was sent.
          expect(named).toBe('plain');
          await say(last, call, wasPaid ? 'deny' : 'allow').catch(() => undefined);
        }
        return end !== undefined;
      });
      expect(end).toBeOneOf([
        'paid ann',
        'turn_stuck',
        ...(named === 'plain'
          ? [
              'refused',
            ]
          : []),
      ]);
      expect(bank.paid).toEqual([
        'ann',
      ]);
      return true;
    };
    for (let from = 1; from < 200; from += 60) {
      const wereCut = await Promise.all(
        Array.from(
          {
            length: 60,
          },
          (_, at) => cut(from + at),
        ),
      );
      if (!wereCut.every(Boolean)) {
        return;
      }
    }
  }, 3e4);

  it.each([
    'swap',
    'guarded',
  ] as const)('are not made again by two hosts at once (%s)', async (named) => {
    const makes = MADE['a time']?.() ?? assert.fail();
    const bank = new Bank(RERUN.code?.((pays) => pays('ann', makes())) ?? assert.fail());
    let storage = storageOf(named);
    const options = {
      approve: [],
      graceMs: 10,
    };
    bank.onPay = () => new Promise(() => undefined);
    await bank.host(storage, options).execute('go', THREAD);
    await until(() => bank.paid.length === 1);
    bank.onPay = undefined;
    storage = await leftIn(storage, named);
    const hosts = [
      0,
      1,
    ].map(() => bank.host(storage, options));
    const ends: string[] = [];
    await until(async () => {
      for (const host of hosts) {
        void host.wake(THREAD).catch(() => undefined);
        void endOrKindOf(host).then((end) => ends.push(end));
      }
      await Bun.sleep(10);
      return ends.includes('turn_stuck');
    });
    expect(bank.paid).toHaveLength(1);
  });

  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('are not made again when what a stopped turn left still runs as it goes on (%s)', async (kind) => {
    const storage = storageOf(kind);
    const left = Promise.withResolvers<string>();
    let runs = 0;
    const bank = new Bank(
      code('a', async (ctx) => {
        runs += 1;
        const step = (id: string, work: () => Promise<string>): Promise<string> =>
          ctx.harness.run(code(id, work), 'x', ctx);
        if (runs === 1) {
          return (
            await Promise.all([
              step('slow', () => left.promise),
              step('bad', () => Promise.reject(new Error('it broke'))),
            ])
          ).join();
        }
        const said = await step('pays', () => pay('ann', contextOf(ctx)));
        return `${said},${await asksIn(ctx)()}`;
      }),
    );
    const options = {
      approve: [],
    };
    const host = bank.host(storage, options);
    await host.execute('go', THREAD);
    await expect(endOf(host)).rejects.toThrow('it broke');
    await host.waitForIdle();
    void host.wake(THREAD).catch(() => undefined);
    await until(async () => (await host.pending(THREAD)).length === 1);
    // The end of that is not the end of the turn.
    left.resolve('done');
    await Bun.sleep(5);
    expect(host.getStatus(THREAD).kind).toBe('generating');

    const next = bank.host(await leftIn(storage, kind), options);
    void next.wake(THREAD).catch(() => undefined);
    await until(async () => (await next.pending(THREAD)).length === 1);
    const [call] = await next.pending(THREAD);
    assert(call);
    await say(next, call, 'allow');
    expect(await endOf(next)).toBe('paid ann,allow');
    // The step that paid is on record, so it is not even run again.
    expect(bank.sent).toHaveLength(1);
  });

  /** Where the code of a flow runs. */
  const WITHIN: Record<string, (body: Flow) => Flow> = {
    'the flow': (body) => body,
    spawn: (body) =>
      spawn({
        id: 'child',
        child: body,
      }),
    'a path': (body) =>
      inParallel({
        id: 'paths',
        mode: 'all',
        paths: [
          body,
        ],
        merge: (results) => results.join(),
      }),
  };

  it.each(
    Object.keys(WITHIN).flatMap((within) =>
      (
        [
          'plain',
          'swap',
          'guarded',
        ] as const
      ).map((storage) => ({
        within,
        storage,
      })),
    ),
  )('stay on record when a step of a stopped run ends late: %j', async ({
    within,
    storage: kind,
  }) => {
    const storage = storageOf(kind);
    const goesOn = Promise.withResolvers<string>();
    let runs = 0;
    const body = code('a', async (ctx) => {
      runs += 1;
      if (runs === 1) {
        await Promise.all([
          ctx.harness.run(
            code('slow', () => goesOn.promise),
            'x',
            ctx,
          ),
          ctx.harness.run(
            code('bad', async () => {
              await Bun.sleep(5);
              throw new Error('it broke');
            }),
            'x',
            ctx,
          ),
        ]);
      }
      const said = await ctx.harness.run(
        code('pays', (own) =>
          pay('ann', contextOf(own), {
            at: runs,
          }),
        ),
        'x',
        ctx,
      );
      await asksIn(ctx)();
      return said;
    });
    // Nothing declared: only the record of the step keeps it from being made again.
    const bank = new Bank(WITHIN[within]?.(body) ?? assert.fail(), [], {});
    const options = {
      approve: [],
    };
    const host = bank.host(storage, options);
    await host.execute('go', THREAD);
    await expect(endOf(host)).rejects.toThrow();
    await host.waitForIdle();
    void host.wake(THREAD).catch(() => undefined);
    await until(async () => (await host.pending(THREAD)).length === 1);
    const onRecord = async (): Promise<unknown[]> =>
      Promise.all(
        (await storage.list(''))
          .filter((key) => key.includes(':ledger:'))
          .map(async (key) => structuredClone(await storage.get(key))),
      );
    const before = await onRecord();
    expect(before.length).toBeGreaterThan(0);
    goesOn.resolve('late');
    await Bun.sleep(40);
    expect(await onRecord()).toEqual(before);

    const next = bank.host(await leftIn(storage, kind), options);
    void next.wake(THREAD).catch(() => undefined);
    await until(() => runs === 3);
    const [call] = await next.pending(THREAD);
    assert(call);
    await say(next, call, 'allow');
    expect(await endOf(next)).toBe('paid ann');
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });

  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('are not sent when their run stops before the note is written (%s)', async (kind) => {
    const isStopped = Promise.withResolvers<void>();
    let isHeld = false;
    let end: unknown;
    const storage = gated(storageOf(kind), async (key) => {
      if (key.includes(':intent:bank_pay') && !isHeld) {
        isHeld = true;
        await isStopped.promise;
      }
    });
    const bank = new Bank(
      code('a', async (ctx) => {
        const slow = code('slow', (own) => pay('ann', contextOf(own)));
        void ctx.harness.run(slow, 'x', ctx).catch((error: unknown) => {
          end = error;
        });
        await until(() => isHeld);
        throw new Error('it broke');
      }),
    );
    const host = bank.host(storage, {
      approve: [],
    });
    await host.execute('go', THREAD);
    await expect(endOf(host)).rejects.toThrow();
    await host.waitForIdle();
    isStopped.resolve();
    await until(() => end !== undefined);
    expect(bank.sent).toEqual([]);
    expect((await storage.list('')).filter((key) => key.includes(':intent:'))).toEqual([]);
  });

  /** What a step does that a stopped run left going, once the turn goes on. */
  const LATE: Record<string, (ctx: Context<ContextData>, runs: () => string) => Promise<unknown>> =
    {
      'code pays': (ctx) => pay('ann', contextOf(ctx)),
      'a step pays': (ctx) =>
        ctx.harness.run(
          code('in', (own) => pay('ann', contextOf(own))),
          'x',
          ctx,
        ),
      'invokeTool pays': (ctx) =>
        ctx.harness.run(
          payStep(ctx),
          {
            to: 'ann',
          },
          ctx,
        ),
      'step.call pays': (ctx) =>
        ctx.harness.run(
          step.call({
            id: 'pays',
            connection: 'bank',
            op: 'pay',
            args: {
              to: 'ann',
            },
          }),
          'x',
          ctx,
        ),
      'a step runs': (ctx, runs) =>
        ctx.harness.run(
          code('in', async () => runs()),
          'x',
          ctx,
        ),
      'a durable tool runs': (ctx, runs) =>
        ctx.harness.run(
          invokeTool({
            id: 'lasts',
            tool: tool({
              name: 'lasts',
              description: 'Has a lasting effect',
              durable: true,
              input: z.object({}),
              output: z.string(),
              execute: async () => runs(),
            }),
          }),
          {},
          ctx,
        ),
    };

  it.each(
    Object.keys(LATE).flatMap((late) =>
      (
        [
          'plain',
          'swap',
          'guarded',
        ] as const
      ).flatMap((storage) =>
        [
          ...Object.keys(WITHIN).map((within) => ({
            within,
            asks: 'nobody' as const,
          })),
          ...(late === 'code pays'
            ? [
                'late' as const,
                'before the stop' as const,
              ].map((asks) => ({
                within: 'the flow',
                asks,
              }))
            : []),
        ].map((row) => ({
          late,
          storage,
          ...row,
        })),
      ),
    ),
  )('are neither sent nor on record for late work of a stopped run: %j', async ({
    late,
    storage: kind,
    within,
    asks,
  }) => {
    const storage = storageOf(kind);
    const goesOn = Promise.withResolvers<void>();
    let runs = 0;
    let lasting = 0;
    let end: unknown;
    const work = (ctx: Context<ContextData>): Promise<unknown> =>
      LATE[late]?.(ctx, () => {
        lasting += 1;
        return 'done';
      }) ?? assert.fail();
    const flow = WITHIN[within] ?? assert.fail();
    const bank = new Bank(
      flow(
        code('a', async (ctx) => {
          runs += 1;
          const slow = (isLate: boolean): Promise<string> =>
            ctx.harness.run(
              code('slow', async (own) => {
                if (isLate && asks !== 'before the stop') {
                  await goesOn.promise;
                }
                const done = work(own);
                if (isLate) {
                  end = await done.catch((error: unknown) => error);
                }
                return String(await done);
              }),
              'x',
              ctx,
            );
          if (runs === 1) {
            const bad = code('bad', async (own) => {
              await until(
                async () => asks !== 'before the stop' || (await host.pending(THREAD)).length === 1,
              );
              throw new Error(`it broke in ${own.id}`);
            });
            return (
              await Promise.all([
                slow(true),
                ctx.harness.run(bad, 'x', ctx),
              ])
            ).join();
          }
          await asksIn(ctx)();
          return slow(false);
        }),
      ),
    );
    const host = bank.host(storage, {
      approve:
        asks === 'nobody'
          ? []
          : [
              'pay',
            ],
    });
    /** Allows what is asked, `next` aside. */
    const allowPayments = async (): Promise<void> => {
      for (const call of await host.pending(THREAD)) {
        if (call.name !== 'next') {
          await say(host, call, 'allow').catch(() => undefined);
        }
      }
    };
    await host.execute('go', THREAD);
    await expect(endOf(host)).rejects.toThrow();
    await host.waitForIdle();
    void host.wake(THREAD).catch(() => undefined);
    await until(async () => (await host.pending(THREAD)).some(({ name }) => name === 'next'));
    goesOn.resolve();
    await allowPayments();
    await until(() => end !== undefined);
    expect(String(end)).toContain('the attempt or run that asked is over');
    expect({
      sent: bank.sent.length,
      lasting,
      onRecord: (await storage.list('')).filter((key) => /:(?:ledger|intent):/.test(key)),
    }).toEqual({
      sent: 0,
      lasting: 0,
      onRecord: [],
    });

    // The run that goes on does the same, once.
    const next = (await host.pending(THREAD)).find(({ name }) => name === 'next');
    assert(next);
    await say(host, next, 'allow');
    await until(async () => {
      await allowPayments();
      return (await host.getStoredThread(THREAD.threadId))?.turn === undefined;
    });
    expect(bank.sent.length + lasting).toBe(1);
  });

  /** `storage` that lists its keys in an order of its own. */
  const listing = (
    storage: StorageAdapter,
    order: 'as they came' | 'sorted' | 'reversed',
  ): StorageAdapter => ({
    ...storage,
    list: async (prefix) => {
      const keys = await storage.list(prefix);
      if (order === 'as they came') {
        return keys;
      }
      const sorted = keys.toSorted();
      return order === 'sorted' ? sorted : sorted.toReversed();
    },
  });

  it.each(
    Object.keys(RERUN).flatMap((kind) =>
      (
        [
          'parks',
          'dies',
        ] as const
      ).map((fate) => ({
        kind,
        fate,
      })),
    ),
  )('never go out for one who was refused, though every run makes up new times: %j', async ({
    kind,
    fate,
  }) => {
    const cells = (
      [
        'as they came',
        'sorted',
        'reversed',
      ] as const
    ).flatMap((order) =>
      [
        'bob',
        'carl',
      ].flatMap((refused) =>
        [
          true,
          false,
        ].map((isSideBySide) => ({
          order,
          refused,
          isSideBySide,
        })),
      ),
    );
    const ends = await Promise.all(
      cells.map(async ({ order, refused, isSideBySide }) => {
        const makes = MADE['a time']?.() ?? assert.fail();
        let runs = 0;
        const flow =
          RERUN[kind]?.(async (pays) => {
            runs += 1;
            if (runs === 1) {
              return pays('ann', makes());
            }
            if (!isSideBySide) {
              return `${await pays('bob', makes())},${await pays('carl', makes())}`;
            }
            // Which of them comes first is another one in each run.
            const later = async (to: string, isLater: boolean): Promise<string> => {
              await Bun.sleep(isLater ? 20 : 0);
              return pays(to, makes());
            };
            return (
              await Promise.all([
                later('bob', runs % 2 === 0),
                later('carl', runs % 2 === 1),
              ])
            ).join();
          }) ?? assert.fail();
        const bank = new Bank(flow, [
          [
            'x',
          ],
        ]);
        const action = (call: HeldCall): string => (personOf(call) === refused ? 'deny' : 'allow');
        let storage = storageOf('swap');
        const nextHost = (
          graceMs: number,
          approve = [
            'pay',
          ],
        ): AgentHarness =>
          bank.host(listing(storage, order), {
            approve,
            graceMs,
          });
        bank.onPay = () => new Promise(() => undefined);
        await nextHost(6e4, []).execute('go', THREAD);
        await until(() => bank.paid.length === 1);
        bank.onPay = undefined;

        storage = await leftIn(storage, 'swap');
        let host = nextHost(fate === 'parks' ? 60 : 6e4);
        void host.wake(THREAD).catch(() => undefined);
        await until(async () => (await host.listStuckRuns()).length === 1);
        await host.waitForIdle();
        await settle(host, 'continue');
        const seen = new Set<string | undefined>();
        const answer = async (call: HeldCall): Promise<void> => {
          seen.add(call.questionId);
          await say(host, call, action(call));
        };
        const asked = async (to: string): Promise<HeldCall | undefined> =>
          (await host.pending(THREAD)).find((call) => personOf(call) === to);
        await until(async () => (await asked('bob')) !== undefined);
        if (fate === 'parks') {
          await until(
            async () => (await host.getStoredThread(THREAD.threadId))?.turn?.parked !== undefined,
          );
          host = nextHost(6e4);
        }
        await answer((await asked('bob')) ?? assert.fail());
        if (fate === 'dies') {
          // The host is not really gone: what it was allowed must be done by then.
          const paid = refused === 'bob' ? 1 : 2;
          await until(
            async () =>
              bank.paid.length === paid &&
              (await asked('carl')) !== undefined &&
              (await asked('bob')) === undefined,
          );
          storage = await leftIn(storage, 'swap');
          host = nextHost(6e4);
          void host.wake(THREAD).catch(() => undefined);
        }
        let isOver = false;
        await until(async () => {
          for (const call of await host.pending(THREAD)) {
            if (!seen.has(call.questionId)) {
              await answer(call).catch(() => undefined);
            }
          }
          isOver =
            (await host.listStuckRuns()).length === 1 ||
            (await host.getStoredThread(THREAD.threadId))?.turn === undefined;
          return isOver;
        });
        return {
          order,
          refused,
          isSideBySide,
          paid: bank.paid,
          isStuck: (await host.listStuckRuns()).length === 1,
        };
      }),
    );
    expect(ends).toEqual(
      cells.map((cell) => {
        const allowed = cell.refused === 'bob' ? 'carl' : 'bob';
        return {
          ...cell,
          paid: [
            'ann',
            allowed,
          ],
          // Bob was paid by the host that died, at another time than the one that comes now.
          isStuck: fate === 'dies' && allowed === 'bob',
        };
      }),
    );
  }, 2e4);

  /** A program that pays people who come up more than once, some of them side by side. */
  const programOf = (seed: number) => {
    let state = seed + 1;
    const next = (below: number): number => {
      state = (state * 48271) % 2147483647;
      return state % below;
    };
    const chains = Array.from(
      {
        length: 1 + next(3),
      },
      () =>
        Array.from(
          {
            length: 1 + next(3),
          },
          () => ({
            to:
              [
                'ann',
                'bob',
              ][next(2)] ?? '',
            cur:
              [
                'EUR',
                'USD',
              ][next(2)] ?? '',
          }),
        ),
    );
    return {
      chains,
      isTimed: next(2) === 1,
      isReordered: next(2) === 1,
      diesAt: 1 + next(chains.flat().length),
    };
  };

  it.each(
    Object.keys(RERUN),
  )('are never made more often than the code means to, whoever they are for (%s)', async (kind) => {
    const ends = await Promise.all(
      Array.from(
        {
          length: 60,
        },
        async (_none, seed) => {
          const { chains, isTimed, isReordered, diesAt } = programOf(seed);
          let now = 0;
          let runs = 0;
          const flow =
            RERUN[kind]?.(async (pays) => {
              runs += 1;
              const isLate = runs > 1 && isReordered;
              const said = await Promise.all(
                chains.map(async (chain, at) => {
                  await Bun.sleep((isLate ? chains.length - at : at) * 10);
                  for (const { to, cur } of chain) {
                    now += 1;
                    await pays(to, {
                      cur,
                      ...(isTimed && {
                        at: now,
                      }),
                    });
                  }
                  return 'done';
                }),
              );
              return said.join();
            }) ?? assert.fail();
          const bank = new Bank(flow, [
            [
              'x',
            ],
          ]);
          const run = new Run(bank, 'swap', 'dies', {
            approve: [],
          });
          bank.onPay = async () => {
            if (runs === 1 && bank.paid.length >= diesAt) {
              await new Promise(() => undefined);
            }
          };
          await run.host.execute('go', THREAD);
          await until(() => bank.paid.length >= diesAt);
          await run.goOn();
          const end = await endOrKindOf(run.host);
          const meant = chains.flat().map(({ to }) => to);
          return {
            seed,
            isRight:
              end === 'turn_stuck'
                ? // Code that comes to things in another order can have a new call before the one it sent.
                  (isTimed || isReordered) &&
                  [
                    'ann',
                    'bob',
                  ].every(
                    (to) =>
                      bank.paid.filter((paid) => paid === to).length <=
                      meant.filter((person) => person === to).length,
                  )
                : String(bank.paid.toSorted()) === String(meant.toSorted()),
          };
        },
      ),
    );
    expect(ends.filter(({ isRight }) => !isRight)).toEqual([]);
  }, 3e4);

  it('are not sent when it cannot be noted that they are', async () => {
    const storage = storageOf('swap');
    let isBroken = true;
    const bank = new Bank(code('a', (ctx) => pay('ann', contextOf(ctx))));
    const failing = gated(storage, (key) => {
      if (isBroken && key.includes(':intent:')) {
        throw new Error('the disk is full');
      }
    });
    const host = bank.host(failing, {
      approve: [],
    });
    await host.execute('go', THREAD);
    await endOf(host).catch(() => undefined);
    await host.waitForIdle();
    expect(bank.sent).toEqual([]);
    isBroken = false;
    void host.wake(THREAD).catch(() => undefined);
    await until(() => bank.paid.length === 1);
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });

  it('leave nothing on record after a run on a context of its own', async () => {
    const flow = code('a', (ctx) => pay('ann', contextOf(ctx)));
    const storage = storageOf('swap');
    const host = new Bank(flow).host(storage, {
      approve: [],
    });
    expect(await host.run(flow, 'go', host.createContext({}))).toBe('paid ann');
    expect((await storage.list('')).filter((key) => key.includes(':intent:'))).toEqual([]);
  });
});

//#endregion

//#region Layers

describe('the layers', () => {
  const layerThat = (
    decides: (ask: (args: unknown) => Promise<string>, args: unknown) => Promise<string>,
    asked: string[],
  ): ContextLayer => ({
    id: 'gate',
    slot: 1,
    scope: 'thread',
    timeouts: {
      beforeToolCall: 6e4,
    },
    onBeforeToolCallError: 'deny',
    hooks: {
      beforeToolCall: async ({ toolName, toolArgs, ctx }) => {
        if (toolName === 'bank_pay') {
          asked.push(PaymentSchema.parse(toolArgs).to);
        }
        assert(ctx.approve);
        const { approve } = ctx;
        const ask = async (args: unknown): Promise<string> =>
          (
            await approve({
              toolName: 'boss',
              toolArgs: args,
              callId: 'boss',
            })
          ).action;
        const action = toolName === 'bank_pay' ? await decides(ask, toolArgs) : 'allow';
        return {
          decision: {
            action: action === 'allow' ? 'allow' : 'deny',
          },
        };
      },
    },
  });

  it.each(
    [
      ...Object.keys(PAYS),
      "a model's tool",
    ].flatMap((kind) =>
      [
        'allow',
        'deny',
      ].map((said) => ({
        kind,
        said,
      })),
    ),
  )('are asked once about each payment, and a no is one: %j', async ({ kind, said }) => {
    const flow =
      kind === "a model's tool"
        ? model([
            shop(pay),
          ])
        : (PAYS[kind]?.((pays) => pays('ann')) ?? assert.fail());
    const bank = new Bank(flow, [
      [
        'ann',
      ],
    ]);
    const asked: string[] = [];
    const host = bank.host(storageOf('swap'), {
      approve: [],
      contextLayers: [
        layerThat(async () => said, asked),
      ],
    });
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe(said === 'allow' ? 'paid ann' : 'refused');
    expect(asked).toEqual([
      'ann',
    ]);
    expect(bank.paid).toEqual(
      said === 'allow'
        ? [
            'ann',
          ]
        : [],
    );
  });

  it.each(
    Object.keys(PAYS).flatMap((kind) =>
      FATES.flatMap((fate) =>
        [
          'ann',
          'bob',
        ].map((other) => ({
          kind,
          fate,
          other,
        })),
      ),
    ),
  )('can leave each to a person, who is asked once: %j', async ({ kind, fate, other }) => {
    const flow =
      PAYS[kind]?.(async (pays) => `${await pays('ann')},${await pays(other)}`) ?? assert.fail();
    const bank = new Bank(flow);
    const run = new Run(bank, 'swap', fate, {
      approve: [],
      contextLayers: [
        layerThat((ask, toolArgs) => ask(toolArgs), []),
      ],
    });
    await run.host.execute('go', THREAD);
    const seen = new Set<string | undefined>();
    for (const said of [
      'allow',
      'deny',
    ]) {
      await run.answer(said, (call) => {
        expect(call.name).toBe('boss');
        const isNew = !seen.has(call.questionId);
        seen.add(call.questionId);
        return isNew;
      });
    }
    expect(await endOf(run.host)).toBe('paid ann,refused');
    expect(seen.size).toBe(2);
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });
});

//#endregion

//#region A host that closes

const LAST_STEP = 60;

/** How the turn gets to go on at the host that closes. */
const WAYS = [
  'is answered there',
  'is answered elsewhere and woken there',
  'is answered there, with another host at hand',
] as const;

/** A held tool that pays. What the bank and the model saw, when the host closes at its storage operation `at`. */
async function closeAt({
  kind,
  way,
  where,
  at,
}: {
  kind: Exclude<Storage, 'none'>;
  way: (typeof WAYS)[number];
  where: 'harness' | 'step';
  at: number | 'before' | 'as the tool pays' | 'as the bank pays';
}): Promise<object> {
  let left = Number.POSITIVE_INFINITY;
  let closed: Promise<void> | undefined;
  const held = tool({
    name: 'shop',
    description: 'Pays through the connection',
    input: z.string(),
    output: z.string(),
    needsApproval: true,
    execute: async (to, toolCtx) => {
      const own = frameworkCast<ToolExecutionContext>(toolCtx);
      if (at === 'as the tool pays' && own.ctx.harness === closing) {
        closed = closing.close();
        await Bun.sleep(20);
      }
      return pay(to, own);
    },
  });
  const bank = new Bank(
    model([
      held,
    ]),
    [
      [
        'ann',
      ],
    ],
  );
  if (where === 'step') {
    bank.serveStep([
      held,
    ]);
  }
  const options = {
    graceMs: 5,
    approve: [],
    where,
  };
  const storage = storageOf(kind);
  const turnOf = async (host: AgentHarness) => (await host.getStoredThread(THREAD.threadId))?.turn;
  const asker = bank.host(storage, options);
  await asker.execute('go', THREAD);
  await until(async () => (await asker.pending(THREAD)).length === 1);
  if (kind !== 'plain') {
    await until(async () => (await turnOf(asker))?.parked !== undefined);
  }
  const [call] = await asker.pending(THREAD);
  assert(call);
  await asker.close();

  const closing: AgentHarness = bank.host(
    gated(storage, () => {
      left -= 1;
      if (left < 0) {
        closed ??= closing.close();
      }
    }),
    options,
  );
  const next = bank.host(storage, options);
  const arm = async (): Promise<void> => {
    if (at === 'before') {
      closed = closing.close();
      await closed;
      return;
    }
    if (at === 'as the bank pays') {
      bank.onPay = async () => {
        bank.onPay = undefined;
        closed = closing.close();
        await Bun.sleep(20);
      };
      return;
    }
    left = typeof at === 'number' ? at : left;
  };
  const quietly = (work: Promise<unknown>): Promise<unknown> => work.catch(() => undefined);
  if (way === 'is answered elsewhere and woken there') {
    const other = bank.host(storage, options);
    await other.start();
    await Promise.all([
      say(other, call, 'allow'),
      other.close(),
    ]);
    await arm();
    await quietly(closing.wake(THREAD));
  } else {
    await arm();
    if (way === 'is answered there, with another host at hand') {
      void quietly(next.wake(THREAD));
    }
    await quietly(say(closing, call, 'allow'));
  }
  await until(async () => closed !== undefined || (await turnOf(closing)) === undefined);
  await (closed ?? closing.close());
  await closing.waitForIdle();
  await until(async () => {
    const turn = await turnOf(next);
    if (turn) {
      void quietly(next.wake(THREAD));
      const isOpen = (await next.pending(THREAD)).length > 0;
      // The host was closed before it took the answer.
      if (isOpen) {
        await quietly(say(next, call, 'allow'));
      }
    }
    return !turn;
  });
  return {
    at,
    paid: bank.paid,
    keys: new Set(bank.sent).size,
    said: bank.said,
  };
}

describe('a host that closes', () => {
  const leavesPayment = async (
    kind: string,
    named: 'plain' | 'swap' | 'guarded',
  ): Promise<void> => {
    let made = 0;
    const bank = new Bank(
      RERUN[kind]?.((pays) => {
        made += 1;
        return pays('ann', {
          at: made,
        }).catch(() => 'caught');
      }) ?? assert.fail(),
      [
        [
          'x',
        ],
      ],
    );
    const options = {
      approve: [],
    };
    bank.onPay = () => new Promise(() => undefined);
    const died = storageOf(named);
    await bank.host(died, options).execute('go', THREAD);
    await until(() => bank.paid.length === 1);
    const storage = await leftIn(died, named);
    const closed = bank.host(storage, options);
    void closed.wake(THREAD).catch(() => undefined);
    await until(() => made === 2);
    await Bun.sleep(50);
    await closed.close();
    const next = bank.host(storage, options);
    void next.wake(THREAD).catch(() => undefined);
    expect(await endOrKindOf(next)).toBe('turn_stuck');
    expect(bank.paid).toEqual([
      'ann',
    ]);
  };

  it.each(
    Object.keys(RERUN),
  )('leaves a payment that waits to the next, though the code catches it (%s)', async (kind) => {
    await Promise.all(
      (
        [
          'plain',
          'swap',
          'guarded',
        ] as const
      ).map((storage) => leavesPayment(kind, storage)),
    );
  });

  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('has the end of a turn that it cuts off on record before it is closed (%s)', async (kind) => {
    const names = [
      'ann',
      'bob',
      'cat',
    ];
    const bank = new Bank(
      code('a', async (ctx) => {
        const said: string[] = [];
        for (const to of names) {
          await Bun.sleep(15);
          said.push(await pay(to, contextOf(ctx)));
        }
        return said.join();
      }),
    );
    const storage = storageOf(kind);
    const options = {
      approve: [],
    };
    const closed = bank.host(storage, options);
    await closed.execute('go', THREAD);
    await until(() => bank.paid.length === 1);
    await closed.close();
    expect((await closed.getStoredThread(THREAD.threadId))?.turn?.stopped).toBeDefined();
    const next = bank.host(storage, options);
    void next.wake(THREAD).catch(() => undefined);
    expect(await endOf(next)).toBe('paid ann,paid bob,paid cat');
    expect(bank.paid).toEqual(names);
  });

  it.each([
    'a turn without storage',
    'a run that the app keeps',
  ])('leaves code its way out when nobody can go on with it (%s)', async (kind) => {
    const isClosed = Promise.withResolvers<void>();
    let runs = 0;
    const flow = code('a', async (ctx) => {
      runs += 1;
      await isClosed.promise;
      return pay('ann', contextOf(ctx)).catch(() => 'a note for later');
    });
    const isKept = kind === 'a run that the app keeps';
    const host = new Bank(flow).host(isKept ? storageOf('swap') : undefined, {
      approve: [],
    });
    let end: Promise<string>;
    if (isKept) {
      end = host.run(flow, 'go', host.createContext());
    } else {
      await host.execute('go', THREAD);
      end = endOf(host);
    }
    await until(() => runs === 1);
    const closed = host.close();
    await until(() => host.getConnectionStatus('bank').every(({ state }) => state === 'closed'));
    isClosed.resolve();
    expect(await end).toBe('a note for later');
    await closed;
  });

  it('does not wait long for a turn whose code never ends', async () => {
    let runs = 0;
    const bank = new Bank(
      code('a', () => {
        runs += 1;
        return new Promise(() => undefined);
      }),
    );
    const host = bank.host(storageOf('swap'));
    await host.execute('go', THREAD);
    await until(() => runs === 1);
    const since = Date.now();
    await host.close();
    expect(Date.now() - since).toBeLessThan(2500);
  });

  it.each(
    STORAGES.filter((kind) => kind !== 'none').flatMap((kind) =>
      WAYS.filter((way) => kind !== 'plain' || way === 'is answered there').flatMap((way) =>
        [
          'harness' as const,
          'step' as const,
        ].map((where) => ({
          kind,
          way,
          where,
        })),
      ),
    ),
  )('leaves a turn that has connections to the next, which has them: %j', async ({
    kind,
    way,
    where,
  }) => {
    const steps = [
      'before' as const,
      'as the tool pays' as const,
      'as the bank pays' as const,
      ...Array.from(
        {
          length: LAST_STEP,
        },
        (_, at) => at,
      ),
    ];
    const seen = await Promise.all(
      steps.map((at) =>
        closeAt({
          kind,
          way,
          where,
          at,
        }),
      ),
    );
    expect(seen).toEqual(
      steps.map((at) => ({
        at,
        paid: [
          'ann',
        ],
        keys: 1,
        said: [
          'paid ann',
        ],
      })),
    );
  }, 3e4);

  /** What a turn waits for a person with. Each pays Ann once it is allowed. */
  const ASKS: Record<string, (kind: string) => Flow> = {
    'the policy': (kind) => RERUN[kind]?.((pays) => pays('ann')) ?? assert.fail(),
    'harness.approve()': (kind) =>
      RERUN[kind]?.(async (pays, asks) => ((await asks()) === 'allow' ? pays('ann') : 'refused')) ??
      assert.fail(),
    'code that catches': (kind) =>
      RERUN[kind]?.((pays) => pays('ann').catch(() => 'caught')) ?? assert.fail(),
  };
  const waiting = Object.keys(ASKS).flatMap((asks) =>
    Object.keys(RERUN).flatMap((kind) =>
      (
        [
          'plain',
          'swap',
          'guarded',
        ] as const
      ).flatMap((storage) =>
        [
          6e4,
          'off' as const,
        ].map((graceMs) => ({
          asks,
          kind,
          storage,
          graceMs,
        })),
      ),
    ),
  );

  it.each(waiting)('hands a turn that waits for a person to the next: %j', async ({
    asks,
    kind,
    storage: named,
    graceMs,
  }) => {
    const bank = new Bank(ASKS[asks]?.(kind) ?? assert.fail(), [
      [
        'x',
      ],
    ]);
    const storage = storageOf(named);
    const options = {
      approve: [
        'the policy',
        'code that catches',
      ].includes(asks)
        ? [
            'pay',
          ]
        : [],
      graceMs,
    };
    const closed = bank.host(storage, options);
    await closed.execute('go', THREAD);
    await until(async () => (await closed.pending(THREAD)).length === 1);
    await closed.close();

    const next = bank.host(storage, options);
    const lease = await storage.get<{
      heldUntil: number;
    }>(leaseKey(THREAD.threadId));
    expect(lease?.heldUntil ?? 0).toBe(0);
    const [call, ...more] = await next.pending(THREAD);
    assert(call);
    expect(more).toEqual([]);
    await say(next, call, 'allow');
    void next.wake(THREAD).catch(() => undefined);
    expect(await endOf(next)).toBe('paid ann');
    // The closed host is still up, and has nothing more to do with it.
    await closed.waitForIdle();
    expect(bank.paid).toEqual([
      'ann',
    ]);
    expect(new Set(bank.sent).size).toBe(bank.sent.length);
    expect((await next.getStoredThread(THREAD.threadId))?.turn).toBeUndefined();
  });

  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('hands a path that a person is to settle to the next (%s)', async (kind) => {
    const bank = new Bank(
      inParallel({
        id: 'both',
        mode: 'settle',
        onFailure: 'hold',
        paths: [
          code('a', (ctx) => pay('ann', contextOf(ctx))),
        ],
        merge: (results) =>
          results.map((path) => (path.status === 'fulfilled' ? path.value : 'failed')).join(),
      }),
    );
    bank.refusals.set('ann', 'permission_denied');
    const storage = storageOf(kind);
    const closed = bank.host(storage, {
      approve: [],
    });
    await closed.execute('go', THREAD);
    await until(async () => (await closed.pending(THREAD)).length === 1);
    await closed.close();
    bank.refusals.clear();
    const next = bank.host(storage, {
      approve: [],
    });
    const [call] = await next.pending(THREAD);
    assert(call);
    await say(next, call, 'allow');
    void next.wake(THREAD).catch(() => undefined);
    expect(await endOf(next)).toBe('paid ann');
    await closed.waitForIdle();
    expect(bank.paid).toEqual([
      'ann',
    ]);
  });

  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('hands on all of its threads at once (%s)', async (kind) => {
    const threads = Array.from(
      {
        length: 12,
      },
      (_, at) => ({
        threadId: `t${at}`,
      }),
    );
    const bank = new Bank(ASKS['the policy']?.('code') ?? assert.fail());
    const storage = storageOf(kind);
    const closed = bank.host(storage);
    await Promise.all(threads.map((thread) => closed.execute('go', thread)));
    await until(async () =>
      (await Promise.all(threads.map((thread) => closed.pending(thread)))).every(
        (open) => open.length === 1,
      ),
    );
    await closed.close();
    const next = bank.host(storage);
    const ends = await Promise.all(
      threads.map(async (thread) => {
        const [call] = await next.pending(thread);
        assert(call);
        await next.execute(
          {
            type: 'noetic:decision',
            callId: call.callId,
            questionId: call.questionId,
            action: 'allow',
          },
          thread,
        );
        void next.wake(thread).catch(() => undefined);
        return (await next.getAgentResponse(thread)).text;
      }),
    );
    expect(ends).toEqual(threads.map(() => 'paid ann'));
    expect(bank.paid).toHaveLength(threads.length);
    expect(new Set(bank.sent).size).toBe(threads.length);
  });

  it('keeps a turn on storage that can give no lease until then', async () => {
    const bank = new Bank(ASKS['the policy']?.('code') ?? assert.fail());
    const host = bank.host(storageOf('plain'), {
      graceMs: 1,
    });
    await host.execute('go', THREAD);
    await until(async () => (await host.pending(THREAD)).length === 1);
    await Bun.sleep(30);
    expect((await host.getStoredThread(THREAD.threadId))?.turn?.parked).toBeUndefined();
    await host.close();
    expect((await host.getStoredThread(THREAD.threadId))?.turn?.parked).toBeDefined();
  });

  it('has the turn on record as it is closed, however slow the storage is', async () => {
    const storage = storageOf('swap');
    const bank = new Bank(ASKS['the policy']?.('code') ?? assert.fail());
    const host = bank.host(gated(storage, () => Bun.sleep(5)));
    await host.execute('go', THREAD);
    await until(async () => (await host.pending(THREAD)).length === 1);
    await host.close();
    const { turn } = (await bank.host(storage).getStoredThread(THREAD.threadId)) ?? {};
    expect(turn?.parked).toBeDefined();
  });

  it('has the turn on record as it is closed, though a step beside the question still works', async () => {
    const storage = storageOf('swap');
    const slow = code('slow', async () => {
      await Bun.sleep(200);
      return 'done';
    });
    const bank = new Bank(
      code('a', async (ctx) =>
        (
          await Promise.all([
            pay('ann', contextOf(ctx)),
            ctx.harness.run(slow, 'x', ctx),
          ])
        ).join(),
      ),
    );
    const host = bank.host(storage);
    await host.execute('go', THREAD);
    await until(async () => (await host.pending(THREAD)).length === 1);
    await host.close();
    expect((await bank.host(storage).getStoredThread(THREAD.threadId))?.turn?.parked).toBeDefined();
  });

  it('waits for no storage that does not answer', async () => {
    let isDead = false;
    const bank = new Bank(ASKS['the policy']?.('code') ?? assert.fail());
    const host = bank.host(
      gated(storageOf('swap'), () => (isDead ? new Promise(() => undefined) : undefined)),
    );
    await host.execute('go', THREAD);
    await until(async () => (await host.pending(THREAD)).length === 1);
    isDead = true;
    const since = Date.now();
    await host.close();
    expect(Date.now() - since).toBeLessThan(4e3);
  });

  it('keeps a turn that has no connections, and ends it once it is answered', async () => {
    const bank = new Bank(code('a', (ctx) => asksIn(ctx)()));
    const host = bank.host(storageOf('swap'), {
      where: 'step',
    });
    await host.execute('go', THREAD);
    await until(async () => (await host.pending(THREAD)).length === 1);
    await host.close();
    expect(host.getStatus(THREAD).kind).toBe('generating');
    const [call] = await host.pending(THREAD);
    assert(call);
    await say(host, call, 'allow');
    expect(await endOf(host)).toBe('allow');
  });

  it('keeps no one waiting where nothing is stored', async () => {
    const bank = new Bank(ASKS['the policy']?.('code') ?? assert.fail());
    const host = bank.host(undefined);
    await host.execute('go', THREAD);
    await until(async () => (await host.pending(THREAD)).length === 1);
    await host.close();
    const [call] = await host.pending(THREAD);
    assert(call);
    await say(host, call, 'allow');
    await host.waitForIdle();
    expect(await host.pending(THREAD)).toEqual([]);
  });
});

//#endregion
