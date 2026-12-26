/**
 * A turn starts nothing before it is on record (spec 23 § Fail-stop): when storage reports that the write
 * of its start failed, its response says so and no step has run. So the message can be sent again, and
 * nothing that costs money is done a second time.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { ContextData, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { storageOf, THREAD } from './_worker';

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

const RECORD = `session:${THREAD.threadId}`;
const SENT = {
  ...THREAD,
  messageId: 'm',
};

const ROUTES = [
  'invokeTool',
  'step.call',
] as const;

interface Row {
  readonly kind: 'plain' | 'swap' | 'guarded';
  readonly route: (typeof ROUTES)[number];
  /** The write that fails had its effect. */
  readonly lands: boolean;
}

/** A turn that pays, over storage whose first host can have one write fail and die later. */
class Payments {
  readonly did: string[] = [];
  readonly storage: StorageAdapter;
  isDead = false;
  hasFailed = false;
  private left = Number.POSITIVE_INFINITY;
  private writes = 0;

  constructor(private readonly row: Row) {
    this.storage = storageOf(row.kind);
  }

  /** The storage of a host for which write `failsAt` of the thread's record fails, and that dies `left` operations after. */
  failing(failsAt: number, left: number): StorageAdapter {
    const { storage } = this;
    const { swap, swapGuarded } = storage;
    const op = async <T>(run: () => Promise<T>): Promise<T> => {
      if (this.hasFailed) {
        this.left -= 1;
      }
      if (this.left < 0) {
        this.isDead = true;
        return new Promise(() => undefined);
      }
      return run();
    };
    const write = <T>(key: string, run: () => Promise<T>): Promise<T> =>
      op(async () => {
        const fails = key === RECORD && this.writes++ === failsAt;
        if (!fails) {
          return run();
        }
        this.hasFailed = true;
        this.left = left;
        if (this.row.lands) {
          await run();
        }
        throw new Error('storage is down');
      });
    return {
      get: (key) => op(() => storage.get(key)),
      list: (prefix) => op(() => storage.list(prefix)),
      delete: (key) => op(() => storage.delete(key)),
      set: (key, value) => write(key, () => storage.set(key, value)),
      ...(swap && {
        swap: (key, prev, next) => write(key, () => swap(key, prev, next)),
      }),
      ...(swapGuarded && {
        swapGuarded: (change) => write(change.key, () => swapGuarded(change)),
      }),
    };
  }

  host(storage: StorageAdapter = this.storage): AgentHarness {
    const pays = async (): Promise<string> => {
      this.did.push('paid');
      return 'paid';
    };
    const pay =
      this.row.route === 'invokeTool'
        ? invokeTool({
            id: 'pay',
            tool: tool({
              name: 'pay',
              description: 'Pays',
              durable: true,
              input: z.object({}),
              output: z.string(),
              execute: pays,
            }),
            args: {},
          })
        : step.call({
            id: 'pay',
            connection: 'bank',
            op: 'pay',
            args: {},
          });
    return new AgentHarness({
      name: 'payments',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'root',
        execute: async (_input, ctx) => String(await ctx.harness.run(pay, {}, ctx)),
      }),
      connections: {
        bank: createInMemoryConnection({
          instance: 'same',
          operations: {
            pay: {
              effects: true,
              inputSchema: {
                type: 'object',
              },
              run: pays,
            },
          },
        }),
      },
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
  }

  /** The message comes again to a host over sound storage. Asked there, a person says how it was. */
  async comesAgain(): Promise<void> {
    for (const key of await this.storage.list('')) {
      if (key.includes('lease')) {
        await this.storage.delete(key);
      }
    }
    const next = this.host();
    open.push(next);
    await next.execute('go', SENT).catch(() => undefined);
    for (let tries = 0; tries < 5; tries += 1) {
      const isIdle = await Promise.race([
        next.waitForIdle().then(() => true),
        Bun.sleep(400).then(() => false),
      ]);
      const [held] = await next.pending(THREAD);
      if (!held) {
        if (isIdle) {
          return;
        }
        continue;
      }
      await next
        .execute(
          {
            type: 'noetic:decision',
            callId: held.callId,
            questionId: held.questionId,
            ...(this.did.length > 0
              ? {
                  output: 'paid',
                }
              : {
                  action: 'allow',
                }),
          },
          THREAD,
        )
        .catch(() => undefined);
    }
  }
}

const rows: Row[] = (
  [
    'plain',
    'swap',
    'guarded',
  ] as const
).flatMap((kind) =>
  ROUTES.flatMap((route) =>
    [
      false,
      true,
    ].map((lands) => ({
      kind,
      route,
      lands,
    })),
  ),
);

describe('a turn whose write of the thread record fails', () => {
  it.each(
    rows.filter(({ lands }) => !lands),
  )('starts no step without its start on record, and says so: %j', async (row) => {
    const payments = new Payments(row);
    const host = payments.host(payments.failing(0, Number.POSITIVE_INFINITY));
    open.push(host);
    await host.execute('go', SENT);
    await expect(host.getAgentResponse(THREAD)).rejects.toMatchObject({
      noeticError: {
        kind: 'ledger_write_failed',
      },
    });
    await host.waitForIdle();
    expect(payments.did).toEqual([]);
    // Sound again, the same host takes the message.
    await host.execute('go', SENT);
    await host.waitForIdle();
    expect(payments.did).toEqual([
      'paid',
    ]);
  });

  /** What comes of a turn whose write `failsAt` fails, and that dies `left` operations after. */
  async function paidBy(row: Row, failsAt: number, left: number): Promise<Payments> {
    const payments = new Payments(row);
    const first = payments.host(payments.failing(failsAt, left));
    let isDone = false;
    const done = (): void => {
      isDone = true;
    };
    void first
      .execute('go', SENT)
      .then(() => first.waitForIdle())
      .then(done, done);
    while (!payments.isDead && !isDone) {
      await Bun.sleep(1);
    }
    if (!payments.isDead) {
      await first.close();
    }
    await payments.comesAgain();
    return payments;
  }

  it.each(rows)('pays once, whichever write of it fails: %j', async (row) => {
    const other: string[] = [];
    for (let failsAt = 0, fails = true; fails; failsAt += 1) {
      const { did, hasFailed } = await paidBy(row, failsAt, Number.POSITIVE_INFINITY);
      fails = hasFailed;
      if (did.length !== 1) {
        other.push(`write ${failsAt}: ${did.length}`);
      }
    }
    expect(other).toEqual([]);
  });

  it.each(
    rows.filter(({ lands }) => lands),
  )('never pays twice, wherever its host dies after its start landed: %j', async (row) => {
    const other: string[] = [];
    for (let from = 0, lasts = true; lasts; from += 16) {
      const all = await Promise.all(
        Array.from(
          {
            length: 16,
          },
          (_, at) => paidBy(row, 0, from + at),
        ),
      );
      lasts = all.every(({ isDead }) => isDead);
      for (const [at, { did }] of all.entries()) {
        // None if nobody can tell whether the bank had it, and so the turn stops.
        if (did.length > 1) {
          other.push(`${from + at} after: ${did.length}`);
        }
      }
    }
    expect(other).toEqual([]);
  });
});
