/**
 * What the code of a tool or a step asks a person, itself or in what it starts, once that code runs
 * again (spec 23a § Steps that a tool runs, § Questions that come back).
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import type {
  AgentHarnessContract,
  Context,
  ContextData,
  HeldCall,
  Step,
  StorageAdapter,
} from '@noetic-tools/types';
import { createMessage, frameworkCast, isNoeticError, SteeringAction } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { loop } from '../../src/builders/loop-builder';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { RULE } from '../../src/runtime/durable/left-actions';
import { HELD_POLL_MS, HeldCalls, REPEATED_AT } from '../../src/runtime/held-calls';
import { until } from '../../src/until/predicates';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import { textOf } from './_items';
import { faulty, leaseElsewhere, storageOf, THREAD } from './_worker';

//#region Helpers

type Flow = Step<ContextData, string, string>;
/** The code of a tool, or of a step. */
type Code = (at: { harness: AgentHarnessContract; ctx: Context }) => Promise<unknown>;

const LEASED = [
  'swap',
  'guarded',
] as const;
const PLACES = [
  'a tool',
  'a step',
] as const;

const EntrySchema = z.looseObject({
  type: z.string().optional(),
  role: z.string().optional(),
  output: z.unknown().optional(),
});

const servers: FakeOpenRouter[] = [];
let warn = spyOn(console, 'warn');
beforeEach(() => {
  warn = spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

/** The warnings that a question comes back. */
const repeats = (): string[] =>
  warn.mock.calls
    .map(([text]) => String(text))
    .filter((text) => text.includes('up for approval again'));

async function sees(isSo: () => boolean | Promise<boolean>, within = 3e3): Promise<boolean> {
  const end = Date.now() + within;
  while (Date.now() < end) {
    if (await isSo()) {
      return true;
    }
    await Bun.sleep(1);
  }
  return false;
}

const called = (id: string, name: string, args: object): object => ({
  type: 'function_call',
  id: `fc_${id}`,
  call_id: id,
  name,
  arguments: JSON.stringify(args),
  status: 'completed',
});

const agent = callModel<ContextData, string, string>({
  id: 'agent',
  model: 'test/model',
});
const child: Flow = spawn<ContextData, string, string>({
  id: 'child',
  child: agent,
});

/** A model that is asked for `task <name>` calls `refund` of it, and any other calls `work`. */
class Shop {
  readonly runs: string[] = [];
  /** What the model that called `work` hears of it. */
  heard: string | undefined;
  /** The tools that the approver allows by itself. It holds the calls of any other. */
  readonly allowed = new Set<string>();
  readonly #server: FakeOpenRouter;
  #calls = 0;

  constructor(
    readonly storage: StorageAdapter | undefined,
    readonly code: Code,
    readonly where: (typeof PLACES)[number] = 'a tool',
    readonly flow?: Flow,
  ) {
    this.#server = startFakeOpenRouter((input) => this.#reply(input));
    servers.push(this.#server);
  }

  #reply(input: ReadonlyArray<unknown>): unknown[] {
    const entries = input.map((raw) => EntrySchema.parse(raw));
    const [, task] =
      /task ([\w-]+)/.exec(JSON.stringify(entries.findLast(({ role }) => role === 'user'))) ?? [];
    const isToSay = JSON.stringify(entries).includes('say hi');
    const result = isToSay
      ? 'hi'
      : entries.findLast(({ type }) => type === 'function_call_output')?.output;
    if (result !== undefined && !task && !isToSay) {
      this.heard = String(result);
    }
    this.#calls += 1;
    const id = `c${this.#calls}`;
    if (result === undefined) {
      return [
        task
          ? called(id, 'refund', {
              of: task,
            })
          : called(id, 'work', {}),
      ];
    }
    return [
      {
        type: 'message',
        id: `msg_${id}`,
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: String(result),
            annotations: [],
          },
        ],
      },
    ];
  }

  host(adapter = this.storage, cassette?: 'record' | 'replay', graceMs = 0): AgentHarness {
    const step = runCode<ContextData, string, string>({
      id: 'code',
      execute: async (_input, ctx) =>
        String(
          await this.code({
            harness: ctx.harness,
            ctx: frameworkCast<Context>(ctx),
          }),
        ),
    });
    return new AgentHarness({
      name: 'shop',
      params: {},
      agentGraph: this.flow ?? (this.where === 'a tool' ? agent : step),
      ...(cassette && {
        cassette: {
          strict: cassette === 'replay',
        },
      }),
      tools: [
        tool({
          name: 'work',
          description: 'work',
          input: z.object({}),
          output: z.string(),
          execute: async (_args, { harness, ctx }) =>
            String(
              await this.code({
                harness,
                ctx,
              }),
            ),
        }),
        tool({
          name: 'refund',
          description: 'refund',
          input: z.object({
            of: z.string(),
          }),
          output: z.string(),
          needsApproval: true,
          execute: async ({ of }) => {
            this.runs.push(of);
            return `refunded ${of}`;
          },
        }),
      ],
      approveToolCall: ({ toolName }) => ({
        action: this.allowed.has(toolName) ? SteeringAction.Allow : SteeringAction.Hold,
      }),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: this.#server.baseUrl,
      },
      environment: {
        storage: {
          adapter,
          ...(cassette === undefined && {
            park: {
              graceMs,
              autoWake: false,
            },
          }),
        },
      },
    });
  }
}

const send = (host: AgentHarness) =>
  host.execute('go', {
    ...THREAD,
    messageId: 'm-1',
  });

const say = (host: AgentHarness, { callId, argsHash }: HeldCall, action: 'allow' | 'deny') =>
  host.execute(
    {
      type: 'noetic:decision',
      callId,
      argsHash,
      action,
    },
    THREAD,
  );

/** Has a person answer one question after the other, and gives what was asked. */
async function answerAll(
  host: AgentHarness,
  {
    pick = (open) => open[0],
    action = () => 'allow',
    atMost = 20,
  }: {
    pick?: (open: ReadonlyArray<HeldCall>) => HeldCall | undefined;
    action?: (nth: number) => 'allow' | 'deny';
    atMost?: number;
  } = {},
): Promise<string[]> {
  const asked: string[] = [];
  while (asked.length < atMost) {
    await sees(
      async () => host.getStatus(THREAD).kind === 'idle' || (await host.pending(THREAD)).length > 0,
    );
    await host.waitForIdle();
    const call = pick(await host.pending(THREAD));
    if (!call) {
      break;
    }
    asked.push(`${call.name} ${JSON.stringify(call.args)}`);
    await say(host, call, action(asked.length));
    await host.waitForIdle();
  }
  return asked;
}

/** Has a person answer all that is open, once there are `atLeast` questions. */
async function answerOpen(host: AgentHarness, atLeast: number): Promise<void> {
  await sees(async () => (await host.pending(THREAD)).length >= atLeast);
  await host.waitForIdle();
  for (const call of await host.pending(THREAD)) {
    await say(host, call, 'allow');
  }
}

async function endOf(host: AgentHarness): Promise<string> {
  return host.getAgentResponse(THREAD).then(
    ({ text }) => text,
    (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
  );
}

const asks = (
  { harness, ctx }: Parameters<Code>[0],
  name: string,
  {
    args = {},
    callId = name,
  }: {
    args?: object;
    callId?: string;
  } = {},
) => {
  assert(harness.approve);
  return harness.approve({
    toolName: name,
    toolArgs: args,
    callId,
    ctx,
  });
};

/** The model's last word. */
const SAYS_DONE = {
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
};

/** A model call that the code makes itself. */
async function raw({ harness, ctx }: Parameters<Code>[0], text: string): Promise<string> {
  const { items } = await harness.callModel({
    model: 'test/model',
    items: [
      createMessage(text, 'user'),
    ],
    tools: [
      ...(ctx.unifiedTools ?? []),
    ],
    ctx,
  });
  const last = items.at(-1);
  return last?.type === 'message' ? textOf(last) : '';
}

const NAMES = [
  'a',
  'b',
  'c',
  'd',
  'e',
];

//#endregion

describe('what the code of a tool or a step asks a person itself', () => {
  for (const kind of LEASED) {
    it(`counts for each try of its step, which asks nothing twice (${kind})`, async () => {
      const said: string[] = [];
      let tries = 0;
      const flow = runCode<ContextData, string, string>({
        id: 'deploy',
        retry: {
          maxAttempts: 2,
          backoff: 'fixed',
          initialDelay: 1,
        },
        execute: async (_input, ctx) => {
          const { action } = await asks(
            {
              harness: ctx.harness,
              ctx: frameworkCast<Context>(ctx),
            },
            'deploy',
          );
          said.push(action);
          tries += 1;
          if (tries === 1) {
            throw new Error('flaky');
          }
          return action;
        },
      });
      const shop = new Shop(storageOf(kind), async () => '', 'a step', flow);
      const host = shop.host();
      await send(host);
      // A later answer could not count: the code runs from its start, and comes to the first one.
      expect(
        await answerAll(host, {
          action: (nth) => (nth === 1 ? 'allow' : 'deny'),
        }),
      ).toHaveLength(1);
      expect(await endOf(host)).toBe('allow');
      expect(said).toEqual([
        'allow',
        'allow',
      ]);
    });
  }

  for (const kind of LEASED) {
    it(`is asked once, and its answer given, wherever the host dies after it (${kind})`, async () => {
      const dieAt = async (at: number): Promise<string | undefined> => {
        const storage = storageOf(kind);
        const link = faulty(storage, 'is the last of its host');
        const shop = new Shop(storage, async (code) => {
          const { action } = await asks(code, 'plan');
          await code.harness.run(
            runCode<ContextData, string, string>({
              id: 'act',
              execute: async () => 'acted',
            }),
            '',
            code.ctx,
          );
          return action;
        });
        const first = shop.host(link.storage);
        await send(first);
        await sees(async () => (await first.pending(THREAD)).length > 0);
        await first.waitForIdle();
        const [call] = await first.pending(THREAD);
        assert(call);
        link.arm(at);
        void say(first, call, 'deny').catch(() => undefined);
        await sees(() => link.isHit() || shop.heard !== undefined, 500);
        await Bun.sleep(5);
        if (!link.isHit()) {
          return undefined;
        }
        link.die();
        await leaseElsewhere(storage, 0);
        const host = shop.host();
        const isStored = JSON.stringify(
          await Promise.all((await storage.list('execution:')).map((key) => storage.get(key))),
        ).includes('"resolution"');
        await send(host).catch(() => undefined);
        await host.wake(THREAD).catch(() => undefined);
        await sees(
          async () => shop.heard !== undefined || (await host.pending(THREAD)).length > 0,
          1e3,
        );
        const open = await host.pending(THREAD);
        // One that never reached storage is still to be given.
        return isStored && open.length > 0
          ? `${at}: asked again`
          : `${shop.heard ?? (isStored ? 'nothing' : 'deny')}`;
      };
      const came = await Promise.all(
        Array.from(
          {
            length: 40,
          },
          (_, index) => dieAt(index + 1),
        ),
      );
      const hits = came.filter((one) => one !== undefined);
      expect(hits.length).toBeGreaterThan(15);
      expect(hits.filter((one) => one !== 'deny')).toEqual([]);
    }, 3e4);

    for (const where of PLACES) {
      it(`goes on with the right child, whichever answer comes first, in ${where} (${kind})`, async () => {
        const shop = new Shop(
          storageOf(kind),
          async (code) => {
            const all = await Promise.all(
              NAMES.map(async (name) => {
                await asks(code, 'plan', {
                  args: {
                    name,
                  },
                  callId: `plan-${name}`,
                });
                return code.harness.run(child, `task ${name}`, code.ctx);
              }),
            );
            return all.join();
          },
          where,
        );
        const host = shop.host();
        await send(host);
        const asked = await answerAll(host, {
          // Refunds first, and the last plan before the others: another child starts first each time.
          pick: (open) => open.find(({ name }) => name === 'refund') ?? open.at(-1),
        });
        expect(asked).toHaveLength(2 * NAMES.length);
        expect(shop.runs.toSorted()).toEqual(NAMES);
        expect(await endOf(host)).toBe(NAMES.map((name) => `refunded ${name}`).join());
      });
    }
  }
});

describe('a question that its code did not wait for', () => {
  /** Asks, and goes on without the answer for `ms`. */
  const impatientFor = (ms: number, ran: () => void) =>
    loop<ContextData, string, string>({
      id: 'both',
      steps: [
        runCode<ContextData, string, string>({
          id: 'impatient',
          execute: async (_input, ctx) => {
            ran();
            const at = {
              harness: ctx.harness,
              ctx: frameworkCast<Context>(ctx),
            };
            asks(at, 'deploy').catch(() => undefined);
            await Bun.sleep(ms);
            return 'task a';
          },
        }),
        child,
      ],
      until: until.maxSteps(1),
    });

  for (const kind of LEASED) {
    it(`is withdrawn once that code is done (${kind})`, async () => {
      const shop = new Shop(
        storageOf(kind),
        async () => '',
        'a step',
        impatientFor(0, () => {}),
      );
      const host = shop.host();
      await send(host);
      await sees(async () => (await host.pending(THREAD)).some(({ name }) => name === 'refund'));
      expect((await host.pending(THREAD)).map(({ name }) => name)).toEqual([
        'refund',
      ]);
    });

    it(`has that code run again once for its answer when the turn parks first (${kind})`, async () => {
      let runs = 0;
      const shop = new Shop(
        storageOf(kind),
        async () => '',
        'a step',
        impatientFor(20, () => {
          runs += 1;
        }),
      );
      const host = shop.host();
      await send(host);
      await sees(async () => Boolean((await host.getStoredThread(THREAD.threadId))?.turn?.parked));
      await host.waitForIdle();
      // It looks the same as code that caught that its wait was stopped, so what it gave does not count.
      const [call] = await host.pending(THREAD);
      assert(call);
      expect(call.name).toBe('deploy');
      await Bun.sleep(60);
      expect(runs).toBe(1);
      await host.execute(
        {
          type: 'noetic:decision',
          callId: call.callId,
          questionId: call.questionId,
          action: 'allow',
        },
        THREAD,
      );
      await sees(async () => {
        await host.wake(THREAD).catch(() => undefined);
        return (await host.pending(THREAD)).some(({ name }) => name === 'refund');
      });
      expect(runs).toBe(2);
    });
  }
});

describe('a question of what code started, after something that core does not see', () => {
  for (const kind of LEASED) {
    for (const where of PLACES) {
      it(`ends no turn, however many answers wait for it, in ${where} (${kind})`, async () => {
        let run = 0;
        const shop = new Shop(
          storageOf(kind),
          async (code) => {
            const first = run;
            run += 1;
            const all = await Promise.all(
              NAMES.map(async (name, at) => {
                // Each time another one gets there first, and the turn parks before the rest does.
                await Bun.sleep(at === first ? 0 : 200);
                return raw(code, `task ${name}`);
              }),
            );
            return all.join();
          },
          where,
        );
        const host = shop.host();
        await send(host);
        expect(await answerAll(host)).toHaveLength(NAMES.length);
        expect(await endOf(host)).toBe(NAMES.map((name) => `refunded ${name}`).join());
        expect(shop.runs.toSorted()).toEqual(NAMES);
      });
    }

    it(`starts no approved tool in what is left of a run that parked (${kind})`, async () => {
      let run = 0;
      const shop = new Shop(storageOf(kind), async (code) => {
        run += 1;
        const isFirst = run === 1;
        const late = async (): Promise<string> => {
          await Bun.sleep(isFirst ? 60 : 0);
          return raw(code, 'task late');
        };
        const all = await Promise.all([
          isFirst ? raw(code, 'task late') : late(),
          late(),
        ]);
        return all.join();
      });
      const host = shop.host();
      await send(host);
      await sees(async () => (await host.pending(THREAD)).length > 0);
      await host.waitForIdle();
      const [call] = await host.pending(THREAD);
      assert(call);
      // Only on record: no run goes on with it yet, and the code of the first one still sleeps.
      await say(host, call, 'allow');
      await answerAll(host);
      await Bun.sleep(100);
      expect(await endOf(host)).toBe('refunded late,refunded late');
      expect(shop.runs).toHaveLength(2);
    });
  }
});

describe('children that code starts, each after slow work, in another order in each run', () => {
  const names = Array.from(
    {
      length: REPEATED_AT + 2,
    },
    (_, at) => `n${at}`,
  );
  interface Slow {
    name: string;
    ms: number;
    /** The child that comes before this one. */
    before?: Promise<string>;
  }
  const WORK: Record<string, (code: Parameters<Code>[0], slow: Slow) => unknown> = {
    'of its own': (_code, { before }) => before,
    'that is a step': ({ harness, ctx }, { name, ms }) =>
      harness.run(
        runCode<ContextData, string, string>({
          id: 'slow',
          execute: async (input) => {
            await Bun.sleep(ms);
            return input;
          },
        }),
        name,
        ctx,
      ),
  };
  for (const kind of LEASED) {
    for (const where of PLACES) {
      it.each([
        {
          work: 'of its own',
          warnings: 1,
        },
        {
          work: 'that is a step',
          warnings: 0,
        },
      ])(`all get their answers, with $warnings warnings for work $work, in ${where} (${kind})`, async ({
        work,
        warnings,
      }) => {
        let runs = 0;
        const shop = new Shop(
          storageOf(kind),
          async (code) => {
            const run = runs;
            runs += 1;
            // In each run another child is the first, and those before it come last.
            const all: Promise<string>[] = [];
            let before: Promise<string> | undefined;
            const comes = async (slow: Slow): Promise<string> => {
              await WORK[work]?.(code, slow);
              return code.harness.run(child, `task ${slow.name}`, code.ctx);
            };
            for (const [place] of names.entries()) {
              const at = (place + run) % names.length;
              before = comes({
                name: names[at] ?? '',
                ms: place * 20,
                before,
              });
              all[at] = before;
            }
            return (await Promise.all(all)).join();
          },
          where,
        );
        const host = shop.host();
        await send(host);
        const asked = await answerAll(host, {
          atMost: 3 * names.length,
        });
        expect(await endOf(host)).toBe(names.map((name) => `refunded ${name}`).join());
        expect(asked).toHaveLength(names.length);
        expect(shop.runs.toSorted()).toEqual(names.toSorted());
        expect(repeats()).toHaveLength(warnings);
      }, 3e4);
    }
  }
});

describe('more children than are warned of, whose answers came before the run got to them', () => {
  const names = Array.from(
    {
      length: REPEATED_AT + 3,
    },
    (_, at) => `n${at}`,
  );
  /** Work that keeps the run from parking until all have asked. */
  const slowly = ({ harness, ctx }: Parameters<Code>[0], ms: number): Promise<string> =>
    harness.run(
      runCode<ContextData, string, string>({
        id: 'slow',
        execute: async (input) => {
          await Bun.sleep(ms);
          return input;
        },
      }),
      'done',
      ctx,
    );
  const isOf =
    (name: string) =>
    ({ args }: HeldCall): boolean =>
      JSON.stringify(args).includes(`"${name}"`);

  for (const where of PLACES) {
    it(`bring up no warning when the run goes on with one about another tool first, in ${where}`, async () => {
      const shop = new Shop(
        storageOf('swap'),
        async (code) => {
          const planned = async (): Promise<string> => {
            await asks(code, 'plan');
            return code.harness.run(child, 'task zero', code.ctx);
          };
          const all = await Promise.all([
            slowly(code, 600),
            planned(),
            ...names.map(async (name, at) => {
              await Bun.sleep(100 + at * 10);
              return code.harness.run(child, `task ${name}`, code.ctx);
            }),
          ]);
          return all.join();
        },
        where,
      );
      const host = shop.host(shop.storage, undefined, 10);
      await send(host);
      await sees(async () => (await host.pending(THREAD)).length === names.length + 1);
      await host.waitForIdle();
      const open = await host.pending(THREAD);
      for (const call of open.filter(({ name }) => name === 'refund')) {
        await say(host, call, 'allow');
      }
      await host.waitForIdle();
      await answerAll(host);
      expect(shop.runs).toHaveLength(names.length + 1);
      expect(repeats()).toEqual([]);
    }, 3e4);

    it(`bring up no warning when one is answered while the run is live, in ${where}`, async () => {
      let started = Promise.withResolvers<void>();
      const shop = new Shop(
        storageOf('swap'),
        async (code) => {
          started.resolve();
          const all = await Promise.all([
            slowly(code, 900),
            ...names.map(async (name, at) => {
              await Bun.sleep(100 + at * 40);
              await code.harness.run(child, `task ${name}`, code.ctx);
              return code.harness.run(child, `task ${name}-two`, code.ctx);
            }),
          ]);
          return all.join();
        },
        where,
      );
      const host = shop.host(shop.storage, undefined, 5);
      await send(host);
      await sees(async () => (await host.pending(THREAD)).length === names.length);
      await host.waitForIdle();
      const open = await host.pending(THREAD);
      const first = open.find(isOf('n0'));
      const others = open.filter((call) => call !== first);
      const last = others.pop();
      assert(first && last);
      for (const call of others) {
        await say(host, call, 'allow');
      }
      await host.waitForIdle();
      started = Promise.withResolvers<void>();
      await say(host, last, 'allow');
      await started.promise;
      // The run has not come to it yet.
      await say(host, first, 'allow');
      await host.waitForIdle();
      await answerAll(host, {
        atMost: 40,
      });
      expect(shop.runs).toHaveLength(2 * names.length);
      expect(repeats()).toEqual([]);
    }, 3e4);
  }
});

describe('a question that is another one in each run', () => {
  it.each(
    PLACES,
  )('is warned of once, also when each run had another one answered first, in %s', async (where) => {
    let runs = 0;
    const shop = new Shop(
      storageOf('swap'),
      async (code) => {
        runs += 1;
        const args = {
          at: runs,
        };
        await asks(code, 'plan', {
          args,
        });
        return asks(code, 'pay', {
          args,
        });
      },
      where,
    );
    const host = shop.host(shop.storage, undefined, 100);
    await send(host);
    const isOpen = (tool: string) => async (): Promise<boolean> =>
      (await host.pending(THREAD)).some(({ name }) => name === tool);
    for (let nth = 0; nth < REPEATED_AT + 3; nth += 1) {
      assert(await sees(isOpen('plan')));
      const [plan] = await host.pending(THREAD);
      assert(plan);
      // While the run that asked is live: it goes on, and asks the next one.
      await say(host, plan, 'allow');
      assert(await sees(isOpen('pay')));
      await host.waitForIdle();
      const pay = (await host.pending(THREAD)).find(({ name }) => name === 'pay');
      assert(pay);
      await say(host, pay, 'allow');
    }
    expect(repeats()).toHaveLength(1);
    await host.abort(THREAD);
  }, 3e4);
});

describe('children that all ask at once', () => {
  for (const kind of LEASED) {
    it.each(
      [
        REPEATED_AT + 1,
        30,
      ].flatMap((children) =>
        [
          'first',
          'last',
        ].map((from) => ({
          children,
          from,
        })),
      ),
    )(`bring up no warning: $children, answered from the $from on, by two hosts (${kind})`, async ({
      children,
      from,
    }) => {
      const names = Array.from(
        {
          length: children,
        },
        (_, at) => `n${at}`,
      );
      const storage = storageOf(kind);
      const link = faulty(storage, 'is the last of its host');
      const shop = new Shop(link.storage, async ({ harness, ctx }) =>
        (await Promise.all(names.map((name) => harness.run(child, `task ${name}`, ctx)))).join(),
      );
      const pick = (open: ReadonlyArray<HeldCall>) => (from === 'first' ? open[0] : open.at(-1));
      const host = shop.host();
      await send(host);
      expect(await sees(async () => (await host.pending(THREAD)).length === children)).toBe(true);
      const half = Math.floor(children / 2);
      const asked = await answerAll(host, {
        pick,
        atMost: half,
      });
      link.die();
      await leaseElsewhere(storage, 0);
      asked.push(
        ...(await answerAll(shop.host(storage), {
          pick,
          atMost: children,
        })),
      );
      expect(asked).toHaveLength(children);
      expect(shop.runs.toSorted()).toEqual(names.toSorted());
      expect(repeats()).toEqual([]);
    }, 3e4);
  }
});

describe('a question that never finds its answer', () => {
  let input = '';
  const fresh = (): string => input || crypto.randomUUID().slice(0, 8);
  beforeEach(() => {
    input = '';
  });
  const WAITS: Record<string, Code> = {
    'beside an approval that waits': (code) =>
      Promise.all([
        asks(code, 'plan'),
        raw(code, `task ${fresh()}`),
      ]),
    'beside a child that waits': (code) =>
      Promise.all([
        code.harness.run(child, 'task kid', code.ctx),
        raw(code, `task ${fresh()}`),
      ]),
    'of a step with a new id each time': ({ harness, ctx }) =>
      harness.run(
        spawn<ContextData, string, string>({
          id: `child-${fresh()}`,
          child: agent,
        }),
        'task b',
        ctx,
      ),
    'with a new call id each time': async (code) =>
      (
        await asks(code, 'plan', {
          callId: fresh(),
        })
      ).action,
  };
  /** The one that comes back, and not what waits beside it. */
  const theirs = (open: ReadonlyArray<HeldCall>): HeldCall | undefined =>
    open.find(({ name, args }) => name === 'refund' && !JSON.stringify(args).includes('kid')) ??
    open.find(({ args }) => !JSON.stringify(args).includes('kid'));
  const answer = (host: AgentHarness, atMost: number) =>
    answerAll(host, {
      pick: theirs,
      atMost,
    });

  for (const kind of LEASED) {
    for (const where of PLACES) {
      for (const [name, code] of Object.entries(WAITS)) {
        it(`is warned of once, and goes on: ${name}, in ${where} (${kind})`, async () => {
          const shop = new Shop(storageOf(kind), code, where);
          const host = shop.host();
          await send(host);
          // The last run was given an answer that it can still come to, so it does not count.
          expect(await answer(host, REPEATED_AT)).toHaveLength(REPEATED_AT);
          expect(repeats()).toEqual([]);
          expect(await answer(host, 1)).toHaveLength(1);
          const call = theirs(await host.pending(THREAD));
          assert(call);
          expect(repeats()).toHaveLength(1);
          const [text = ''] = repeats();
          expect(text).toContain(`'${call.name}'`);
          expect(text).toContain(`'${call.callId}'`);
          expect(text).toContain(` ${REPEATED_AT} earlier answers about it are not used so far`);
          expect(await answer(host, 2)).toHaveLength(2);
          expect(theirs(await host.pending(THREAD))).toBeDefined();
          expect(repeats()).toHaveLength(1);
          expect(shop.runs).toEqual([]);
          // The next run gives what the one after it gives too, so its answer is used.
          input = 'same';
          await answerAll(host);
          expect(await host.pending(THREAD)).toEqual([]);
          expect(await endOf(host)).toMatch(/refunded|allow/);
          expect(new Set(shop.runs).size).toBe(shop.runs.length);
          expect(repeats()).toHaveLength(1);
        });
      }
    }

    it(`has nothing of the arguments in its warning (${kind})`, async () => {
      const shop = new Shop(storageOf(kind), (at) =>
        asks(at, 'plan', {
          args: {
            secret: `s3cret-${fresh()}`,
          },
        }),
      );
      const host = shop.host();
      await send(host);
      await answer(host, REPEATED_AT + 1);
      expect(repeats()).toHaveLength(1);
      expect(repeats().join()).not.toContain('s3cret');
    });

    it(`counts no call that the approver allows, however often it is made (${kind})`, async () => {
      let allowed = 0;
      const shop = new Shop(storageOf(kind), async (code) => {
        await asks(code, 'plan', {
          callId: fresh(),
        });
        allowed += 1;
        // Each of these has a person asked once, and the code run again.
        for (let nth = 0; nth < 20; nth += 1) {
          await asks(code, 'next', {
            callId: `next-${nth}`,
          });
        }
        return 'done';
      });
      shop.allowed.add('plan');
      const host = shop.host();
      await send(host);
      expect(
        await answerAll(host, {
          atMost: 30,
        }),
      ).toHaveLength(20);
      expect(allowed).toBeGreaterThanOrEqual(20);
      expect(await endOf(host)).toBe('done');
      expect(repeats()).toEqual([]);
    });

    it.each([
      {
        answered: REPEATED_AT,
        warnings: 0,
      },
      {
        answered: REPEATED_AT + 1,
        warnings: 1,
      },
      {
        answered: REPEATED_AT + 2,
        warnings: 1,
      },
    ])(`has $warnings warnings when it is allowed from the answer after $answered on (${kind})`, async ({
      answered,
      warnings,
    }) => {
      const shop = new Shop(storageOf(kind), (at) => raw(at, `task ${fresh()}`));
      const host = shop.host();
      await send(host);
      expect(await answer(host, answered)).toHaveLength(answered);
      shop.allowed.add('refund');
      // The question that was open is answered too, and those that would follow are not asked.
      expect(await answer(host, 5)).toHaveLength(1);
      expect(await endOf(host)).toStartWith('refunded');
      expect(shop.runs).toHaveLength(1);
      expect(repeats()).toHaveLength(warnings);
    });

    it(`goes on at another host, which does not warn again (${kind})`, async () => {
      const storage = storageOf(kind);
      const link = faulty(storage, 'is the last of its host');
      const shop = new Shop(link.storage, (at) => raw(at, `task ${fresh()}`));
      const host = shop.host();
      await send(host);
      await answer(host, REPEATED_AT + 1);
      expect(repeats()).toHaveLength(1);
      link.die();
      await leaseElsewhere(storage, 0);
      const next = shop.host(storage);
      expect(await answer(next, 2)).toHaveLength(2);
      expect(await next.pending(THREAD)).toHaveLength(1);
      expect(repeats()).toHaveLength(1);
      input = 'same';
      await answerAll(next);
      expect(await endOf(next)).toBe('refunded same');
      expect(shop.runs).toEqual([
        'same',
      ]);
    });

    it.each([
      ...PLACES,
    ])(`is warned of once when several come at the same time, in %s (${kind})`, async (where) => {
      const shop = new Shop(
        storageOf(kind),
        (at) =>
          Promise.all(
            NAMES.map((name) =>
              asks(at, 'plan', {
                callId: `${name}-${fresh()}`,
              }),
            ),
          ),
        where,
      );
      const host = shop.host();
      await send(host);
      for (let nth = 0; nth < 4; nth += 1) {
        await answerOpen(host, NAMES.length);
      }
      expect(repeats()).toHaveLength(1);
    });

    it(`is not warned of again once the question that was warned of has gone (${kind})`, async () => {
      let settled = 0;
      const shop = new Shop(storageOf(kind), async (code) => {
        for (const nth of [
          1,
          2,
        ]) {
          await raw(code, `task ${settled >= nth ? `settled-${nth}` : fresh()}`);
        }
        return 'done';
      });
      const host = shop.host();
      await send(host);
      await answer(host, REPEATED_AT + 1);
      expect(repeats()).toHaveLength(1);
      settled = 1;
      await answer(host, 5);
      expect(shop.runs).toEqual([
        'settled-1',
      ]);
      expect(repeats()).toHaveLength(1);
    });

    it(`is not warned of again after it was asked anew before anybody answered it (${kind})`, async () => {
      const storage = storageOf(kind);
      assert(storage);
      let build = 0;
      const deploys = tool({
        name: 'deploy',
        description: 'deploys',
        input: z.object({
          build: z.number(),
        }),
        output: z.string(),
        needsApproval: true,
        execute: async () => 'done',
      });
      let link = faulty(storage, 'is the last of its host');
      /** A new release, which deploys another build. */
      const release = (): AgentHarness => {
        build += 1;
        return new AgentHarness({
          name: 'released',
          params: {},
          agentGraph: inParallel<ContextData, string, string>({
            id: 'both',
            mode: 'all',
            paths: [
              frameworkCast<Flow>(
                invokeTool({
                  id: 'deploy',
                  tool: deploys,
                  args: {
                    build,
                  },
                }),
              ),
              runCode<ContextData, string, string>({
                id: 'beside',
                execute: async (_input, ctx) => {
                  const at = {
                    harness: ctx.harness,
                    ctx: frameworkCast<Context>(ctx),
                  };
                  await asks(at, 'plan', {
                    callId: 'first',
                  });
                  await asks(at, 'plan', {
                    callId: 'second',
                  });
                  return 'ok';
                },
              }),
            ],
            merge: (all) => all.join(),
          }),
          approveToolCall: () => ({
            action: SteeringAction.Hold,
          }),
          environment: {
            storage: {
              adapter: link.storage,
              park: {
                graceMs: 0,
                autoWake: false,
              },
            },
          },
        });
      };
      let host = release();
      await send(host);
      const next = async (name: string): Promise<void> => {
        const find = async () => (await host.pending(THREAD)).find((held) => held.name === name);
        await sees(async () => (await find()) !== undefined);
        await host.waitForIdle();
        const call = await find();
        assert(call);
        link.die();
        await leaseElsewhere(storage, 0);
        link = faulty(storage, 'is the last of its host');
        host = release();
        await say(host, call, 'allow');
        await host.waitForIdle();
      };
      for (let nth = 0; nth < REPEATED_AT; nth += 1) {
        await next('deploy');
      }
      expect(repeats()).toHaveLength(1);
      await next('plan');
      await next('deploy');
      await next('deploy');
      expect(repeats()).toHaveLength(1);
    });
  }
});

describe('children that code starts, each after slow work, with two approvals each', () => {
  const names = Array.from(
    {
      length: REPEATED_AT + 4,
    },
    (_, at) => `n${at}`,
  );
  const ways = PLACES.flatMap((where) =>
    [
      0,
      150,
    ].flatMap((graceMs) =>
      [
        true,
        false,
      ].map((areTogether) => ({
        where,
        graceMs,
        areTogether,
        // With no grace the turn parks before the next one comes.
        gapMs: graceMs === 0 ? 25 : 5,
      })),
    ),
  );
  it.each(ways)('bring no warning when they come in the same order in each run: %j', async ({
    where,
    graceMs,
    areTogether,
    gapMs,
  }) => {
    const shop = new Shop(
      storageOf('swap'),
      async (code) =>
        (
          await Promise.all(
            names.map(async (name, at) => {
              await Bun.sleep(at * gapMs);
              await code.harness.run(child, `task ${name}`, code.ctx);
              return code.harness.run(child, `task ${name}-two`, code.ctx);
            }),
          )
        ).join(),
      where,
    );
    const host = shop.host(shop.storage, undefined, graceMs);
    await send(host);
    await sees(async () => (await host.pending(THREAD)).length === names.length);
    while (shop.runs.length < 2 * names.length) {
      await sees(async () => (await host.pending(THREAD)).length > 0);
      if (areTogether) {
        await answerOpen(host, 1);
      } else {
        await answerAll(host, {
          atMost: 1,
        });
      }
    }
    expect(await endOf(host)).toStartWith('refunded');
    expect(new Set(shop.runs).size).toBe(shop.runs.length);
    expect(repeats()).toEqual([]);
  }, 3e4);

  it.each([
    ...PLACES,
  ])('bring no warning when the first of them is answered last, in %s', async (where) => {
    const shop = new Shop(
      storageOf('swap'),
      async (code) =>
        (
          await Promise.all([
            // Keeps the first run from parking until all have asked.
            code.harness.run(
              runCode<ContextData, string, string>({
                id: 'fetch',
                execute: async () => {
                  await Bun.sleep(names.length * 60);
                  return '';
                },
              }),
              'fetch',
              code.ctx,
            ),
            ...names.map(async (name, at) => {
              await Bun.sleep(at * 50);
              await code.harness.run(child, `task ${name}`, code.ctx);
              return code.harness.run(child, `task ${name}-two`, code.ctx);
            }),
          ])
        ).join(),
      where,
    );
    const host = shop.host(shop.storage, undefined, 20);
    await send(host);
    await sees(async () => (await host.pending(THREAD)).length === names.length);
    await host.waitForIdle();
    const isFirst = ({ args }: HeldCall): boolean => JSON.stringify(args).includes('"n0"');
    for (const call of (await host.pending(THREAD)).filter((open) => !isFirst(open))) {
      await say(host, call, 'allow');
    }
    await host.waitForIdle();
    await answerAll(host, {
      atMost: 2 * names.length,
    });
    expect(shop.runs).toHaveLength(2 * names.length);
    expect(repeats()).toEqual([]);
  }, 3e4);

  it.each([
    ...PLACES,
  ])('bring no warning when a run has all the answers from its start, in %s', async (where) => {
    const storage = storageOf('swap');
    assert(storage);
    const shop = new Shop(
      storage,
      async (code) =>
        (
          await Promise.all(
            names.map(async (name, at) => {
              await Bun.sleep(at * 25);
              await code.harness.run(child, `task ${name}`, code.ctx);
              return code.harness.run(child, `task ${name}-two`, code.ctx);
            }),
          )
        ).join(),
      where,
    );
    const first = shop.host();
    await send(first);
    /** Has all that is open answered on record alone, and then a new host go on with it. */
    const goOn = async (): Promise<void> => {
      await sees(async () => (await first.pending(THREAD)).length === names.length);
      await Bun.sleep(names.length * 25);
      const [key = ''] = (await storage.list('execution:')).filter((at) => at.includes(':held:'));
      const executionId = key.split(':')[1] ?? '';
      const holds = new HeldCalls(storage, Date.now);
      for (const { callId, argsHash } of await first.pending(THREAD)) {
        await holds.resolve(executionId, {
          callId,
          argsHash,
          resolution: {
            action: 'allow',
          },
        });
      }
      await shop.host().wake(THREAD);
    };
    await goOn();
    await sees(() => shop.runs.length === names.length);
    await goOn();
    await sees(() => shop.runs.length === 2 * names.length);
    expect(new Set(shop.runs).size).toBe(shop.runs.length);
    expect(repeats()).toEqual([]);
  }, 3e4);
});

describe('a lasting effect of what code started', () => {
  /** A turn whose code charged under `v1` and was cut, which goes on under `version`. */
  async function goOn({
    by,
    version,
    amounts,
  }: {
    by: 'a step' | 'a model';
    version: string;
    amounts: ReadonlyArray<string>;
  }): Promise<{
    charged: string[];
    host: AgentHarness;
  }> {
    const storage = storageOf('guarded');
    const charged: string[] = [];
    const server = startFakeOpenRouter((input) => {
      const text = JSON.stringify(input);
      const [, amount] = /charge (\d+)/.exec(text) ?? [];
      return text.includes('function_call_output')
        ? [
            {
              type: 'message',
              id: `msg_${amount}`,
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
            called(`c${amount}`, 'charge', {
              amount,
            }),
          ];
    });
    servers.push(server);
    const charge = tool({
      name: 'charge',
      description: 'charge',
      input: z.object({
        amount: z.string(),
      }),
      output: z.string(),
      durable: true,
      execute: async ({ amount }) => {
        charged.push(amount);
        return amount;
      },
    });
    const pays = invokeTool({
      id: 'pays',
      tool: charge,
    });
    const open = ({
      adapter,
      version: of,
      amounts: sums,
      end,
    }: {
      adapter: StorageAdapter;
      version: string;
      amounts: ReadonlyArray<string>;
      end: () => Promise<string>;
    }) =>
      new AgentHarness({
        name: 'charges',
        params: {},
        version: of,
        tools: [
          charge,
        ],
        agentGraph: runCode<ContextData, string, string>({
          id: 'code',
          execute: async (_input, ctx) => {
            const at = {
              harness: ctx.harness,
              ctx: frameworkCast<Context>(ctx),
            };
            for (const amount of sums) {
              await (by === 'a model'
                ? raw(at, `charge ${amount}`)
                : ctx.harness.run(
                    pays,
                    {
                      amount,
                    },
                    ctx,
                  ));
            }
            return end();
          },
        }),
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: server.baseUrl,
        },
        environment: {
          storage: {
            adapter,
          },
        },
      });
    const link = faulty(storage, 'is the last of its host');
    let isThere = false;
    const first = open({
      adapter: link.storage,
      version: 'v1',
      amounts: [
        '1',
        '2',
      ],
      end: () => {
        isThere = true;
        return new Promise<string>(() => undefined);
      },
    });
    await send(first);
    expect(await sees(() => isThere)).toBe(true);
    link.die();
    await leaseElsewhere(storage, 0);
    const host = open({
      adapter: storage,
      version,
      amounts,
      end: async () => 'done',
    });
    await send(host);
    await host.waitForIdle();
    return {
      charged,
      host,
    };
  }

  for (const by of [
    'a step',
    'a model',
  ] as const) {
    it(`is not had again by ${by} that a newer version gives something else`, async () => {
      const { charged, host } = await goOn({
        by,
        version: 'v2',
        amounts: [
          '3',
          '2',
        ],
      });
      expect(await host.listStuckRuns()).toHaveLength(1);
      expect(charged).toEqual([
        '1',
        '2',
      ]);
    });

    it(`is kept by ${by} of a newer version that starts them in another order, and adds one`, async () => {
      const { charged, host } = await goOn({
        by,
        version: 'v2',
        amounts: [
          '2',
          '1',
          '3',
        ],
      });
      expect(await host.listStuckRuns()).toEqual([]);
      expect(await endOf(host)).toBe('done');
      expect(charged).toEqual([
        '1',
        '2',
        '3',
      ]);
    });

    const isHeldUp = by === 'a step' && RULE.holdsForFinished;
    it(`${isHeldUp ? 'stops' : 'does not stop'} a call with other arguments in the same version, by ${by}`, async () => {
      const { charged, host } = await goOn({
        by,
        version: 'v1',
        amounts: [
          '3',
        ],
      });
      if (isHeldUp) {
        expect(await host.listStuckRuns()).toHaveLength(1);
        expect(charged).toEqual([
          '1',
          '2',
        ]);
        return;
      }
      expect(await endOf(host)).toBe('done');
      expect(charged).toEqual([
        '1',
        '2',
        '3',
      ]);
    });
  }
});

describe('a turn that an older release parked, which numbered the steps of code in their order', () => {
  for (const kind of LEASED) {
    it(`goes on with what those steps had (${kind})`, async () => {
      const storage = storageOf(kind);
      const ran: string[] = [];
      const looksUp = runCode<ContextData, string, string>({
        id: 'looks-up',
        execute: async (input) => {
          ran.push(input);
          return `${input} found`;
        },
      });
      const shop = new Shop(storage, async (at) => {
        const found = [
          await at.harness.run(looksUp, 'one', at.ctx),
          await at.harness.run(looksUp, 'two', at.ctx),
        ];
        await asks(at, 'deploy');
        return found.join();
      });
      const older = shop.host();
      await send(older);
      await older.waitForIdle();
      let nth = 0;
      for (const key of (await storage.list('execution:')).toSorted()) {
        const text = JSON.stringify(await storage.get(key));
        if (key.includes(':ledger:') && /looks-up:\w+#0/.test(text)) {
          const name = `looks-up#${nth}`;
          await storage.set(key, JSON.parse(text.replaceAll(/looks-up:\w+#0/g, name)));
          nth += 1;
        }
      }
      expect(nth).toBe(2);
      const host = shop.host();
      await host.wake(THREAD);
      expect(await answerAll(host)).toEqual([
        'deploy {}',
      ]);
      expect(ran).toEqual([
        'one',
        'two',
      ]);
      expect(shop.heard).toBe('one found,two found');
    });
  }
});

describe("a cassette of an older release, which had a step's model calls at one path", () => {
  it('gives two calls that ask the same what it has', async () => {
    const storage = storageOf('swap');
    const code: Code = async (at) =>
      [
        await raw(at, 'say hi'),
        await raw(at, 'say hi'),
      ].join();
    const shop = new Shop(storage, code, 'a step');
    // Its model has nothing to call, and says what it heard.
    const recorded = shop.host(storage, 'record');
    await send(recorded);
    const text = await endOf(recorded);
    for (const key of await storage.list('cassette:')) {
      const tape = z
        .looseObject({
          entries: z.record(z.string(), z.unknown()),
        })
        .safeParse(await storage.get(key)).data;
      if (tape) {
        const entries = Object.entries(tape.entries);
        const older = entries.filter(([path]) => !path.includes('!model'));
        expect(older.length).toBeLessThan(entries.length);
        await storage.set(key, {
          ...tape,
          entries: Object.fromEntries(older),
        });
      }
    }
    for (const key of await storage.list('')) {
      if (!key.startsWith('cassette:')) {
        await storage.delete(key);
      }
    }
    const replayed = shop.host(storage, 'replay');
    await send(replayed);
    expect(await endOf(replayed)).toBe(text);
  });
});

describe('code that asks about what is left, one after the other', () => {
  const todo = Array.from(
    {
      length: REPEATED_AT + 4,
    },
    (_, at) => `n${at}`,
  );
  for (const kind of LEASED) {
    for (const where of PLACES) {
      it(`asks about each once, however many there are, in ${where} (${kind})`, async () => {
        const left = new Set(todo);
        const removed: string[] = [];
        const shop = new Shop(
          storageOf(kind),
          async (code) => {
            for (const name of [
              ...left,
            ]) {
              const { action } = await asks(code, 'remove', {
                args: {
                  name,
                },
                callId: `remove-${name}`,
              });
              if (action === 'allow') {
                removed.push(name);
              }
              left.delete(name);
            }
            return 'clean';
          },
          where,
        );
        const host = shop.host();
        await send(host);
        const asked = await answerAll(host, {
          atMost: todo.length + 2,
        });
        expect(asked).toEqual(
          todo.map(
            (name) =>
              `remove ${JSON.stringify({
                name,
              })}`,
          ),
        );
        expect(removed).toEqual(todo);
        expect(await endOf(host)).toBe('clean');
      });
    }
  }
});

describe('a question that nobody waits for any more', () => {
  for (const kind of LEASED) {
    it(`does not come back while the turn goes on (${kind})`, async () => {
      let ended: string | undefined;
      const impatient = runCode<ContextData, string, string>({
        id: 'impatient',
        execute: async (_input, ctx) => {
          asks(
            {
              harness: ctx.harness,
              ctx: frameworkCast<Context>(ctx),
            },
            'deploy',
          ).catch((error: unknown) => {
            ended = isNoeticError(error) ? error.noeticError.kind : String(error);
          });
          await Bun.sleep(50);
          return 'x';
        },
      });
      const slow = runCode<ContextData, string, string>({
        id: 'slow',
        execute: async () => {
          // Longer than a wait goes without a look at the storage.
          await Bun.sleep(HELD_POLL_MS + 500);
          return 'done';
        },
      });
      const flow = runCode<ContextData, string, string>({
        id: 'both',
        execute: async (input, ctx) => {
          // The slow step keeps the turn from parking as the other one's question is open.
          const [done] = await Promise.all([
            ctx.harness.run(slow, input, ctx),
            ctx.harness.run(impatient, input, ctx),
          ]);
          return done;
        },
      });
      const host = new Shop(storageOf(kind), async () => '', 'a step', flow).host();
      await send(host);
      expect(await sees(() => ended !== undefined, HELD_POLL_MS / 2)).toBe(true);
      const seen = new Set<string>();
      while (host.getStatus(THREAD).kind !== 'idle') {
        for (const { name } of await host.pending(THREAD)) {
          seen.add(name);
        }
        await Bun.sleep(20);
      }
      expect([
        ...seen,
      ]).toEqual([]);
      expect(ended).toBe('cancelled');
      expect(await endOf(host)).toBe('done');
    }, 1e4);
  }
});

describe('a question that comes once its turn is over', () => {
  /** What stops the turn before the question comes. */
  const ENDS: Record<string, (host: AgentHarness, storage: StorageAdapter) => Promise<unknown>> = {
    'its answer': (host) => endOf(host),
    'an abort': (host) => host.abort(THREAD),
    'an interrupt': (host) =>
      host.execute('stop', {
        ...THREAD,
        messageId: 'm-2',
        deliveryMode: 'interrupt',
      }),
    'another host that took its lease': async (_host, storage) => {
      await leaseElsewhere(storage, Date.now() + 1e6);
    },
  };
  const ways = (
    [
      'none',
      'plain',
      ...LEASED,
    ] as const
  ).flatMap((kind) =>
    Object.keys(ENDS)
      .filter((by) => !by.includes('lease') || kind === 'swap' || kind === 'guarded')
      .map((by) => ({
        kind,
        by,
      })),
  );

  it.each(ways)('looks for no answer, and starts no tool, after $by ($kind)', async ({
    kind,
    by,
  }) => {
    const storage = storageOf(kind);
    const isEnding = by === 'its answer';
    let reads = 0;
    const counted = storage && {
      ...storage,
      get: <T>(key: string) => {
        reads += 1;
        return storage.get<T>(key);
      },
    };
    const late = Promise.withResolvers<void>();
    const ended: string[] = [];
    let isIn = false;
    const shop = new Shop(
      counted,
      async (code) => {
        if (isIn) {
          return 'other';
        }
        isIn = true;
        const asked = late.promise.then(() =>
          Promise.allSettled([
            asks(code, 'plan'),
            raw(code, 'task late'),
          ]),
        );
        const told = asked.then((all) => {
          ended.push(...all.map(({ status }) => status));
        });
        await (isEnding ? undefined : told);
        return 'done';
      },
      'a step',
    );
    const host = shop.host();
    await send(host);
    await sees(() => isIn);
    const end = ENDS[by];
    assert(end);
    await Promise.race([
      end(host, storage ?? storageOf('plain')),
      Bun.sleep(200),
    ]);
    reads = 0;
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 10);
    late.resolve();
    await sees(() => ended.length > 0, 1e3);
    await Bun.sleep(300);
    clearInterval(timer);
    expect(ended).toEqual([
      'rejected',
      'rejected',
    ]);
    // The process does other work meanwhile, and nothing goes on looking.
    expect(ticks).toBeGreaterThan(10);
    expect(reads).toBeLessThan(100);
    expect(shop.runs).toEqual([]);
    expect((await host.pending(THREAD)).filter(({ name }) => name === 'plan')).toEqual([]);
  });
});

describe('a step that failed while its question was open', () => {
  const retry = {
    maxAttempts: 2,
    backoff: 'fixed',
    initialDelay: 1,
  } as const;
  /** The step that runs `code`, once more when it fails. */
  const STEPS: Record<string, (code: Code) => Step<ContextData, unknown, string>> = {
    runCode: (code) =>
      runCode({
        id: 'deploy',
        retry,
        execute: async (_input, ctx) =>
          String(
            await code({
              harness: ctx.harness,
              ctx: frameworkCast<Context>(ctx),
            }),
          ),
      }),
    invokeTool: (code) =>
      frameworkCast<Step<ContextData, unknown, string>>(
        invokeTool({
          id: 'deploy',
          execution: {
            retry,
          },
          tool: tool({
            name: 'deployer',
            description: 'deploys',
            input: z.object({}),
            output: z.string(),
            execute: async (_args, at) => String(await code(at)),
          }),
          args: {},
        }),
      ),
  };
  const ways = LEASED.flatMap((kind) =>
    Object.keys(STEPS).map((step) => ({
      kind,
      step,
    })),
  );
  it.each(ways)('keeps its turn from parking while its next try works ($step, $kind)', async ({
    kind,
    step,
  }) => {
    let tries = 0;
    let begun = 0;
    let ended = 0;
    let first: unknown;
    const deploy = STEPS[step]?.(async (at) => {
      tries += 1;
      const answer = asks(at, 'deploy');
      if (tries === 1) {
        answer.catch((error: unknown) => {
          first = error;
        });
        await Bun.sleep(5);
        throw new Error('flaky');
      }
      await answer;
      begun += 1;
      await Bun.sleep(300);
      ended += 1;
      return 'deployed';
    });
    assert(deploy);
    const flow = runCode<ContextData, string, string>({
      id: 'outer',
      execute: async (_input, ctx) => {
        const at = {
          harness: ctx.harness,
          ctx: frameworkCast<Context>(ctx),
        };
        const [deployed] = await Promise.all([
          at.harness.run(deploy, {}, at.ctx),
          asks(at, 'other'),
        ]);
        return deployed;
      },
    });
    // With some grace, as the turn may not park before the first try fails.
    const shop = new Shop(storageOf(kind), async () => '', 'a step', flow);
    const host = shop.host(shop.storage, undefined, 100);
    await send(host);
    await sees(async () => tries === 2 && (await host.pending(THREAD)).length === 2);
    expect(host.getStatus(THREAD).kind).toBe('generating');
    // Nobody waits for the answer of the first try any more, and the question stands.
    expect(isNoeticError(first) && first.noeticError.kind).toBe('cancelled');
    const call = (await host.pending(THREAD)).find(({ name }) => name === 'deploy');
    assert(call);
    await say(host, call, 'allow');
    await sees(() => begun > 0);
    // It works, and the other question is all that the turn could wait for.
    while (ended === 0) {
      expect(host.getStatus(THREAD).kind).not.toBe('idle');
      expect(begun).toBe(1);
      await Bun.sleep(10);
    }
    expect(await answerAll(host)).toEqual([
      'other {}',
    ]);
    expect(begun).toBe(1);
    expect(await endOf(host)).toBe('deployed');
  });
});

describe('an answer that is on record as an earlier release kept it', () => {
  it('is gone with the record that took it over, whose host died before it dropped the old one', async () => {
    const holds = new HeldCalls(storageOf('swap'), Date.now);
    const old = {
      callId: 'plan',
      name: 'plan',
      args: {},
      argsHash: 'hash',
      reason: 'approval',
      place: '/work',
      resolution: {
        action: 'allow',
      },
      answerId: 'answer-1',
    } as const;
    await holds.open('e', old);
    await holds.open('e', {
      ...old,
      callId: 'plan@1',
      taken: true,
      tookOver: true,
    });
    const asked = {
      ...old,
      callId: 'plan@2',
      resolution: undefined,
      answerId: undefined,
    };
    const rest = {
      isUsed: () => false,
      wasAsked: () => false,
      mayWrite: () => true,
      hasMovedOn: false,
      opened: new Set<string>(),
      warned: new Set<string>(),
    };
    // Another call like it cannot have the same answer, now or once the first is done.
    expect(await holds.askedAgain('e', asked, rest)).not.toHaveProperty('taken', true);
    await holds.open('e', old);
    await holds.open('e', {
      ...old,
      callId: 'plan@1',
      taken: true,
      tookOver: true,
    });
    await holds.close('e', 'plan@1', 'cancelled');
    expect((await holds.list('e')).map(({ callId }) => callId)).toEqual([]);
  });

  const HeldSchema = z.looseObject({
    name: z.string(),
    callId: z.string(),
    place: z.string(),
  });
  const OPS = Array.from(
    {
      length: 70,
    },
    (_, at) => at + 1,
  );

  /** What becomes of the answer when the host that takes it over dies as its operation `at` lands. */
  async function dies(kind: (typeof LEASED)[number], at: number): Promise<string> {
    const storage = storageOf(kind);
    const shop = new Shop(storage, async (code) => (await asks(code, 'plan')).action);
    const older = shop.host();
    await send(older);
    await older.waitForIdle();
    for (const key of await storage.list('execution:')) {
      const held = key.includes(':held:')
        ? HeldSchema.safeParse(await storage.get(key)).data
        : null;
      if (held?.name === 'plan') {
        const { round: _round, spot: _spot, ...rest } = held;
        await storage.delete(key);
        await storage.set(key.replace(/:held:.*$/s, ':held:plan'), {
          ...rest,
          callId: 'plan',
          place: held.place.replace(/\/round#\d+\/call:.*$/s, ''),
          resolution: {
            action: 'deny',
          },
          answerId: 'answer-1',
        });
      }
    }
    const link = faulty(storage, 'is the last of its host');
    link.arm(at);
    const next = shop.host(link.storage);
    void next.wake(THREAD).catch(() => undefined);
    await sees(() => link.isHit() || shop.heard !== undefined, 2e3);
    const isHit = link.isHit();
    link.die();
    await leaseElsewhere(storage, 0);
    const host = shop.host();
    await host.wake(THREAD).catch(() => undefined);
    await sees(
      async () => shop.heard !== undefined || (await host.pending(THREAD)).length > 0,
      5e3,
    );
    await host.waitForIdle();
    const open = (await host.pending(THREAD)).length;
    const isLeft = (await storage.list('execution:')).some((key) => key.endsWith(':held:plan'));
    return `${isHit ? 'died' : 'lived'}: ${open > 0 ? 'asked again' : shop.heard}${isLeft ? ', kept' : ''}`;
  }

  for (const kind of LEASED) {
    it(`counts once, wherever the host that takes it over dies (${kind})`, async () => {
      const ends = await Promise.all(OPS.map((at) => dies(kind, at)));
      expect(ends).toContain('died: deny');
      expect(
        [
          ...new Set(ends),
        ].filter((end) => !end.endsWith(': deny')),
      ).toEqual([]);
    }, 3e4);
  }
});

describe('a step whose first try fails after an approval that its code asked for', () => {
  const retry = {
    maxAttempts: 2,
    backoff: 'fixed',
    initialDelay: 1,
  } as const;
  type Pays = (at: Parameters<Code>[0]) => Promise<string>;
  const STEPS: Record<string, (pays: Pays) => Flow> = {
    runCode: (pays) =>
      runCode({
        id: 'pay',
        retry,
        execute: (_input, ctx) =>
          pays({
            harness: ctx.harness,
            ctx: frameworkCast<Context>(ctx),
          }),
      }),
    invokeTool: (pays) =>
      frameworkCast<Flow>(
        invokeTool({
          id: 'pay',
          execution: {
            retry,
          },
          tool: tool({
            name: 'payer',
            description: 'pays',
            input: z.object({}),
            output: z.string(),
            execute: (_args, at) => pays(at),
          }),
          args: {},
        }),
      ),
  };
  const ways = (
    [
      'none',
      'plain',
      ...LEASED,
    ] as const
  ).flatMap((kind) =>
    Object.keys(STEPS).map((step) => ({
      kind,
      step,
    })),
  );

  /** Two turns, each paying `amounts` in its two tries; what a person was asked. */
  async function askedFor(
    { kind, step }: (typeof ways)[number],
    amounts: readonly [
      string,
      string,
    ],
  ): Promise<unknown[]> {
    let tries = 0;
    const flow = STEPS[step]?.(async (at) => {
      const amount = amounts[tries % 2];
      tries += 1;
      const { action } = await asks(at, 'pay', {
        args: {
          amount,
        },
      });
      assert(action === SteeringAction.Allow);
      if (tries % 2 === 1) {
        throw new Error('no money');
      }
      return `paid ${amount}`;
    });
    assert(flow);
    const asked: unknown[] = [];
    const adapter = storageOf(kind);
    const host = new AgentHarness({
      name: 'payer',
      params: {},
      agentGraph: flow,
      ...(adapter && {
        environment: {
          storage: {
            adapter,
          },
        },
      }),
      onHeld: async ({ args }) => {
        asked.push(Object(args).amount);
        return {
          action: 'allow',
        };
      },
    });
    try {
      for (const turn of [
        'first',
        'second',
      ]) {
        await host.execute(turn, THREAD);
        expect(await endOf(host)).toBe(`paid ${amounts[1]}`);
        expect(await host.pending(THREAD)).toEqual([]);
      }
      expect(tries).toBe(4);
      return asked;
    } finally {
      await host.close();
    }
  }

  it.each(
    ways,
  )('keeps the answer for its next try, and for no later turn ($step, $kind)', async (way) => {
    expect(
      await askedFor(way, [
        'one',
        'one',
      ]),
    ).toEqual([
      'one',
      'one',
    ]);
  });

  it.each(
    ways,
  )('asks again when its next try is about something else ($step, $kind)', async (way) => {
    expect(
      await askedFor(way, [
        'one',
        'two',
      ]),
    ).toEqual([
      'one',
      'two',
      'one',
      'two',
    ]);
  });
});

describe('a tool of a model that asks the same in each call', () => {
  it.each([
    'none',
    'plain',
    ...LEASED,
  ] as const)('is asked for each call, also when the calls have one id (%s)', async (kind) => {
    const say = [
      called('c0', 'payer', {}),
      called('c0', 'payer', {}),
      SAYS_DONE,
    ];
    const server = startFakeOpenRouter(() => say.splice(0, 1));
    servers.push(server);
    const holds = new Set<string>();
    let asked = 0;
    const adapter = storageOf(kind);
    const host = new AgentHarness({
      name: 'payer',
      params: {},
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: server.baseUrl,
      },
      agentGraph: callModel({
        id: 'agent',
        model: 'test/model',
        tools: [
          tool({
            name: 'payer',
            description: 'pays',
            input: z.object({}),
            output: z.string(),
            execute: async (_args, at) => {
              const { action } = await asks(at, 'pay');
              return action;
            },
          }),
        ],
      }),
      ...(adapter && {
        environment: {
          storage: {
            adapter,
          },
        },
      }),
      onHeld: async ({ callId }) => {
        asked += 1;
        holds.add(callId);
        return {
          action: 'allow',
        };
      },
    });
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('done');
    expect(asked).toBe(2);
    expect(holds.size).toBe(2);
    await host.close();
  });
});

describe('a question that code left behind, on a harness that keeps no steps', () => {
  /** Asks, and is done without the answer. */
  const leaves: Code = async (at) => {
    asks(at, 'pay').catch(() => undefined);
    await sees(async () => (await open()).includes('pay'));
    return 'left';
  };
  let host: AgentHarness | undefined;
  const open = async (): Promise<string[]> =>
    ((await host?.pending(THREAD)) ?? []).map(({ name }) => name);
  /** What is open before the code is done, and after. */
  const seen: string[][] = [];
  beforeEach(() => {
    seen.length = 0;
  });
  const looks = tool({
    name: 'looks',
    description: 'looks',
    input: z.object({}),
    output: z.string(),
    execute: async () => {
      seen.push(await open());
      return 'looked';
    },
  });
  const pays = tool({
    name: 'payer',
    description: 'pays',
    input: z.object({}),
    output: z.string(),
    execute: async (_args, at) => {
      const left = String(await leaves(at));
      seen.push(await open());
      return left;
    },
  });
  const FLOWS: Record<string, Flow> = {
    'a tool': callModel({
      id: 'agent',
      model: 'test/model',
      tools: [
        pays,
        looks,
      ],
    }),
    'a step': loop<ContextData, string, string>({
      id: 'both',
      steps: [
        frameworkCast<Flow>(
          invokeTool({
            id: 'pays',
            tool: pays,
            args: {},
          }),
        ),
        frameworkCast<Flow>(
          invokeTool({
            id: 'looks',
            tool: looks,
            args: {},
          }),
        ),
      ],
      until: until.maxSteps(1),
    }),
  };

  it.each([
    ...PLACES,
  ])('is withdrawn once that code is done, in %s', async (where) => {
    const say = [
      called('c0', 'payer', {}),
      called('c1', 'looks', {}),
      SAYS_DONE,
    ];
    const server = startFakeOpenRouter(() => say.splice(0, 1));
    servers.push(server);
    host = new AgentHarness({
      name: 'payer',
      params: {},
      agentGraph: FLOWS[where],
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: server.baseUrl,
      },
    });
    await host.execute('go', THREAD);
    await endOf(host);
    expect(seen).toEqual([
      [
        'pay',
      ],
      [],
    ]);
    await host.close();
  });
});
