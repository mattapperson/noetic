/**
 * Messages on one thread are queued in the order `execute()` was called, whatever
 * their form, delivery mode or `messageId` (spec 08 § Sessions and the Message Queue).
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  CallModelRequest,
  ContextData,
  DeliveryMode,
  ExecuteInput,
  FunctionCallOutputItem,
  Item,
  LLMResponse,
  StorageAdapter,
} from '@noetic-tools/types';
import { isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel, invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { makeMessage, textOnlyResponse } from '../_helpers';
import { textOf } from './_items';
import { STORAGES } from './_two-holds';

//#region Helpers

const THREAD = {
  threadId: 't',
};

function toolResult(callId: string): FunctionCallOutputItem {
  return {
    id: `out-${callId}`,
    type: 'function_call_output',
    status: 'completed',
    callId,
    output: callId,
  };
}

/** A result with its call: without that it is told in a message (`valid-history.test.ts`). */
function callWithResult(callId: string): Item[] {
  return [
    {
      id: `call-${callId}`,
      type: 'function_call',
      status: 'completed',
      callId,
      name: 'work',
      arguments: '{}',
    },
    toolResult(callId),
  ];
}

function sentText(item: Item): string {
  if (item.type === 'function_call_output' && 'output' in item) {
    return String(item.output);
  }
  return item.type === 'message' && item.role === 'assistant' ? '' : textOf(item);
}

/** Every message the last model call saw, in order. */
function seen(requests: CallModelRequest[]): string[] {
  const last = requests.at(-1);
  assert(last);
  return last.items.map(sentText).filter((text) => text !== '');
}

/** Storage whose reads wait on `gate`, while one is set, for keys `match` accepts. */
class SlowReads {
  gate?: Promise<void>;
  match: (key: string) => boolean = () => true;
  readonly adapter: StorageAdapter;

  constructor() {
    const inner = createInMemoryStorage({
      swap: true,
    });
    this.adapter = {
      ...inner,
      get: async (key) => {
        if (this.gate && this.match(key)) {
          await this.gate;
        }
        return inner.get(key);
      },
    };
  }
}

/** A harness whose first model call waits for `release()`. */
function gated(storage?: StorageAdapter) {
  const requests: CallModelRequest[] = [];
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const harness = new AgentHarness({
    name: 'order',
    params: {},
    ...(storage
      ? {
          environment: {
            storage: {
              adapter: storage,
            },
          },
        }
      : {}),
    agentGraph: callModel<ContextData, string, string>({
      id: 'answer',
      model: 'test/model',
    }),
    _testCallModel: async (request: CallModelRequest): Promise<LLMResponse> => {
      requests.push({
        ...request,
        items: [
          ...request.items,
        ],
      });
      started.resolve();
      await gate.promise;
      return textOnlyResponse('ok');
    },
  });
  return {
    harness,
    requests,
    started: started.promise,
    release: gate.resolve,
  };
}

//#endregion

describe.each([
  [
    'without storage',
    () => undefined,
  ],
  [
    'with durable storage',
    () =>
      createInMemoryStorage({
        swap: true,
      }),
  ],
] satisfies Array<
  [
    string,
    () => StorageAdapter | undefined,
  ]
>)('message order %s', (_name, storage) => {
  const forms: Array<
    [
      string,
      ExecuteInput,
    ]
  > = [
    [
      'an item',
      makeMessage('user', 'first', 'item-1'),
    ],
    [
      'an item list',
      [
        makeMessage('user', 'first', 'item-1'),
      ],
    ],
    [
      'a tool result',
      callWithResult('first'),
    ],
  ];
  const modes: DeliveryMode[] = [
    'next-turn',
    'between-rounds',
    'next-item',
    'interrupt',
  ];

  for (const [form, input] of forms) {
    for (const deliveryMode of modes) {
      it(`keeps ${form} (${deliveryMode}) ahead of a string sent just after it`, async () => {
        const { harness, requests, started, release } = gated(storage());
        await harness.execute('start', THREAD);
        await started;
        const sent = [
          harness.execute(input, {
            ...THREAD,
            deliveryMode,
          }),
          harness.execute('second', THREAD),
          harness.execute(makeMessage('user', 'third', 'item-3'), {
            ...THREAD,
            messageId: 'm-3',
          }),
          harness.execute('fourth', {
            ...THREAD,
            messageId: 'm-4',
          }),
        ];
        release();
        await Promise.all(sent);
        await harness.waitForIdle();
        expect(seen(requests)).toEqual([
          'start',
          'first',
          'second',
          'third',
          'fourth',
        ]);
      });
    }
  }
});

describe('a message still being prepared', () => {
  it('holds back later messages on its thread, and none on another', async () => {
    const reads = new SlowReads();
    const { harness, requests, release } = gated(reads.adapter);
    release();
    const gate = Promise.withResolvers<void>();
    reads.gate = gate.promise;
    reads.match = (key) => key.split(':').includes('t');
    const sent = [
      harness.execute(callWithResult('first'), THREAD),
      harness.execute('second', THREAD),
    ];
    await harness.execute('elsewhere', {
      threadId: 'other',
    });
    await harness.getAgentResponse({
      threadId: 'other',
    });
    expect(requests).toHaveLength(1);
    gate.resolve();
    await Promise.all(sent);
    await harness.waitForIdle();
    expect(seen(requests)).toEqual([
      'first',
      'second',
    ]);
  });

  it('rejects alone when it is refused, and those behind it keep their order', async () => {
    const turns: string[][] = [];
    const guarded = tool({
      name: 'write',
      description: 'Writes.',
      input: z.object({}),
      output: z.string(),
      needsApproval: true,
      execute: async () => 'written',
    });
    const harness = new AgentHarness({
      name: 'order',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'turn',
        execute: async (_input, ctx) => {
          turns.push(ctx.itemLog.items.map(sentText).filter((text) => text !== ''));
          if (turns.length === 1) {
            await ctx.harness.run(
              invokeTool({
                id: 'write',
                tool: guarded,
              }),
              {},
              ctx,
            );
          }
          return 'ok';
        },
      }),
    });
    await harness.execute('start', THREAD);
    let held = await harness.pending(THREAD);
    while (held.length === 0) {
      await Bun.sleep(1);
      held = await harness.pending(THREAD);
    }
    const [call] = held;
    assert(call);
    const refused = harness.execute(toolResult(call.callId), THREAD).then(
      () => undefined,
      (error: unknown) => error,
    );
    const behind = [
      harness.execute(makeMessage('user', 'second', 'item-2'), THREAD),
      harness.execute('third', THREAD),
    ];
    const error = await refused;
    assert(isNoeticError(error));
    expect(error.noeticError.kind).toBe('hold_refused');
    await Promise.all(behind);
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: call.callId,
        action: 'allow',
      },
      THREAD,
    );
    await harness.waitForIdle();
    expect(turns).toHaveLength(2);
    expect(turns.at(-1)?.slice(-2)).toEqual([
      'second',
      'third',
    ]);
  });

  it('does not hold back a decision, which is no message', async () => {
    const reads = new SlowReads();
    const { harness, release } = gated(reads.adapter);
    release();
    const gate = Promise.withResolvers<void>();
    const reading = Promise.withResolvers<void>();
    reads.gate = gate.promise;
    let isFirst = true;
    reads.match = () => {
      const isHeld = isFirst;
      isFirst = false;
      reading.resolve();
      return isHeld;
    };
    const first = harness.execute(callWithResult('first'), THREAD);
    await reading.promise;
    const error = await harness
      .execute(
        {
          type: 'noetic:decision',
          action: 'abandon',
        },
        THREAD,
      )
      .catch((cause: unknown) => cause);
    assert(isNoeticError(error));
    expect(error.noeticError.kind).toBe('decision_refused');
    gate.resolve();
    await first;
    await harness.waitForIdle();
  });
});

describe('a message sent while its thread is being forgotten', () => {
  it('runs ahead of one sent once the forget is done', async () => {
    const reads = new SlowReads();
    const { harness, requests, release } = gated(reads.adapter);
    release();
    await harness.execute('start', THREAD);
    await harness.waitForIdle();
    const forgotten = harness.forget(THREAD);
    const first = harness.execute(makeMessage('user', 'first', 'item-1'), THREAD);
    await forgotten;
    const second = harness.execute('second', THREAD);
    await Promise.all([
      first,
      second,
    ]);
    await harness.waitForIdle();
    expect(seen(requests).filter((text) => text === 'first' || text === 'second')).toEqual([
      'first',
      'second',
    ]);
  });
});

describe.each([
  {
    kind: 'no',
    make: () => undefined,
  },
  ...STORAGES,
])('a waiting message that is sent again behind an interrupt ($kind storage)', ({ make }) => {
  it.each([
    'at once',
    'one after the other',
  ])('keeps its place when they are sent %s', async (how) => {
    const { harness, requests, started, release } = gated(make());
    await harness.execute('running', THREAD);
    await started;
    const sent: Array<Promise<void>> = [];
    for (const [messageId, deliveryMode] of [
      [
        'one',
        'next-turn',
      ],
      [
        'two',
        'next-turn',
      ],
      [
        'now',
        'interrupt',
      ],
      [
        'one',
        'next-turn',
      ],
    ] as const) {
      const sending = harness.execute(messageId, {
        ...THREAD,
        messageId,
        deliveryMode,
      });
      sent.push(sending);
      if (how !== 'at once') {
        await sending;
      }
    }
    release();
    await Promise.all(sent);
    await harness.waitForIdle();
    // The interrupt gives up only the turn that it stops.
    expect(seen(requests)).toEqual([
      'running',
      'now',
      'one',
      'two',
    ]);
  });
});
