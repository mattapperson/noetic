/**
 * What an approver asks a person itself is a question of its own. It outlives the host and a park,
 * is asked once, and is no answer to the call the approver was asked about (spec 08 § Held tool
 * calls).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  AcpAgent,
  AcpClientHost,
  AcpSession,
  AcpTurnResult,
  Context,
  ContextData,
  HeldCall,
  Step,
  StepAcpAgent,
  StorageAdapter,
} from '@noetic-tools/types';
import { frameworkCast, isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { AgentHarnessOpts } from '../../src/harness/harness-options';
import {
  INTERRUPT_REASON,
  PARK_REASON,
  RACE_LOST_ABORT,
  TURN_CUT_ABORT,
  TURN_ENDED_ABORT,
} from '../../src/runtime/durable/parking';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import type { Storage } from './_worker';
import { STORAGES, storageOf, THREAD, waitingAt } from './_worker';

//#region Fixtures

type Flow = Step<ContextData, string, string>;
type Approver = NonNullable<AgentHarnessOpts['approveToolCall']>;

const open: AgentHarness[] = [];
const servers: FakeOpenRouter[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

async function ask(ctx: Context<ContextData>, toolName: string, callId = 'own'): Promise<string> {
  assert(ctx.harness.approve);
  const { action } = await ctx.harness.approve({
    toolName,
    toolArgs: 'x',
    callId,
    ctx,
  });
  return action;
}

const payTool = (pay: () => Promise<string>) =>
  tool({
    name: 'pay',
    description: 'Pays',
    input: z.string(),
    output: z.string(),
    needsApproval: true,
    execute: pay,
  });

/** What asks whether it may `pay`, each time under the id `own`, or that of its step. */
const FLOWS: Record<string, (pay: () => Promise<string>) => Flow> = {
  runCode: (pay) =>
    runCode({
      id: 'a',
      execute: async (_input, ctx) => ((await ask(ctx, 'pay')) === 'allow' ? pay() : 'refused'),
    }),
  invokeTool: (pay) =>
    invokeTool({
      id: 'a',
      tool: payTool(pay),
    }),
  model: (pay) =>
    callModel({
      id: 'a',
      model: 'test/model',
      tools: [
        payTool(pay),
      ],
    }),
};

const CALLED = {
  name: 'pay',
  arguments: '"x"',
};

/**
 * Calls `pay` in this many rounds, `atOnce` times in each and always under the same ids, then says what
 * the calls came to.
 */
const paying =
  (rounds: number, called = CALLED, atOnce = 1) =>
  (input: ReadonlyArray<unknown>): unknown[] => {
    const outputs = input.flatMap((item) => {
      const { data } = z
        .object({
          type: z.literal('function_call_output'),
          output: z.string(),
        })
        .safeParse(item);
      return data
        ? [
            data.output,
          ]
        : [];
    });
    return outputs.length < rounds * atOnce
      ? Array.from(
          {
            length: atOnce,
          },
          (_, at) => ({
            type: 'function_call',
            id: `fc_${outputs.length + at}`,
            call_id: at === 0 ? 'own' : `own-${at}`,
            ...called,
            status: 'completed',
          }),
        )
      : [
          {
            type: 'message',
            id: 'm',
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: outputs.join(' '),
                annotations: [],
              },
            ],
          },
        ];
  };

interface HostOptions
  extends Pick<AgentHarnessOpts, 'approveToolCall' | 'cassette' | 'contextLayers' | 'connections'> {
  readonly called?: typeof CALLED;
  readonly graceMs?: number;
  readonly rounds?: number;
  readonly atOnce?: number;
}

function hostOn(
  flow: Flow,
  storage: StorageAdapter | undefined,
  { graceMs = 6e4, rounds = 1, atOnce, called, cassette, ...rest }: HostOptions,
): AgentHarness {
  const server = startFakeOpenRouter(paying(rounds, called, atOnce));
  servers.push(server);
  const host = new AgentHarness({
    name: 'asks',
    params: {},
    agentGraph: flow,
    ...rest,
    cassette,
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: server.baseUrl,
    },
    environment: {
      storage: {
        adapter: storage,
        ...(cassette === undefined && {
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

async function until(isSo: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 1000; i += 1) {
    if (await isSo()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error('it did not come to that');
}

async function question(host: AgentHarness): Promise<HeldCall> {
  let found: HeldCall | undefined;
  await until(async () => {
    [found] = await host.pending(THREAD);
    return found !== undefined;
  });
  assert(found);
  return found;
}

const decide = (
  host: AgentHarness,
  { callId, questionId }: HeldCall,
  said: string,
): Promise<void> =>
  host.execute(
    {
      type: 'noetic:decision',
      callId,
      questionId,
      action: said === 'allow' ? 'allow' : 'deny',
    },
    THREAD,
  );
const allow = (host: AgentHarness, call: HeldCall): Promise<void> => decide(host, call, 'allow');

const parks = (host: AgentHarness): Promise<void> =>
  until(async () => (await host.getStoredThread(THREAD.threadId))?.turn?.parked !== undefined);

/** What another host finds once this one has died: its storage, with no lease on it. */
async function leftIn(storage: StorageAdapter): Promise<StorageAdapter> {
  const left = storageOf('swap');
  for (const key of await storage.list('')) {
    if (!key.includes('lease')) {
      await left.set(key, structuredClone(await storage.get(key)));
    }
  }
  return left;
}

/** Leaves it to the manager, who is asked under `id`, or under the id of the call. */
const passesOn =
  (id: string | undefined, asked: string[] = []): Approver =>
  async ({ toolName, toolArgs, callId, ctx }) => {
    asked.push(toolName);
    if (toolName === 'manager') {
      return {
        action: 'hold',
      };
    }
    assert(ctx.harness.approve && callId !== undefined);
    return ctx.harness.approve({
      toolName: 'manager',
      toolArgs,
      callId: id ?? callId,
      ctx,
    });
  };

/** Asks a person the very question it was asked, and refuses whatever they say. */
function refusesAnyway(refuse: () => void = () => undefined): Approver {
  let isAsking = false;
  return async ({ toolName, toolArgs, callId, ctx }) => {
    if (isAsking) {
      return {
        action: 'hold',
      };
    }
    isAsking = true;
    try {
      assert(ctx.harness.approve && callId !== undefined);
      await ctx.harness.approve({
        toolName,
        toolArgs,
        callId,
        ctx,
      });
    } finally {
      isAsking = false;
    }
    refuse();
    return {
      action: 'deny',
      guidance: 'policy',
    };
  };
}

//#endregion

const cells = Object.keys(FLOWS).flatMap((kind) =>
  [
    undefined,
    'mgr',
  ].map((id) => ({
    kind,
    id,
  })),
);

describe('a question that an approver passes on', () => {
  it.each(cells)('waits while the turn is parked, and its answer counts: %j', async ({
    kind,
    id,
  }) => {
    const storage = storageOf('swap');
    const make = FLOWS[kind];
    assert(make);
    let paid = 0;
    const flow = (): Flow =>
      make(async () => {
        paid += 1;
        return 'paid';
      });
    const first = hostOn(flow(), storage, {
      approveToolCall: passesOn(id),
      graceMs: 20,
    });
    await first.execute('go', THREAD);
    await question(first);
    await parks(first);
    await first.close();
    const asked: string[] = [];
    const second = hostOn(flow(), storage, {
      approveToolCall: passesOn(id, asked),
    });
    const call = await question(second);
    expect(call.name).toBe('manager');
    await allow(second, call);
    await second.waitForIdle();
    expect((await second.getAgentResponse(THREAD)).text).toBe('paid');
    expect(paid).toBe(1);
    // The approver is asked again. The person is not.
    expect(asked).toEqual([
      'pay',
    ]);
    expect(await second.pending(THREAD)).toEqual([]);
  });

  it.each(cells)('is not asked again when the host dies after the answer: %j', async ({
    kind,
    id,
  }) => {
    const storage = storageOf('swap');
    const make = FLOWS[kind];
    assert(make);
    const isPaying = Promise.withResolvers<void>();
    const never = Promise.withResolvers<string>();
    const first = hostOn(
      make(async () => {
        isPaying.resolve();
        return never.promise;
      }),
      storage,
      {
        approveToolCall: passesOn(id),
      },
    );
    await first.execute('go', THREAD);
    await allow(first, await question(first));
    await isPaying.promise;
    const asked: string[] = [];
    const second = hostOn(
      make(async () => 'paid'),
      await leftIn(storage),
      {
        approveToolCall: passesOn(id, asked),
      },
    );
    await second.wake(THREAD);
    await second.waitForIdle();
    expect((await second.getAgentResponse(THREAD)).text).toBe('paid');
    expect(asked).not.toContain('manager');
    never.resolve('late');
  });

  it.each(
    Object.keys(FLOWS).flatMap((kind) =>
      [
        'live',
        'parked',
        'dead',
      ].map((how) => ({
        kind,
        how,
      })),
    ),
  )('is no answer to the call itself, which the approver still refuses: %j', async ({
    kind,
    how,
  }) => {
    const storage = storageOf('swap');
    const make = FLOWS[kind];
    assert(make);
    let paid = 0;
    const refused = Promise.withResolvers<void>();
    const flow = (): Flow =>
      make(async () => {
        paid += 1;
        return 'paid';
      });
    let host = hostOn(flow(), storage, {
      approveToolCall: refusesAnyway(refused.resolve),
      graceMs: how === 'parked' ? 20 : 6e4,
    });
    await host.execute('go', THREAD);
    await question(host);
    if (how === 'parked') {
      await parks(host);
      await host.close();
      host = hostOn(flow(), storage, {
        approveToolCall: refusesAnyway(refused.resolve),
      });
    }
    if (how === 'dead') {
      host = hostOn(flow(), await leftIn(storage), {
        approveToolCall: refusesAnyway(refused.resolve),
      });
    }
    await allow(host, await question(host));
    await refused.promise;
    await Bun.sleep(20);
    expect(paid).toBe(0);
    expect(await host.pending(THREAD)).toEqual([]);
  });

  it('is asked in each round of a model that gives its calls one id, also after a host died', async () => {
    const storage = storageOf('swap');
    let paid = 0;
    const isAgain = Promise.withResolvers<void>();
    const never = Promise.withResolvers<string>();
    const flow = (): Flow =>
      FLOWS.model?.(async () => {
        paid += 1;
        return 'paid';
      }) ?? assert.fail();
    const first = hostOn(flow(), storage, {
      approveToolCall: async (call) => {
        if (paid === 1 && call.toolName === 'pay') {
          isAgain.resolve();
          await never.promise;
        }
        return passesOn('mgr')(call);
      },
      rounds: 2,
    });
    await first.execute('go', THREAD);
    await allow(first, await question(first));
    await isAgain.promise;
    const second = hostOn(flow(), await leftIn(storage), {
      approveToolCall: passesOn('mgr'),
      rounds: 2,
    });
    await second.wake(THREAD);
    const call = await question(second);
    expect(paid).toBe(1);
    await allow(second, call);
    await second.waitForIdle();
    expect((await second.getAgentResponse(THREAD)).text).toBe('paid paid');
    never.resolve('');
  });

  it('is refused once its approver is done, and takes no place of the call it was asked about', async () => {
    let late: Promise<unknown> | undefined;
    const host = hostOn(FLOWS.runCode?.(async () => 'paid') ?? assert.fail(), storageOf('swap'), {
      approveToolCall: async ({ toolName, ctx }) => {
        if (toolName === 'pay') {
          late = Bun.sleep(10).then(() => ask(ctx, 'audit').catch(() => 'cut'));
        }
        return {
          action: 'hold',
        };
      },
    });
    await host.execute('go', THREAD);
    const first = await question(host);
    await until(() => late !== undefined);
    expect(await late).toBe('cut');
    expect(await host.pending(THREAD)).toEqual([
      first,
    ]);
    await allow(host, first);
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).text).toBe('paid');
  });

  it.each(
    Object.keys(FLOWS).flatMap((kind) =>
      [
        'allow',
        'deny',
      ].map((said) => ({
        kind,
        said,
      })),
    ),
  )('is asked once, though the turn parks as the approver goes on to ask another: %j', async ({
    kind,
    said,
  }) => {
    const host = hostOn(FLOWS[kind]?.(async () => 'paid') ?? assert.fail(), storageOf('swap'), {
      graceMs: 20,
      approveToolCall: async ({ toolName, callId, ctx }) => {
        if (toolName !== 'pay') {
          return {
            action: 'hold',
          };
        }
        // The director has the last word, whatever the manager says.
        const manager = await ask(ctx, 'manager', callId);
        return {
          action:
            manager === said && (await ask(ctx, 'director', callId)) === 'allow' ? 'allow' : 'deny',
        };
      },
    });
    await host.execute('go', THREAD);
    const shown: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const call = await question(host);
      await parks(host);
      shown.push(call.name);
      await decide(host, call, call.name === 'manager' ? said : 'allow');
      await until(async () => (await host.pending(THREAD))[0]?.questionId !== call.questionId);
    }
    await host.waitForIdle();
    expect(shown).toEqual([
      'manager',
      'director',
    ]);
    expect((await host.getAgentResponse(THREAD)).text).toBe('paid');
  });

  it.each(
    Object.keys(FLOWS),
  )('is withdrawn once the approver has what it needs (%s)', async (kind) => {
    const isPaying = Promise.withResolvers<void>();
    const paid = Promise.withResolvers<string>();
    const host = hostOn(
      FLOWS[kind]?.(() => {
        isPaying.resolve();
        return paid.promise;
      }) ?? assert.fail(),
      storageOf('swap'),
      {
        approveToolCall: async ({ toolName, ctx }) => {
          if (toolName !== 'pay') {
            return {
              action: 'hold',
            };
          }
          await Promise.race([
            ask(ctx, 'ann'),
            ask(ctx, 'bob'),
          ]);
          return {
            action: 'allow',
          };
        },
      },
    );
    await host.execute('go', THREAD);
    await until(async () => (await host.pending(THREAD)).length === 2);
    const [one, other] = await host.pending(THREAD);
    assert(one && other);
    await allow(host, one);
    await isPaying.promise;
    expect(await host.pending(THREAD)).toEqual([]);
    await expect(allow(host, other)).rejects.toThrow('held');
    paid.resolve('paid');
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).text).toBe('paid');
  });

  it.each([
    undefined,
    'mgr',
  ])('lets the turn park, with a call beside it that waits (%s)', async (id) => {
    const one = (name: string): Flow =>
      runCode({
        id: name,
        execute: async (_input, ctx) => ask(ctx, 'pay'),
      });
    const host = hostOn(
      inParallel({
        id: 'graph',
        mode: 'settle',
        paths: [
          one('ann'),
          one('bob'),
        ],
        merge: () => 'over',
      }),
      storageOf('swap'),
      {
        approveToolCall: passesOn(id),
        graceMs: 20,
      },
    );
    await host.execute('go', THREAD);
    await parks(host);
    expect((await question(host)).name).toBe('manager');
  });

  it('does not wait for a call whose approver asks under the id of this one', async () => {
    const other: Record<string, string> = {
      ann: 'bob',
      bob: 'ann',
    };
    const one = (name: string): Flow =>
      runCode({
        id: name,
        execute: async (_input, ctx) => ask(ctx, 'pay', name),
      });
    const host = hostOn(
      inParallel({
        id: 'graph',
        mode: 'settle',
        paths: [
          one('ann'),
          one('bob'),
        ],
        merge: (results) =>
          results.map((path) => (path.status === 'fulfilled' ? path.value : path.status)).join(' '),
      }),
      storageOf('swap'),
      {
        approveToolCall: async (call) => {
          if (call.toolName === 'pay') {
            await Bun.sleep(5);
          }
          return passesOn(other[call.callId ?? ''])(call);
        },
      },
    );
    await host.execute('go', THREAD);
    await until(async () => (await host.pending(THREAD)).length === 2);
    for (const call of await host.pending(THREAD)) {
      await allow(host, call);
    }
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).text).toBe('allow allow');
  });

  it.each([
    'passes it on under the same id',
    'asks twice under one id',
  ])('replays from a strict cassette when it %s', async (how) => {
    const storage = storageOf('swap');
    const twice: Flow = runCode({
      id: 'a',
      execute: async (_input, ctx) => `${await ask(ctx, 'one')} ${await ask(ctx, 'two')}`,
    });
    const isTwice = how.startsWith('asks');
    const run = async (cassette: AgentHarnessOpts['cassette']): Promise<string> => {
      const host = hostOn(
        isTwice ? twice : (FLOWS.runCode?.(async () => 'paid') ?? assert.fail()),
        storage,
        {
          approveToolCall: isTwice
            ? async () => ({
                action: 'allow',
              })
            : passesOn(undefined),
          cassette,
        },
      );
      await host.execute('go', THREAD);
      if (!isTwice) {
        await allow(host, await question(host));
      }
      return (await host.getAgentResponse(THREAD)).text;
    };
    const recorded = await run(true);
    expect(recorded).toBe(isTwice ? 'allow allow' : 'paid');
    expect(
      await run({
        strict: true,
      }),
    ).toBe(recorded);
  });
});

describe('an approver that is stopped', () => {
  it('by an interrupt leaves the model what its other calls gave', async () => {
    const isAsked = Promise.withResolvers<void>();
    const never = Promise.withResolvers<void>();
    const inputs: string[] = [];
    let paid = 0;
    const server = startFakeOpenRouter((input) => {
      inputs.push(JSON.stringify(input));
      return inputs.length > 1
        ? [
            {
              type: 'message',
              id: 'm',
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'ok',
                  annotations: [],
                },
              ],
            },
          ]
        : [
            'free',
            'pay',
          ].map((name) => ({
            type: 'function_call',
            id: `fc_${name}`,
            call_id: `call_${name}`,
            name,
            arguments: '"x"',
            status: 'completed',
          }));
    });
    servers.push(server);
    const isDone = Promise.withResolvers<void>();
    const host = new AgentHarness({
      name: 'asks',
      params: {},
      agentGraph: callModel({
        id: 'a',
        model: 'test/model',
        tools: [
          tool({
            name: 'free',
            description: 'Needs nobody',
            input: z.string(),
            output: z.string(),
            execute: async () => {
              isDone.resolve();
              return 'FREE';
            },
          }),
          payTool(async () => {
            paid += 1;
            return 'paid';
          }),
        ],
      }),
      approveToolCall: async ({ ctx }) => {
        isAsked.resolve();
        await Promise.race([
          never.promise,
          until(() => ctx.aborted === true),
        ]);
        throw new Error('stopped');
      },
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: server.baseUrl,
      },
    });
    open.push(host);
    await host.execute('go', THREAD);
    await Promise.all([
      isAsked.promise,
      isDone.promise,
    ]);
    await Bun.sleep(10);
    await host.execute('stop', {
      ...THREAD,
      deliveryMode: 'interrupt',
    });
    await until(() => inputs.length === 2);
    expect(inputs[1]).toContain('FREE');
    expect(paid).toBe(0);
  });
});

describe('a step that is tried again', () => {
  it('uses its approval up as it fails, also when the host dies before the next try', async () => {
    const storage = storageOf('swap');
    const failed = Promise.withResolvers<void>();
    const paid: string[] = [];
    const flow = (pay: () => Promise<string>): Flow => ({
      ...invokeTool<ContextData, string, string>({
        id: 'a',
        tool: payTool(pay),
      }),
      execution: {
        retry: {
          maxAttempts: 2,
          initialDelay: 500,
          backoff: 'fixed',
        },
      },
    });
    const first = hostOn(
      flow(async () => {
        failed.resolve();
        throw new Error('no money');
      }),
      storage,
      {
        approveToolCall: undefined,
      },
    );
    await first.execute('go', THREAD);
    await allow(first, await question(first));
    await failed.promise;
    await Bun.sleep(50);
    const second = hostOn(
      flow(async () => {
        paid.push('second');
        return 'paid';
      }),
      await leftIn(storage),
      {
        approveToolCall: undefined,
      },
    );
    await second.wake(THREAD);
    const call = await question(second);
    expect(paid).toEqual([]);
    await allow(second, call);
    await second.waitForIdle();
    expect(paid).toEqual([
      'second',
    ]);
  });

  it('finds its answer after a park, though its failed try left an approver hanging', async () => {
    let tries = 0;
    let asked = 0;
    const flow = () =>
      runCode({
        id: 'a',
        execution: {
          retry: {
            maxAttempts: 2,
            initialDelay: 0,
            backoff: 'fixed',
          },
        },
        execute: async (_input, ctx) => {
          tries += 1;
          const answer = ask(ctx, 'pay');
          return tries > 1
            ? answer
            : Promise.race([
                answer,
                Bun.sleep(10).then(() => {
                  throw new Error('too slow');
                }),
              ]);
        },
      });
    const approveToolCall: Approver = async () => {
      asked += 1;
      if (asked === 1) {
        await new Promise(() => {});
      }
      return {
        action: 'hold',
      };
    };
    const storage = storageOf('swap');
    const first = hostOn(flow(), storage, {
      approveToolCall,
    });
    await first.execute('go', THREAD);
    const call = await question(first);
    const second = hostOn(flow(), await leftIn(storage), {
      approveToolCall,
    });
    await allow(second, call);
    await second.wake(THREAD);
    await second.waitForIdle();
    expect((await second.getAgentResponse(THREAD)).text).toBe('allow');
    expect(asked).toBe(2);
  });

  it('does not wait for an approver that its failed try left hanging', async () => {
    const never = Promise.withResolvers<void>();
    let asked = 0;
    const host = hostOn(
      runCode({
        id: 'a',
        execution: {
          retry: {
            maxAttempts: 2,
            initialDelay: 0,
            backoff: 'fixed',
          },
        },
        execute: async (_input, ctx) =>
          Promise.race([
            ask(ctx, 'pay'),
            Bun.sleep(50).then(() => {
              throw new Error('too slow');
            }),
          ]),
      }),
      storageOf('swap'),
      {
        approveToolCall: async () => {
          asked += 1;
          if (asked === 1) {
            await never.promise;
          }
          return {
            action: 'allow',
          };
        },
      },
    );
    await host.execute('go', THREAD);
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).text).toBe('allow');
    expect(asked).toBe(2);
    never.resolve();
  });
});

//#region Every way to ask, whatever happens to the turn

type Ask = (whom: string) => Promise<string>;
const isYes = (said: string): boolean => said === 'allow';

type Decide = (ask: Ask) => Promise<boolean>;

/** Everything that asks for approval of a call. Each makes one call, which pays. */
interface Caller extends Pick<HostOptions, 'called' | 'contextLayers' | 'connections'> {
  readonly flow: Flow;
}
type MakeCaller = (pay: () => Promise<string>, decide: Decide) => Caller;

const freeTool = (pay: () => Promise<string>) => ({
  ...payTool(pay),
  needsApproval: false,
});

/** A layer that decides about each call: `allows` is given what asks through the approval seam. */
const gate = (allows: (ask: Ask) => Promise<boolean>): Pick<Caller, 'contextLayers'> => ({
  contextLayers: [
    {
      id: 'gate',
      slot: 1,
      scope: 'thread',
      timeouts: {
        beforeToolCall: 6e4,
      },
      onBeforeToolCallError: 'deny',
      hooks: {
        beforeToolCall: async ({ ctx }) => ({
          decision: {
            action: (await allows(async (toolName) => {
              assert(ctx.approve);
              const { action } = await ctx.approve({
                toolName,
                toolArgs: 'x',
                // The same for every call, so nothing but its place tells what it is about.
                callId: 'gate',
              });
              return action;
            }))
              ? 'allow'
              : 'deny',
          },
        }),
      },
    },
  ],
});

const bank = (pay: () => Promise<string>): Pick<Caller, 'connections'> => ({
  connections: {
    bank: {
      provider: createInMemoryConnection({
        operations: {
          pay: {
            inputSchema: {
              type: 'object',
            },
            run: pay,
          },
        },
      }),
      policy: {
        approve: [
          'pay',
        ],
      },
    },
  },
});

/**
 * An agent whose turn is `work`, given its host. It outlives that when it `isKept`: a keeper has the next
 * host collect the turn, and asks it again.
 */
function agentThat(work: (host: AcpClientHost) => Promise<string>, isKept = true): AcpAgent {
  return {
    specificationVersion: 'acp-v1',
    agentId: 'fake',
    async connect({ host, reattach }) {
      const turn = async (): Promise<AcpTurnResult> => ({
        stopReason: 'end_turn',
        items: [],
        text: await work(host),
      });
      const session: AcpSession = {
        sessionId: 'root',
        availableCommands: [],
        prompt: turn,
        cancel: async () => {},
        setMode: async () => {},
        setModel: async () => {},
      };
      return {
        agentCapabilities: {},
        authMethods: [],
        protocolVersion: 1,
        fingerprintFor: () => 'fake',
        ...(isKept && {
          reattach: {
            kind: 'test-keeper',
            address: 'kept',
          },
        }),
        authenticate: async () => {},
        newSession: async () => session,
        loadSession: async () => session,
        ...(reattach && {
          attachSession: async () => ({
            ...session,
            resumeTurn: async ({ promptId }) => ({
              ...(await turn()),
              promptId,
            }),
          }),
        }),
        close: async () => {},
        detach: async () => {},
      };
    },
  };
}

/** Makes the call again, as another one, when it failed. */
async function untilPaid(call: (toolCallId: string) => Promise<string>): Promise<string> {
  const first = await call('c1').catch(() => undefined);
  return first === undefined || first.includes('closed') ? call('c2') : first;
}

async function permission(
  host: AcpClientHost,
  title: string,
  {
    toolCallId,
    rawInput = 'x',
    sessionId = 'root',
  }: {
    toolCallId: string;
    rawInput?: string;
    /** Another one than the step's is a subagent's. */
    sessionId?: string;
  },
): Promise<boolean> {
  assert(host.approvePermission);
  const request = {
    sessionId,
    toolCall: {
      toolCallId,
      title,
      rawInput,
    },
    options: [],
  };
  // The layers can refuse, and no more than that. Then the step decides, and at last the approver.
  const outcome =
    (await host.steerPermission?.(request)) ??
    (await host.onPermissionRequest?.(request)) ??
    (await host.approvePermission(request));
  return outcome?.decision === 'allow';
}

const askingAgent = (
  pay: () => Promise<string>,
  {
    isKept,
    ...rest
  }: Pick<StepAcpAgent, 'onPermissionRequest'> & {
    isKept?: boolean;
  } = {},
): Flow =>
  step.acpAgent({
    id: 'a',
    prompt: 'go',
    ...rest,
    agent: agentThat(
      (host) =>
        untilPaid(async (toolCallId) =>
          (await permission(host, 'pay', {
            toolCallId,
          }))
            ? pay()
            : 'refused',
        ),
      isKept,
    ),
  });

/** So that nobody but a layer has anything against it. */
const STEP_ALLOWS = {
  onPermissionRequest: async () => ({
    decision: 'allow' as const,
  }),
};

/** A handler that asks about each request under the same id. */
const HANDLER_ASKS = (whom: string): Pick<StepAcpAgent, 'onPermissionRequest'> => ({
  onPermissionRequest: async (_request, ctx) => ({
    decision: isYes(await ask(frameworkCast<Context<ContextData>>(ctx), whom)) ? 'allow' : 'deny',
  }),
});

const CALLERS: Record<string, MakeCaller> = {
  ...Object.fromEntries(
    Object.entries(FLOWS).map(
      ([kind, flow]): [
        string,
        MakeCaller,
      ] => [
        kind,
        (pay) => ({
          flow: flow(pay),
        }),
      ],
    ),
  ),
  "a tool's code": (pay) => ({
    flow: invokeTool({
      id: 'a',
      tool: tool({
        name: 'shop',
        description: 'Asks, then pays',
        input: z.string(),
        output: z.string(),
        execute: async (_input, { ctx }) =>
          (await ask(ctx, 'pay')) === 'allow' ? pay() : 'refused',
      }),
    }),
  }),
  "a layer, about a step's call": (pay) => ({
    flow: invokeTool({
      id: 'a',
      tool: freeTool(pay),
    }),
    ...gate(async (ask) => isYes(await ask('pay'))),
  }),
  "a layer, about a model's call": (pay) => ({
    flow: callModel({
      id: 'a',
      model: 'test/model',
      tools: [
        freeTool(pay),
      ],
    }),
    ...gate(async (ask) => isYes(await ask('pay'))),
  }),
  "a layer that asks people itself, about a step's call": (pay, decide) => ({
    flow: invokeTool({
      id: 'a',
      tool: freeTool(pay),
    }),
    ...gate(decide),
  }),
  "a layer that asks people itself, about a model's call": (pay, decide) => ({
    flow: callModel({
      id: 'a',
      model: 'test/model',
      tools: [
        freeTool(pay),
      ],
    }),
    ...gate(decide),
  }),
  "a layer, about an agent's permission request": (pay) => ({
    flow: askingAgent(pay, STEP_ALLOWS),
    ...gate(async (ask) => isYes(await ask('pay'))),
  }),
  "a layer that asks people itself, about an agent's permission request": (pay, decide) => ({
    flow: askingAgent(pay, STEP_ALLOWS),
    ...gate(decide),
  }),
  "an agent's permission request": (pay) => ({
    flow: askingAgent(pay),
  }),
  "a step's handler of an agent's permission requests": (pay) => ({
    flow: askingAgent(pay, HANDLER_ASKS('pay')),
  }),
  "an agent's permission request, with no keeper": (pay) => ({
    flow: askingAgent(pay, {
      isKept: false,
    }),
  }),
  "a layer, about an agent's permission request, with no keeper": (pay) => ({
    flow: askingAgent(pay, {
      ...STEP_ALLOWS,
      isKept: false,
    }),
    ...gate(async (ask) => isYes(await ask('pay'))),
  }),
  "a step's handler of an agent's permission requests, with no keeper": (pay) => ({
    flow: askingAgent(pay, {
      ...HANDLER_ASKS('pay'),
      isKept: false,
    }),
  }),
  "an agent's tool call": (pay) => ({
    flow: step.acpAgent({
      id: 'a',
      prompt: 'go',
      tools: [
        payTool(pay),
      ],
      agent: agentThat((host) =>
        untilPaid(async (agentCallId) => {
          assert(host.tools);
          const { output } = await host.tools.call({
            name: 'pay',
            args: {
              value: 'x',
            },
            agentCallId,
            signal: new AbortController().signal,
          });
          return output;
        }),
      ),
    }),
  }),
  'step.call': (pay) => ({
    flow: frameworkCast<Flow>(
      step.call({
        id: 'a',
        connection: 'bank',
        op: 'pay',
        args: {},
      }),
    ),
    ...bank(pay),
  }),
  "a model's call of an operation": (pay) => ({
    flow: callModel({
      id: 'a',
      model: 'test/model',
    }),
    ...bank(pay),
    called: {
      name: 'bank_pay',
      arguments: '{}',
    },
  }),
};

/** Each way that an approver can ask two people, or one twice, and what makes that a yes. */
const WAYS: Record<
  string,
  {
    /** Who is asked, and what each says. `late` lets the deadline pass, `idle` just never answers. */
    readonly says: ReadonlyArray<
      readonly [
        string,
        'allow' | 'deny' | 'late' | 'idle',
      ]
    >;
    readonly after: (ask: Ask) => Promise<boolean>;
    readonly once: (ask: Ask) => Promise<boolean>;
  }
> = {
  'the same question twice': {
    says: [
      [
        'two',
        'allow',
      ],
      [
        'two',
        'allow',
      ],
    ],
    after: async (ask) => isYes(await ask('two')) && isYes(await ask('two')),
    once: async (ask) =>
      (
        await Promise.all([
          ask('two'),
          ask('two'),
        ])
      ).every(isYes),
  },
  'two questions': {
    says: [
      [
        'ann',
        'allow',
      ],
      [
        'bob',
        'allow',
      ],
    ],
    after: async (ask) => isYes(await ask('ann')) && isYes(await ask('bob')),
    once: async (ask) =>
      (
        await Promise.all([
          ask('ann'),
          ask('bob'),
        ])
      ).every(isYes),
  },
  'one that runs out': {
    says: [
      [
        'ann',
        'late',
      ],
      [
        'director',
        'allow',
      ],
    ],
    after: async (ask) => isYes(await ask('ann')) || isYes(await ask('director')),
    once: async (ask) =>
      (
        await Promise.all([
          ask('ann'),
          ask('director'),
        ])
      ).some(isYes),
  },
  'a race': {
    says: [
      [
        'bob',
        'idle',
      ],
      [
        'ann',
        'allow',
      ],
    ],
    after: async (ask) =>
      isYes(
        await Promise.race([
          ask('ann'),
          Bun.sleep(10).then(() => ask('bob')),
        ]),
      ),
    once: async (ask) =>
      isYes(
        await Promise.race([
          ask('ann'),
          ask('bob'),
        ]),
      ),
  },
  'an escalation': {
    says: [
      [
        'ann',
        'deny',
      ],
      [
        'director',
        'allow',
      ],
    ],
    after: async (ask) => isYes(await ask('ann')) || isYes(await ask('director')),
    once: async (ask) =>
      (
        await Promise.all([
          ask('ann'),
          ask('director'),
        ])
      ).some(isYes),
  },
};

const FATES = [
  'live',
  'parks',
  'host dies',
  'host dies as it pays',
  'is tried again',
  'abort while asking',
  'abort before the yes',
  'interrupt while asking',
  'interrupt before the yes',
] as const;
type Fate = (typeof FATES)[number];
const isStopped = (fate: Fate): boolean => fate.startsWith('abort') || fate.startsWith('interrupt');

/** The model makes the call again itself, and has the refusal of one that was stopped. */
const isOfModel = (kind: string): boolean => kind.includes('model');
const isOfAgent = (kind: string): boolean => kind.includes('an agent');
const isOfCode = (kind: string): boolean => kind === 'runCode' || kind.endsWith('code');

interface Cell {
  readonly way: string;
  readonly when: 'after' | 'once';
  readonly fate: Fate;
  readonly kind: string;
  readonly storage: Storage;
}

const TABLE: Cell[] = Object.keys(WAYS).flatMap((way) =>
  (
    [
      'after',
      'once',
    ] as const
  ).flatMap((when) =>
    FATES.flatMap((fate) =>
      // An agent that no keeper has dies with its host, and its step with it (spec 27).
      Object.keys(CALLERS)
        .filter((kind) => !fate.startsWith('host dies') || !kind.endsWith('no keeper'))
        .flatMap((kind) =>
          // What stops a turn is told to it another way on each storage.
          STORAGES.filter(
            (storage) => storage === 'swap' || (isStopped(fate) && kind in FLOWS),
          ).map((storage) => ({
            way,
            when,
            fate,
            kind,
            storage,
          })),
        ),
    ),
  ),
);

/** One cell: the people, the approver that asks them, and the hosts that the turn runs on. */
class Asked {
  readonly paid: string[] = [];
  /** The names in the questions that were open as the tool ran. */
  readonly openAsPaid: string[] = [];
  /** The questions that anyone was shown, by `questionId`. */
  readonly shown = new Map<string, string>();
  readonly #answered = new Set<string>();
  /** The approver has heard everyone, and is about to say so. */
  readonly heard = Promise.withResolvers<void>();
  /** Lets it. */
  readonly goOn = Promise.withResolvers<void>();
  #storage: StorageAdapter | undefined;
  /** The same for each host: an agent and a connection outlive one. */
  #caller: Caller | undefined;
  host: AgentHarness;

  constructor(private readonly cell: Cell) {
    this.#storage = storageOf(cell.storage);
    this.host = this.#start();
    if (!cell.fate.endsWith('before the yes')) {
      this.goOn.resolve();
    }
  }

  get #way() {
    return WAYS[this.cell.way] ?? assert.fail();
  }

  #start(): AgentHarness {
    const { fate, kind, when } = this.cell;
    const isAgain = fate === 'is tried again';
    const decide = async (askFor: Ask): Promise<boolean> => {
      const isAllowed = await this.#way[when](askFor);
      this.heard.resolve();
      await this.goOn.promise;
      return isAllowed;
    };
    this.#caller ??= CALLERS[kind]?.(async () => {
      this.openAsPaid.push(...(await this.host.pending(THREAD)).map(({ name }) => name));
      this.paid.push(kind);
      if (fate === 'host dies as it pays' && this.paid.length === 1) {
        // Nobody hears from this one again.
        await new Promise(() => {});
      }
      if (isAgain && this.paid.length === 1) {
        throw new Error('the bank is closed');
      }
      return 'paid';
    }, decide);
    assert(this.#caller);
    const { flow, ...rest } = this.#caller;
    const retried = {
      ...flow,
      execution: {
        retry: {
          maxAttempts: 2,
          initialDelay: 0,
          backoff: 'fixed',
        },
      },
    } satisfies Flow;
    return hostOn(isAgain && !isOfModel(kind) && !isOfAgent(kind) ? retried : flow, this.#storage, {
      ...rest,
      graceMs: fate === 'parks' ? 20 : 6e4,
      rounds: isAgain ? 2 : 1,
      approveToolCall: async ({ toolName, ctx }) => {
        if (this.#saysOf(toolName) !== undefined) {
          return {
            action: 'hold',
            ...(this.#saysOf(toolName) === 'late' && {
              dueAt: Date.now() + 60,
            }),
          };
        }
        return {
          action: (await decide((whom) => ask(ctx, whom))) ? 'allow' : 'deny',
        };
      },
    });
  }

  #saysOf(whom: string): string | undefined {
    return this.#way.says.find(([name]) => name === whom)?.[1];
  }

  async open(): Promise<HeldCall[]> {
    const calls = await this.host.pending(THREAD);
    for (const { questionId, name } of calls) {
      assert(questionId);
      this.shown.set(questionId, name);
    }
    return calls;
  }

  /** The host is gone from one moment to the next, and another one goes on with what it left. */
  async die(): Promise<void> {
    assert(this.#storage);
    this.#storage = await leftIn(this.#storage);
    this.host = this.#start();
  }

  /** Waits until everyone is asked that is asked at this point. */
  async everyoneIsAsked(count: number): Promise<void> {
    const { when, way } = this.cell;
    const isTogether = when === 'once' || way === 'a race';
    await until(async () => {
      await this.open();
      return this.shown.size >= count + (isTogether ? 2 : 1);
    });
  }

  /** Everyone who has something to say says it, once for each question, as the turn meets its fate. */
  async #answerNext(): Promise<void> {
    const { fate, kind, storage } = this.cell;
    const next = (await this.open()).find(
      ({ name, questionId = '' }) =>
        !this.#answered.has(questionId) && this.#saysOf(name) !== 'idle',
    );
    if (!next) {
      return;
    }
    if (fate === 'parks' && isOfAgent(kind)) {
      // The agent waits for it, so the turn stays live and nothing of its work is lost.
      await Bun.sleep(60);
      const { turn } = (await this.host.getStoredThread(THREAD.threadId)) ?? {};
      expect(turn?.parked).toBeUndefined();
    } else if (fate === 'parks') {
      await parks(this.host);
    }
    if (fate === 'host dies') {
      await this.die();
    }
    this.#answered.add(next.questionId ?? '');
    const says = this.#saysOf(next.name) ?? assert.fail();
    if (says === 'late') {
      await Bun.sleep(70);
    } else {
      await decide(this.host, next, says);
    }
    if (storage !== 'none' && (fate === 'parks' || fate === 'host dies')) {
      // It is over once the turn is.
      void this.host.wake(THREAD).catch(() => undefined);
    }
  }

  async answerUntil(isSo: () => boolean): Promise<void> {
    await until(async () => {
      if (!isSo()) {
        await this.#answerNext();
      }
      return isSo();
    });
  }
}

describe('whatever an approver asks and whatever happens to the turn', () => {
  it.each(TABLE)('one yes is one run, and nobody is asked twice: %j', async (cell) => {
    const { fate, kind, way } = cell;
    const asked = new Asked(cell);
    const everyone = (WAYS[way]?.says ?? []).map(([name]) => name);
    await asked.host.execute('go', THREAD);
    await asked.everyoneIsAsked(0);

    if (!isStopped(fate)) {
      const runs = fate === 'is tried again' ? 2 : 1;
      // What a step's own code asks is answered for its next try as well.
      const rounds = isOfCode(kind) ? 1 : runs;
      for (let round = 1; round <= rounds; round += 1) {
        await asked.answerUntil(() => asked.paid.length >= round);
        if (round < rounds) {
          await asked.everyoneIsAsked(round * 2);
        }
      }
      if (fate === 'host dies as it pays') {
        await asked.die();
        void asked.host.wake(THREAD).catch(() => undefined);
        if (kind === 'step.call') {
          // An operation that may have happened isn't done again (spec 35).
          await expect(asked.host.getAgentResponse(THREAD)).rejects.toThrow('not safe to drive');
          expect(await asked.open()).toEqual([]);
          expect(asked.paid).toHaveLength(1);
          expect(asked.shown.size).toBe(2);
          return;
        }
        await until(async () => {
          await asked.open();
          return asked.paid.length === 2;
        });
      }
      await asked.host.waitForIdle();
      expect(await asked.open()).toEqual([]);
      expect(asked.openAsPaid).toEqual([]);
      expect(asked.paid).toHaveLength(fate === 'host dies as it pays' ? 2 : runs);
      expect(
        [
          ...asked.shown.values(),
        ].toSorted(),
      ).toEqual(
        Array.from(
          {
            length: rounds,
          },
          () => everyone,
        )
          .flat()
          .toSorted(),
      );
      return;
    }

    if (fate.endsWith('before the yes')) {
      let isHeard = false;
      void asked.heard.promise.then(() => {
        isHeard = true;
      });
      await asked.answerUntil(() => isHeard);
    }
    const before = asked.shown.size;
    const stopping = fate.startsWith('abort')
      ? asked.host.abort(THREAD)
      : asked.host.execute('again', {
          ...THREAD,
          deliveryMode: 'interrupt',
        });
    await Bun.sleep(5);
    asked.goOn.resolve();
    await stopping;
    expect(asked.paid).toEqual([]);
    if (fate.startsWith('interrupt') && !isOfModel(kind)) {
      // The new turn asks for itself.
      await asked.everyoneIsAsked(before);
      await asked.answerUntil(() => asked.paid.length > 0);
      expect(asked.shown.size).toBe(before + 2);
    }
    await asked.host.waitForIdle();
    await Bun.sleep(5);
    expect(await asked.open()).toEqual([]);
    expect(asked.paid).toHaveLength(fate.startsWith('interrupt') && !isOfModel(kind) ? 1 : 0);
  });

  it.each(
    Object.keys(FLOWS),
  )('no tool starts once its turn is aborted, wherever that is after the yes (%s)', async (kind) => {
    let stops = 0;
    for (let at = 1; at <= 40; at += 1) {
      const gate = waitingAt(storageOf('swap'));
      let isStopped = () => false;
      let isPaid = false;
      let isTooLate = false;
      const host = hostOn(
        FLOWS[kind]?.(async () => {
          isPaid = true;
          isTooLate = isStopped();
          return 'paid';
        }) ?? assert.fail(),
        gate.storage,
        {
          approveToolCall: async ({ ctx }) => {
            isStopped = () => ctx.aborted;
            return {
              action: 'hold',
            };
          },
        },
      );
      await host.execute('go', THREAD);
      const call = await question(host);
      gate.arm(at);
      const said = allow(host, call);
      const isReached = await Promise.race([
        gate.reached,
        said.then(() => host.waitForIdle()).then(() => false),
      ]);
      if (!isReached) {
        break;
      }
      const stopping = host.abort(THREAD);
      await until(() => isStopped() || isPaid);
      stops += isPaid ? 0 : 1;
      gate.goOn();
      await Promise.allSettled([
        said,
        stopping,
      ]);
      await Bun.sleep(5);
      expect({
        at,
        isTooLate,
      }).toEqual({
        at,
        isTooLate: false,
      });
      await host.close();
    }
    expect(stops).toBeGreaterThan(1);
  });
});

interface Several extends Pick<StepAcpAgent, 'onPermissionRequest'> {
  /** Four calls, one after the other, and not two at once. */
  readonly inRow: boolean;
  /** What an agent waits for before its call `at`. */
  readonly before?: (at: number) => Promise<void>;
}

/** What makes several calls of `pay`: two at once, or one after the other. */
const SEVERAL: Record<
  string,
  (pay: () => Promise<string>, how: Several) => Pick<HostOptions, 'rounds' | 'atOnce'> & Caller
> = {
  "a model's calls": (pay, { inRow }) => ({
    flow: callModel({
      id: 'a',
      model: 'test/model',
      tools: [
        freeTool(pay),
      ],
    }),
    ...(inRow
      ? {
          rounds: 4,
        }
      : {
          atOnce: 2,
        }),
  }),
  "an agent's permission requests": (pay, how) => ({
    flow: agentFlow(how, async (host, id) =>
      (await permission(host, 'pay', {
        toolCallId: id,
      }))
        ? pay()
        : 'refused',
    ),
  }),
  "an agent's permission requests, all under one id": (pay, how) => ({
    flow: agentFlow(how, async (host) =>
      (await permission(host, 'pay', {
        toolCallId: 'same',
      }))
        ? pay()
        : 'refused',
    ),
  }),
  "permission requests of an agent's subagents, all under one id": (pay, how) => ({
    flow: agentFlow(how, async (host, id) =>
      (await permission(host, 'pay', {
        toolCallId: 'same',
        sessionId: `child-${id}`,
      }))
        ? pay()
        : 'refused',
    ),
  }),
  "an agent's tool calls": (pay, how) => ({
    flow: agentFlow(
      how,
      async (host, agentCallId) => {
        assert(host.tools);
        const { output } = await host.tools.call({
          name: 'pay',
          args: {
            value: 'x',
          },
          agentCallId,
          signal: new AbortController().signal,
        });
        return output;
      },
      [
        freeTool(pay),
      ],
    ),
  }),
};

function agentFlow(
  { inRow, before, onPermissionRequest }: Several,
  call: (host: AcpClientHost, id: string) => Promise<string>,
  tools?: Array<ReturnType<typeof freeTool>>,
): Flow {
  // The agent outlives its host, and goes on with the call that it was at.
  const said: string[] = [];
  return step.acpAgent({
    id: 'a',
    prompt: 'go',
    tools,
    onPermissionRequest,
    agent: agentThat(async (host) => {
      if (!inRow) {
        return (
          await Promise.all([
            call(host, 'c1'),
            call(host, 'c2'),
          ])
        ).join(' ');
      }
      for (let at = said.length; at < 4; at += 1) {
        await before?.(at);
        said.push(await call(host, `c${at}`));
      }
      return said.join(' ');
    }),
  });
}

const handlerOf = (who: string): Pick<StepAcpAgent, 'onPermissionRequest'> =>
  who === "a step's handler" ? HANDLER_ASKS('boss') : {};

/** Who asks the boss about each call. An approver does so where the call needs approval. */
const DECIDERS: Record<string, Pick<HostOptions, 'approveToolCall' | 'contextLayers'>> = {
  "a step's handler": {
    approveToolCall: async () => ({
      action: 'hold',
    }),
  },
  'an approver': {
    approveToolCall: async ({ toolName, ctx }) => ({
      action: toolName === 'boss' ? 'hold' : isYes(await ask(ctx, 'boss')) ? 'allow' : 'deny',
    }),
  },
  'a layer': {
    approveToolCall: async ({ toolName }) => ({
      action: toolName === 'boss' ? 'hold' : 'allow',
    }),
    ...gate(async (ask) => isYes(await ask('boss'))),
  },
};

const PAIRS = Object.keys(SEVERAL).flatMap((kind) =>
  Object.keys(DECIDERS)
    // These tools need no approval, so nobody but a layer decides about them.
    .filter((who) => who === 'a layer' || kind.includes('permission'))
    .map((who) => ({
      kind,
      who,
    })),
);

describe('calls that are alike', () => {
  const start = (
    { kind, who }: (typeof PAIRS)[number],
    how: Several,
    pay: () => Promise<string>,
  ) => {
    const { flow, ...rest } =
      SEVERAL[kind]?.(pay, {
        ...how,
        ...handlerOf(who),
      }) ?? assert.fail();
    return (storage: StorageAdapter): AgentHarness =>
      hostOn(flow, storage, {
        ...rest,
        ...DECIDERS[who],
      });
  };

  it.each(
    PAIRS.flatMap((pair) =>
      [
        'allow',
        'deny',
      ].map((said) => ({
        ...pair,
        said,
      })),
    ),
  )('are asked about beside each other, and what is said about one leaves the other: %j', async ({
    said,
    ...pair
  }) => {
    let paid = 0;
    const host = start(
      pair,
      {
        inRow: false,
      },
      async () => {
        paid += 1;
        return 'paid';
      },
    )(storageOf('swap'));
    await host.execute('go', THREAD);
    if (pair.kind.includes('permission')) {
      // Tool calls are decided on one after the other, these all together.
      await until(async () => (await host.pending(THREAD)).length === 2);
    }
    const [one, beside] = await host.pending(THREAD).then(async (calls) =>
      calls.length > 0
        ? calls
        : [
            await question(host),
          ],
    );
    assert(one);
    await decide(host, one, said);
    await until(async () => {
      const [next] = await host.pending(THREAD);
      return next !== undefined && next.questionId !== one.questionId;
    });
    await Bun.sleep(30);
    const [other] = await host.pending(THREAD);
    assert(other);
    if (beside) {
      expect(other).toEqual(beside);
    }
    expect(await host.pending(THREAD)).toEqual([
      other,
    ]);
    expect(paid).toBe(said === 'allow' ? 1 : 0);
    await decide(host, other, said === 'allow' ? 'deny' : 'allow');
    await host.waitForIdle();
    expect(paid).toBe(1);
    expect(await host.pending(THREAD)).toEqual([]);
  });

  it.each(
    PAIRS.flatMap((pair) =>
      [
        undefined,
        'while the third is asked about',
        'before the third',
      ]
        // A model's rounds: see below. An id that comes back after that names the same call (spec 27).
        .filter(
          (dies) =>
            dies !== 'before the third' ||
            (pair.kind.includes('agent') && !pair.kind.includes('one id')),
        )
        .map((dies) => ({
          ...pair,
          dies,
        })),
    ),
  )('are each asked about, one after the other: %j', async ({ dies, ...pair }) => {
    const isThird = Promise.withResolvers<void>();
    const never = Promise.withResolvers<void>();
    let isAgain = false;
    const paidAfter: number[] = [];
    let answered = 0;
    let storage = storageOf('swap');
    const before = async (at: number): Promise<void> => {
      if (dies === 'before the third' && at === 2 && !isAgain) {
        isThird.resolve();
        await never.promise;
      }
    };
    const goOn = async (): Promise<void> => {
      isAgain = true;
      storage = await leftIn(storage);
      host = on(storage);
      void host.wake(THREAD).catch(() => undefined);
    };
    const on = start(
      pair,
      {
        inRow: true,
        before,
      },
      async () => {
        paidAfter.push(answered);
        return 'paid';
      },
    );
    let host = on(storage);
    await host.execute('go', THREAD);
    const seen = new Set<string | undefined>();
    for (const said of [
      'allow',
      'allow',
      'deny',
      'allow',
    ]) {
      let call: HeldCall | undefined;
      if (dies === 'before the third' && answered === 2) {
        await isThird.promise;
        await goOn();
      }
      await until(async () => {
        call = (await host.pending(THREAD)).find(({ questionId }) => !seen.has(questionId));
        return call !== undefined;
      });
      assert(call);
      if (dies === 'while the third is asked about' && answered === 2) {
        // What is on record is not decided on again, and this one is still the third.
        await goOn();
        await Bun.sleep(50);
        expect((await host.pending(THREAD)).map(({ questionId }) => questionId)).toEqual([
          call.questionId,
        ]);
      }
      seen.add(call.questionId);
      answered += 1;
      await decide(host, call, said);
    }
    await host.waitForIdle();
    expect(paidAfter).toEqual([
      1,
      2,
      4,
    ]);
    expect(await host.pending(THREAD)).toEqual([]);
  });
});

/** Who decides about a permission request: any of those above, or a person who is asked about it alone. */
const ASKED: typeof DECIDERS = {
  ...DECIDERS,
  'a person': {
    approveToolCall: async () => ({
      action: 'hold',
    }),
  },
};

/** The call that an agent makes beside `c1`. */
const BESIDE: Record<string, Parameters<typeof permission>[2]> = {
  'of another id': {
    toolCallId: 'c2',
  },
  'with other arguments': {
    toolCallId: 'c1',
    rawInput: 'y',
  },
  'of a subagent, under the same id': {
    toolCallId: 'c1',
    sessionId: 'child',
  },
  'of an agent in another path, under the same id': {
    toolCallId: 'c1',
  },
};

describe('an answer about a call that was made before the host died', () => {
  it.each(
    Object.keys(ASKED).flatMap((who) =>
      [
        'of another id',
        'with other arguments',
        'of a subagent, under the same id',
        'of an agent in another path, under the same id',
      ]
        // One session gives no two calls one id (spec 08). A person is then asked about both again.
        .filter((beside) => who !== 'a person' || beside !== 'with other arguments')
        .map((beside) => ({
          who,
          beside,
        })),
    ),
  )('is not given to one beside it that an agent now makes first: %j', async ({ who, beside }) => {
    const calls = {
      one: {
        toolCallId: 'c1',
      },
      other: BESIDE[beside] ?? assert.fail(),
    };
    const never = Promise.withResolvers<void>();
    const isPaying = Promise.withResolvers<void>();
    const paid: string[] = [];
    let isAgain = false;
    const names = [
      'one',
      'other',
    ] as const;
    const agentOf = (makes: ReadonlyArray<keyof typeof calls>, id = 'a'): Flow =>
      step.acpAgent({
        id,
        prompt: 'go',
        ...handlerOf(who),
        agent: agentThat(async (host) => {
          const isFirst = !isAgain;
          const order = isFirst ? names : names.toReversed();
          await Promise.all(
            makes.map(async (name) => {
              await Bun.sleep(order.indexOf(name) * 30);
              if (await permission(host, 'pay', calls[name])) {
                paid.push(name);
              }
              if (isFirst) {
                isPaying.resolve();
                await never.promise;
              }
            }),
          );
          return paid.join(' ');
        }),
      });
    const flow = beside.includes('another path')
      ? inParallel({
          id: 'both',
          mode: 'all',
          paths: () =>
            names.map((name) =>
              agentOf(
                [
                  name,
                ],
                name,
              ),
            ),
          merge: (said) => said.join(' '),
        })
      : agentOf(names);
    const storage = storageOf('swap');
    const first = hostOn(flow, storage, ASKED[who] ?? assert.fail());
    await first.execute('go', THREAD);
    const one = await question(first);
    await until(async () => (await first.pending(THREAD)).length === 2);
    const other = (await first.pending(THREAD)).find((call) => call.questionId !== one.questionId);
    assert(other);
    await allow(first, one);
    await isPaying.promise;
    isAgain = true;
    const second = hostOn(flow, await leftIn(storage), ASKED[who] ?? assert.fail());
    void second.wake(THREAD).catch(() => undefined);
    await until(() => paid.length === 2);
    await Bun.sleep(30);
    expect(paid).toEqual([
      'one',
      'one',
    ]);
    expect((await second.pending(THREAD)).map(({ questionId }) => questionId)).toEqual([
      other.questionId,
    ]);
    await decide(second, other, 'deny');
    await second.waitForIdle();
    expect(paid).toHaveLength(2);
    never.resolve();
  });

  it('is not given to the next round of the model, whose layer asks the same, wherever it died', async () => {
    const ends = new Set<string>();
    await Promise.all(
      Array.from(
        {
          length: 40,
        },
        async (_, at) => {
          const gate = waitingAt(storageOf('swap'));
          const on = (storage: StorageAdapter): AgentHarness =>
            hostOn(
              callModel({
                id: 'a',
                model: 'test/model',
                tools: [
                  freeTool(async () => 'paid'),
                ],
              }),
              storage,
              {
                ...DECIDERS['a layer'],
                rounds: 2,
              },
            );
          const first = on(gate.storage);
          await first.execute('go', THREAD);
          const call = await question(first);
          gate.arm(at + 1);
          void allow(first, call).catch(() => undefined);
          await Promise.race([
            gate.reached,
            Bun.sleep(300),
          ]);
          const second = on(await leftIn(gate.storage));
          gate.goOn();
          void second.wake(THREAD).catch(() => undefined);
          let isOver = false;
          const said = second.getAgentResponse(THREAD).then(({ text }) => {
            isOver = true;
            return text;
          });
          // The first yes counts if it was kept. Everything else is refused.
          while (!isOver) {
            const [next] = await second.pending(THREAD);
            if (next) {
              await decide(second, next, 'deny').catch(() => undefined);
            }
            await Bun.sleep(5);
          }
          ends.add((await said).startsWith('paid ') ? 'paid' : 'refused');
          expect((await said).endsWith(' paid')).toBe(false);
        },
      ),
    );
    expect(ends).toContain('paid');
  });
});

describe('a yes that comes once the run was stopped, from a person the layer asked in its own way', () => {
  const kinds = [
    "a layer that asks people itself, about a step's call",
    "a layer that asks people itself, about a model's call",
    "a layer that asks people itself, about an agent's permission request",
  ];
  it.each(
    kinds.flatMap((kind) =>
      [
        'abort',
        'interrupt',
      ].flatMap((how) =>
        STORAGES.map((storage) => ({
          kind,
          how,
          storage,
        })),
      ),
    ),
  )('starts nothing: %j', async ({ kind, how, storage }) => {
    let paid = 0;
    let asked = 0;
    const isAsked = Promise.withResolvers<void>();
    const yes = Promise.withResolvers<void>();
    const caller = CALLERS[kind]?.(
      async () => {
        paid += 1;
        return 'paid';
      },
      async () => {
        asked += 1;
        if (asked > 1) {
          return false;
        }
        isAsked.resolve();
        await yes.promise;
        return true;
      },
    );
    assert(caller);
    const { flow, ...rest } = caller;
    const host = hostOn(flow, storageOf(storage), rest);
    await host.execute('go', THREAD);
    await isAsked.promise;
    const stopping =
      how === 'abort'
        ? host.abort(THREAD)
        : host.execute('again', {
            ...THREAD,
            deliveryMode: 'interrupt',
          });
    await Bun.sleep(5);
    yes.resolve();
    await stopping;
    await host.waitForIdle();
    await Bun.sleep(5);
    expect(paid).toBe(0);
  });
});

describe('an operation that a person approved', () => {
  it.each(
    [
      'step.call',
      "a model's call of an operation",
    ].flatMap((kind) =>
      [
        'the call',
        'an approver',
        'a layer',
      ].map((who) => ({
        kind,
        who,
      })),
    ),
  )('replays from a strict cassette: %j', async ({ kind, who }) => {
    const storage = storageOf('swap');
    const run = async (cassette: AgentHarnessOpts['cassette']): Promise<string> => {
      const { flow, ...rest } =
        CALLERS[kind]?.(
          async () => 'paid',
          async () => true,
        ) ?? assert.fail();
      const host = hostOn(flow, storage, {
        ...rest,
        approveToolCall: async () => ({
          action: 'hold',
        }),
        ...DECIDERS[who],
        cassette,
      });
      await host.execute('go', THREAD);
      let isOver = false;
      const said = host.getAgentResponse(THREAD).then(
        ({ text }) => text,
        (error: unknown) => String(error),
      );
      void said.then(() => {
        isOver = true;
      });
      while (!isOver) {
        const [call] = await host.pending(THREAD);
        if (call) {
          await allow(host, call);
        }
        await Bun.sleep(2);
      }
      return said;
    };
    expect(await run(true)).toBe('paid');
    expect(
      await run({
        strict: true,
      }),
    ).toBe('paid');
  });
});

describe('a run that its host stops for a reason of its own', () => {
  it.each(
    Object.keys(FLOWS).flatMap((kind) =>
      [
        INTERRUPT_REASON,
        PARK_REASON,
        TURN_CUT_ABORT,
        TURN_ENDED_ABORT,
        RACE_LOST_ABORT,
      ].map((reason) => ({
        kind,
        reason,
      })),
    ),
  )('starts no call that an approver still decides about, whatever it is called: %j', async ({
    kind,
    reason,
  }) => {
    let paid = 0;
    const isAsked = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    let stoppedFor = (): string | undefined => undefined;
    const host = hostOn(
      FLOWS[kind]?.(async () => {
        paid += 1;
        return 'paid';
      }) ?? assert.fail(),
      storageOf('swap'),
      {
        approveToolCall: async ({ ctx }) => {
          stoppedFor = () => ctx.abortReason;
          isAsked.resolve();
          await goOn.promise;
          return {
            action: 'allow',
          };
        },
      },
    );
    await host.execute('go', THREAD);
    await isAsked.promise;
    const ended = host.getAgentResponse(THREAD).catch((error: unknown) => error);
    const stopping = host.abort({
      ...THREAD,
      reason,
    });
    goOn.resolve();
    await stopping;
    const error = await ended;
    expect(isNoeticError(error) && error.noeticError.kind).toBe('cancelled');
    expect(stoppedFor()).toBe(`aborted: ${reason}`);
    await host.waitForIdle();
    expect(paid).toBe(0);
  });

  it('keeps any other reason as it is, and gives none its own', async () => {
    const host = hostOn(FLOWS.runCode?.(async () => 'paid') ?? assert.fail(), undefined, {});
    const reasons: unknown[] = [];
    for (const reason of [
      'no longer needed',
      INTERRUPT_REASON,
    ]) {
      const ctx = host.createContext();
      await host.cancel(ctx, reason);
      reasons.push(ctx.abortReason);
    }
    expect(reasons).toEqual([
      'no longer needed',
      'aborted: interrupt',
    ]);
  });
});

describe('an answer about a call that an earlier release held for an approver', () => {
  const HeldSchema = z.looseObject({
    name: z.string(),
    place: z.string(),
  });

  it.each(cells)('counts once the turn goes on: %j', async ({ kind, id }) => {
    const callId = id ?? (kind === 'invokeTool' ? 'a' : 'own');
    const storage = storageOf('swap');
    let paid = 0;
    const flow = (): Flow =>
      FLOWS[kind]?.(async () => {
        paid += 1;
        return 'paid';
      }) ?? assert.fail();
    const first = hostOn(flow(), storage, {
      approveToolCall: passesOn(id),
      graceMs: 20,
    });
    await first.execute('go', THREAD);
    await question(first);
    await parks(first);
    await first.close();
    // It kept the question at the step, under the id that the approver gave.
    for (const key of await storage.list('execution:')) {
      const held = key.includes(':held:') ? HeldSchema.parse(await storage.get(key)) : undefined;
      if (held?.name === 'manager') {
        const { round: _round, spot: _spot, ...rest } = held;
        await storage.delete(key);
        await storage.set(key.replace(/:held:.*$/s, `:held:${callId}`), {
          ...rest,
          callId,
          place: held.place.replace(/\/(round#|call:|!appro).*$/s, ''),
        });
      }
    }
    const second = hostOn(flow(), storage, {
      approveToolCall: passesOn(id),
    });
    const call = await question(second);
    expect(call.callId).toBe(callId);
    await allow(second, call);
    await second.waitForIdle();
    expect((await second.getAgentResponse(THREAD)).text).toBe('paid');
    expect(paid).toBe(1);
    expect(await second.pending(THREAD)).toEqual([]);
  });
});

//#endregion
