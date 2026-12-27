/**
 * A message with nothing in it is refused by `execute()` before it is stored or
 * queued (spec 08 § Sessions and the Message Queue).
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { join } from 'node:path';
import type {
  ContextData,
  DeliveryMode,
  ExecuteInput,
  Item,
  StorageAdapter,
} from '@noetic-tools/types';
import { frameworkCast, isEmptyMessage, isNoeticConfigError } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { makeFunctionCallOutput, makeMessage } from '../_helpers';

//#region Helpers

const THREAD = {
  threadId: 't',
};

const SENT = {
  ...THREAD,
  messageId: 'm-1',
};

const durable = (): StorageAdapter =>
  createInMemoryStorage({
    swap: true,
  });

function userMessage(...content: unknown[]): Item {
  return frameworkCast<Item>({
    ...makeMessage('user', '', 'item-1'),
    content,
  });
}

function text(value: string): unknown {
  return {
    type: 'input_text',
    text: value,
  };
}

const TickSchema = z.object({
  type: z.literal('acme:tick'),
  id: z.string(),
});

const TICK = frameworkCast<Item>({
  type: 'acme:tick',
  id: 'tick-1',
});

/** A harness that keeps the items of each turn it runs; a turn waits for `gate`, when given. */
function recording(
  opts: {
    storage?: StorageAdapter;
    gate?: Promise<void>;
    /** How many turns fail before one ends. */
    fails?: number;
  } = {},
) {
  const turns: Item[][] = [];
  const started = Promise.withResolvers<void>();
  const harness = new AgentHarness({
    name: 'empty',
    params: {},
    itemSchemas: {
      schemas: {
        items: [
          TickSchema,
        ],
      },
    },
    ...(opts.storage
      ? {
          environment: {
            storage: {
              adapter: opts.storage,
              lease: {
                ttlMs: 60,
              },
            },
          },
        }
      : {}),
    agentGraph: runCode<ContextData, string, string>({
      id: 'turn',
      execute: async (_input, ctx) => {
        turns.push([
          ...ctx.itemLog.items,
        ]);
        started.resolve();
        await opts.gate;
        if (turns.length <= (opts.fails ?? 0)) {
          throw new Error('no');
        }
        return `turn ${turns.length}`;
      },
    }),
  });
  return {
    harness,
    turns,
    started: started.promise,
  };
}

async function refusal(sent: Promise<void>): Promise<string> {
  const error = await sent.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  assert(isNoeticConfigError(error));
  return error.code;
}

const BLANK = ' \n\t';

const EMPTY: Array<
  [
    string,
    ExecuteInput,
  ]
> = [
  [
    'an empty string',
    '',
  ],
  [
    'a string of whitespace',
    BLANK,
  ],
  [
    'an empty item list',
    [],
  ],
  [
    'an item with no content',
    userMessage(),
  ],
  [
    'an item with empty text',
    userMessage(text('')),
  ],
  [
    'a list of blank items',
    [
      userMessage(text(BLANK)),
      userMessage(),
    ],
  ],
];

const MEANINGFUL: Array<
  [
    string,
    ExecuteInput,
  ]
> = [
  [
    'an image with no text',
    userMessage({
      type: 'input_image',
      imageUrl: 'data:image/png;base64,AA==',
    }),
  ],
  [
    'a file beside blank text',
    userMessage(text(BLANK), {
      type: 'input_file',
      fileId: 'file-1',
    }),
  ],
  [
    'a tool result with an empty output',
    makeFunctionCallOutput('call-1', ''),
  ],
  [
    'a custom item',
    TICK,
  ],
  [
    'a custom item beside a blank message',
    [
      userMessage(),
      TICK,
    ],
  ],
  [
    'one visible character',
    ' . ',
  ],
];

const MODES: DeliveryMode[] = [
  'next-turn',
  'between-rounds',
  'next-item',
  'interrupt',
];

//#endregion

describe('execute() with a message that has nothing in it', () => {
  it.each(EMPTY)('refuses %s and stores nothing', async (_name, input) => {
    const storage = durable();
    const { harness, turns } = recording({
      storage,
    });
    expect(await refusal(harness.execute(input, THREAD))).toBe('EMPTY_MESSAGE');
    await harness.waitForIdle();
    expect(turns).toHaveLength(0);
    expect(await storage.list('')).toEqual([]);
  });

  it.each(MEANINGFUL)('takes %s', async (_name, input) => {
    const { harness, turns } = recording();
    await harness.execute(input, THREAD);
    await harness.waitForIdle();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toHaveLength(Array.isArray(input) ? input.length : 1);
  });

  it.each(MODES)('leaves the running turn and its queue alone (%s)', async (deliveryMode) => {
    const gate = Promise.withResolvers<void>();
    const { harness, turns, started } = recording({
      gate: gate.promise,
    });
    await harness.execute('start', THREAD);
    await started;
    const refused = refusal(
      harness.execute('', {
        ...THREAD,
        deliveryMode,
      }),
    );
    const next = harness.execute('next', THREAD);
    expect(await refused).toBe('EMPTY_MESSAGE');
    await next;
    expect(harness.getStatus(THREAD).kind).toBe('generating');
    expect(harness.getQueueSize(THREAD)).toBe(1);
    gate.resolve();
    await harness.waitForIdle();
    expect(turns).toHaveLength(2);
  });

  it('refuses it beside a decision, which is then not acted on', async () => {
    const { harness } = recording();
    const sent = harness.execute(
      [
        {
          type: 'noetic:decision',
          action: 'abandon',
        },
        userMessage(),
      ],
      THREAD,
    );
    expect(await refusal(sent)).toBe('EMPTY_MESSAGE');
  });
});

describe('a message delivered again with only its id', () => {
  it('is answered from the record once its turn finished', async () => {
    const { harness, turns } = recording({
      storage: durable(),
    });
    await harness.execute('hello', SENT);
    await harness.waitForIdle();
    await harness.execute('', SENT);
    const response = await harness.getAgentResponse(THREAD);
    expect(response.replayed).toBe(true);
    expect(response.text).toBe('turn 1');
    expect(turns).toHaveLength(1);
  });

  it('resumes the turn an earlier host left cut off, on its stored input', async () => {
    const storage = durable();
    const gate = Promise.withResolvers<void>();
    const dying = recording({
      storage,
      gate: gate.promise,
    });
    await dying.harness.execute('hello', SENT);
    await dying.started;
    // What storage held when the host died.
    const left = durable();
    for (const key of await storage.list('')) {
      await left.set(key, await storage.get(key));
    }
    const { harness, turns } = recording({
      storage: left,
    });
    await harness.execute([], SENT);
    await harness.waitForIdle();
    expect(turns).toHaveLength(1);
    expect(JSON.stringify(turns[0])).toContain('hello');
    gate.resolve();
    await dying.harness.waitForIdle();
  });

  for (const [order, again] of [
    [
      'behind',
      1,
    ],
    [
      'ahead of',
      0,
    ],
  ] as const) {
    it(`never runs as a turn of its own when sent ${order} a message that replaces its turn`, async () => {
      const storage = durable();
      const { harness, turns } = recording({
        storage,
        fails: 1,
      });
      await harness.execute('one', SENT);
      await harness.waitForIdle();
      const calls = [
        () =>
          harness.execute('two', {
            ...THREAD,
            messageId: 'm-2',
          }),
      ];
      calls.splice(again, 0, () => harness.execute('', SENT));
      await Promise.all(calls.map((call) => call()));
      await harness.waitForIdle();
      const said = turns.map((items) => items.map((item) => JSON.stringify(item)).join());
      // Ahead of it, it brings its turn back first. Behind it, that turn is gone.
      expect(said).toHaveLength(again === 0 ? 3 : 2);
      expect(said.at(-1)).toContain('two');
      expect(said[1]?.includes('one')).toBe(again === 0);
      expect(JSON.stringify(await storage.get('session:t'))).not.toContain('"text":""');
    });
  }

  it('is taken off the record, and starts no turn, when storage kept it', async () => {
    const storage = durable();
    await storage.set('session:t', {
      items: [],
      steers: [
        {
          id: 'm-1',
          input: [],
          deliveryMode: 'next-turn',
          enqueuedAt: 1,
        },
      ],
    });
    const { harness, turns } = recording({
      storage,
    });
    await harness.wake();
    await harness.waitForIdle();
    expect(turns).toEqual([]);
    expect(await harness.getNextWakeTime()).toBeUndefined();
  });

  it('is dropped while its turn runs', async () => {
    const gate = Promise.withResolvers<void>();
    const { harness, turns, started } = recording({
      gate: gate.promise,
    });
    const sent = harness.execute('hello', SENT);
    await harness.execute('', SENT);
    await sent;
    await started;
    await harness.execute('', SENT);
    expect(harness.getQueueSize(THREAD)).toBe(0);
    gate.resolve();
    await harness.waitForIdle();
    expect(turns).toHaveLength(1);
  });

  for (const [kind, storage] of [
    [
      'with leases',
      durable,
    ],
    [
      'without leases',
      () => createInMemoryStorage(),
    ],
  ] as const) {
    it(`does not stop another turn when sent as an interrupt, ${kind}`, async () => {
      const gate = Promise.withResolvers<void>();
      const opts: Parameters<typeof recording>[0] = {
        storage: storage(),
      };
      const { harness, turns } = recording(opts);
      await harness.execute('hello', SENT);
      await harness.waitForIdle();
      opts.gate = gate.promise;
      await harness.execute('other', THREAD);
      while (turns.length < 2) {
        await Bun.sleep(1);
      }
      await harness.execute('', {
        ...SENT,
        deliveryMode: 'interrupt',
      });
      expect(harness.getStatus(THREAD).kind).toBe('generating');
      gate.resolve();
      const response = await harness.getAgentResponse(THREAD);
      expect(response.text).toBe('turn 2');
      await harness.waitForIdle();
      expect(turns).toHaveLength(2);
    });
  }

  it('is refused when the thread never had the id', async () => {
    const { harness } = recording({
      storage: durable(),
    });
    await harness.execute('hello', SENT);
    await harness.waitForIdle();
    const sent = harness.execute('', {
      ...THREAD,
      messageId: 'm-2',
    });
    expect(await refusal(sent)).toBe('EMPTY_MESSAGE');
  });
});

describe('a message kept behind a parked turn, delivered again with only its id', () => {
  /** A harness whose first turn parks on a call held for approval. */
  function parking(storage: StorageAdapter) {
    const turns: string[] = [];
    const guarded = tool({
      name: 'write',
      description: 'Writes.',
      input: z.object({}),
      output: z.string(),
      needsApproval: true,
      execute: async () => 'written',
    });
    const harness = new AgentHarness({
      name: 'empty',
      params: {},
      environment: {
        storage: {
          adapter: storage,
          park: {
            graceMs: 0,
          },
        },
      },
      agentGraph: runCode<ContextData, string, string>({
        id: 'turn',
        execute: async (_input, ctx) => {
          turns.push(JSON.stringify(ctx.itemLog.items));
          if (!turns.at(-1)?.includes('kept words')) {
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
    return {
      harness,
      turns,
    };
  }

  it.each(MODES)('is dropped, and its words are kept (%s)', async (deliveryMode) => {
    const storage = durable();
    const first = parking(storage);
    await first.harness.execute('start', SENT);
    assert((await first.harness.getAgentResponse(THREAD)).parked);
    const kept = {
      ...THREAD,
      messageId: 'm-2',
    };
    await first.harness.execute('kept words', kept);
    await first.harness.execute('', {
      ...kept,
      deliveryMode,
    });
    await first.harness.close();

    // Only storage knows of it here.
    const { harness, turns } = parking(storage);
    await harness.execute([], {
      ...kept,
      deliveryMode,
    });
    const [held] = await harness.pending(THREAD);
    assert(held);
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: held.callId,
        action: 'allow',
      },
      THREAD,
    );
    await harness.waitForIdle();
    expect(turns).toHaveLength(2);
    expect(turns.at(-1)).toContain('kept words');
  });
});

it('exports isEmptyMessage publicly from @noetic-tools/core matching execute()', async () => {
  const core = await import('../../src/index');
  expect(core.isEmptyMessage).toBe(isEmptyMessage);
  for (const [, input] of EMPTY) {
    expect(core.isEmptyMessage(input)).toBe(true);
  }
  for (const [, input] of MEANINGFUL) {
    expect(core.isEmptyMessage(input)).toBe(false);
  }
});

it('reaches the process when nobody handles the refusal, waitForIdle() or not', async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '../fixtures/unawaited-execute.ts'),
    ],
    {
      stdout: 'pipe',
      timeout: 4e3,
    },
  );
  expect(await new Response(child.stdout).text()).toContain('nothing in it');
});
