/**
 * A turn another host takes over does not wait for a tool its agent left running
 * (spec 38 § Running a call).
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { AcpAgent, AcpClientHost, AcpSession, ContextData } from '@noetic-tools/types';
import { z } from 'zod';
import {
  AgentHarness,
  createInMemoryStorage,
  createInMemorySubprocessAdapter,
  step,
  tool,
} from '../../src/index';
import { TURN_CUT_ABORT } from '../../src/runtime/durable/parking';
import { leaseKey } from '../../src/runtime/durable/turn-lease';
import { makeMessage, sleep } from '../_helpers';

//#region Fixtures

const scope = {
  threadId: 't',
};

/**
 * An agent that calls `work` and ends its turn without waiting for it, or, when `deaf`, one
 * whose prompt fails only when its turn is let go of.
 */
function impatientAgent(started: Promise<void>, isDeaf: boolean): AcpAgent {
  const session = (host: AcpClientHost): AcpSession => ({
    sessionId: 's',
    availableCommands: [],
    async prompt({ signal }) {
      void host.tools?.call({
        name: 'work',
        args: {},
        signal: new AbortController().signal,
      });
      await started;
      if (isDeaf) {
        await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('let go of')));
        });
      }
      return {
        stopReason: 'end_turn',
        items: [
          makeMessage('assistant', 'gave up on it'),
        ],
        text: 'gave up on it',
      };
    },
    async cancel() {},
    async setMode() {},
    async setModel() {},
  });
  return {
    specificationVersion: 'acp-v1',
    agentId: 'impatient',
    connect: async ({ host }) => ({
      agentCapabilities: {},
      authMethods: [],
      protocolVersion: 1,
      fingerprintFor: () => 'same',
      async authenticate() {},
      newSession: async () => session(host),
      loadSession: async () => session(host),
      async close() {},
    }),
  };
}

function hostOn(storage: StorageAdapter, work: Promise<void>, isDeaf = false) {
  const started = Promise.withResolvers<void>();
  const code = step.acpAgent<ContextData, string, string>({
    id: 'code',
    agent: impatientAgent(started.promise, isDeaf),
    prompt: 'Work.',
    tools: [
      tool({
        name: 'work',
        description: 'Work.',
        input: z.object({}),
        output: z.string(),
        execute: async () => {
          started.resolve();
          await work;
          return 'worked';
        },
      }),
    ],
  });
  const harness = new AgentHarness({
    name: 'lost',
    params: {},
    agentGraph: code,
    environment: {
      subprocess: createInMemorySubprocessAdapter(),
      storage: {
        adapter: storage,
        lease: {
          ttlMs: 150,
        },
      },
    },
  });
  return {
    harness,
    code,
    started: started.promise,
  };
}

async function takeLease(storage: StorageAdapter): Promise<void> {
  const lease = await storage.get<Record<string, unknown>>(leaseKey('t'));
  assert(lease);
  await storage.set(leaseKey('t'), {
    ...lease,
    holder: 'another-host',
    term: Number(lease.term) + 1,
    heldUntil: Date.now() + 1,
  });
}

//#endregion

describe('a turn whose agent answered while a tool it called still runs', () => {
  it('ends at once when another host takes the turn over', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const work = Promise.withResolvers<void>();
    const { harness, started } = hostOn(storage, work.promise);
    await harness.execute('go', scope);
    await started;
    await sleep(20);
    await takeLease(storage);
    const response = await Promise.race([
      harness.getAgentResponse(scope),
      sleep(2e3),
    ]);
    work.resolve();
    expect(response?.cut?.reason).toBe('lease_lost');
    await harness.close();
  });

  it('waits for the tool when the turn is cut and no host can take the agent over', async () => {
    const work = Promise.withResolvers<void>();
    const { harness, code, started } = hostOn(
      createInMemoryStorage({
        swap: true,
      }),
      work.promise,
    );
    let output: string | undefined;
    const ctx = harness.createContext();
    const run = harness.run(code, 'go', ctx).then((value) => {
      output = String(value);
    });
    await started;
    await sleep(20);
    ctx.abort(TURN_CUT_ABORT);
    await sleep(50);
    expect(output).toBeUndefined();
    work.resolve();
    await run;
    expect(output).toBe('gave up on it');
    await harness.close();
  });

  it('ends at once when the turn is cut before the agent answered, whoever can reach the agent', async () => {
    const work = Promise.withResolvers<void>();
    const { harness, code, started } = hostOn(
      createInMemoryStorage({
        swap: true,
      }),
      work.promise,
      true,
    );
    const ctx = harness.createContext();
    const run = harness.run(code, 'go', ctx).catch((error: unknown) => error);
    await started;
    await sleep(20);
    ctx.abort(TURN_CUT_ABORT);
    const ended = await Promise.race([
      run,
      sleep(2e3).then(() => 'still waiting'),
    ]);
    work.resolve();
    expect(ended).toBeInstanceOf(Error);
    await harness.close();
  });

  it('waits for the tool when the turn is aborted: the call is still its own', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const work = Promise.withResolvers<void>();
    const { harness, started } = hostOn(storage, work.promise);
    await harness.execute('go', scope);
    await started;
    let isAborted = false;
    const aborted = harness.abort(scope).then(() => {
      isAborted = true;
    });
    await sleep(100);
    expect(isAborted).toBe(false);
    work.resolve();
    await aborted;
    await harness.close();
  });
});
