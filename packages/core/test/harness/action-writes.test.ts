/**
 * Each write around an action fails once: before it, after it, and as its notes are tidied away. Some
 * of them land though storage says that they failed. A finished action is never told as one that
 * failed, one that did not begin says so, and to try again pays nobody twice (spec 23a § Fail-stop).
 */

import { afterAll, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { Context, ContextData, NoeticError, Step, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast, isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { buildToolExecutionContext } from '../../src/runtime/tool-context';
import { startFakeOpenRouter } from '../_helpers';
import { INDEPENDENT, scriptedVerifier } from '../verify/_helpers';
import { leaseElsewhere, storageOf, THREAD } from './_worker';

type Flow = Step<ContextData, unknown, unknown>;

//#region Fixtures

const STORED = [
  'plain',
  'swap',
  'guarded',
] as const;
const FAULTS = [
  'lost',
  'landed',
] as const;
const ACTIONS = [
  'durable tool',
  'tool of a model',
  'approved tool of a model',
  'operation with effects',
  'once operation',
  'long operation',
  'operation of code',
  'tool of a verification',
  'operation of a verification',
] as const;
type Action = (typeof ACTIONS)[number];
/** Pays. A server gives the same call the same outcome for its `key`, if it is told that. */
type Act = (key?: string) => string;

const BUSY = 'the bank is busy';
const ArgsSchema = z.object({
  to: z.string(),
});
const ann = {
  to: 'ann',
};

const model = startFakeOpenRouter((input) =>
  JSON.stringify(input).includes('function_call_output')
    ? [
        {
          type: 'message',
          id: 'm',
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'output_text',
              text: JSON.stringify(input).includes(BUSY) ? BUSY : 'paid ann',
              annotations: [],
            },
          ],
        },
      ]
    : [
        {
          type: 'function_call',
          id: 'f',
          call_id: 'c',
          name: 'pay',
          arguments: JSON.stringify(ann),
          status: 'completed',
        },
      ],
);
afterAll(() => model.stop());

/** The step that makes the payment `action`. */
function pays(action: Action, act: Act): Flow {
  const isApproved = action === 'approved tool of a model';
  const pay = tool({
    name: 'pay',
    description: 'pays',
    input: ArgsSchema,
    output: z.string(),
    durable: !isApproved,
    needsApproval: isApproved,
    // One that is not durable runs again when its result was not recorded, with the same key.
    execute: async (_args, { idempotencyKey }) => act(isApproved ? idempotencyKey : undefined),
  });
  const byTool = invokeTool({
    id: 'pay',
    tool: pay,
    args: ann,
  });
  const byModel = spawn({
    id: 'agent',
    child: callModel({
      id: 'asks',
      model: 'test/m',
      tools: [
        pay,
      ],
    }),
  });
  const byCall = (op: string) =>
    step.call({
      id: 'pay',
      connection: 'bank',
      op,
      args: ann,
    });
  const verified = (act: Flow) =>
    step.verify({
      id: 'check',
      subject: 'bank',
      expect: [
        {
          kind: 'sense',
          sense: 'net',
          match: '201',
        },
      ],
      act: [
        frameworkCast<Step>(act),
        // It has to act on a connection too.
        frameworkCast<Step>(
          step.call({
            id: 'notes',
            connection: 'bank',
            op: 'notes',
            args: {},
          }),
        ),
      ],
    });
  const flows: Record<Action, () => unknown> = {
    'durable tool': () => byTool,
    'tool of a model': () => byModel,
    'approved tool of a model': () => byModel,
    'operation with effects': () => byCall('effect'),
    'once operation': () => byCall('once'),
    'long operation': () => byCall('long'),
    'operation of code': () =>
      runCode<ContextData, string, unknown>({
        id: 'code',
        execute: async (_input, ctx) => {
          const at = frameworkCast<Context>(ctx);
          const found = at.unifiedTools?.find(({ name }) => name === 'bank_once');
          assert(found);
          return found.execute(ann, buildToolExecutionContext(at, at.harness));
        },
      }),
    'tool of a verification': () => verified(frameworkCast<Flow>(byTool)),
    'operation of a verification': () => verified(frameworkCast<Flow>(byCall('effect'))),
  };
  return frameworkCast<Flow>(flows[action]());
}

/** `storage` whose write number `at` fails, of those of the execution: whether a message was taken is another matter. */
function failing(storage: StorageAdapter, at: number, fault: (typeof FAULTS)[number]) {
  let writes = 0;
  let hit = '';
  const write = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    writes += key.startsWith('execution:') ? 1 : 0;
    if (writes !== at || hit !== '') {
      return work();
    }
    hit = key;
    if (fault === 'landed') {
      await work();
    }
    throw new Error('hiccup');
  };
  const { swap, swapGuarded } = storage;
  const adapter: StorageAdapter = {
    ...storage,
    set: (key, value) => write(key, () => storage.set(key, value)),
    delete: (key) => write(key, () => storage.delete(key)),
    ...(swap && {
      swap: (key, prev, next) => write(key, () => swap(key, prev, next)),
    }),
    ...(swapGuarded && {
      swapGuarded: (change) => write(change.key, () => swapGuarded(change)),
    }),
  };
  return {
    adapter,
    hit: () => hit,
  };
}

function hostOf({
  action,
  storage,
  act,
}: {
  action: Action;
  storage: StorageAdapter;
  act: Act;
}): AgentHarness {
  const run = async (key?: string): Promise<string> => {
    try {
      return act(key);
    } catch {
      // The server says for sure that it did nothing.
      throw inMemoryRefusal('busy', BUSY);
    }
  };
  return new AgentHarness({
    name: 'pays',
    params: {},
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: model.baseUrl,
    },
    verification: scriptedVerifier(),
    connections: {
      bank: {
        provider: createInMemoryConnection({
          instance: 'fixed',
          senses: {
            net: INDEPENDENT,
          },
          operations: {
            effect: {
              effects: true,
              run: () => run(),
            },
            once: {
              once: true,
              run: (_args, { idempotencyKey }) => run(idempotencyKey),
            },
            long: {
              effects: true,
              task: [
                {
                  state: 'working',
                },
              ],
              run: () => run(),
            },
            notes: {
              once: true,
              effects: true,
              run: async () => 'noted',
            },
          },
        }),
      },
    },
    agentGraph: runCode<ContextData, string, string>({
      id: 'root',
      execute: async (_input, ctx) => {
        const result = await ctx.harness.run(pays(action, act), 'in', ctx);
        return action.endsWith('verification') ? 'paid ann' : String(result);
      },
    }),
    environment: {
      storage: {
        adapter: storage,
        park: {
          // It stays live while it is asked something.
          graceMs: 1e4,
          autoWake: false,
        },
      },
    },
  });
}

/** The kinds of an error and of those that caused it, and its last message. */
function chainOf(error: unknown): string {
  if (!isNoeticError(error)) {
    return error instanceof Error ? error.message : String(error);
  }
  const { noeticError } = error;
  const cause = 'cause' in noeticError ? chainOf(noeticError.cause) : noeticErrorText(noeticError);
  return `${noeticError.kind}: ${cause}`;
}
const noeticErrorText = (error: NoeticError): string => JSON.stringify(error);

/** How the turn ends that `host` runs, and how often it asked. An outcome is told as it was. */
async function ends(
  host: AgentHarness,
  wasPaid: () => boolean,
): Promise<{
  end: string;
  asked: number;
}> {
  let end: string | undefined;
  let asked = 0;
  const said = new Set<string>();
  const sent = await host
    .execute('go', {
      ...THREAD,
      messageId: 'm-1',
    })
    .then(
      () => undefined,
      (error: unknown) => `not taken: ${chainOf(error)}`,
    );
  if (sent) {
    return {
      end: sent,
      asked,
    };
  }
  const listen = async (): Promise<void> => {
    const { text, parked } = await host.getAgentResponse(THREAD);
    if (parked === undefined) {
      end = text;
      return;
    }
    await Bun.sleep(1);
    await listen();
  };
  void listen().catch((error: unknown) => {
    end = chainOf(error);
  });
  const last = Date.now() + 3e3;
  while (end === undefined && Date.now() < last) {
    for (const held of await host.pending(THREAD).catch(() => [])) {
      const question = held.questionId ?? held.callId;
      if (said.has(question)) {
        continue;
      }
      said.add(question);
      asked += 1;
      const answer = frameworkCast<Parameters<AgentHarness['execute']>[0]>({
        type: 'noetic:decision',
        callId: held.callId,
        questionId: held.questionId,
        ...(wasPaid()
          ? {
              output: 'paid ann',
            }
          : {
              action: 'allow',
            }),
      });
      // Who gives an answer that storage refused gives it again.
      await host.execute(answer, THREAD).catch(() => host.execute(answer, THREAD));
    }
    await Bun.sleep(1);
  }
  return {
    end: end ?? 'open',
    asked,
  };
}

//#endregion

interface Seen {
  readonly key: string;
  readonly first: string;
  readonly paidThen: number;
  readonly again: string;
  readonly paid: number;
  readonly asked: number;
}

/** A turn whose write number `at` fails, and then the same message at another host. */
async function turnWith({
  action,
  stored,
  fault,
  at,
  isRefused = false,
}: {
  action: Action;
  stored: (typeof STORED)[number];
  fault: (typeof FAULTS)[number];
  at: number;
  isRefused?: boolean;
}): Promise<Seen | undefined> {
  const own = storageOf(stored);
  const { adapter, hit } = failing(own, at, fault);
  const keys = new Set<string>();
  let paid = 0;
  let isBusy = isRefused;
  const act: Act = (key) => {
    if (key !== undefined && keys.has(key)) {
      return 'paid ann';
    }
    if (isBusy) {
      throw new Error(BUSY);
    }
    paid += 1;
    if (key !== undefined) {
      keys.add(key);
    }
    return 'paid ann';
  };
  const first = hostOf({
    action,
    storage: adapter,
    act,
  });
  const { end } = await ends(first, () => paid > 0);
  const paidThen = paid;
  await first.close();
  if (hit() === '') {
    return undefined;
  }
  isBusy = false;
  await leaseElsewhere(own, 0);
  const second = hostOf({
    action,
    storage: own,
    act,
  });
  const next = await ends(second, () => paid > 0);
  await second.close();
  return {
    key: hit().replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'X'),
    first: end,
    paidThen,
    again: next.end,
    paid,
    asked: next.asked,
  };
}

/** What is wrong with how a turn went that has one write that fails. */
function faultsOf({ first, paidThen, again, paid }: Seen, isRefused: boolean): string[] {
  const isOwnError = isRefused && first.includes(BUSY);
  const isFailure = /step_failed|: hiccup$|^hiccup$/.test(
    first.replace(/ledger_write_failed: .*/, ''),
  );
  return [
    ...(isFailure && !isOwnError
      ? [
          `it ${paidThen > 0 ? 'paid' : 'did not pay'} and ended with '${first}'`,
        ]
      : []),
    ...(/^not taken|^$/.test(again)
      ? [
          `the message ended with '${again}' at the next host`,
        ]
      : []),
    ...(paid > 1
      ? [
          `it paid ${paid} times`,
        ]
      : []),
  ];
}

describe.each(
  STORED.flatMap((stored) =>
    ACTIONS.map((action) => ({
      stored,
      action,
    })),
  ),
)('a write that fails around an action: $action, storage $stored', ({ stored, action }) => {
  it.each(
    FAULTS.flatMap((fault) =>
      [
        false,
        true,
      ].map((isRefused) => ({
        fault,
        isRefused,
      })),
    ),
  )('says what became of it, and pays once: $fault, refused $isRefused', async ({
    fault,
    isRefused,
  }) => {
    const wrong: unknown[] = [];
    let turns = 0;
    for (let at = 1; ; at += 1) {
      const seen = await turnWith({
        action,
        stored,
        fault,
        at,
        isRefused,
      });
      if (!seen) {
        break;
      }
      turns += 1;
      if (process.env.SHOW) {
        console.log(`${stored}|${action}|${fault}|${isRefused}|${at}|${JSON.stringify(seen)}`);
      }
      const faults = faultsOf(seen, isRefused);
      if (faults.length > 0) {
        wrong.push({
          ...seen,
          faults,
        });
      }
    }
    expect(turns).toBeGreaterThan(2);
    expect(wrong).toEqual([]);
  }, 3e4);
});
