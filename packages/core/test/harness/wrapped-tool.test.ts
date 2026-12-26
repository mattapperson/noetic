/** A durable tool that pays with a `step.call` in its body (spec 23a § A tool that acts in steps). */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { Context, ContextData, DecisionItem, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { startFakeOpenRouter } from '../_helpers';
import { faulty, quickLooks, storageOf, THREAD } from './_worker';

const MESSAGE = {
  ...THREAD,
  messageId: 'm-1',
};
const STORED = [
  'plain',
  'swap',
] as const;

/** What the bank and the desk of one test were paid, whichever host did it. */
interface Paid {
  bank: number;
  desk: number;
}

interface HostOptions {
  readonly storage: StorageAdapter;
  readonly paid: Paid;
  readonly op: 'effect' | 'gated';
  /** How often the code, or its model, calls the tool. */
  readonly times: number;
  readonly isOfModel?: boolean;
  /** The tool pays at a desk itself before it does so at the bank. */
  readonly paysItself?: boolean;
  /** What the step of the code is given. */
  readonly input: string;
}

type PendingCall = Awaited<ReturnType<AgentHarness['pending']>>[number];

const open: Array<() => unknown> = [];

quickLooks(20);

beforeEach(() => {
  spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  await Promise.all(
    open.splice(0).map((close) =>
      Promise.race([
        close(),
        Bun.sleep(100),
      ]),
    ),
  );
});

/** A model that calls the tool `times` times, one after the other. */
function modelOf(times: number): ReturnType<typeof startFakeOpenRouter> {
  const server = startFakeOpenRouter((input) => {
    const told = JSON.stringify(input).split('"function_call_output"').length - 1;
    if (told < times) {
      const id = `c-${crypto.randomUUID()}`;
      return [
        {
          type: 'function_call',
          id: `f-${id}`,
          call_id: id,
          name: 'pay',
          arguments: '{"to":"ann"}',
          status: 'completed',
        },
      ];
    }
    return [
      {
        type: 'message',
        id: `m-${crypto.randomUUID()}`,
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
    ];
  });
  open.push(() => server.stop());
  return server;
}

function hostOf({
  storage,
  paid,
  op,
  times,
  isOfModel,
  paysItself,
  input,
}: HostOptions): AgentHarness {
  const operation = {
    effects: true,
    inputSchema: {
      type: 'object',
    },
    run: async () => {
      paid.bank += 1;
      return 'paid';
    },
  } as const;
  const pay = tool({
    name: 'pay',
    description: 'Pays.',
    durable: true,
    input: z.object({
      to: z.string(),
    }),
    output: z.string(),
    execute: async (args, { ctx }) => {
      if (paysItself) {
        paid.desk += 1;
      }
      const send = step.call({
        id: 'send',
        connection: 'bank',
        op,
        args,
      });
      return String(await ctx.harness.run(send, undefined, ctx));
    },
  });
  const byModel = (ctx: Context): Promise<unknown> =>
    ctx.harness.run(
      spawn<ContextData, string, string>({
        id: 'agent',
        child: callModel({
          id: 'model',
          model: 'test/model',
          tools: [
            pay,
          ],
        }),
      }),
      input,
      ctx,
    );
  const byCode = async (ctx: Context): Promise<void> => {
    for (let i = 0; i < times; i += 1) {
      await ctx.harness.run(
        invokeTool({
          id: 'pays',
          tool: pay,
          args: {
            to: 'ann',
          },
        }),
        undefined,
        ctx,
      );
    }
  };
  const job = runCode<ContextData, string, string>({
    id: 'job',
    execute: async (_input, ctx) => {
      await (isOfModel ? byModel(ctx) : byCode(ctx));
      return 'done';
    },
  });
  const server = isOfModel ? modelOf(times) : undefined;
  const harness = new AgentHarness({
    name: 'wrapped',
    params: {},
    ...(server && {
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'k',
        baseUrl: server.baseUrl,
      },
    }),
    connections: {
      bank: {
        provider: createInMemoryConnection({
          instance: 'bank',
          operations: {
            effect: operation,
            gated: operation,
          },
        }),
        policy: {
          approve: [
            'gated',
          ],
        },
      },
    },
    agentGraph: runCode<ContextData, string, string>({
      id: 'root',
      execute: (_input, ctx) => ctx.harness.run(job, input, ctx),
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
  open.push(() => harness.close());
  return harness;
}

const RecordSchema = z.object({
  turn: z
    .object({
      stopped: z
        .object({
          reason: z.string(),
        })
        .optional(),
    })
    .loose()
    .optional(),
  done: z.array(z.unknown()).optional(),
});

/** Runs the turn on `harness` until it is over, or the host dies. Resolves how it ended. */
async function drive(
  harness: AgentHarness,
  {
    storage,
    isDead = () => false,
    answer,
    asked = [],
  }: {
    storage: StorageAdapter;
    isDead?: () => boolean;
    answer: (question: PendingCall) => Partial<DecisionItem>;
    asked?: PendingCall[];
  },
): Promise<string> {
  const read = async (): Promise<z.infer<typeof RecordSchema>> =>
    RecordSchema.parse((await storage.get(`session:${THREAD.threadId}`)) ?? {});
  const soon = (work: Promise<unknown>): Promise<unknown> =>
    Promise.race([
      work.catch(() => undefined),
      Bun.sleep(100),
    ]);
  const isGoingOn = (await read()).turn !== undefined;
  await soon(isGoingOn ? harness.wake(THREAD) : harness.execute('go', MESSAGE));
  const answered = new Set<string>();
  for (const end = Date.now() + 4e3; Date.now() < end; await Bun.sleep(2)) {
    if (isDead()) {
      return 'dead';
    }
    const { turn, done } = await read();
    if (turn?.stopped || (done?.length ?? 0) > 0) {
      return turn?.stopped?.reason ?? 'over';
    }
    for (const question of await harness.pending(THREAD)) {
      const { callId, questionId, argsHash } = question;
      const id = questionId ?? callId;
      if (answered.has(id) || isDead()) {
        continue;
      }
      answered.add(id);
      asked.push(question);
      await soon(
        harness.execute(
          {
            type: 'noetic:decision',
            callId,
            questionId,
            argsHash,
            ...answer(question),
          },
          THREAD,
        ),
      );
    }
    await soon(harness.wake(THREAD));
  }
  return 'open';
}

/** `storage` for a host that dies once a record is there whose key `isLast`. */
function diesAt(storage: StorageAdapter, isLast: (key: string) => boolean) {
  const { swap } = storage;
  let isDead = false;
  const noted = async <V>(key: string, write: Promise<V>): Promise<V> => {
    const value = await write;
    if (isLast(key)) {
      isDead = true;
      host.die();
    }
    return value;
  };
  const host = faulty(
    {
      ...storage,
      set: (key, value) => noted(key, storage.set(key, value)),
      ...(swap && {
        swap: (key, prev, next) => noted(key, swap(key, prev, next)),
      }),
    },
    'is the last of its host',
  );
  return {
    storage: host.storage,
    isDead: () => isDead,
  };
}

/** The lease of a dead host runs out. */
async function release(storage: StorageAdapter): Promise<void> {
  for (const key of await storage.list('')) {
    if (key.includes('lease')) {
      await storage.delete(key);
    }
  }
}

/** One call by a host that dies, and three equal ones, in steps with other input, by two after it. */
async function threeHosts({
  stored,
  isOfModel,
  lasts,
  answer,
}: {
  stored: (typeof STORED)[number];
  isOfModel: boolean;
  /** The last record of each host that dies. */
  lasts: ReadonlyArray<(key: string) => boolean>;
  answer: Partial<DecisionItem>;
}): Promise<{
  asked: PendingCall[];
  ends: string[];
  paid: Paid;
}> {
  const storage = storageOf(stored);
  const paid = {
    bank: 0,
    desk: 0,
  };
  const asked: PendingCall[] = [];
  const ends: string[] = [];
  for (const [n, isLast] of [
    ...lasts,
    () => false,
  ].entries()) {
    const host = diesAt(storage, isLast);
    const harness = hostOf({
      storage: host.storage,
      paid,
      op: 'effect',
      times: n === 0 ? 1 : 3,
      isOfModel,
      input: n === 0 ? 'x' : 'y',
    });
    ends.push(
      await drive(harness, {
        storage,
        isDead: host.isDead,
        asked,
        answer: () => answer,
      }),
    );
    await release(storage);
  }
  return {
    asked,
    ends,
    paid,
  };
}

describe.each(STORED)('a durable tool around a step.call, on storage %s', (stored) => {
  it.each([
    false,
    true,
  ])('makes two equal calls that need approval, in turn (it pays itself too: %p)', async (paysItself) => {
    // Which of the two records the turn comes back to differs from run to run.
    const once = async (): Promise<void> => {
      const storage = storageOf(stored);
      const paid = {
        bank: 0,
        desk: 0,
      };
      const harness = hostOf({
        storage,
        paid,
        op: 'gated',
        times: 2,
        paysItself,
        input: 'x',
      });
      const asked: PendingCall[] = [];
      const end = await drive(harness, {
        storage,
        asked,
        answer: () => ({
          action: 'allow',
        }),
      });
      expect(end).toBe('over');
      expect(paid.bank).toBe(2);
      // It runs again from its start only with a person's word.
      const allowed = asked.filter(({ reason }) => reason === 'outcome').length;
      expect(paid.desk).toBeLessThanOrEqual(paysItself ? 2 + allowed : 0);
    };
    await Promise.all(
      Array.from(
        {
          length: 24,
        },
        once,
      ),
    );
  });

  it.each(
    [
      '/done:',
      '/claimed:',
    ].flatMap((mark) =>
      [
        false,
        true,
      ].map((isOfModel) => ({
        mark,
        isOfModel,
      })),
    ),
  )("takes a person's word for one call, though the host dies at $mark (of a model: $isOfModel)", async ({
    mark,
    isOfModel,
  }) => {
    const { asked, ends, paid } = await threeHosts({
      stored,
      isOfModel,
      // The first host began the tool, which then did nothing.
      lasts: [
        (key) => key.includes(':intent:') && !/\/(done|claimed|left):/.test(key),
        (key) => key.includes(mark),
      ],
      answer: {
        output: 'paid',
      },
    });
    expect(ends).toEqual([
      'dead',
      'dead',
      'over',
    ]);
    expect(asked).toHaveLength(1);
    expect(paid.bank).toBe(2);
  });

  it.each([
    false,
    true,
  ])('goes on once with what an earlier host paid, though the next one dies as it takes that (of a model: %p)', async (isOfModel) => {
    const { asked, ends, paid } = await threeHosts({
      stored,
      isOfModel,
      lasts: [
        (key) => key.includes('/done:') && !key.includes('/send:'),
        (key) => key.includes('/claimed:'),
      ],
      answer: {
        action: 'deny',
      },
    });
    expect(ends).toEqual([
      'dead',
      'dead',
      'over',
    ]);
    expect(asked).toEqual([]);
    expect(paid.bank).toBe(3);
  });
});
