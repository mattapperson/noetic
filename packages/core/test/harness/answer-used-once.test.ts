/**
 * An answer that a step's call went on with is kept for a run that has to make the call again, and
 * for nothing else (spec 08 § Held tool calls): whoever makes another call under its id is asked.
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  AgentHarnessContract,
  Context,
  ContextData,
  Step,
  StreamEvent,
} from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { hold, tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { faulty, leaseElsewhere, STORAGES, storageOf, THREAD } from './_worker';

type Flow = Step<ContextData, string, string>;

/** Ways to call the step again after its tool failed. */
const AGAIN: Record<string, (pay: Flow) => Flow> = {
  'a retry': (pay) => ({
    ...pay,
    execution: {
      retry: {
        maxAttempts: 2,
        initialDelay: 0,
        backoff: 'fixed',
      },
    },
  }),
  'another call in one body': (pay) =>
    runCode({
      id: 'twice',
      execute: async (input, ctx) => {
        await ctx.harness.run(pay, input, ctx).catch(() => undefined);
        return ctx.harness.run(pay, input, ctx);
      },
    }),
  'a path that a person lets run again': (pay) =>
    inParallel({
      id: 'graph',
      mode: 'settle',
      onFailure: 'hold',
      paths: [
        pay,
      ],
      merge: ([paid]) => (paid?.status === 'fulfilled' && paid.value) || 'failed',
    }),
};

const cells = STORAGES.flatMap((storage) =>
  Object.keys(AGAIN).flatMap((again) =>
    [
      false,
      true,
    ].map((isOpen) => ({
      storage,
      again,
      isOpen,
    })),
  ),
);

describe('a call made again after its tool failed', () => {
  it.each(cells)('is put to a person again: %j', async ({ storage, again, isOpen }) => {
    const adapter = storageOf(storage);
    const asked: string[] = [];
    let runs = 0;
    const pay = invokeTool<ContextData, string, string>({
      id: 'pay',
      tool: tool({
        name: 'pay',
        description: 'Pays',
        input: z.string(),
        output: z.string(),
        needsApproval: true,
        execute: async () => {
          runs += 1;
          if (runs === 1) {
            throw new Error('no money');
          }
          return isOpen ? hold() : 'paid';
        },
      }),
    });
    const harness = new AgentHarness({
      name: 'once',
      params: {},
      agentGraph: AGAIN[again]?.(pay) ?? pay,
      ...(adapter && {
        environment: {
          storage: {
            adapter,
          },
        },
      }),
      onHeld: async ({ reason }) => {
        asked.push(reason);
        return reason === 'result'
          ? {
              output: 'paid',
            }
          : {
              action: 'allow',
            };
      },
    });
    await harness.execute('go', THREAD);
    const { text } = await harness.getAgentResponse(THREAD);
    expect(text).toBe('paid');
    expect(runs).toBe(2);
    expect(asked.filter((reason) => reason !== 'path')).toEqual([
      'approval',
      'approval',
      ...(isOpen
        ? [
            'result',
          ]
        : []),
    ]);
    await harness.close();
  });
});

async function hearInto(said: string[], stream: AsyncIterable<StreamEvent>): Promise<void> {
  for await (const { type } of stream) {
    said.push(type);
  }
}

/** Asks under the id that every question in these tests has. */
async function ask(harness: AgentHarnessContract, ctx: Context<ContextData>): Promise<void> {
  assert(harness.approve);
  await harness.approve({
    toolName: 'pay',
    toolArgs: '',
    callId: 'own',
    ctx,
  });
}

const asks = (id: string): Flow =>
  runCode({
    id,
    execute: async (_input, ctx) => {
      await ask(ctx.harness, ctx);
      return 'done';
    },
  });

/** Ways that two pieces of work ask under one id. */
const SHARED: Record<string, Flow> = {
  'in turn, in one body': runCode({
    id: 'both',
    execute: async (_input, ctx) => {
      await ask(ctx.harness, ctx);
      await ask(ctx.harness, ctx);
      return 'done';
    },
  }),
  'at once, in one body': runCode({
    id: 'both',
    execute: async (_input, ctx) => {
      await Promise.all([
        ask(ctx.harness, ctx),
        ask(ctx.harness, ctx),
      ]);
      return 'done';
    },
  }),
  'in a body and in a step that it runs': runCode({
    id: 'both',
    execute: async (input, ctx) => {
      await ask(ctx.harness, ctx);
      return ctx.harness.run(asks('inner'), input, ctx);
    },
  }),
};

describe('two pieces of work that ask under one id', () => {
  it.each(
    STORAGES.flatMap((storage) =>
      Object.keys(SHARED).map((shared) => ({
        storage,
        shared,
      })),
    ),
  )('need an answer each: %j', async ({ storage, shared }) => {
    const adapter = storageOf(storage);
    let asked = 0;
    const harness = new AgentHarness({
      name: 'once',
      params: {},
      agentGraph: SHARED[shared],
      ...(adapter && {
        environment: {
          storage: {
            adapter,
          },
        },
      }),
      onHeld: async () => {
        asked += 1;
        return {
          action: 'allow',
        };
      },
    });
    await harness.execute('go', THREAD);
    expect((await harness.getAgentResponse(THREAD)).text).toBe('done');
    expect(asked).toBe(2);
    await harness.close();
  });

  it.each([
    'none',
    'swap',
  ] as const)('show the second in pending() once the first is answered (%s)', async (storage) => {
    const adapter = storageOf(storage);
    const harness = new AgentHarness({
      name: 'once',
      params: {},
      agentGraph: SHARED['at once, in one body'],
      ...(adapter && {
        environment: {
          storage: {
            adapter,
          },
        },
      }),
    });
    const said: string[] = [];
    void hearInto(said, harness.getFullStream(THREAD));
    const answerOne = async (): Promise<void> => {
      let [call] = await harness.pending(THREAD);
      for (let i = 0; i < 200 && !call; i += 1) {
        await Bun.sleep(1);
        [call] = await harness.pending(THREAD);
      }
      expect(call?.callId).toStartWith('own');
      await harness.execute(
        {
          type: 'noetic:decision',
          callId: call?.callId ?? '',
          questionId: call?.questionId,
          action: 'allow',
        },
        THREAD,
      );
    };
    await harness.execute('go', THREAD);
    await answerOne();
    await Bun.sleep(5);
    expect(await harness.pending(THREAD)).toHaveLength(1);
    expect(said.filter((type) => type.endsWith(':tool_call_held')).length).toBeGreaterThan(1);
    await answerOne();
    await harness.waitForIdle();
    expect((await harness.getAgentResponse(THREAD)).text).toBe('done');
    expect(await harness.pending(THREAD)).toEqual([]);
    await harness.close();
  });

  it.each([
    'swap',
    'guarded',
  ] as const)('need one each wherever the host dies (%s)', async (storage) => {
    const wrong: number[] = [];
    let at = 1;
    for (; at < 200; at += 1) {
      const adapter = storageOf(storage);
      const broken = faulty(adapter, 'is the last of its host');
      /** The steps that got as far as asking, and those a person was asked about since. */
      let current = '';
      const asked = new Set<string>();
      const pays = (id: string): Flow =>
        runCode({
          id,
          execute: async (_input, ctx) => {
            current = id;
            await ask(ctx.harness, ctx);
            if (!asked.has(id)) {
              wrong.push(at);
            }
            return 'done';
          },
        });
      const open = (over: typeof adapter): AgentHarness =>
        new AgentHarness({
          name: 'once',
          params: {},
          agentGraph: runCode({
            id: 'both',
            execute: async (input, ctx) => {
              await ctx.harness.run(pays('first'), input, ctx);
              return ctx.harness.run(pays('second'), input, ctx);
            },
          }),
          environment: {
            storage: {
              adapter: over,
              park: {
                graceMs: 0,
                autoWake: false,
              },
            },
          },
          onHeld: async () => {
            asked.add(current);
            return {
              action: 'allow',
            };
          },
        });
      const first = open(broken.storage);
      broken.arm(at);
      const done = first
        .execute('go', {
          ...THREAD,
          messageId: 'm-1',
        })
        .then(() => first.waitForIdle())
        .catch(() => undefined);
      const hit = async (): Promise<void> => {
        while (!broken.isHit()) {
          await Bun.sleep(1);
        }
        await Bun.sleep(5);
      };
      await Promise.race([
        done,
        hit(),
      ]);
      if (!broken.isHit()) {
        await first.close();
        break;
      }
      broken.die();
      await leaseElsewhere(adapter, 0);
      const second = open(adapter);
      await second.wake(THREAD).catch(() => undefined);
      await second.waitForIdle();
      await Promise.race([
        Promise.allSettled([
          first.close(),
          second.close(),
        ]),
        Bun.sleep(5),
      ]);
    }
    expect(wrong).toEqual([]);
    expect(at).toBeGreaterThan(30);
    expect(at).toBeLessThan(200);
  }, 6e4);
});
