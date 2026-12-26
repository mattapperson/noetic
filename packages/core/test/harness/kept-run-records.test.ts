// What a finished run leaves on record, and what a store that keeps JSON gives back.
// See specs/23a-step-level-resume § Actions that no step came to.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Context, ContextData, Step, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { storageOf } from './_worker';

type Flow = Step<ContextData, string, string>;

const KINDS = [
  'tool',
  'once',
  'effect',
] as const;

interface Bank {
  readonly paid: string[];
  readonly harness: () => AgentHarness;
  readonly flow: Flow;
  readonly storage: StorageAdapter;
}

function bankOf(kind: (typeof KINDS)[number], then?: () => void): Bank {
  const paid: string[] = [];
  const storage = storageOf('swap');
  const pay = async (): Promise<string> => {
    paid.push('ann');
    return 'paid ann';
  };
  const pays = tool({
    name: 'pay',
    description: 'pays',
    input: z.object({
      to: z.string(),
    }),
    output: z.string(),
    durable: true,
    execute: pay,
  });
  const args = {
    to: 'ann',
  };
  const flow: Flow = runCode({
    id: 'flow',
    execute: async (_input: string, ctx: Context<ContextData>) => {
      const result = await ctx.harness.run(
        frameworkCast<Flow>(
          kind === 'tool'
            ? invokeTool({
                id: 'pay',
                tool: pays,
                args,
              })
            : step.call({
                id: 'pay',
                connection: 'bank',
                op: kind,
                args,
              }),
        ),
        'pay',
        ctx,
      );
      then?.();
      return result;
    },
  });
  return {
    paid,
    storage,
    flow,
    harness: () =>
      new AgentHarness({
        name: 'kept',
        params: {},
        connections: {
          bank: {
            provider: createInMemoryConnection({
              instance: 'the bank',
              operations: {
                once: {
                  once: true,
                  run: pay,
                },
                effect: {
                  effects: true,
                  run: pay,
                },
              },
            }),
          },
        },
        environment: {
          storage: {
            adapter: storage,
            park: {
              autoWake: false,
            },
          },
        },
      }),
  };
}

const actionsIn = async ({ storage }: Bank): Promise<string[]> =>
  [
    ...(await storage.list('execution:')),
  ].filter((key) => /:(intent|pending|held|ledger):/.test(key));

describe('a run that the app keeps', () => {
  it.each(KINDS)('leaves nothing of what it did on record once it is over: %s', async (kind) => {
    const bank = bankOf(kind);
    const harness = bank.harness();
    const ctx = harness.createContext();
    expect(await harness.run(bank.flow, 'go', ctx)).toBe('paid ann');
    expect(bank.paid).toHaveLength(1);
    expect(await actionsIn(bank)).toEqual([]);
    // Another run of the flow is another payment.
    expect(await harness.run(bank.flow, 'go', ctx)).toBe('paid ann');
    expect(bank.paid).toHaveLength(2);
    expect(await actionsIn(bank)).toEqual([]);
  });

  it.each(KINDS)('keeps what it did while it is not over: %s', async (kind) => {
    let isDown = true;
    const bank = bankOf(kind, () => {
      if (isDown) {
        throw new Error('no mail');
      }
    });
    const harness = bank.harness();
    const ctx = harness.createContext();
    await expect(harness.run(bank.flow, 'go', ctx)).rejects.toThrow('no mail');
    expect(await actionsIn(bank)).not.toEqual([]);
    isDown = false;
    const other = bank.harness();
    const again = await other.restore(ctx.id);
    assert(again);
    expect(await other.run(bank.flow, 'go', again)).toBe('paid ann');
    expect(bank.paid).toHaveLength(1);
    expect(await actionsIn(bank)).toEqual([]);
  });
});

describe('a step that gives nothing back', () => {
  it('is not run again by another host, on a store that keeps JSON', async () => {
    const storage = storageOf('swap');
    let runs = 0;
    let isDown = true;
    const flow: Flow = runCode({
      id: 'flow',
      execute: async (_input: string, ctx: Context<ContextData>) => {
        const nothing = await ctx.harness.run(
          runCode<ContextData, string, void>({
            id: 'notes',
            execute: async () => {
              runs += 1;
            },
          }),
          'note',
          ctx,
        );
        expect(nothing).toBeUndefined();
        if (isDown) {
          throw new Error('no mail');
        }
        return 'done';
      },
    });
    const harness = (): AgentHarness =>
      new AgentHarness({
        name: 'notes',
        params: {},
        environment: {
          storage: {
            adapter: storage,
          },
        },
      });
    const first = harness();
    const ctx = first.createContext();
    await expect(first.run(flow, 'go', ctx)).rejects.toThrow('no mail');
    isDown = false;
    const other = harness();
    const again = await other.restore(ctx.id);
    assert(again);
    expect(await other.run(flow, 'go', again)).toBe('done');
    expect(runs).toBe(1);
  });
});
