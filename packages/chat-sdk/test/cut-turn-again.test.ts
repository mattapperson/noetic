/** A cut turn that had two messages, on a host that restarted: the platform sends only the later one again. */

import { expect, it } from 'bun:test';
import type { ContextData, Step } from '@noetic-tools/core';
import { AgentHarness, createInMemoryStorage } from '@noetic-tools/core';
import { frameworkCast } from '@noetic-tools/types';
import { noeticAgent } from '../src/noetic-agent';
import { chatMessage, mockThread } from './_helpers';

const userText = (id: string) => ({
  id: `item-${id}`,
  type: 'message',
  role: 'user',
  status: 'completed',
  content: [
    {
      type: 'input_text',
      text: id,
    },
  ],
});

const ANSWER = {
  id: 'answer',
  type: 'message',
  role: 'assistant',
  status: 'completed',
  content: [
    {
      type: 'output_text',
      text: 'the answer',
    },
  ],
};

/** A model that answers at once. */
const client = {
  callModel: () => ({
    async *getFullResponsesStream() {
      yield {
        type: 'response.output_text.delta',
        delta: 'the answer',
      };
    },
    getResponse: async () => ({
      id: 'response',
      status: 'completed',
      output: [
        ANSWER,
      ],
      items: [],
      usage: {
        inputTokens: 1,
        outputTokens: 1,
      },
    }),
  }),
};

/** The host as it starts again: the thread's turn with both messages was cut. */
async function restarted(): Promise<AgentHarness> {
  const storage = createInMemoryStorage({
    swap: true,
  });
  await storage.set('session:thread-1', {
    items: [],
    turn: {
      executionId: 'cut',
      messageIds: [
        'earlier',
        'later',
      ],
      inputItems: [
        userText('earlier'),
        userText('later'),
      ],
    },
  });
  const harness = new AgentHarness({
    name: 'chat',
    params: {},
    agentGraph: frameworkCast<Step<ContextData, string, string>>({
      kind: 'callModel',
      id: 'answer',
      model: 'test/model',
    }),
    environment: {
      storage: {
        adapter: storage,
      },
    },
  });
  frameworkCast<{
    llm: {
      client: unknown;
    };
  }>(harness).llm.client = client;
  return harness;
}

for (const ids of [
  [
    'later',
  ],
  [
    'later',
    'earlier',
  ],
]) {
  it(`posts the reply once when ${ids.join(' and ')} came again`, async () => {
    const harness = await restarted();
    const handler = noeticAgent({
      harness,
      historyLimit: 0,
    });
    const threads = ids.map(() => mockThread({}));
    await Promise.all(
      ids.map((id, at) =>
        handler(
          threads[at] ?? expect.unreachable(),
          chatMessage({
            id,
            text: id,
          }),
        ),
      ),
    );
    expect(threads.flatMap(({ posted }) => posted)).toEqual([
      'the answer',
    ]);
  });
}
