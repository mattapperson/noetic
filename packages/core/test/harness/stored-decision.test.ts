/**
 * `getStoredThread()` tells of a decision that no run has acted on (spec 23 § Parked turns): the host
 * that took it can be gone, and whoever finds the turn then has to wake it.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  ContextData,
  DecisionItem,
  HeldCall,
  StorageAdapter,
  StoredTurn,
} from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { quickLooks, storageOf, THREAD } from './_worker';

quickLooks();

const open: AgentHarness[] = [];
/** What `turnOptions` was asked about. */
const asked: StoredTurn[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

const asking = invokeTool({
  id: 'ask',
  tool: tool({
    name: 'ask',
    description: 'Asks',
    needsApproval: true,
    input: z.object({}),
    output: z.string(),
    execute: async () => 'yes',
  }),
});

function hostOver(storage: StorageAdapter): AgentHarness {
  const host = new AgentHarness({
    name: 'asking',
    params: {},
    turnOptions: (turn) => {
      asked.push(turn);
      return {};
    },
    agentGraph: runCode<ContextData, string, string>({
      id: 'root',
      execute: (_input, ctx) => ctx.harness.run(asking, {}, ctx),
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
  open.push(host);
  return host;
}

/** `storage` of a host that dies at its first write of the thread's record, once that is `stored`, or before. */
function diesAtRecord(storage: StorageAdapter, died: () => void, stored: boolean): StorageAdapter {
  let isDead = false;
  const write = async <T>(key: string, next: unknown, change: () => Promise<T>): Promise<T> => {
    if (!isDead && (!key.startsWith('session:') || next === undefined)) {
      return change();
    }
    if (!isDead && stored) {
      await change();
    }
    isDead = true;
    died();
    return new Promise(() => undefined);
  };
  const { swap, swapGuarded } = storage;
  return {
    get: (key) => storage.get(key),
    list: (prefix) => storage.list(prefix),
    delete: (key) => write(key, undefined, () => storage.delete(key)),
    set: (key, value) => write(key, value, () => storage.set(key, value)),
    ...(swap && {
      swap: (key, prev, next) => write(key, next, () => swap(key, prev, next)),
    }),
    ...(swapGuarded && {
      swapGuarded: (change) => write(change.key, change.next, () => swapGuarded(change)),
    }),
  };
}

/** Does `act` on a host that dies at its first write of the thread's record. */
async function onDyingHost(
  storage: StorageAdapter,
  stored: boolean,
  act: (host: AgentHarness) => Promise<unknown>,
): Promise<void> {
  const died = Promise.withResolvers<void>();
  const dying = hostOver(diesAtRecord(storage, died.resolve, stored));
  // It never closes: what it waits for does not come.
  open.pop();
  void act(dying);
  await died.promise;
}

const allowed = ({ callId, questionId }: HeldCall): DecisionItem => ({
  type: 'noetic:decision',
  callId,
  questionId,
  action: 'allow',
});

describe('a stored turn that was decided about', () => {
  it.each([
    'swap',
    'guarded',
  ] as const)('says so until a run acts on it, on %s', async (kind) => {
    const storage = storageOf(kind);
    const host = hostOver(storage);
    const turn = async () => (await host.getStoredThread(THREAD.threadId))?.turn;
    await host.execute('go', THREAD);
    await host.waitForIdle();
    expect(await turn()).toMatchObject({
      parked: {},
    });
    expect((await turn())?.decided).toBeUndefined();

    const [held] = await host.pending(THREAD);
    assert(held);
    // It stores the answer, and dies before the thread's record says that there is one.
    await onDyingHost(storage, false, (dying) => dying.execute(allowed(held), THREAD));
    expect(await turn()).toMatchObject({
      parked: {},
      decided: true,
    });

    await host.wake(THREAD);
    await host.waitForIdle();
    expect(asked.at(-1)?.decided).toBe(true);
    expect(await turn()).toBeUndefined();
  });

  it('is not a stuck one, until the host settles that', async () => {
    const storage = storageOf('swap');
    const host = hostOver(storage);
    const turn = async () => (await host.getStoredThread(THREAD.threadId))?.turn;
    await host.execute('go', THREAD);
    await host.waitForIdle();
    const [held] = await host.pending(THREAD);
    assert(held);
    const key = `session:${THREAD.threadId}`;
    const record = await storage.get<{
      turn: Record<string, unknown>;
    }>(key);
    assert(record);
    const { parked: _parked, ...rest } = record.turn;
    await storage.set(key, {
      ...record,
      turn: {
        ...rest,
        stuck: {
          path: 'ask',
          from: 'v1',
          to: 'v2',
        },
      },
    });
    await host.execute(allowed(held), THREAD);
    await host.waitForIdle();
    expect(await host.listStuckRuns()).toHaveLength(1);
    expect(await turn()).toBeDefined();
    expect((await turn())?.decided).toBeUndefined();
  });

  it.each([
    'swap',
    'guarded',
  ] as const)('is not one that was aborted since, by a host that died, on %s', async (kind) => {
    const storage = storageOf(kind);
    const host = hostOver(storage);
    const turn = async () => (await host.getStoredThread(THREAD.threadId))?.turn;
    await host.execute('go', THREAD);
    await host.waitForIdle();
    const [held] = await host.pending(THREAD);
    assert(held);
    await onDyingHost(storage, false, (dying) => dying.execute(allowed(held), THREAD));
    expect((await turn())?.decided).toBe(true);
    await onDyingHost(storage, true, (dying) => dying.abort(THREAD));
    expect(await turn()).toMatchObject({
      parked: {},
      stopped: true,
    });
    expect((await turn())?.decided).toBeUndefined();
  });
});
