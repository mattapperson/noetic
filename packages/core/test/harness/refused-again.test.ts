/**
 * An action that is known to have been refused is over: when the turn that failed on it is sent again,
 * it is made anew with nobody asked, on whichever host, and is never taken for one whose outcome nobody
 * knows (spec 23 § Notes around an action, spec 35 § Durability).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { ContextData, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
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
const BUSY = 'the bank is busy';
const KINDS = [
  'plain',
  'swap',
  'guarded',
] as const;
type Kind = (typeof KINDS)[number];
const ACTIONS = [
  'durable tool',
  'effect',
  'long',
] as const;
type Action = (typeof ACTIONS)[number];

/** A bank that refuses until it `isOpen`. It gives a call with a key that it had the same outcome. */
class Bank {
  isOpen = false;
  paid = 0;
  private readonly refused = new Set<string>();

  constructor(
    readonly action: Action,
    private readonly needsApproval = false,
  ) {}

  pay(key: string | undefined): string {
    if (!this.isOpen || (key !== undefined && this.refused.has(key))) {
      if (key !== undefined) {
        this.refused.add(key);
      }
      throw inMemoryRefusal('busy', BUSY);
    }
    this.paid += 1;
    return 'paid';
  }

  host(adapter: StorageAdapter): AgentHarness {
    const { action } = this;
    const pay =
      action === 'durable tool'
        ? invokeTool({
            id: 'pay',
            tool: tool({
              name: 'pay',
              description: 'Pays',
              durable: true,
              input: z.object({}),
              output: z.string(),
              execute: async () => this.pay(undefined),
            }),
            args: {},
          })
        : step.call({
            id: 'pay',
            connection: 'bank',
            op: action,
            args: {},
          });
    const operation = {
      effects: true as const,
      inputSchema: {
        type: 'object',
      },
      run: async (
        _args: unknown,
        {
          idempotencyKey,
        }: {
          idempotencyKey?: string;
        },
      ): Promise<string> => this.pay(action === 'long' ? idempotencyKey : undefined),
    };
    const host = new AgentHarness({
      name: 'refused-again',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'root',
        execute: async (_input, ctx) => String(await ctx.harness.run(pay, {}, ctx)),
      }),
      connections: {
        bank: {
          provider: createInMemoryConnection({
            instance: 'same',
            operations: {
              effect: operation,
              long: {
                ...operation,
                task: [
                  {
                    state: 'working',
                  },
                ],
              },
            },
          }),
          ...(this.needsApproval && {
            policy: {
              approve: [
                action,
              ],
            },
          }),
        },
      },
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
}

/** How the turn ends that `host` runs, and how often it asked. Each question is answered with `action`. */
async function ends(host: AgentHarness, action: 'allow' | 'deny' | 'guide') {
  const answered = new Set<string | undefined>();
  let end: string | undefined;
  await host.execute('go', SENT);
  void host.getAgentResponse(THREAD).then(
    ({ text }) => {
      end = text;
    },
    (error: unknown) => {
      end = String(
        frameworkCast<{
          noeticError?: {
            kind: string;
          };
        }>(error).noeticError?.kind ?? error,
      );
    },
  );
  for (let tries = 0; end === undefined && tries < 1000; tries += 1) {
    const held = (await host.pending(THREAD)).find(({ questionId }) => !answered.has(questionId));
    if (held) {
      answered.add(held.questionId);
      await host.execute(
        {
          type: 'noetic:decision',
          callId: held.callId,
          questionId: held.questionId,
          action,
        },
        THREAD,
      );
    }
    await Bun.sleep(1);
  }
  await host.waitForIdle();
  return {
    end,
    asked: answered.size,
  };
}

/** `storage`, whose write number `at` of what belongs to an execution fails: before it lands, or after. */
function failingAt(storage: StorageAdapter, at: number, lands: boolean) {
  let writes = 0;
  let failed: string | undefined;
  const write = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const fails = key.startsWith('execution:') && writes++ === at;
    if (!fails) {
      return run();
    }
    failed = key;
    if (lands) {
      await run();
    }
    throw new Error('storage is down');
  };
  const { swap, swapGuarded } = storage;
  const adapter: StorageAdapter = {
    get: (key) => storage.get(key),
    list: (prefix) => storage.list(prefix),
    delete: (key) => write(key, () => storage.delete(key)),
    set: (key, value) => write(key, () => storage.set(key, value)),
    ...(swap && {
      swap: (key, prev, next) => write(key, () => swap(key, prev, next)),
    }),
    ...(swapGuarded && {
      swapGuarded: (change) => write(change.key, () => swapGuarded(change)),
    }),
  };
  return {
    adapter,
    failed: () => failed,
  };
}

describe('a refused action whose turn is sent again', () => {
  const refusals = KINDS.flatMap((kind) =>
    (
      [
        'bank',
        'deny',
        'guide',
      ] as const
    ).flatMap((by) =>
      [
        true,
        false,
      ].map((isSameHost) => ({
        kind,
        by,
        isSameHost,
      })),
    ),
  );

  it.each(refusals)('is made anew if it is a long operation: %j', async ({
    kind,
    by,
    isSameHost,
  }) => {
    const bank = new Bank('long', by !== 'bank');
    const storage = storageOf(kind);
    const first = bank.host(storage);
    bank.isOpen = by !== 'bank';
    await ends(first, by === 'bank' ? 'allow' : by);
    expect(bank.paid).toBe(0);
    bank.isOpen = true;
    if (!isSameHost) {
      await first.close();
    }
    const again = isSameHost ? first : bank.host(storage);
    expect(await ends(again, 'allow')).toEqual({
      end: 'paid',
      // A person who refused it is asked anew.
      asked: by === 'bank' ? 0 : 1,
    });
    expect(bank.paid).toBe(1);
  });

  it.each(
    KINDS.map((kind) => ({
      kind,
    })),
  )('can be refused more than once, each time on another host: %j', async ({ kind }) => {
    const bank = new Bank('long');
    const storage = storageOf(kind);
    for (let times = 0; times < 3; times += 1) {
      const host = bank.host(storage);
      expect(await ends(host, 'allow')).toEqual({
        end: 'step_failed',
        asked: 0,
      });
      await host.close();
    }
    bank.isOpen = true;
    expect(await ends(bank.host(storage), 'allow')).toEqual({
      end: 'paid',
      asked: 0,
    });
    expect(bank.paid).toBe(1);
  });

  const faults: {
    kind: Kind;
    action: Action;
    lands: boolean;
  }[] = KINDS.flatMap((kind) =>
    ACTIONS.flatMap((action) =>
      [
        false,
        true,
      ].map((lands) => ({
        kind,
        action,
        lands,
      })),
    ),
  );

  it.each(faults)('is asked about by nobody, whichever write failed: %j', async (row) => {
    const other: string[] = [];
    for (let at = 0; ; at += 1) {
      const bank = new Bank(row.action);
      const storage = storageOf(row.kind);
      const { adapter, failed } = failingAt(storage, at, row.lands);
      const first = bank.host(adapter);
      await ends(first, 'allow');
      await first.close();
      if (failed() === undefined) {
        break;
      }
      bank.isOpen = true;
      const { end, asked } = await ends(bank.host(storage), 'allow');
      if (end !== 'paid' || asked !== 0 || bank.paid !== 1) {
        const key = failed()?.replace(/^execution:[^:]*:/, '');
        other.push(`write ${at} of ${key}: ${end}, asked ${asked}, paid ${bank.paid}`);
      }
    }
    expect(other).toEqual([]);
  });
});
