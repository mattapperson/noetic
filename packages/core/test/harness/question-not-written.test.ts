/**
 * A long operation of a connection asks something, and storage fails as that is put on record or as
 * its answer is taken. The turn ends, and the next one waits for the same operation and asks again
 * (spec 35 § Durability).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type {
  CallOutcome,
  ConnectionProvider,
  ContextData,
  StorageAdapter,
} from '@noetic-tools/types';
import { runCode, step } from '../../src/builders/step-builders';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { storageOf, THREAD } from './_worker';

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

/** An operation that goes on once its question is answered. */
class Bank {
  sent = 0;
  cancelled = 0;
  readonly answers: unknown[] = [];
  private readonly outcome = Promise.withResolvers<CallOutcome>();

  provider(): ConnectionProvider {
    const base = createInMemoryConnection({
      instance: 'bank',
      operations: {
        pay: {
          effects: true,
          run: () => 'unused',
        },
      },
    });
    return {
      ...base,
      connect: async (...args) =>
        (await base.connect(...args)).map((connection) => ({
          ...connection,
          call: async () => {
            this.sent += 1;
            return {
              status: 'task',
              taskId: 'task',
            };
          },
          tasks: {
            ...connection.tasks,
            cancel: async () => {
              this.cancelled += 1;
            },
            respond: async (_taskId, _question, answer) => {
              this.answers.push(answer);
              this.outcome.resolve({
                status: 'ok',
                output: 'paid',
              });
            },
            result: (taskId, { signal, onProgress }) => {
              onProgress?.({
                taskId,
                state: 'input_required',
                request: {
                  id: 'q',
                  message: 'sure?',
                },
              });
              const aborted = new Promise<never>((_, reject) => {
                signal.addEventListener('abort', () => reject(new Error('aborted')), {
                  once: true,
                });
              });
              return Promise.race([
                this.outcome.promise,
                aborted,
              ]);
            },
          },
        })),
    };
  }
}

const FAILS = {
  'the question': /:held:/,
  'its answer': /:held:.*usedAt/,
} as const;

/** `storage`, whose first write that matches `is` fails. */
function failingOnce(storage: StorageAdapter, is: RegExp, lands: boolean): StorageAdapter {
  let hasFailed = false;
  const write = async <T>(what: unknown[], run: () => Promise<T>): Promise<T> => {
    if (hasFailed || !is.test(JSON.stringify(what))) {
      return run();
    }
    hasFailed = true;
    if (lands) {
      await run();
    }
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

/** Sends the message to `host` until its turn is over, and answers what it asks. */
async function textOf(host: AgentHarness): Promise<string | undefined> {
  let end:
    | {
        text?: string;
      }
    | undefined;
  await host.execute('go', {
    ...THREAD,
    messageId: 'm',
  });
  void host.getAgentResponse(THREAD).then(
    ({ text }) => {
      end = {
        text,
      };
    },
    () => {
      end = {};
    },
  );
  while (!end) {
    for (const held of await host.pending(THREAD)) {
      await host
        .execute(
          {
            type: 'noetic:decision',
            callId: held.callId,
            questionId: held.questionId,
            output: 'yes',
          },
          THREAD,
        )
        .catch(() => undefined);
    }
    await Bun.sleep(1);
  }
  await host.waitForIdle();
  return end.text;
}

const rows = (
  [
    'plain',
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  (
    [
      'the question',
      'its answer',
    ] as const
  ).flatMap((fault) =>
    [
      false,
      true,
    ].map((lands) => ({
      kind,
      fault,
      lands,
    })),
  ),
);

const pay = step.call<ContextData>({
  id: 'pay',
  connection: 'bank',
  op: 'pay',
  args: {},
});

describe('a long operation that asks, as storage fails', () => {
  it.each(rows)('goes through once: %j', async ({ kind, fault, lands }) => {
    const bank = new Bank();
    const host = new AgentHarness({
      name: 'question-not-written',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'root',
        execute: async (_input, ctx) => String(await ctx.harness.run(pay, {}, ctx)),
      }),
      connections: {
        bank: bank.provider(),
      },
      environment: {
        storage: {
          adapter: failingOnce(storageOf(kind), FAILS[fault], lands),
          park: {
            graceMs: 1e4,
            autoWake: false,
          },
        },
      },
    });
    open.push(host);
    let text = await textOf(host);
    for (let more = 0; text !== 'paid' && more < 2; more += 1) {
      text = await textOf(host);
    }
    expect({
      text,
      sent: bank.sent,
      cancelled: bank.cancelled,
      answers: bank.answers,
    }).toEqual({
      text: 'paid',
      sent: 1,
      cancelled: 0,
      answers: [
        'yes',
      ],
    });
  });
});
