/**
 * A `durable` tool acts and leaves its result to a person (`hold()`), and storage fails, or its host
 * closes, before that is on record. What it did is not known then: the next run asks, and does not run it again (spec 23 § Notes
 * around an action).
 */

import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import type { ContextData, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { hold, tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { startFakeOpenRouter } from '../_helpers';
import { storageOf, THREAD } from './_worker';

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

/** A model that pays, and does so again when it is told of an error. */
const model = startFakeOpenRouter((input) => {
  const items = JSON.stringify(input);
  const told = items.match(/"function_call_output"/g) ?? [];
  if (told.length === 0 || (told.length === 1 && items.includes('"output":"Error'))) {
    return [
      {
        type: 'function_call',
        id: `f${told.length}`,
        call_id: `c${told.length}`,
        name: 'pay',
        arguments: '{}',
        status: 'completed',
      },
    ];
  }
  return [
    {
      type: 'message',
      id: 'm',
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
afterAll(() => model.stop());

const SENT = {
  ...THREAD,
  messageId: 'm',
};
const CALLERS = [
  'a step',
  'a step beside another one',
  'a step in a graph',
  'a model',
  'a step of a tool of a model',
] as const;
interface Row {
  readonly kind: 'plain' | 'swap' | 'guarded';
  readonly by: (typeof CALLERS)[number];
  readonly fault:
    | 'the question'
    | 'the question, though it lands'
    | 'the note of the call'
    | 'its answer'
    | 'its answer, though it lands'
    | 'the note of a call beside it'
    | 'none: its host closes during a call beside it';
  readonly isSameHost: boolean;
}

interface Fault {
  readonly is: RegExp;
  readonly lands: boolean;
  readonly onFailure: () => void;
}

/** `storage`, for which the first write that matches `is` fails. */
function failingOnce(storage: StorageAdapter, { is, lands, onFailure }: Fault): StorageAdapter {
  let hasFailed = false;
  const write = async <T>(what: unknown[], run: () => Promise<T>): Promise<T> => {
    if (hasFailed || !is.test(JSON.stringify(what))) {
      return run();
    }
    hasFailed = true;
    if (lands) {
      await run();
    }
    onFailure();
    throw new Error('storage is down');
  };
  const { swap, swapGuarded } = storage;
  return {
    ...storage,
    set: (key, value) =>
      write(
        [
          key,
          value,
        ],
        () => storage.set(key, value),
      ),
    ...(swap && {
      swap: (key, prev, next) =>
        write(
          [
            key,
            next,
          ],
          () => swap(key, prev, next),
        ),
    }),
    ...(swapGuarded && {
      swapGuarded: (change) =>
        write(
          [
            change,
          ],
          () => swapGuarded(change),
        ),
    }),
  };
}

/** `storage`, whose `nth` read or write from when `isOn` says so fails. */
function failingAt(storage: StorageAdapter, nth: number, isOn: () => boolean): StorageAdapter {
  let count = 0;
  const attempt = async <T>(run: () => Promise<T>): Promise<T> => {
    if (isOn()) {
      count += 1;
    }
    if (count === nth && isOn()) {
      throw new Error('storage is down');
    }
    return run();
  };
  const { getMany, swap, swapGuarded } = storage;
  return {
    get: (key) => attempt(() => storage.get(key)),
    set: (key, value) => attempt(() => storage.set(key, value)),
    delete: (key) => attempt(() => storage.delete(key)),
    list: (prefix) => attempt(() => storage.list(prefix)),
    ...(getMany && {
      getMany: (keys) => attempt(() => getMany(keys)),
    }),
    ...(swap && {
      swap: (key, prev, next) => attempt(() => swap(key, prev, next)),
    }),
    ...(swapGuarded && {
      swapGuarded: (change) => attempt(() => swapGuarded(change)),
    }),
  };
}

interface Bank {
  readonly did: string[];
  /** Resolves once it was paid: then the call beside it is made. */
  readonly paid: PromiseWithResolvers<void>;
  /** What the path beside the payment does then. */
  readonly beside: 'nothing' | 'a call' | 'a call that goes on until its host closes';
  readonly closing: PromiseWithResolvers<void>;
  /** What the payment waits for before it leaves its result to a person. */
  readonly mayAsk: Promise<void>;
}

function hostOf(by: Row['by'], adapter: StorageAdapter, bank: Bank): AgentHarness {
  const pay = tool({
    name: 'pay',
    description: 'Pays',
    durable: true,
    input: z.object({}),
    output: z.string(),
    execute: async () => {
      bank.did.push('paid');
      bank.paid.resolve();
      await bank.mayAsk;
      return hold({
        request: 'has it arrived?',
      });
    },
  });
  const other = step.call<ContextData, string>({
    id: 'other',
    connection: 'app',
    op: 'app.other',
    args: {},
  });
  const byStep = invokeTool({
    id: 'pay',
    tool: pay,
    args: {},
  });
  const isFirst = open.length === 0;
  const runsStep = tool({
    name: 'pay',
    description: 'Pays with a step',
    input: z.object({}),
    output: z.string(),
    execute: async (_args, { ctx, harness }) => String(await harness.run(byStep, {}, ctx)),
  });
  const host = new AgentHarness({
    name: 'held-not-written',
    params: {},
    connections: {
      app: createInMemoryConnection({
        operations: {
          'app.other': {
            // Only one that has effects leaves a note.
            effects: bank.beside === 'a call',
            run: async () => {
              if (isFirst && bank.beside === 'a call that goes on until its host closes') {
                await bank.closing.promise;
                throw new Error('the connection is gone');
              }
              return 'other';
            },
          },
        },
      }),
    },
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: model.baseUrl,
    },
    agentGraph: runCode<ContextData, string, string>({
      id: 'root',
      execute: async (_input, ctx) => {
        if (by === 'a model' || by === 'a step of a tool of a model') {
          const asks = spawn({
            id: 'agent',
            child: callModel<ContextData, string, string>({
              id: 'asks',
              model: 'test/m',
              tools: [
                by === 'a model' ? pay : runsStep,
              ],
            }),
          });
          return String(await ctx.harness.run(asks, 'pay', ctx));
        }
        if (by === 'a step') {
          return String(await ctx.harness.run(byStep, {}, ctx));
        }
        const paths = [
          runCode<ContextData, string, string>({
            id: 'pays',
            execute: async (_in, at) => String(await at.harness.run(byStep, {}, at)),
          }),
          runCode<ContextData, string, string>({
            id: 'beside',
            execute: async (_in, at) => {
              if (bank.beside === 'nothing') {
                return 'other';
              }
              await bank.paid.promise;
              return String(await at.harness.run(other, {}, at));
            },
          }),
        ];
        const both =
          by === 'a step in a graph'
            ? inParallel<ContextData, string, string>({
                id: 'both',
                mode: 'settle',
                onFailure: 'hold',
                paths,
                merge: (results) => results.map(({ status }) => status).join(),
              })
            : inParallel<ContextData, string, string>({
                id: 'both',
                mode: 'all',
                paths,
                merge: (results: string[]) => results.join(),
              });
        return String(await ctx.harness.run(both, 'x', ctx));
      },
    }),
    environment: {
      storage: {
        adapter,
        park: {
          graceMs: 1e4,
          autoWake: false,
        },
      },
    },
  });
  open.push(host);
  return host;
}

/** Sends the message to `host` until the turn is over. Each question is answered with a result. */
async function asksOf(host: AgentHarness): Promise<{
  isDone: boolean;
  asked: string[];
}> {
  const asked: string[] = [];
  const answered = new Set<string | undefined>();
  let end: boolean | undefined;
  await host.execute('go', SENT);
  void host.getAgentResponse(THREAD).then(
    ({ cut }) => {
      end = cut === undefined;
    },
    () => {
      end = false;
    },
  );
  for (let tries = 0; end === undefined && tries < 1000; tries += 1) {
    const held = (await host.pending(THREAD).catch(() => [])).find(
      ({ questionId }) => !answered.has(questionId),
    );
    if (held) {
      answered.add(held.questionId);
      // An answer that storage refused is given once more.
      const isTaken = await host
        .execute(
          {
            type: 'noetic:decision',
            callId: held.callId,
            questionId: held.questionId,
            output: 'arrived',
          },
          THREAD,
        )
        .then(
          () => true,
          () => false,
        );
      if (isTaken) {
        asked.push(held.reason);
      } else {
        answered.delete(held.questionId);
      }
    }
    await Bun.sleep(1);
  }
  await host.waitForIdle();
  return {
    isDone: end === true,
    asked,
  };
}

const CLOSES = 'none: its host closes during a call beside it';
const FAILS: Record<Row['fault'], RegExp> = {
  'the question': /:held:/,
  'the question, though it lands': /:held:/,
  'the note of the call': /:intent:/,
  'its answer': /:held:.*usedAt/,
  'its answer, though it lands': /:held:.*usedAt/,
  'the note of a call beside it': /:pending:/,
  'none: its host closes during a call beside it': /^$/,
};
const rows: Row[] = (
  [
    'plain',
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  CALLERS.flatMap((by) =>
    (
      [
        'the question',
        'the question, though it lands',
        'the note of the call',
        'its answer',
        'its answer, though it lands',
        'the note of a call beside it',
        'none: its host closes during a call beside it',
      ] as const
    )
      // A graph holds the path whose connection is gone, and its turn is not cut.
      .filter(
        (fault) =>
          !/ a call beside it$/.test(fault) ||
          by === 'a step beside another one' ||
          (by === 'a step in a graph' && fault !== CLOSES),
      )
      .flatMap((fault) =>
        [
          true,
          false,
        ]
          .filter((isSameHost) => !isSameHost || fault !== CLOSES)
          .map((isSameHost) => ({
            kind,
            by,
            fault,
            isSameHost,
          })),
      ),
  ),
);

describe('a tool that leaves its result to a person, as storage fails or its host closes', () => {
  it.each(rows)('acts once: %j', async ({ kind, by, fault, isSameHost }) => {
    const did: string[] = [];
    const storage = storageOf(kind);
    const isNote = fault === 'the note of the call';
    const failed = Promise.withResolvers<void>();
    const isBeside = fault === 'the note of a call beside it' || fault === CLOSES;
    const bank: Bank = {
      did,
      beside:
        fault === CLOSES
          ? 'a call that goes on until its host closes'
          : isBeside
            ? 'a call'
            : 'nothing',
      paid: Promise.withResolvers<void>(),
      closing: Promise.withResolvers<void>(),
      mayAsk: isBeside ? failed.promise : Promise.resolve(),
    };
    const adapter = failingOnce(storage, {
      is: FAILS[fault],
      lands: /though it lands$/.test(fault),
      onFailure: failed.resolve,
    });
    const first = hostOf(by, adapter, bank);
    if (fault === CLOSES) {
      void bank.paid.promise.then(() => {
        // Once that call is under way.
        setTimeout(() => {
          void first.close();
          bank.closing.resolve();
          setTimeout(failed.resolve, 5);
        }, 10);
      });
    }
    const before = await asksOf(first);
    if (isNote) {
      // It did not begin, and nobody is asked about what never was.
      expect(did).toEqual([]);
      expect(before.asked).toEqual([]);
    }
    let last = before;
    const asked = [
      ...before.asked,
    ];
    if (!before.isDone) {
      if (!isSameHost) {
        await first.close();
      }
      last = await asksOf(isSameHost ? first : hostOf(by, storage, bank));
      asked.push(...last.asked);
    }
    expect(last.isDone).toBe(true);
    expect(did).toEqual([
      'paid',
    ]);
    // A result it left, or what came of it.
    expect(asked).toEqual([
      isNote ? 'result' : expect.stringMatching(/^(result|outcome)$/),
    ]);
  });

  it.each(
    (
      [
        'plain',
        'swap',
        'guarded',
      ] as const
    ).flatMap((kind) =>
      CALLERS.map((by) => ({
        kind,
        by,
      })),
    ),
  )('acts once, whichever read or write after it fails: %j', async ({ kind, by }) => {
    const wrong: string[] = [];
    for (let nth = 1; nth <= 32; nth += 1) {
      const did: string[] = [];
      const bank: Bank = {
        did,
        beside: 'nothing',
        paid: Promise.withResolvers<void>(),
        closing: Promise.withResolvers<void>(),
        mayAsk: Promise.resolve(),
      };
      const host = hostOf(
        by,
        failingAt(storageOf(kind), nth, () => did.length > 0),
        bank,
      );
      let isDone = false;
      for (let sent = 0; !isDone && sent < 3; sent += 1) {
        ({ isDone } = await asksOf(host).catch(() => ({
          isDone: false,
        })));
      }
      if (!isDone || did.length !== 1) {
        wrong.push(`${nth}: paid ${did.length}, ${isDone ? 'done' : 'not done'}`);
      }
      await host.close();
    }
    expect(wrong).toEqual([]);
  }, 3e4);
});
