// Two people on one thread: the wake meant for one person's turn leaves the other's alone.
// See specs/23-durable-execution § Parked turns.

import { expect, it } from 'bun:test';
import type { ContextData, DeliveryMode, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { runCode, step } from '../../src/builders/step-builders';
import { defineSource } from '../../src/connections/sources';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { sleep } from '../_helpers';

const THREAD = {
  threadId: 't',
};

it('auto-wake wakes only the turn it watched, also when another replaces that one meanwhile', async () => {
  /** Whose options each run of a turn had. */
  const runs: unknown[] = [];
  /** A Worker whose turns wait for a reply that never comes, `ms` at most. */
  const worker = (adapter: StorageAdapter, ms: number) => {
    const harness = new AgentHarness({
      name: 'two-people',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'flow',
        execute: async (_input, ctx) => {
          runs.push(ctx.resourceId);
          const wait = step.wait({
            id: 'wait',
            connection: 'inbox',
            event: 'reply',
            timeoutMs: ms,
          });
          await ctx.harness.run(wait, undefined, ctx);
          return '';
        },
      }),
      connections: {
        inbox: defineSource({
          events: {
            reply: z.string(),
          },
          start: () => new Promise(() => undefined),
        }),
      },
      environment: {
        storage: {
          adapter,
          park: {
            graceMs: 0,
            autoWake: true,
          },
        },
      },
    });
    return async (person: string, deliveryMode?: DeliveryMode) => {
      await harness.execute(person, {
        ...THREAD,
        resourceId: person,
        deliveryMode,
      });
      expect((await harness.getAgentResponse(THREAD)).parked).toBeDefined();
    };
  };
  const storage = createInMemoryStorage({
    swap: true,
  });
  let isDue = false;
  const alice = worker(
    {
      ...storage,
      get: async <T>(key: string) => {
        const row = await storage.get<T>(key);
        if (isDue && key === 'session:t') {
          // Alice's deadline has come, and Bob interrupts just after her turn was looked up.
          isDue = false;
          await bob('bob', 'interrupt');
        }
        return row;
      },
    },
    50,
  );
  const bob = worker(storage, 6e4);
  await alice('alice');
  isDue = true;
  await sleep(300);
  expect(isDue).toBe(false);
  expect(runs).toEqual([
    'alice',
    'bob',
  ]);
});
