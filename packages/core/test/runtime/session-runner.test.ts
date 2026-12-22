// What a caller waiting for a response gets when the host sets messages aside.

import { describe, expect, it } from 'bun:test';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { QueuedMessage } from '../../src/runtime/message-queue';
import { SessionRunner } from '../../src/runtime/session-runner';

function message(id: string): QueuedMessage {
  return {
    id,
    input: id,
    deliveryMode: 'next-turn',
    options: {},
    enqueuedAt: 0,
  };
}

/** Answers each message with its id, fails 'fail', and sets 'aside' aside once `open()` is called. */
function makeRunner() {
  const harness = new AgentHarness({
    name: 'runner',
    params: {},
  });
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let current = '';
  const runner = new SessionRunner({
    threadId: 't',
    agentName: 'runner',
    createContext: async (messages) => {
      current = messages[0]?.id ?? '';
      if (current === 'aside') {
        reached.resolve();
        await gate.promise;
        return undefined;
      }
      return {
        ctx: harness.createContext(),
        messages,
        items: [],
      };
    },
    runTurn: async () => {
      if (current === 'fail') {
        throw new Error('it failed');
      }
      return current;
    },
  });
  return {
    runner,
    reached: reached.promise,
    open: gate.resolve,
  };
}

describe('SessionRunner messages set aside', () => {
  it('rejects a waiter with the error of the last turn', async () => {
    const { runner, reached, open } = makeRunner();
    runner.enqueue(message('fail'));
    await expect(runner.getAgentResponse()).rejects.toThrow('it failed');
    runner.enqueue(message('aside'));
    await reached;
    const asked = runner.getAgentResponse();
    open();
    await expect(asked).rejects.toThrow('it failed');
  });

  it('leaves a waiter to the message queued behind them', async () => {
    const { runner, reached, open } = makeRunner();
    runner.enqueue(message('first'));
    expect((await runner.getAgentResponse()).text).toBe('first');
    runner.enqueue(message('aside'));
    await reached;
    runner.enqueue(message('new'));
    const asked = runner.getAgentResponse();
    open();
    expect((await asked).text).toBe('new');
  });
});
