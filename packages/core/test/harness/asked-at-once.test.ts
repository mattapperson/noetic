/**
 * Calls of one run that ask a person under one id are each a question of their own, and none of
 * them waits for another (spec 08 § Held tool calls).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Context, ContextData, HeldCall, Step, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { AgentHarnessOpts } from '../../src/harness/harness-options';
import { gated, STORAGES, storageOf, THREAD } from './_worker';

//#region Fixtures

type Flow = Step<ContextData, string, string>;

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

interface HostOptions extends Pick<AgentHarnessOpts, 'approveToolCall'> {
  readonly graceMs?: number;
}

function hostOn(
  flow: Flow,
  storage: StorageAdapter | undefined,
  { graceMs = 6e4, approveToolCall }: HostOptions = {},
): AgentHarness {
  const host = new AgentHarness({
    name: 'at-once',
    params: {},
    agentGraph: flow,
    approveToolCall,
    ...(storage && {
      environment: {
        storage: {
          adapter: storage,
          park: {
            graceMs,
            autoWake: false,
          },
        },
      },
    }),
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

async function question(
  host: AgentHarness,
  isAsked: (call: HeldCall) => boolean = () => true,
): Promise<HeldCall> {
  let found: HeldCall | undefined;
  await until(async () => {
    found = (await host.pending(THREAD)).find(isAsked);
    return found !== undefined;
  });
  assert(found);
  return found;
}

const allow = (host: AgentHarness, { callId, questionId }: HeldCall): Promise<void> =>
  host.execute(
    {
      type: 'noetic:decision',
      callId,
      questionId,
      action: 'allow',
    },
    THREAD,
  );

/** Asks whether to pay `whom`, always under one id. Resolves what was decided. */
async function ask(ctx: Context<ContextData>, whom: string): Promise<string> {
  assert(ctx.harness.approve);
  const { action } = await ctx.harness.approve({
    toolName: 'pay',
    toolArgs: whom,
    callId: 'own',
    ctx,
  });
  return action;
}

const asks = (id: string, after?: (ctx: Context<ContextData>) => Promise<unknown>): Flow =>
  runCode({
    id,
    execute: async (_input, ctx) => {
      const action = await ask(ctx, id);
      await after?.(ctx);
      return action;
    },
  });

const beside = (...paths: Flow[]): Flow =>
  inParallel({
    id: 'graph',
    mode: 'settle',
    paths,
    merge: (results) =>
      results.map((path) => (path.status === 'fulfilled' ? path.value : path.status)).join(' '),
  });

/** The approver of the one call that is made does `work`: what it asks there shares an id. */
function hostWhoseApprover(
  work: (ctx: Context<ContextData>) => Promise<unknown>,
  storage: StorageAdapter | undefined,
  graceMs = 20,
): AgentHarness {
  const flow = invokeTool({
    id: 'step',
    tool: tool({
      name: 'step',
      description: 'Works',
      input: z.string(),
      output: z.string(),
      needsApproval: true,
      execute: async () => 'done',
    }),
  });
  return hostOn(flow, storage, {
    graceMs,
    approveToolCall: async ({ toolName, ctx }) => {
      if (toolName !== 'step') {
        return {
          action: 'hold',
        };
      }
      await work(ctx);
      return {
        action: 'allow',
      };
    },
  });
}

//#endregion

describe('an approver that asks for approval itself, under the id of the call it is asked about', () => {
  const FLOWS: Record<string, () => Flow> = {
    'one call': () => asks('ann'),
    'the tool of a step': () =>
      invokeTool({
        id: 'ann',
        tool: tool({
          name: 'pay',
          description: 'Pays',
          input: z.string(),
          output: z.string(),
          needsApproval: true,
          execute: async () => 'allow',
        }),
      }),
    'two calls at once': () => beside(asks('ann'), asks('bob')),
  };
  const cells = STORAGES.flatMap((storage) =>
    Object.keys(FLOWS).map((flow) => ({
      storage,
      flow,
    })),
  );
  it.each(cells)('does not wait for that call: %j', async ({ storage, flow }) => {
    const make = FLOWS[flow];
    assert(make);
    const host = hostOn(make(), storageOf(storage), {
      approveToolCall: async ({ toolName, toolArgs, callId, ctx }) => {
        if (toolName === 'manager') {
          return {
            action: 'hold',
          };
        }
        assert(ctx.harness.approve && callId !== undefined);
        return ctx.harness.approve({
          toolName: 'manager',
          toolArgs,
          callId,
          ctx,
        });
      },
    });
    await host.execute('go', THREAD);
    const count = flow === 'two calls at once' ? 2 : 1;
    const seen: (string | undefined)[] = [];
    for (let i = 0; i < count; i += 1) {
      const call = await question(host, ({ questionId }) => !seen.includes(questionId));
      expect(call.name).toBe('manager');
      seen.push(call.questionId);
      await allow(host, call);
    }
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).text).toBe(
      Array.from(
        {
          length: count,
        },
        () => 'allow',
      ).join(' '),
    );
    expect(await host.pending(THREAD)).toEqual([]);
  });

  it('goes on with the answer when it asked the very same question', async () => {
    let calls = 0;
    const host = hostOn(asks('ann'), storageOf('swap'), {
      approveToolCall: async ({ ctx }) => {
        calls += 1;
        assert(calls < 5, 'it is asked over and over');
        if (calls === 2) {
          return {
            action: 'hold',
          };
        }
        await ask(ctx, 'ann');
        return {
          action: 'allow',
        };
      },
    });
    await host.execute('go', THREAD);
    await allow(host, await question(host));
    await host.waitForIdle();
    expect(calls).toBe(2);
    expect((await host.getAgentResponse(THREAD)).text).toBe('allow');
  });

  it('does not wait from a step that it runs, or when it asks twice at once', async () => {
    const answers: string[] = [];
    const host = hostOn(asks('ann'), storageOf('swap'), {
      approveToolCall: async ({ toolArgs, ctx }) => {
        if (toolArgs !== 'ann') {
          return {
            action: 'hold',
          };
        }
        answers.push(
          ...(await Promise.all([
            ctx.harness.run(asks('inner'), '', ctx),
            ask(ctx, 'other'),
          ])),
        );
        return {
          action: 'allow',
        };
      },
    });
    await host.execute('go', THREAD);
    const first = await question(host);
    await allow(host, first);
    await allow(host, await question(host, ({ questionId }) => questionId !== first.questionId));
    await host.waitForIdle();
    expect(answers).toEqual([
      'allow',
      'allow',
    ]);
    expect((await host.getAgentResponse(THREAD)).text).toBe('allow');
  });
});

describe('calls that ask at once under one id', () => {
  it.each(
    STORAGES.flatMap((storage) =>
      [
        [
          'ann',
          'ann',
        ],
        [
          'ann',
          'bob',
        ],
      ].map((whom) => ({
        storage,
        whom,
      })),
    ),
  )('are each asked about, and one answer is for one call: %j', async ({ storage, whom }) => {
    const paid: string[] = [];
    const pay = async (ctx: Context<ContextData>, name: string): Promise<void> => {
      if ((await ask(ctx, name)) === 'allow') {
        paid.push(name);
      }
    };
    const host = hostWhoseApprover(
      (ctx) => Promise.all(whom.map((name) => pay(ctx, name))),
      storageOf(storage),
      6e4,
    );
    await host.execute('go', THREAD);
    await until(async () => (await host.pending(THREAD)).length === 2);
    const calls = await host.pending(THREAD);
    expect(calls.map(({ args }) => args).toSorted()).toEqual(whom);
    expect(new Set(calls.map(({ questionId }) => questionId)).size).toBe(2);
    const [first, second] = calls;
    assert(first && second);
    await allow(host, first);
    await until(() => paid.length === 1);
    await Bun.sleep(20);
    expect(paid).toHaveLength(1);
    expect(await host.pending(THREAD)).toEqual([
      second,
    ]);
    await allow(host, second);
    await host.waitForIdle();
    expect(paid.toSorted()).toEqual(whom);
    expect((await host.getAgentResponse(THREAD)).text).toBe('done');
    expect(await host.pending(THREAD)).toEqual([]);
  });

  it('are asked about once each when the turn parks between the answers', async () => {
    const storage = storageOf('swap');
    const work = (ctx: Context<ContextData>) =>
      Promise.all([
        ask(ctx, 'ann'),
        ask(ctx, 'ann'),
        ask(ctx, 'bob'),
      ]);
    const seen = new Set<string | undefined>();
    for (let answers = 0; answers < 3; answers += 1) {
      const host = hostWhoseApprover(work, storage);
      if (answers === 0) {
        await host.execute('go', THREAD);
      }
      await until(async () => (await host.pending(THREAD)).length === 3 - answers);
      await until(
        async () => (await host.getStoredThread(THREAD.threadId))?.turn?.parked !== undefined,
      );
      const calls = await host.pending(THREAD);
      for (const { questionId } of calls) {
        seen.add(questionId);
      }
      expect(seen.size).toBe(3);
      const [call] = calls;
      assert(call);
      await allow(host, call);
      if (answers === 2) {
        await host.waitForIdle();
        expect((await host.getAgentResponse(THREAD)).text).toBe('done');
      }
      await host.close();
    }
  });

  it('are both open when a context layer asks the same a little later', async () => {
    let ran = 0;
    let card: HeldCall | undefined;
    const host = new AgentHarness({
      name: 'asks',
      params: {},
      agentGraph: invokeTool({
        id: 'step',
        tool: tool({
          name: 'step',
          description: 'Works',
          input: z.string(),
          output: z.string(),
          execute: async () => {
            ran += 1;
            return 'done';
          },
        }),
      }),
      contextLayers: [
        {
          id: 'gate',
          slot: 1,
          scope: 'thread',
          timeouts: {
            beforeToolCall: 6e4,
          },
          hooks: {
            beforeToolCall: async ({ ctx }) => {
              const asked = {
                toolName: 'pay',
                toolArgs: 'ann',
                callId: 'own',
              };
              assert(ctx.approve);
              const first = ctx.approve(asked);
              card = await question(host);
              const answers = await Promise.all([
                first,
                ctx.approve(asked),
              ]);
              return {
                decision: answers.find(({ action }) => action !== 'allow') ?? {
                  action: 'allow',
                },
              };
            },
          },
        },
      ],
      environment: {
        storage: {
          adapter: storageOf('swap'),
        },
      },
    });
    open.push(host);
    await host.execute('go', THREAD);
    await until(async () => (await host.pending(THREAD)).length === 2);
    expect((await host.pending(THREAD)).map(({ questionId }) => questionId)).toContain(
      card?.questionId,
    );
    for (const call of await host.pending(THREAD)) {
      expect(ran).toBe(0);
      await allow(host, call);
    }
    await host.waitForIdle();
    expect(ran).toBe(1);
  });

  it('lets the turn park while an approver asks', async () => {
    const host = hostOn(beside(asks('ann'), asks('bob')), storageOf('swap'), {
      graceMs: 20,
      approveToolCall: async ({ toolArgs, ctx }) => {
        if (toolArgs === 'boss') {
          return {
            action: 'hold',
          };
        }
        await ask(ctx, 'boss');
        return {
          action: 'allow',
        };
      },
    });
    await host.execute('go', THREAD);
    await until(
      async () => (await host.getStoredThread(THREAD.threadId))?.turn?.parked !== undefined,
    );
  });
});

describe('an answer that a call went on with', () => {
  it.each([
    'plain',
    'swap',
    'guarded',
  ] as const)('is dropped at the end of its step, and not what is asked since (%s)', async (kind) => {
    const pays = Promise.withResolvers<void>();
    const isPaying = Promise.withResolvers<void>();
    const paid = Promise.withResolvers<void>();
    const ann: Flow = {
      ...asks('ann', async () => {
        isPaying.resolve();
        await pays.promise;
      }),
    };
    const bob = runCode<ContextData, string, string>({
      id: 'bob',
      execute: async (_input, ctx) => {
        await isPaying.promise;
        return ask(ctx, 'bob');
      },
    });
    const notes = runCode<ContextData, string, string>({
      id: 'after',
      execute: async (_input, ctx) => {
        const text = await ctx.harness.run(ann, '', ctx);
        paid.resolve();
        return text;
      },
    });
    const host = hostOn(beside(notes, bob), storageOf(kind));
    await host.execute('go', THREAD);
    await allow(host, await question(host, ({ args }) => args === 'ann'));
    const { questionId } = await question(host, ({ args }) => args === 'bob');
    pays.resolve();
    await paid.promise;
    await Bun.sleep(20);
    const call = await question(host);
    expect(call.questionId).toBe(questionId);
    await allow(host, call);
    await host.waitForIdle();
    expect((await host.getAgentResponse(THREAD)).text).toBe('allow allow');
  });

  it('is dropped, and not what is asked under its id as the next call looks', async () => {
    const base = storageOf('swap');
    let isSecond = false;
    let reads = 0;
    const storage = gated(base, async (key) => {
      if (!isSecond || !key.includes(':held:own')) {
        return;
      }
      reads += 1;
      if (reads === 2) {
        // A call of a model, which waits for no turn.
        const { resolution: _resolution, ...asked } = frameworkCast<Record<string, unknown>>(
          await base.get(key),
        );
        await base.set(key, {
          ...asked,
          usedAt: undefined,
          nonce: 'of the other one',
        });
      }
    });
    const host = hostWhoseApprover(async (ctx) => {
      await ask(ctx, 'ann');
      isSecond = true;
      await ask(ctx, 'ann');
    }, storage);
    await host.execute('go', THREAD);
    await allow(host, await question(host));
    await until(() => reads > 2);
    const call = await question(host);
    expect(call.questionId).toBe('of the other one');
    await allow(host, call);
    await host.waitForIdle();
  });
});
