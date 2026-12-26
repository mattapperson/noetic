/** A chat tool that a person approves, in a turn whose process dies. */

import { afterEach, describe, expect, test } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, StorageAdapter } from '@noetic-tools/core';
import { AgentHarness, createInMemoryStorage, invokeTool } from '@noetic-tools/core';
import type { HeldCall } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { fromAiSdkTool } from '../src/ai-tools';
import type { ApprovalRequest } from '../src/approvals';
import { answerApproval, approvalRequests, chatApprover, resolveApproval } from '../src/approvals';

//#region Fixtures

const THREAD = {
  threadId: 'thread-1',
};
/** Longer than any lease. */
const LATER = 6e5;

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.race([
    Promise.allSettled(open.splice(0).map((host) => host.close())),
    Bun.sleep(50),
  ]);
});

/** Storage as one process sees it: once that is dead, nothing comes back. */
function mortal(storage: StorageAdapter): {
  adapter: StorageAdapter;
  die(): void;
} {
  let isDead = false;
  const { swap } = storage;
  assert(swap);
  const alive = <T>(work: () => Promise<T>): Promise<T> =>
    isDead ? new Promise(() => undefined) : work();
  const adapter: StorageAdapter = {
    get: (key) => alive(() => storage.get(key)),
    set: (key, value) => alive(() => storage.set(key, value)),
    delete: (key) => alive(() => storage.delete(key)),
    list: (prefix) => alive(() => storage.list(prefix)),
    swap: (key, expected, value) => alive(() => swap(key, expected, value)),
  };
  return {
    adapter,
    die: () => {
      isDead = true;
    },
  };
}

/** Processes that share one storage, each with the cards it posted. */
function deployment(approval: 'channel' | 'harness') {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const runs: unknown[] = [];
  const start = (late = 0) => {
    const { adapter, die } = mortal(storage);
    const cards: ApprovalRequest[] = [];
    const harness = new AgentHarness({
      name: 'chat',
      params: {},
      agentGraph: invokeTool<ContextData, string, string>({
        id: 'remove',
        tool: frameworkCast(
          fromAiSdkTool(
            'deleteMessage',
            {
              description: 'Deletes a message',
              needsApproval: true,
              execute: async (input) => {
                runs.push(input);
                return 'deleted';
              },
            },
            {
              approval,
            },
          ),
        ),
        args: () => ({
          id: 'm1',
        }),
      }),
      approveToolCall: chatApprover(),
      environment: {
        storage: {
          adapter,
          park: {
            graceMs: 0,
            autoWake: false,
          },
          lease: {
            now: () => Date.now() + late,
            cut: {
              delayMs: 0,
            },
          },
        },
      },
    });
    open.push(harness);
    const send = harness.send.bind(harness);
    harness.send = async (channel, value, ctx) => {
      if (channel.name === approvalRequests.name) {
        cards.push(approvalRequests.schema.parse(value));
      }
      await send(channel, value, ctx);
    };
    return {
      harness,
      cards,
      die,
    };
  };
  return {
    runs,
    start,
    storage,
  };
}

type Process = ReturnType<ReturnType<typeof deployment>['start']>;

async function cardOf({ cards }: Process): Promise<ApprovalRequest> {
  for (let i = 0; i < 1000 && cards.length === 0; i += 1) {
    await Bun.sleep(1);
  }
  const [card] = cards;
  assert(card, 'no card was posted');
  return card;
}

/** What waits for a person, once something does. */
async function held(harness: AgentHarness): Promise<HeldCall[]> {
  for (let i = 0; i < 1000; i += 1) {
    const calls = await harness.pending(THREAD);
    if (calls.length > 0) {
      return calls;
    }
    await Bun.sleep(1);
  }
  throw new Error('nothing was asked');
}

const click = ({ harness }: Process, { requestId }: ApprovalRequest): Promise<boolean> =>
  answerApproval({
    harness,
    decision: {
      requestId,
      approved: true,
    },
    ...THREAD,
  });

//#endregion

describe("a tool with approval: 'channel' whose process dies", () => {
  test.each([
    'before the click',
    'after the click, as the tool runs',
  ])('asks again, and runs for no old click: %s', async (when) => {
    const { runs, start } = deployment('channel');
    const first = start();
    await first.harness.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    const old = await cardOf(first);
    if (when !== 'before the click') {
      first.die();
      const isSent = resolveApproval({
        harness: first.harness,
        decision: {
          requestId: old.requestId,
          approved: true,
        },
      });
      expect(isSent).toBe(true);
      await Bun.sleep(5);
      expect(runs).toHaveLength(1);
    }
    first.die();

    const next = start(LATER);
    void next.harness.wake(THREAD).catch(() => undefined);
    const card = await cardOf(next);
    expect(card.requestId).not.toBe(old.requestId);
    const before = runs.length;
    expect(await click(next, old)).toBe(false);
    await Bun.sleep(5);
    expect(runs).toHaveLength(before);

    expect(await click(next, card)).toBe(true);
    await next.harness.waitForIdle();
    expect(runs).toHaveLength(before + 1);
    expect(await click(next, card)).toBe(false);
  });
});

describe('a tool that the harness gates, whose process dies', () => {
  test('waits for the same card, and runs once however often it is clicked', async () => {
    const { runs, start } = deployment('harness');
    const first = start();
    await first.harness.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    const card = await cardOf(first);
    await first.harness.getAgentResponse(THREAD);
    first.die();

    const next = start(LATER);
    expect(await click(next, card)).toBe(true);
    await next.harness.waitForIdle();
    await click(next, card);
    expect(runs).toHaveLength(1);
    expect(next.cards).toEqual([]);
  });

  test('takes a click on a card that an earlier release posted', async () => {
    const { runs, start, storage } = deployment('harness');
    const first = start();
    await first.harness.execute('go', {
      ...THREAD,
      messageId: 'm-1',
    });
    const { callId, ...card } = await cardOf(first);
    await first.harness.getAgentResponse(THREAD);
    first.die();
    assert(callId);
    // Its held calls had no name, and its cards had the id of the call.
    for (const key of await storage.list('execution:')) {
      if (key.includes(':held:')) {
        const { nonce: _nonce, ...record } = z.looseObject({}).parse(await storage.get(key));
        await storage.set(key, record);
      }
    }

    const next = start(LATER);
    const [held] = await next.harness.pending(THREAD);
    assert(held);
    expect(held.questionId).toBeUndefined();
    const old = {
      ...card,
      requestId: held.callId,
    };
    expect(await click(next, old)).toBe(true);
    await next.harness.waitForIdle();
    expect(runs).toHaveLength(1);
    expect(await click(next, old)).toBe(false);
  });

  test('does not run a later call for an old card with its call id', async () => {
    const { runs, start } = deployment('harness');
    const { harness } = start();
    await harness.execute('one', THREAD);
    const [first] = await held(harness);
    await harness.abort(THREAD);
    await harness.waitForIdle();
    await harness.execute('two', THREAD);
    const [second] = await held(harness);
    assert(first && second);
    expect(second.callId).toBe(first.callId);
    // As a release that did not name its questions posted it.
    expect(
      await answerApproval({
        harness,
        decision: {
          requestId: first.callId,
          approved: true,
        },
        ...THREAD,
      }),
    ).toBe(false);
    await Bun.sleep(5);
    expect(runs).toEqual([]);
    expect(await harness.pending(THREAD)).toEqual([
      second,
    ]);
  });
});
