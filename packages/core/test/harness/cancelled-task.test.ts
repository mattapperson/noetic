/**
 * To cancel a long operation is only to ask for it: it can go through all the same. So one that was
 * cancelled is not over until its provider says so. The next try waits for it, and does not send the
 * operation again meanwhile (spec 35 § Durability).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type {
  CallOutcome,
  ConnectionProvider,
  ConnectionTaskStatus,
  ContextData,
  Step,
} from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { inParallel } from '../../src/builders/control-flow-builders';
import { runCode, step } from '../../src/builders/step-builders';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { storageOf, THREAD } from './_worker';

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

const SENT = {
  ...THREAD,
  messageId: 'm',
};
const OPERATIONS = {
  once: {
    once: true,
  },
  effects: {
    effects: true,
  },
  undeclared: {},
} as const;
/** What a cancel comes to. */
const CANCELS = [
  'it is cancelled',
  'it is taken, and the operation goes through',
  'it is refused',
  'it never answers',
] as const;
const CAUSES = [
  'a path beside it fails',
  'a person aborts the turn',
] as const;
const TRIES = [
  'the code tries again',
  'sent again to the same host',
  'sent again to another host',
] as const;

interface Row {
  readonly kind: 'plain' | 'swap' | 'guarded';
  readonly op: keyof typeof OPERATIONS;
  readonly cancel: (typeof CANCELS)[number];
  readonly cause: (typeof CAUSES)[number];
  readonly next: (typeof TRIES)[number];
}

interface Task {
  readonly settle: (outcome: CallOutcome) => void;
  readonly outcome: Promise<CallOutcome>;
}

/** A bank that outlives the hosts. Its first payment takes until it is cancelled or, if it is not, a while longer. */
class Bank {
  paid = 0;
  sent = 0;
  private readonly tasks = new Map<string, Task>();
  private readonly byKey = new Map<string, string>();

  constructor(private readonly row: Row) {}

  private pay(task: Task): void {
    this.paid += 1;
    task.settle({
      status: 'ok',
      output: 'paid',
    });
  }

  private start(key: string): string {
    const known = this.row.op === 'once' ? this.byKey.get(key) : undefined;
    if (known) {
      return known;
    }
    this.sent += 1;
    const taskId = `task-${this.sent}`;
    const { promise, resolve } = Promise.withResolvers<CallOutcome>();
    const task = {
      settle: resolve,
      outcome: promise,
    };
    this.tasks.set(taskId, task);
    this.byKey.set(key, taskId);
    if (this.sent > 1) {
      this.pay(task);
    }
    return taskId;
  }

  private async cancel(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    const { cancel } = this.row;
    if (!task) {
      return;
    }
    if (cancel === 'it is cancelled') {
      task.settle({
        status: 'error',
        error: {
          code: 'conflict',
          message: 'cancelled',
        },
      });
      return;
    }
    setTimeout(() => this.pay(task), 25);
    if (cancel === 'it is refused') {
      throw new Error('too late to cancel');
    }
    if (cancel === 'it never answers') {
      await Bun.sleep(40);
      throw new Error('timed out');
    }
  }

  private async result(
    taskId: string,
    {
      signal,
      onProgress,
    }: {
      signal: AbortSignal;
      onProgress?: (status: ConnectionTaskStatus) => void;
    },
  ): Promise<CallOutcome> {
    const task = this.tasks.get(taskId);
    if (!task) {
      return {
        status: 'error',
        error: {
          code: 'not_found',
          message: 'no such task',
        },
      };
    }
    onProgress?.({
      taskId,
      state: 'working',
    });
    const aborted = new Promise<never>((_, reject) => {
      const stop = (): void => reject(new Error('the wait was aborted'));
      signal.addEventListener('abort', stop, {
        once: true,
      });
      if (signal.aborted) {
        stop();
      }
    });
    return Promise.race([
      task.outcome,
      aborted,
    ]);
  }

  provider(): ConnectionProvider {
    const base = createInMemoryConnection({
      instance: 'same',
      operations: {
        pay: {
          ...OPERATIONS[this.row.op],
          inputSchema: {
            type: 'object',
          },
          run: async () => 'unused',
        },
      },
    });
    return {
      ...base,
      connect: async (...args) =>
        (await base.connect(...args)).map((connection) => {
          const own = {
            call: async (
              _op: string,
              _args: unknown,
              opts: {
                idempotencyKey: string;
              },
            ) => ({
              status: 'task',
              taskId: this.start(opts.idempotencyKey),
            }),
            tasks: {
              get: async (taskId: string) => ({
                taskId,
                state: 'working',
              }),
              cancel: (taskId: string) => this.cancel(taskId),
              respond: async () => undefined,
              result: (taskId: string, opts: Parameters<Bank['result']>[1]) =>
                this.result(taskId, opts),
            },
          };
          return new Proxy(connection, {
            get: (target, name) => {
              if (name === 'call' || name === 'tasks') {
                return own[name];
              }
              const value = Reflect.get(target, name);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }),
    };
  }
}

function flowOf({ cause, next }: Row, bank: Bank): Step<ContextData, string, string> {
  const pay = step.call({
    id: 'pay',
    connection: 'bank',
    op: 'pay',
    args: {},
  });
  const beside = (isFirst: boolean) =>
    inParallel<ContextData, string, string>({
      id: 'both',
      mode: 'all',
      paths: [
        runCode<ContextData, string, string>({
          id: 'pays',
          execute: async (_input, ctx) => String(await ctx.harness.run(pay, 'x', ctx)),
        }),
        runCode<ContextData, string, string>({
          id: 'other',
          execute: async () => {
            await Bun.sleep(5);
            if (isFirst) {
              throw new Error('the path beside it failed');
            }
            return 'other';
          },
        }),
      ],
      merge: ([paid]: unknown[]) => String(paid),
    });
  return runCode<ContextData, string, string>({
    id: 'root',
    execute: async (_input, ctx) => {
      for (let tries = 0; ; tries += 1) {
        try {
          return cause === 'a path beside it fails'
            ? await ctx.harness.run(beside(bank.sent === 0), 'x', ctx)
            : String(await ctx.harness.run(pay, 'x', ctx));
        } catch (error) {
          if (next !== 'the code tries again' || tries > 3) {
            throw error;
          }
        }
      }
    },
  });
}

const rows: Row[] = (
  [
    'plain',
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  (
    [
      'once',
      'effects',
      'undeclared',
    ] as const
  ).flatMap((op) =>
    CAUSES.flatMap((cause) =>
      CANCELS.flatMap((cancel) =>
        // Nothing goes on in a turn that a person aborted. With `swapGuarded` it is off the record: its
        // message runs as a new turn, which does again what the old one did (spec 23a).
        TRIES.filter(
          (next) =>
            cause !== 'a person aborts the turn' ||
            (next !== 'the code tries again' && kind !== 'guarded'),
        ).map((next) => ({
          kind,
          op,
          cause,
          cancel,
          next,
        })),
      ),
    ),
  ),
);

describe('a long operation that is cancelled', () => {
  it.each(rows)('is paid once: %j', async (row) => {
    const bank = new Bank(row);
    const storage = storageOf(row.kind);
    const hostOf = (): AgentHarness => {
      const host = new AgentHarness({
        name: 'cancelled-task',
        params: {},
        agentGraph: flowOf(row, bank),
        connections: {
          bank: bank.provider(),
        },
        environment: {
          storage: {
            adapter: storage,
            park: {
              graceMs: 1e4,
              autoWake: false,
            },
          },
        },
      });
      open.push(host);
      return host;
    };
    /** The turn as the message is sent to `host`: its answer, if it has one. */
    const answerOf = async (host: AgentHarness, isFirst: boolean): Promise<string | undefined> => {
      await host.execute('go', SENT);
      const answer = host.getAgentResponse(THREAD).then(
        ({ text }) => text,
        () => undefined,
      );
      if (isFirst && row.cause === 'a person aborts the turn') {
        while (bank.sent === 0) {
          await Bun.sleep(1);
        }
        await Bun.sleep(5);
        await host.abort(THREAD);
      }
      let isOver = false;
      void answer.then(() => {
        isOver = true;
      });
      while (!isOver) {
        const [held] = await host.pending(THREAD);
        if (held) {
          await host
            .execute(
              frameworkCast<Parameters<AgentHarness['execute']>[0]>({
                type: 'noetic:decision',
                callId: held.callId,
                questionId: held.questionId,
                action: 'deny',
              }),
              THREAD,
            )
            .catch(() => undefined);
        }
        await Bun.sleep(1);
      }
      await host.waitForIdle();
      return answer;
    };
    let host = hostOf();
    let text = await answerOf(host, true);
    // One that was really cancelled can take one more: what waits for it learns that first.
    for (let more = 0; text !== 'paid' && more < 3; more += 1) {
      if (row.next === 'sent again to another host') {
        await host.close();
        host = hostOf();
      }
      text = await answerOf(host, false);
    }
    await Bun.sleep(30);
    expect({
      text,
      paid: bank.paid,
    }).toEqual({
      text: 'paid',
      paid: 1,
    });
  });
});
