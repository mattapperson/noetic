/** Agents that code starts at once, each cut off after a round that paid. */

import type { ContextData, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';
import type { Release } from './_left-steps';
import { faulty, storageOf, THREAD } from './_worker';

const never = (): Promise<never> => new Promise(() => undefined);

/** A model that pays twice, one round after the other, and is done. */
export const startPayingModel = (): FakeOpenRouter =>
  startFakeOpenRouter((input) => {
    const rounds = JSON.stringify(input).split('"function_call_output"').length - 1;
    const id = crypto.randomUUID().slice(0, 12);
    if (rounds < 2) {
      return [
        {
          type: 'function_call',
          id: `f${id}`,
          call_id: `call_${id}`,
          name: 'pays',
          arguments: JSON.stringify({
            round: rounds,
          }),
          status: 'completed',
        },
      ];
    }
    return [
      {
        type: 'message',
        id: `m${id}`,
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'paid',
            annotations: [],
          },
        ],
      },
    ];
  });

export function hostOf(
  { AgentHarness, callModel, runCode, spawn, tool }: Release,
  {
    model,
    storage,
    order,
    pays: act,
  }: {
    model: FakeOpenRouter;
    storage: StorageAdapter;
    order: ReadonlyArray<number>;
    pays: (round: number) => Promise<string>;
  },
): AgentHarness {
  return new AgentHarness({
    name: 'stuck',
    params: {},
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: model.baseUrl,
    },
    agentGraph: runCode<ContextData, string, string>({
      id: 'code',
      execute: async (_input, ctx) => {
        const pays = tool({
          name: 'pays',
          description: 'pays',
          input: z.object({
            round: z.number(),
          }),
          output: z.string(),
          durable: true,
          execute: ({ round }) => act(round),
        });
        const all = await Promise.all(
          order.map((at) =>
            ctx.harness.run(
              spawn<ContextData, string, string>({
                id: 'holds',
                child: callModel({
                  id: 'agent',
                  model: 'test/m',
                  tools: [
                    pays,
                  ],
                }),
              }),
              `pay ${at}`,
              ctx,
            ),
          ),
        );
        return all.join();
      },
    }),
    environment: {
      storage: {
        adapter: storage,
        park: {
          graceMs: 0,
          autoWake: false,
        },
      },
    },
  });
}

/** What `release` leaves when its host dies while each agent pays for the second time. */
export async function leavesAgents(
  release: Release,
  model: FakeOpenRouter,
): Promise<StorageAdapter> {
  const storage = storageOf('swap');
  const dying = faulty(storage, 'fails');
  let hanging = 0;
  const host = hostOf(release, {
    model,
    storage: dying.storage,
    order: [
      0,
      1,
    ],
    pays: async (round) => {
      if (round === 0) {
        return 'paid';
      }
      hanging += 1;
      return never();
    },
  });
  await host.execute('go', {
    ...THREAD,
    messageId: 'm-1',
  });
  while (hanging < 2) {
    await Bun.sleep(1);
  }
  await Bun.sleep(20);
  dying.die();
  return storage;
}
