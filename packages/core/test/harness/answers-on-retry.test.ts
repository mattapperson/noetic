/**
 * What an approval is good for when the step it was given in is retried (spec 08 § Held tool
 * calls): one run of a tool with `needsApproval`, or a question that the step's own code asks.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, HeldCall, Step } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { Storage } from './_worker';
import { STORAGES, storageOf, THREAD } from './_worker';

type Flow = Step<ContextData, string, string>;

/** What the first try asks about, and the second. */
const AMOUNTS = {
  'the same arguments': [
    'one',
    'one',
  ],
  'other arguments': [
    'one',
    'two',
  ],
} as const;
type Arguments = keyof typeof AMOUNTS;

const RETRY = {
  maxAttempts: 2,
  initialDelay: 0,
  backoff: 'fixed',
} as const;

let host: AgentHarness | undefined;
afterEach(() => host?.close());

/** Pays, but not the first time. */
function flaky(paid: string[]): (amount: string) => Promise<string> {
  let tries = 0;
  return async (amount) => {
    tries += 1;
    if (tries === 1) {
      throw new Error('no money');
    }
    paid.push(amount);
    return amount;
  };
}

/** Runs `flow`, whose every question a person allows, and resolves with what they were asked. */
async function askedIn(flow: Flow, storage: Storage): Promise<HeldCall['args'][]> {
  const asked: HeldCall['args'][] = [];
  const adapter = storageOf(storage);
  host = new AgentHarness({
    name: 'retried',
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
      asked.push(args);
      return {
        action: 'allow',
      };
    },
  });
  await host.execute('go', THREAD);
  await host.getAgentResponse(THREAD);
  return asked;
}

const cells = STORAGES.flatMap((storage) =>
  (
    [
      'the same arguments',
      'other arguments',
    ] satisfies Arguments[]
  ).map((which) => ({
    storage,
    which,
  })),
);

describe('a step with execution.retry whose first try fails', () => {
  it.each(cells)('asks again for a tool with needsApproval: %j', async ({ storage, which }) => {
    const amounts = AMOUNTS[which];
    const paid: string[] = [];
    let tries = 0;
    const pay = flaky(paid);
    const flow: Flow = {
      ...invokeTool<ContextData, string, string>({
        id: 'pay',
        tool: tool({
          name: 'pay',
          description: 'Pays',
          input: z.string(),
          output: z.string(),
          needsApproval: true,
          execute: pay,
        }),
        args: () => {
          const amount = amounts[tries];
          tries += 1;
          return amount;
        },
      }),
      execution: {
        retry: RETRY,
      },
    };
    expect(await askedIn(flow, storage)).toEqual([
      ...amounts,
    ]);
    expect(paid).toEqual([
      amounts[1],
    ]);
  });

  it.each(cells)('asks again in harness.approve() for other arguments only: %j', async ({
    storage,
    which,
  }) => {
    const amounts = AMOUNTS[which];
    const paid: string[] = [];
    let tries = 0;
    const pay = flaky(paid);
    const flow: Flow = {
      ...runCode<ContextData, string, string>({
        id: 'pay',
        execute: async (_input, ctx) => {
          const amount = amounts[tries];
          assert(amount && ctx.harness.approve);
          tries += 1;
          const { action } = await ctx.harness.approve({
            toolName: 'pay',
            toolArgs: amount,
            callId: 'own',
            ctx,
          });
          assert(action === 'allow');
          return pay(amount);
        },
      }),
      execution: {
        retry: RETRY,
      },
    };
    expect(await askedIn(flow, storage)).toEqual([
      ...new Set(amounts),
    ]);
    expect(paid).toEqual([
      amounts[1],
    ]);
  });
});
