// What the tool pipeline and the connection gate make of a call that was held for
// approval before. The approval rule changes under the call: `rule.asks` is read on
// every call. See specs/08-runtime § Held tool calls, "The answer stands".

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Context, ContextData, Step, Tool } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { AcpEventBridge } from '../../src/interpreter/acp-events';
import { AcpToolRunner } from '../../src/interpreter/acp-tools';
import { heldCallsOf } from '../../src/runtime/held-calls';
import type { ExecuteToolCallParams } from '../../src/runtime/tool-call';
import { executeToolCall } from '../../src/runtime/tool-call';
import type { ToolCallResult } from '../../src/runtime/tool-call-result';

//#region Fixtures

interface Shop {
  harness: AgentHarness;
  /** What the shop was asked to do, and whether it was told a person confirmed it. */
  sent: Array<{
    args: unknown;
    confirmed: boolean;
  }>;
  setAsks(asks: boolean): void;
  /** Work inside one execution, as a turn's tool round does. */
  inRun(work: (run: Run) => Promise<void>): Promise<void>;
}

interface Run {
  ctx: Context;
  call(params: Partial<ExecuteToolCallParams>): Promise<ToolCallResult>;
  answer(callId: string, action: 'allow' | 'deny'): Promise<void>;
  /** What the tool round does with a call's record once its result is known. */
  settle(callId: string): Promise<void>;
}

const hosts: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
});

function shop(now?: () => number): Shop {
  const approve: string[] = [
    'shop.refund',
  ];
  const sent: Shop['sent'] = [];
  const harness = new AgentHarness({
    name: 'pipeline',
    params: {},
    now,
    connections: {
      shop: {
        provider: createInMemoryConnection({
          operations: {
            'shop.refund': {
              inputSchema: {
                type: 'object',
              },
              run: (args, call) => {
                sent.push({
                  args,
                  confirmed: call.confirmed,
                });
                return 'refunded';
              },
            },
          },
        }),
        policy: {
          approve,
        },
      },
    },
  });
  hosts.push(harness);
  return {
    harness,
    sent,
    setAsks(asks) {
      approve.splice(
        0,
        approve.length,
        ...(asks
          ? [
              'shop.refund',
            ]
          : []),
      );
    },
    async inRun(work) {
      const root = frameworkCast<Step<ContextData, string, string>>({
        kind: 'runCode',
        id: 'host',
        execute: async (_input: string, ctx: Context) => {
          await work(runOf(harness, ctx));
          return 'ok';
        },
      });
      await harness.run(root, 'go', harness.createContext());
    },
  };
}

function runOf(harness: AgentHarness, ctx: Context): Run {
  return {
    ctx,
    call: (params) =>
      executeToolCall({
        toolName: 'shop_shop_refund',
        args: {
          amount: 1,
        },
        tools: ctx.unifiedTools ?? [],
        context: ctx,
        harness: ctx.harness,
        callId: 'call_0',
        ...params,
      }),
    answer: (callId, action) =>
      heldCallsOf(harness).resolve(ctx.id, {
        callId,
        resolution: {
          action,
        },
      }),
    settle: (callId) => heldCallsOf(harness).close(ctx.id, callId),
  };
}

/** A tool that asks by its own `needsApproval`, not in its body. */
function refundTool(asks: boolean, runs: unknown[], input: z.ZodType = z.any()): Tool {
  return frameworkCast<Tool>(
    tool({
      name: 'refund',
      description: 'Refund an order.',
      input,
      output: z.string(),
      needsApproval: asks,
      execute: async (args) => {
        runs.push(args);
        return 'refunded';
      },
    }),
  );
}

//#endregion

describe("a connection call's approval, asked in the tool's body", () => {
  it('is confirmed to the server when it was allowed and the policy was relaxed', async () => {
    const { inRun, setAsks, sent } = shop();
    await inRun(async (run) => {
      expect((await run.call({})).held?.reason).toBe('approval');
      await run.answer('call_0', 'allow');
      setAsks(false);
      expect((await run.call({})).output).toBe('refunded');
    });
    expect(sent).toEqual([
      {
        args: {
          amount: 1,
        },
        confirmed: true,
      },
    ]);
  });

  it('stays held, unanswered, when the policy is relaxed', async () => {
    const { inRun, setAsks, sent } = shop();
    await inRun(async (run) => {
      await run.call({});
      setAsks(false);
      expect((await run.call({})).held?.reason).toBe('approval');
    });
    expect(sent).toEqual([]);
  });

  for (const asks of [
    true,
    false,
  ]) {
    it(`goes by the record's own id, not the call's, when the policy ${asks ? 'still asks' : 'was relaxed'}`, async () => {
      const { inRun, setAsks, sent } = shop();
      await inRun(async (run) => {
        const stable = {
          recordId: 'bridged:1',
        };
        expect((await run.call(stable)).held?.callId).toBe('bridged:1');
        setAsks(asks);
        await run.answer('bridged:1', 'deny');
        // The agent that comes back makes the call again under a new id.
        const again = await run.call({
          ...stable,
          callId: 'call_9',
        });
        expect(again).toMatchObject({
          error: true,
          settled: true,
        });
      });
      expect(sent).toEqual([]);
    });
  }

  it('a bridged ACP call runs once its approval is given, and does not when it is denied', async () => {
    const { inRun, sent, harness } = shop();
    await inRun(async ({ ctx, answer }) => {
      const results = [];
      for (const action of [
        'allow',
        'deny',
      ] as const) {
        const runner = new AcpToolRunner(
          (ctx.unifiedTools ?? []).filter((candidate) => candidate.name === 'shop_shop_refund'),
        );
        runner.bind({
          stepId: `agent-${action}`,
          ctx: frameworkCast<Context<ContextData>>(ctx),
          events: new AcpEventBridge(
            frameworkCast({
              id: `agent-${action}`,
            }),
            frameworkCast<Context<ContextData>>(ctx),
          ),
          fail: (error) => {
            throw error;
          },
        });
        const running = runner.call({
          name: 'shop_shop_refund',
          args: {
            action,
          },
          agentCallId: `call_${action}`,
          signal: new AbortController().signal,
        });
        const scope = {
          executionId: ctx.id,
        };
        let held = await harness.pending(scope);
        while (held.length === 0) {
          await Bun.sleep(1);
          held = await harness.pending(scope);
        }
        assert(held[0]);
        await answer(held[0].callId, action);
        results.push((await running).isError);
      }
      expect(results).toEqual([
        false,
        true,
      ]);
    });
    expect(sent.map((call) => call.args)).toEqual([
      {
        action: 'allow',
      },
    ]);
  });

  it("does not give a call another call's approval because a provider reused its id", async () => {
    const { inRun, sent } = shop();
    await inRun(async (run) => {
      await run.call({});
      await run.answer('call_0', 'allow');
      const other = await run.call({
        args: {
          amount: 999,
        },
      });
      expect(other.held?.args).toEqual({
        amount: 999,
      });
    });
    expect(sent).toEqual([]);
  });

  it('leaves another call under the same id alone when nothing asks for its approval', async () => {
    const { inRun, setAsks, sent } = shop();
    await inRun(async (run) => {
      await run.call({});
      await run.answer('call_0', 'deny');
      setAsks(false);
      const other = await run.call({
        args: {
          amount: 999,
        },
      });
      expect(other.error).toBeUndefined();
    });
    expect(sent.map((call) => call.args)).toEqual([
      {
        amount: 999,
      },
    ]);
  });

  it('applies an answer to a record written before records said who asked', async () => {
    const { inRun, setAsks, sent, harness } = shop();
    await inRun(async (run) => {
      const { held } = await run.call({});
      assert(held);
      await run.settle('call_0');
      await heldCallsOf(harness).open(run.ctx.id, {
        ...held,
        reason: 'approval',
      });
      await run.answer('call_0', 'deny');
      setAsks(false);
      expect((await run.call({})).error).toBe(true);
    });
    expect(sent).toEqual([]);
  });
});

describe('a denial that was already given to the call', () => {
  it('still stands when the run comes back and the policy no longer asks', async () => {
    const { inRun, setAsks, sent, harness } = shop();
    await inRun(async (run) => {
      await run.call({});
      await run.answer('call_0', 'deny');
      expect((await run.call({})).settled).toBe(true);
      await run.settle('call_0');
      expect(
        await harness.pending({
          executionId: run.ctx.id,
        }),
      ).toEqual([]);
      setAsks(false);
      expect((await run.call({})).error).toBe(true);
      // Under a policy that still asks, a person is asked again.
      setAsks(true);
      expect((await run.call({})).held?.reason).toBe('approval');
    });
    expect(sent).toEqual([]);
  });

  it('stands for a tool with its own needsApproval, and one a person allowed runs', async () => {
    const { inRun } = shop();
    const runs: unknown[] = [];
    await inRun(async (run) => {
      const asking = {
        toolName: 'refund',
        tools: [
          refundTool(true, runs),
        ],
      };
      const relaxed = {
        ...asking,
        tools: [
          refundTool(false, runs),
        ],
      };
      await run.call(asking);
      await run.answer('call_0', 'deny');
      await run.call(asking);
      await run.settle('call_0');
      expect((await run.call(relaxed)).error).toBe(true);
      expect(runs).toEqual([]);

      expect((await run.call(asking)).held?.reason).toBe('approval');
      await run.answer('call_0', 'allow');
      await run.call(relaxed);
      await run.settle('call_0');
      expect((await run.call(relaxed)).error).toBeUndefined();
      expect(runs).toHaveLength(2);
    });
  });

  it('is dropped with the rest of the execution when its records are cleared', async () => {
    const { inRun, setAsks, harness } = shop();
    await inRun(async (run) => {
      await run.call({});
      await run.answer('call_0', 'deny');
      await run.settle('call_0');
      await heldCallsOf(harness).clear(run.ctx.id);
      setAsks(false);
      expect((await run.call({})).error).toBeUndefined();
    });
  });

  for (const [at, denied] of [
    [
      999,
      false,
    ],
    [
      1000,
      true,
    ],
    [
      1001,
      true,
    ],
  ] as const) {
    it(`a hold due at 1000 and closed at ${at} ${denied ? 'left a denial' : 'left nothing'}`, async () => {
      let clock = 0;
      const { inRun, harness } = shop(() => clock);
      await inRun(async (run) => {
        const { held } = await run.call({});
        assert(held);
        const holds = heldCallsOf(harness);
        await run.settle('call_0');
        await holds.open(run.ctx.id, {
          ...held,
          reason: 'approval',
          dueAt: 1e3,
        });
        clock = at;
        await run.settle('call_0');
        expect((await holds.prior(run.ctx.id, 'call_0')).denied !== undefined).toBe(denied);
      });
    });
  }

  it('stands for a step.call that runs again in the same place', async () => {
    const { inRun, setAsks, sent, harness } = shop();
    await inRun(async (run) => {
      const refund = step.call({
        id: 'refund',
        connection: 'shop',
        op: 'shop.refund',
        args: {
          amount: 1,
        },
      });
      const first = harness.run(refund, undefined, run.ctx).catch((error: unknown) => error);
      const scope = {
        executionId: run.ctx.id,
      };
      let held = await harness.pending(scope);
      while (held.length === 0) {
        await Bun.sleep(1);
        held = await harness.pending(scope);
      }
      assert(held[0]);
      await run.answer(held[0].callId, 'deny');
      expect(await first).toBeInstanceOf(Error);
      setAsks(false);
      const again = harness.run(refund, undefined, run.ctx);
      expect(await again.catch((error: unknown) => error)).toBeInstanceOf(Error);
    });
    expect(sent).toEqual([]);
  });
});

describe('a held call whose tool now reads its arguments another way', () => {
  it('is asked about again, though nothing asks for approval any more', async () => {
    const { inRun, harness } = shop();
    const runs: unknown[] = [];
    await inRun(async (run) => {
      const input = z.object({
        amount: z.number(),
      });
      await run.call({
        toolName: 'refund',
        tools: [
          refundTool(true, runs, input),
        ],
      });
      await run.answer('call_0', 'deny');
      const again = await run.call({
        toolName: 'refund',
        tools: [
          refundTool(
            false,
            runs,
            input.extend({
              currency: z.string().default('EUR'),
            }),
          ),
        ],
      });
      expect(again.held?.args).toEqual({
        amount: 1,
        currency: 'EUR',
      });
      const pending = await harness.pending({
        executionId: run.ctx.id,
      });
      expect(pending).toHaveLength(1);
    });
    expect(runs).toEqual([]);
  });
});

describe('a call under the id of one that is held', () => {
  it('still goes past the tool layers', async () => {
    const { inRun, sent } = shop();
    await inRun(async (run) => {
      await run.call({});
      const seen: unknown[] = [];
      const harness = new Proxy(run.ctx.harness, {
        get: (target, key) =>
          key === 'beforeToolCall'
            ? async (_layers: unknown, _name: string, args: unknown) => {
                seen.push(args);
                return {
                  action: 'deny',
                };
              }
            : Reflect.get(target, key, target),
      });
      const layers = [
        {
          id: 'rules',
          slot: 100,
          scope: 'thread' as const,
          hooks: {},
        },
      ];
      const args = {
        amount: 999,
      };
      const other = await run.call({
        harness,
        layers,
        args,
      });
      expect(other.error).toBe(true);
      expect(seen).toEqual([
        args,
      ]);
      const same = await run.call({
        harness,
        layers,
      });
      expect(same.held?.reason).toBe('approval');
    });
    expect(sent).toEqual([]);
  });
});
