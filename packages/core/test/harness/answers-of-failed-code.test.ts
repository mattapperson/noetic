/**
 * An answer that a person gives is for the code that runs, not for what an attempt or a run that is
 * over left behind: one approval starts one call (spec 23a § Steps that a tool runs).
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import type {
  AgentHarnessContract,
  Context,
  ContextData,
  RetryPolicy,
  Step,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError, SteeringAction } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { AgentHarnessOpts } from '../../src/harness/harness-options';
import { heldCallsOf, mayWriteHolds } from '../../src/runtime/held-calls';
import { newRun, startFakeOpenRouter, toolCallingAgent } from '../_helpers';
import type { Storage } from './_worker';
import { faulty, gated, leaseElsewhere, STORAGES, storageOf, THREAD } from './_worker';

//#region Helpers

type Flow = Step<ContextData, string, string>;
interface At {
  readonly harness: AgentHarnessContract;
  readonly ctx: Context;
}
type Code = (at: At) => Promise<unknown>;

const KINDS = [
  'runCode',
  'invokeTool',
] as const;
const WAYS = STORAGES.flatMap((kind) =>
  KINDS.map((step) => ({
    kind,
    step,
  })),
);

const cleanups: Array<() => unknown> = [];
beforeEach(() => {
  const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
  cleanups.push(() => warn.mockRestore());
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function hostOf(
  kind: Storage,
  agentGraph: Flow,
  options: Partial<AgentHarnessOpts> = {},
): AgentHarness {
  const adapter = storageOf(kind);
  const host = new AgentHarness({
    name: 'payer',
    params: {},
    agentGraph,
    ...(adapter && {
      environment: {
        storage: {
          adapter,
        },
      },
    }),
    ...options,
  });
  cleanups.push(() => host.close());
  return host;
}

/** A step whose code is `code`. */
function stepOf(kind: (typeof KINDS)[number], code: Code, retry?: RetryPolicy): Flow {
  if (kind === 'runCode') {
    return runCode<ContextData, string, string>({
      id: 'pay',
      retry,
      execute: async (_input, ctx) =>
        String(
          await code({
            harness: ctx.harness,
            ctx: frameworkCast<Context>(ctx),
          }),
        ),
    });
  }
  return frameworkCast<Flow>(
    invokeTool({
      id: 'pay',
      ...(retry && {
        execution: {
          retry,
        },
      }),
      args: {},
      tool: toolOf('payer', code),
    }),
  );
}

const toolOf = (name: string, code: Code, durable?: false) =>
  tool({
    name,
    description: name,
    input: z.object({}),
    output: z.string(),
    execute: async (_args, at) => String(await code(at)),
    ...(durable === false && {
      durable,
    }),
  });

const asks = ({ harness, ctx }: At, name = 'pay') => {
  assert(harness.approve);
  return harness.approve({
    toolName: name,
    toolArgs: {},
    callId: name,
    ctx,
  });
};

const open = async (host: AgentHarness): Promise<string[]> =>
  (await host.pending(THREAD)).map(({ name }) => name);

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

/** Has a person answer the question that is open. */
async function answers(host: AgentHarness, action: 'allow' | 'deny' = 'allow'): Promise<void> {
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
}

const kindOf = (error: unknown): string =>
  isNoeticError(error) ? error.noeticError.kind : String(error);
const endOf = (host: AgentHarness): Promise<string> =>
  host.getAgentResponse(THREAD).then(({ text }) => text, kindOf);

/** The work beside a question, of which that of the first try fails. */
async function failsFirst(nth: number, after?: Promise<unknown>): Promise<void> {
  await after;
  assert(nth > 1, 'flaky');
}

/** Each try asks and then pays. What the tries paid, and what became of the question of each. */
class Payments {
  tries = 0;
  readonly paid: number[] = [];
  readonly ends: string[] = [];

  /** Asks as try `nth`, and pays once a person allowed it. */
  async pay(at: At, nth: number): Promise<void> {
    await asks(at).then(
      ({ action }) => {
        this.ends[nth] = action;
        this.paid.push(nth);
      },
      (error: unknown) => {
        this.ends[nth] = kindOf(error);
      },
    );
  }
}

const said = (output: object): object[] => [
  output,
];
const called = (id: string, name: string): object[] =>
  said({
    type: 'function_call',
    id: `fc_${id}`,
    call_id: id,
    name,
    arguments: '{}',
    status: 'completed',
  });
const DONE = said({
  type: 'message',
  id: 'msg',
  role: 'assistant',
  status: 'completed',
  content: [
    {
      type: 'output_text',
      text: 'done',
      annotations: [],
    },
  ],
});

function modelOf(
  reply: Parameters<typeof startFakeOpenRouter>[0],
): Pick<AgentHarnessOpts, 'callModelDefaults'> {
  const server = startFakeOpenRouter(reply);
  cleanups.push(() => server.stop());
  return {
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: server.baseUrl,
    },
  };
}

//#endregion

describe('one approval, as the code that asked for it fails', () => {
  it.each(WAYS)('pays once in the turn that goes on ($step, $kind)', async ({ kind, step }) => {
    const payments = new Payments();
    const host = hostOf(
      kind,
      stepOf(step, async (at) => {
        payments.tries += 1;
        const nth = payments.tries;
        await Promise.all([
          payments.pay(at, nth),
          failsFirst(
            nth,
            sees(async () => (await open(host)).length > 0 || payments.paid.length > 0),
          ),
        ]);
        return 'paid';
      }),
    );
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('step_failed');
    await sees(() => payments.ends[1] !== undefined);
    expect(payments.ends[1]).toBe('cancelled');
    if (kind === 'none') {
      // Nothing goes on with such a turn, so nothing of it is kept either.
      expect(await open(host)).toEqual([]);
      return;
    }
    await answers(host);
    expect(await endOf(host)).toBe('paid');
    await Bun.sleep(20);
    expect(payments.paid).toEqual([
      2,
    ]);
  });

  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('starts a tool that needs approval once (%s)', async (kind) => {
    const runs: number[] = [];
    let tries = 0;
    const pay = frameworkCast<Flow>(
      invokeTool({
        id: 'pay',
        args: {},
        tool: {
          ...toolOf('pay', async () => {
            runs.push(tries);
            return 'paid';
          }),
          needsApproval: true,
        },
      }),
    );
    const host = hostOf(
      kind,
      runCode<ContextData, string, string>({
        id: 'outer',
        execute: async (_input, ctx) => {
          tries += 1;
          const nth = tries;
          const [paid] = await Promise.all([
            ctx.harness.run(pay, '', ctx),
            failsFirst(
              nth,
              sees(async () => (await open(host)).length > 0 || runs.length > 0),
            ),
          ]);
          return paid;
        },
      }),
    );
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('step_failed');
    await answers(host);
    expect(await endOf(host)).toBe('paid');
    await Bun.sleep(100);
    expect(runs).toEqual([
      2,
    ]);
  });

  it.each(WAYS)('pays once when it comes before the next try ($step, $kind)', async ({
    kind,
    step,
  }) => {
    const payments = new Payments();
    const host = hostOf(
      kind,
      stepOf(
        step,
        async (at) => {
          payments.tries += 1;
          const nth = payments.tries;
          const paying = payments.pay(at, nth);
          if (nth === 1) {
            await sees(async () => (await open(host)).length > 0);
            throw new Error('flaky');
          }
          await paying;
          return 'paid';
        },
        {
          maxAttempts: 2,
          backoff: 'fixed',
          initialDelay: 200,
        },
      ),
    );
    await host.execute('go', THREAD);
    await sees(() => payments.ends[1] !== undefined);
    expect(payments.ends[1]).toBe('cancelled');
    await answers(host);
    expect(payments.tries).toBe(1);
    expect(await endOf(host)).toBe('paid');
    expect(payments.paid).toEqual([
      2,
    ]);
  });

  it.each(WAYS)('pays once when other code runs the step again ($step, $kind)', async ({
    kind,
    step,
  }) => {
    const payments = new Payments();
    const inner = stepOf(step, async (at) => {
      payments.tries += 1;
      const nth = payments.tries;
      const paying = payments.pay(at, nth);
      if (nth === 1) {
        await sees(async () => (await open(host)).length > 0);
        throw new Error('flaky');
      }
      await paying;
      return 'paid';
    });
    const host = hostOf(
      kind,
      runCode<ContextData, string, string>({
        id: 'outer',
        execute: async (_input, ctx) => {
          await ctx.harness.run(inner, '', ctx).catch(() => undefined);
          return ctx.harness.run(inner, '', ctx);
        },
      }),
    );
    await host.execute('go', THREAD);
    await sees(() => payments.tries === 2);
    await answers(host);
    expect(await endOf(host)).toBe('paid');
    expect(payments.ends[1]).toBe('cancelled');
    expect(payments.paid).toEqual([
      2,
    ]);
  });

  /** What a person is asked as the first of two tries fails at once, and what was paid. */
  async function lateFirstTry(
    kind: Storage,
    step: (typeof KINDS)[number],
    asksLate: (payments: Payments, at: At, nth: number) => Promise<unknown>,
  ): Promise<{
    asked: string[];
    payments: Payments;
  }> {
    const payments = new Payments();
    const asked: string[] = [];
    const host = hostOf(
      kind,
      stepOf(
        step,
        async (at) => {
          payments.tries += 1;
          const nth = payments.tries;
          await Promise.all([
            asksLate(payments, at, nth),
            failsFirst(nth),
          ]);
          return 'paid';
        },
        {
          maxAttempts: 2,
          backoff: 'fixed',
          initialDelay: 1,
        },
      ),
      {
        onHeld: async ({ callId }) => {
          asked.push(callId);
          await Bun.sleep(30);
          return {
            action: 'allow',
          };
        },
      },
    );
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('paid');
    await Bun.sleep(20);
    return {
      asked,
      payments,
    };
  }

  it.each(WAYS)('is not asked for, or used, by a try that is over ($step, $kind)', async ({
    kind,
    step,
  }) => {
    // The first try asks only once the second one runs, and before that one asks.
    const { asked, payments } = await lateFirstTry(kind, step, async (made, at, nth) => {
      await Bun.sleep(30);
      await made.pay(at, nth);
    });
    expect(asked).toHaveLength(1);
    expect(payments.ends[1]).toBe('cancelled');
    expect(payments.paid).toEqual([
      2,
    ]);
    // It is asked in the place that it has when no other try asks, where a later run looks for it.
    const alone = await lateFirstTry(kind, step, async (made, at, nth) =>
      nth === 1 ? undefined : made.pay(at, nth),
    );
    expect(asked).toEqual(alone.asked);
  });

  it.each(
    WAYS.flatMap((way) =>
      [
        true,
        false,
      ].map((isSame) => ({
        ...way,
        isSame,
      })),
    ),
  )('is not used by a step that a try that is over starts ($step, $kind, same input: $isSame)', async ({
    kind,
    step,
    isSame,
  }) => {
    const { asked, payments } = await lateFirstTry(kind, step, async (made, at, nth) => {
      await sees(() => nth > 1 || made.tries === 2);
      const inner = runCode<ContextData, string, string>({
        id: 'inner',
        execute: async (_input, ctx) => {
          await made.pay(
            {
              harness: ctx.harness,
              ctx: frameworkCast<Context>(ctx),
            },
            nth,
          );
          return 'paid';
        },
      });
      await at.harness.run(inner, isSame ? '' : String(nth), at.ctx);
    });
    expect(asked).toHaveLength(1);
    // The step does not start, so it does not come to pay.
    expect(payments.ends[1]).toBeUndefined();
    expect(payments.paid).toEqual([
      2,
    ]);
  });
});

describe('an answer that the code of a step without a record had', () => {
  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('is there when that step runs again (%s)', async (kind) => {
    const inner: Flow = {
      ...stepOf('runCode', asks),
      durable: false,
    };
    const flow = runCode<ContextData, string, string>({
      id: 'outer',
      execute: async (_input, ctx) => {
        await ctx.harness.run(inner, '', ctx);
        const { action } = await asks(
          {
            harness: ctx.harness,
            ctx: frameworkCast<Context>(ctx),
          },
          'other',
        );
        return action;
      },
    });
    const storage = storageOf(kind);
    const hostOn = (adapter: typeof storage) =>
      hostOf(kind, flow, {
        environment: {
          storage: {
            adapter,
            park: {
              autoWake: false,
            },
          },
        },
      });
    const link = faulty(storage, 'is the last of its host');
    const first = hostOn(link.storage);
    await first.execute('go', THREAD);
    await sees(async () => (await open(first)).includes('pay'));
    await answers(first);
    await sees(async () => (await open(first)).includes('other'));
    link.die();
    await leaseElsewhere(storage, 0);
    const second = hostOn(storage);
    await second.wake();
    await sees(async () => second.getStatus(THREAD).kind !== 'idle');
    await Bun.sleep(30);
    expect(await open(second)).toEqual([
      'other',
    ]);
    await answers(second);
    expect(await endOf(second)).toBe('allow');
  });
});

describe('what follows a try that worked, after one that failed', () => {
  it.each(WAYS)('may ask a person ($step, $kind)', async ({ kind, step }) => {
    let tries = 0;
    const flow = stepOf(
      step,
      async () => {
        tries += 1;
        await failsFirst(tries);
        return 'paid';
      },
      {
        maxAttempts: 2,
        backoff: 'fixed',
        initialDelay: 1,
      },
    );
    const said: string[] = [];
    const host = hostOf(kind, flow, {
      onHeld: async () => ({
        action: 'allow',
      }),
      hooks: {
        afterStep: async (_step, _output, ctx) => {
          const { action } = await asks({
            harness: ctx.harness,
            ctx: frameworkCast<Context>(ctx),
          });
          said.push(action);
        },
      },
    });
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('paid');
    expect(tries).toBe(2);
    expect(said).toEqual([
      'allow',
    ]);
  });
});

describe('work that code started and does not await yet as it fails', () => {
  const failures: unknown[] = [];
  const note = (error: unknown): void => {
    failures.push(error);
  };
  beforeEach(() => {
    failures.length = 0;
    process.on('unhandledRejection', note);
    cleanups.push(() => process.off('unhandledRejection', note));
  });
  const pay = frameworkCast<Flow>(
    invokeTool({
      id: 'refund',
      args: {},
      tool: tool({
        name: 'refund',
        description: 'refund',
        input: z.object({}),
        output: z.string(),
        needsApproval: true,
        execute: async () => 'refunded',
      }),
    }),
  );

  it.each(WAYS)('fails with nobody to hear ($step, $kind)', async ({ kind, step }) => {
    const flow = stepOf(step, async ({ harness, ctx }) => {
      const paying = harness.run(pay, '', ctx);
      await sees(async () => (await open(host)).length > 0);
      assert(false, 'the lookup beside it failed');
      return paying;
    });
    const host = hostOf(kind, flow);
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('step_failed');
    await Bun.sleep(30);
    expect(failures).toEqual([]);
  });

  it.each(
    WAYS.flatMap((way) =>
      [
        'aborted',
        'parked',
      ].map((how) => ({
        ...way,
        how,
      })),
    ),
  )('fails with nobody to hear when the turn is $how first ($step, $kind)', async ({
    kind,
    step,
    how,
  }) => {
    const flow = stepOf(step, async ({ harness, ctx }) => {
      const paying = harness.run(pay, '', ctx);
      // Work of its own, which outlasts the time that the turn stays live for an answer.
      await Bun.sleep(60);
      return paying;
    });
    const adapter = storageOf(kind);
    const host = hostOf(kind, flow, {
      ...(adapter && {
        environment: {
          storage: {
            adapter,
            park: {
              graceMs: 5,
              autoWake: false,
            },
          },
        },
      }),
    });
    await host.execute('go', THREAD);
    await sees(async () => (await open(host)).length > 0);
    if (how === 'aborted') {
      await host.abort(THREAD);
      await Bun.sleep(80);
      expect(failures).toEqual([]);
      return;
    }
    await Bun.sleep(80);
    await answers(host);
    expect(await endOf(host)).toBe('refunded');
    expect(failures).toEqual([]);
  });

  it.each(WAYS)('fails with nobody to hear when a person refuses it first ($step, $kind)', async ({
    kind,
    step,
  }) => {
    const flow = stepOf(step, async ({ harness, ctx }) => {
      const paying = harness.run(pay, '', ctx);
      await sees(async () => (await open(host)).length > 0);
      await answers(host, 'deny');
      await Bun.sleep(30);
      return paying.catch(() => 'refused');
    });
    const host = hostOf(kind, flow);
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('refused');
    expect(failures).toEqual([]);
  });

  it.each(KINDS)('still fails the code that awaits it (%s)', async (step) => {
    const boom = runCode<ContextData, string, string>({
      id: 'boom',
      execute: () => Promise.reject(new Error('boom')),
    });
    const flow = stepOf(step, async ({ harness, ctx }) =>
      harness.run(boom, '', ctx).catch(() => 'heard'),
    );
    const host = hostOf('swap', flow);
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('heard');
    expect(failures).toEqual([]);
  });

  it('of its own context keeps its question when the run fails', async () => {
    const work = Promise.withResolvers<string>();
    const flow = stepOf('runCode', async ({ harness, ctx }) => {
      const own = harness.createContext({
        parent: ctx,
      });
      harness.run(pay, '', own).then(work.resolve, work.reject);
      await sees(() => asked > 0);
      assert(false, 'the lookup beside it failed');
    });
    let asked = 0;
    const answer = Promise.withResolvers<void>();
    const host = hostOf('none', flow, {
      onHeld: async () => {
        asked += 1;
        await answer.promise;
        return {
          action: 'allow',
        };
      },
    });
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('step_failed');
    answer.resolve();
    expect(await work.promise).toBe('refunded');
  });
});

describe('a turn that is stopped, whose call was answered for other arguments', () => {
  it.each([
    'swap',
    'guarded',
  ] as const)('is not asked about over and over (%s)', async (kind) => {
    const storage = storageOf(kind);
    let asked = 0;
    const release = (build: number, adapter: typeof storage): AgentHarness => {
      const host = new AgentHarness({
        name: 'released',
        params: {},
        agentGraph: frameworkCast<Flow>(
          invokeTool({
            id: 'deploy',
            args: {
              build,
            },
            tool: tool({
              name: 'deploy',
              description: 'deploy',
              input: z.object({
                build: z.number(),
              }),
              output: z.string(),
              needsApproval: true,
              execute: async () => 'deployed',
            }),
          }),
        ),
        approveToolCall: async ({ ctx }) => {
          asked += 1;
          // Without an end to it, the test would never get to its last line.
          assert(asked < 50, 'asked over and over');
          if (build === 2) {
            ctx.abort('stop');
          }
          return {
            action: SteeringAction.Hold,
          };
        },
        environment: {
          storage: {
            adapter,
            park: {
              graceMs: 0,
              autoWake: false,
            },
          },
        },
      });
      cleanups.push(() => host.close());
      return host;
    };
    const link = faulty(storage, 'is the last of its host');
    const first = release(1, link.storage);
    await first.execute('go', THREAD);
    await sees(async () => (await first.pending(THREAD)).length > 0);
    await first.waitForIdle();
    const [call] = await first.pending(THREAD);
    assert(call);
    link.die();
    await leaseElsewhere(storage, 0);
    const second = release(2, storage);
    await second.execute(
      {
        type: 'noetic:decision',
        callId: call.callId,
        argsHash: call.argsHash,
        action: 'allow',
      },
      THREAD,
    );
    await sees(() => asked > 1);
    await second.waitForIdle();
    await Bun.sleep(50);
    expect(asked).toBeLessThan(5);
  });
});

describe('what a run without durable storage asked', () => {
  it('leaves nothing in memory once the run failed', async () => {
    const flow = stepOf('runCode', async (at) => {
      await asks(at);
      throw new Error('no money');
    });
    const host = hostOf('none', flow, {
      onHeld: async () => ({
        action: 'allow',
      }),
    });
    const drops = spyOn(heldCallsOf(host), 'dropAsked');
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('step_failed');
    expect(drops).toHaveBeenCalled();
    const [[id] = []] = drops.mock.calls;
    assert(id);
    expect(await heldCallsOf(host).list(id)).toEqual([]);
  });
});

describe('a question that the code of a finished call left', () => {
  it.each(STORAGES)('is withdrawn with the call of an agent (%s)', async (kind) => {
    const seen: string[][] = [];
    const flow = step.acpAgent<ContextData, string>({
      id: 'acp',
      prompt: 'go',
      agent: toolCallingAgent(
        [
          {
            name: 'payer',
            args: {},
          },
          {
            name: 'looks',
            args: {},
          },
        ],
        newRun(),
      ),
      tools: [
        toolOf('payer', async (at) => {
          asks(at).catch(() => undefined);
          await sees(async () => (await open(host)).length > 0);
          seen.push(await open(host));
          return 'left';
        }),
        toolOf('looks', async () => {
          seen.push(await open(host));
          return 'looked';
        }),
      ],
    });
    const host = hostOf(kind, frameworkCast<Flow>(flow));
    await host.execute('go', THREAD);
    await endOf(host);
    expect(seen).toEqual([
      [
        'pay',
      ],
      [],
    ]);
  });

  it.each(STORAGES)('is withdrawn also when the call keeps no record (%s)', async (kind) => {
    const seen: string[][] = [];
    const say = [
      called('c0', 'payer'),
      called('c1', 'looks'),
      DONE,
    ];
    const host = hostOf(
      kind,
      callModel<ContextData, string, string>({
        id: 'agent',
        model: 'test/model',
        tools: [
          toolOf(
            'payer',
            async (at) => {
              asks(at).catch(() => undefined);
              await sees(async () => (await open(host)).length > 0);
              seen.push(await open(host));
              return 'left';
            },
            false,
          ),
          toolOf('looks', async () => {
            seen.push(await open(host));
            return 'looked';
          }),
        ],
      }),
      modelOf(() => say.shift() ?? DONE),
    );
    await host.execute('go', THREAD);
    expect(await endOf(host)).toBe('done');
    expect(seen).toEqual([
      [
        'pay',
      ],
      [],
    ]);
  });

  it.each([
    'swap',
    'guarded',
  ] as const)('is withdrawn wherever the host dies over it (%s)', async (kind) => {
    const outcomes = await Promise.all(
      Array.from(
        {
          length: 12,
        },
        async (_, at) => {
          const storage = storageOf(kind);
          const link = faulty(storage, 'is the last of its host');
          let isLeft = false;
          let here: AgentHarness;
          const leaves = stepOf('runCode', async (code) => {
            asks(code, 'left').catch(() => undefined);
            await sees(async () => (await open(here)).includes('left'));
            if (!isLeft) {
              isLeft = true;
              link.arm(at + 1);
            }
            return 'left';
          });
          const flow = runCode<ContextData, string, string>({
            id: 'outer',
            execute: async (_input, ctx) => {
              await ctx.harness.run(leaves, '', ctx);
              const { action } = await asks(
                {
                  harness: ctx.harness,
                  ctx: frameworkCast<Context>(ctx),
                },
                'other',
              );
              return action;
            },
          });
          const hostOn = (adapter: typeof storage) =>
            hostOf(kind, flow, {
              environment: {
                storage: {
                  adapter,
                  park: {
                    graceMs: 20,
                    autoWake: false,
                  },
                },
              },
            });
          here = hostOn(link.storage);
          await here.execute('go', THREAD).catch(() => undefined);
          await sees(() => link.isHit(), 1e3);
          if (!link.isHit()) {
            return undefined;
          }
          link.die();
          await leaseElsewhere(storage, 0);
          here = hostOn(storage);
          await here.wake();
          await sees(async () => (await open(here)).includes('other'));
          return open(here);
        },
      ),
    );
    const hit = outcomes.filter((left) => left !== undefined);
    expect(hit.length).toBeGreaterThan(4);
    for (const left of hit) {
      expect(left).toEqual([
        'other',
      ]);
    }
  }, 15e3);
});

describe('two model steps side by side, whose models give their calls one id', () => {
  it.each(
    STORAGES.flatMap((kind) =>
      [
        true,
        false,
      ].map((isSame) => ({
        kind,
        isSame,
      })),
    ),
  )('need an approval each ($kind, same arguments: $isSame)', async ({ kind, isSame }) => {
    const ran: string[] = [];
    let calls = 0;
    const model = (id: string) =>
      callModel<ContextData, string, string>({
        id,
        model: 'test/model',
        tools: [
          tool({
            name: 'pay',
            description: 'pays',
            input: z.object({
              to: z.string(),
            }),
            output: z.string(),
            needsApproval: true,
            execute: async ({ to }) => {
              ran.push(to);
              return 'paid';
            },
          }),
        ],
      });
    const host = hostOf(
      kind,
      frameworkCast<Flow>(
        inParallel<ContextData, string, string>({
          id: 'both',
          mode: 'all',
          paths: [
            model('a'),
            model('b'),
          ],
          merge: (texts: string[]) => texts.join(),
        }),
      ),
      modelOf((input) => {
        if (JSON.stringify(input).includes('function_call_output')) {
          return DONE;
        }
        calls += 1;
        return said({
          type: 'function_call',
          id: 'fc_0',
          call_id: 'pay:0',
          name: 'pay',
          arguments: JSON.stringify({
            to: isSame ? 'one' : `p${calls}`,
          }),
          status: 'completed',
        });
      }),
    );
    await host.execute('go', THREAD);
    await sees(async () => (await open(host)).length === 2);
    await answers(host);
    await sees(() => ran.length > 0);
    await Bun.sleep(30);
    expect(ran).toHaveLength(1);
    expect(await open(host)).toHaveLength(1);
    await answers(host);
    expect(await endOf(host)).toBe('done,done');
    expect(ran).toHaveLength(2);
  });
});

describe('code that asks once its host lost the lease', () => {
  it.each([
    'own',
    'other',
  ])('is told at once, and looks no further (%s)', async (again) => {
    const base = storageOf('swap');
    let reads: number | undefined;
    const storage = gated(base, async (key) => {
      if (reads !== undefined && key.includes(':held:')) {
        reads += 1;
        // It would go round without end, and let nothing else run.
        assert(reads < 1e3);
      }
    });
    const second = Promise.withResolvers<string>();
    const flow = runCode<ContextData, string, string>({
      id: 'code',
      execute: async (_input, ctx) => {
        const at = {
          harness: ctx.harness,
          ctx: frameworkCast<Context>(ctx),
        };
        await asks(at, 'own');
        await leaseElsewhere(base);
        await sees(() => !mayWriteHolds(at.ctx));
        reads = 0;
        second.resolve(await asks(at, again).then(({ action }) => action, kindOf));
        return 'end';
      },
    });
    const host = hostOf('swap', flow, {
      environment: {
        storage: {
          adapter: storage,
          lease: {
            ttlMs: 300,
          },
        },
      },
    });
    await host.execute('go', THREAD);
    await sees(async () => (await open(host)).length > 0);
    await answers(host);
    expect(await second.promise).toBe('cancelled');
  });
});
