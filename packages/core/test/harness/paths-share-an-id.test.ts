/**
 * Paths of one graph that ask under one id each keep their own answer when the turn comes back and
 * they ask in another order (spec 08 § Held tool calls).
 */

import { afterEach, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, HeldCall } from '@noetic-tools/types';
import { inParallel } from '../../src/builders/control-flow-builders';
import { runCode } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { storageOf, THREAD } from './_worker';

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

it.each([
  'swap',
  'guarded',
] as const)('asks once for each, whichever asks first after a park (%s)', async (kind) => {
  const asked: unknown[] = [];
  const answered: string[] = [];
  let slow = 'ann';
  const asks = (id: string) =>
    runCode<ContextData, string, string>({
      id,
      execute: async (_input, ctx) => {
        if (id === slow) {
          await Bun.sleep(30);
        }
        assert(ctx.harness.approve);
        const { action } = await ctx.harness.approve({
          toolName: 'pay',
          toolArgs: id,
          callId: 'own',
          ctx,
        });
        answered.push(id);
        return action;
      },
    });
  const host = new AgentHarness({
    name: 'paths',
    params: {},
    agentGraph: inParallel<ContextData, string, string>({
      id: 'graph',
      mode: 'settle',
      paths: [
        asks('ann'),
        asks('bob'),
      ],
      merge: () => 'over',
    }),
    approveToolCall: async ({ toolArgs }) => {
      asked.push(toolArgs);
      return {
        action: 'hold',
      };
    },
    environment: {
      storage: {
        adapter: storageOf(kind),
        park: {
          graceMs: 50,
          autoWake: false,
        },
      },
    },
  });
  open.push(host);
  await host.execute('go', THREAD);
  const seen: unknown[] = [];
  for (let i = 0; i < 2; i += 1) {
    let call: HeldCall | undefined;
    for (let tries = 0; tries < 1000 && !call; tries += 1) {
      const isParked = (await host.getStoredThread(THREAD.threadId))?.turn?.parked !== undefined;
      call = isParked
        ? (await host.pending(THREAD)).find(({ args }) => !seen.includes(args))
        : undefined;
      await Bun.sleep(2);
    }
    assert(call, 'nothing is asked');
    seen.push(call.args);
    slow = 'bob';
    await host.execute(
      {
        type: 'noetic:decision',
        callId: call.callId,
        questionId: call.questionId,
        action: 'allow',
      },
      THREAD,
    );
  }
  await host.waitForIdle();
  expect(asked.toSorted()).toEqual([
    'ann',
    'bob',
  ]);
  expect((await host.getAgentResponse(THREAD)).text).toBe('over');
  expect(new Set(answered)).toEqual(
    new Set([
      'ann',
      'bob',
    ]),
  );
});
