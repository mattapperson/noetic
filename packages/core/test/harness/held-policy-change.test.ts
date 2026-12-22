// A held call keeps the answer a person gave it, even when what asked for approval
// (a tool's `needsApproval`, a connection's `policy`) stopped asking while it was
// held. See specs/08-runtime § Held tool calls.

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { ContextData, HeldCall, Step } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel, invokeTool, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { hydrateWorkflow } from '../../src/builders/workflow-source';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { execute } from '../../src/interpreter/execute';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import type { FakeOpenRouter } from '../_helpers';
import { startFakeOpenRouter } from '../_helpers';

//#region Fixtures

const THREAD = {
  threadId: 't',
};
const REFUND = {
  amount: 420,
};

const servers: FakeOpenRouter[] = [];
const hosts: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

/** Asks for the refund once, then answers with what came back. */
function serverAsking(name: string): FakeOpenRouter {
  const server = startFakeOpenRouter((input) => {
    const done = JSON.stringify(input).includes('function_call_output');
    return done
      ? [
          {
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
          },
        ]
      : [
          {
            type: 'function_call',
            id: 'fc',
            call_id: 'call_refund',
            name,
            arguments: JSON.stringify(REFUND),
            status: 'completed',
          },
        ];
  });
  servers.push(server);
  return server;
}

interface Host {
  storage: StorageAdapter;
  asks: boolean;
  runs: number[];
}

function refundTool({ asks, runs }: Host) {
  return tool({
    name: 'refund',
    description: 'Refund an order.',
    input: z.object({
      amount: z.number(),
    }),
    output: z.string(),
    needsApproval: asks,
    execute: async ({ amount }) => {
      runs.push(amount);
      return `refunded ${amount}`;
    },
  });
}

function hostOf(
  { storage, asks, runs }: Host,
  agentGraph: Step<ContextData, string, string>,
  server?: FakeOpenRouter,
): AgentHarness {
  const host = new AgentHarness({
    name: 'policy-change',
    params: {},
    agentGraph,
    connections: {
      shop: {
        provider: createInMemoryConnection({
          operations: {
            'shop.refund': {
              inputSchema: {
                type: 'object',
                properties: {
                  amount: {
                    type: 'number',
                  },
                },
              },
              run: () => {
                runs.push(REFUND.amount);
                return 'refunded';
              },
            },
          },
        }),
        policy: asks
          ? {
              approve: [
                'shop.refund',
              ],
            }
          : {
              allow: [
                'shop.refund',
              ],
            },
      },
    },
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: server?.baseUrl ?? 'http://127.0.0.1:1',
    },
    environment: {
      storage: {
        adapter: storage,
        lease: {
          waitMs: 0,
        },
        park: {
          graceMs: 0,
        },
      },
    },
  });
  hosts.push(host);
  return host;
}

/** Ways a call comes to be held for approval, each as a host that does or does not ask. */
const callers: Record<string, (host: Host) => AgentHarness> = {
  "a model's tool call": (host) =>
    hostOf(
      host,
      callModel<ContextData, string, string>({
        id: 'agent',
        model: 'test/model',
        tools: [
          refundTool(host),
        ],
      }),
      serverAsking('refund'),
    ),
  "a model's connection call": (host) =>
    hostOf(
      host,
      callModel<ContextData, string, string>({
        id: 'agent',
        model: 'test/model',
      }),
      serverAsking('shop_shop_refund'),
    ),
  'an invokeTool step': (host) =>
    hostOf(
      host,
      frameworkCast<Step<ContextData, string, string>>(
        invokeTool({
          id: 'refund-step',
          tool: refundTool(host),
          args: REFUND,
        }),
      ),
    ),
  'a step.call step': (host) =>
    hostOf(
      host,
      frameworkCast<Step<ContextData, string, string>>(
        step.call({
          id: 'refund-call',
          connection: 'shop',
          op: 'shop.refund',
          args: REFUND,
        }),
      ),
    ),
  "a document's call node": (host) =>
    hostOf(
      host,
      frameworkCast<Step<ContextData, string, string>>(
        hydrateWorkflow(
          {
            version: 1,
            connections: {
              shop: {},
            },
            root: {
              kind: 'call',
              id: 'refund-node',
              connection: 'shop',
              op: 'shop.refund',
              args: REFUND,
            },
          },
          {
            tools: new Map(),
            executeStep: execute,
          },
        ),
      ),
    ),
};

/** Hold the refund on a host that asks, and hand the thread to one that does not. */
async function heldThenRelaxed(caller: (host: Host) => AgentHarness): Promise<{
  next: AgentHarness;
  held: HeldCall;
  runs: number[];
}> {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const runs: number[] = [];
  const first = caller({
    storage,
    asks: true,
    runs,
  });
  await first.execute('go', THREAD);
  const parked = await first.getAgentResponse(THREAD);
  assert(parked.parked);
  const [held] = await first.pending(THREAD);
  assert(held);
  expect(held.reason).toBe('approval');
  await first.close();
  return {
    next: caller({
      storage,
      asks: false,
      runs,
    }),
    held,
    runs,
  };
}

//#endregion

describe('a call held for approval that no longer needs it', () => {
  for (const [name, caller] of Object.entries(callers)) {
    it(`does not run ${name} a person denied`, async () => {
      const { next, held, runs } = await heldThenRelaxed(caller);
      await next.execute(
        {
          type: 'noetic:decision',
          callId: held.callId,
          action: 'deny',
          guidance: 'not today',
        },
        THREAD,
      );
      await next.getAgentResponse(THREAD).catch(() => undefined);
      expect(runs).toEqual([]);
      expect(await next.pending(THREAD)).toEqual([]);
    });

    it(`runs ${name} once when a person allows it`, async () => {
      const { next, held, runs } = await heldThenRelaxed(caller);
      await next.execute(
        {
          type: 'noetic:decision',
          callId: held.callId,
          action: 'allow',
        },
        THREAD,
      );
      const response = await next.getAgentResponse(THREAD);
      expect(response.parked).toBeUndefined();
      expect(runs).toEqual([
        REFUND.amount,
      ]);
      expect(await next.pending(THREAD)).toEqual([]);
    });
  }
});
