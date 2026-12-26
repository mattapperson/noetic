/**
 * A payment went through, the code around it failed and comes to the payment again in another step. That
 * step notes what it is about to do and takes over from the first one. Whichever of these writes fails,
 * or is the last of its host, the payment is not made again (spec 23 § Notes around an action).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { ContextData, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { LOOKING } from '../../src/runtime/durable/parking';
import { storageOf, THREAD } from './_worker';

LOOKING.quietMs = 20;
const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((host) => host.close()));
});

const KINDS = [
  'plain',
  'swap',
  'guarded',
] as const;
const OPS = [
  'once',
  'effects',
  'tool',
] as const;
const FAULTS = [
  'is lost',
  'lands and is said to have failed',
  'is lost with its host',
  'is the last of its host',
] as const;
const NEXT = [
  'the code tries again',
  'sent again to the same host',
  'sent again to another host',
] as const;

interface Row {
  readonly kind: (typeof KINDS)[number];
  readonly op: (typeof OPS)[number];
  readonly fault: (typeof FAULTS)[number];
  readonly next: (typeof NEXT)[number];
}

/** What outlives the hosts: the payments, each once for its key, and how often the code around them ran. */
interface World {
  readonly paid: Set<string>;
  runs: number;
  readonly died: PromiseWithResolvers<void>;
}

const never = (): Promise<never> => new Promise(() => undefined);

/** `storage`, whose write `nth` once the code comes to the payment again has the `fault`. */
function faulty(
  storage: StorageAdapter,
  world: World,
  {
    nth,
    fault,
  }: Pick<Row, 'fault'> & {
    nth: number;
  },
): StorageAdapter {
  let count = 0;
  let isDead = false;
  const read = async <T>(run: () => Promise<T>): Promise<T> => (isDead ? never() : run());
  const write = async <T>(run: () => Promise<T>): Promise<T> => {
    if (isDead) {
      return never();
    }
    if (world.runs > 1) {
      count += 1;
    }
    if (count !== nth || world.runs < 2) {
      return run();
    }
    count += 1;
    if (fault === 'is the last of its host' || fault === 'lands and is said to have failed') {
      await run();
    }
    if (fault === 'is lost' || fault === 'lands and is said to have failed') {
      throw new Error('storage is down');
    }
    isDead = true;
    world.died.resolve();
    return never();
  };
  const { getMany, swap, swapGuarded } = storage;
  return {
    get: (key) => read(() => storage.get(key)),
    list: (prefix) => read(() => storage.list(prefix)),
    set: (key, value) => write(() => storage.set(key, value)),
    delete: (key) => write(() => storage.delete(key)),
    ...(getMany && {
      getMany: (keys) => read(() => getMany(keys)),
    }),
    ...(swap && {
      swap: (key, prev, next) => write(() => swap(key, prev, next)),
    }),
    ...(swapGuarded && {
      swapGuarded: (change) => write(() => swapGuarded(change)),
    }),
  };
}

function hostOf(adapter: StorageAdapter, world: World, { op, next }: Row): AgentHarness {
  const pay = tool({
    name: 'pay',
    description: 'Pays',
    durable: true,
    input: z.object({}),
    output: z.string(),
    execute: async () => {
      world.paid.add(crypto.randomUUID());
      return 'receipt';
    },
  });
  const payment =
    op === 'tool'
      ? invokeTool({
          id: 'pay',
          tool: pay,
          args: {},
        })
      : step.call<ContextData>({
          id: 'pay',
          connection: 'bank',
          op,
          args: {},
        });
  const around = runCode<ContextData, number, string>({
    id: 'around',
    execute: async (_run, ctx) => {
      const receipt = String(
        await ctx.harness.run(frameworkCast<typeof payment>(payment), {}, ctx),
      );
      if (world.runs === 1) {
        throw new Error('something else failed');
      }
      return receipt;
    },
  });
  const host = new AgentHarness({
    name: 'claim-not-written',
    params: {},
    connections: {
      bank: createInMemoryConnection({
        instance: 'bank',
        operations: {
          once: {
            once: true,
            run: (_args, { idempotencyKey }) => {
              world.paid.add(idempotencyKey);
              return 'receipt';
            },
          },
          effects: {
            effects: true,
            run: () => {
              world.paid.add(crypto.randomUUID());
              return 'receipt';
            },
          },
        },
      }),
    },
    agentGraph: runCode<ContextData, string, string>({
      id: 'root',
      execute: async (_input, ctx) => {
        // Its input is another one each time, so it is another step.
        const go = (): Promise<string> => {
          world.runs += 1;
          return ctx.harness.run(around, world.runs, ctx);
        };
        const isMore = (error: unknown): boolean =>
          String(error).includes('something else failed') || next === 'the code tries again';
        return go().catch((error: unknown) =>
          isMore(error)
            ? go().catch((again: unknown) => {
                if (!isMore(again)) {
                  throw again;
                }
                return go();
              })
            : Promise.reject(error),
        );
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

/** Sends the message to `host` until its turn is over or the host is gone. A person gives each result. */
async function sendTo(
  host: AgentHarness,
  world: World,
  asked: string[],
): Promise<string | undefined> {
  let end:
    | {
        text?: string;
      }
    | undefined;
  void world.died.promise.then(() => {
    end ??= {};
  });
  void host
    .execute('go', {
      ...THREAD,
      messageId: 'm',
    })
    .then(() => host.getAgentResponse(THREAD))
    .then(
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
    const held = await Promise.race([
      host.pending(THREAD).catch(() => []),
      world.died.promise.then(() => []),
    ]);
    for (const { callId, questionId, reason } of held) {
      asked.push(reason);
      const answer = (): Promise<unknown> =>
        host.execute(
          {
            type: 'noetic:decision',
            callId,
            questionId,
            output: 'receipt',
          },
          THREAD,
        );
      // One that `execute()` rejects is sent again. It can be on record all the same.
      await Promise.race([
        answer().catch(() => answer().catch(() => undefined)),
        world.died.promise,
      ]);
    }
    await Bun.sleep(1);
  }
  return end.text;
}

const rows: Row[] = KINDS.flatMap((kind) =>
  OPS.flatMap((op) =>
    FAULTS.flatMap((fault) =>
      NEXT.filter(
        (next) => !fault.includes('its host') || next === 'sent again to another host',
      ).map((next) => ({
        kind,
        op,
        fault,
        next,
      })),
    ),
  ),
);

describe('a payment that the code comes to again', () => {
  it.each(rows)('is made once, whichever write goes wrong: %j', async (row) => {
    const wrong: string[] = [];
    for (let nth = 1; nth <= 16; nth += 1) {
      const storage = storageOf(row.kind);
      const world: World = {
        paid: new Set(),
        runs: 0,
        died: Promise.withResolvers<void>(),
      };
      const asked: string[] = [];
      const first = hostOf(
        faulty(storage, world, {
          nth,
          fault: row.fault,
        }),
        world,
        row,
      );
      let text = await sendTo(first, world, asked);
      const alive: World = {
        ...world,
        died: Promise.withResolvers<void>(),
      };
      for (let more = 0; text !== 'receipt' && more < 3; more += 1) {
        text = await sendTo(
          row.next === 'sent again to another host'
            ? hostOf(await copyOf(storage, row.kind), alive, row)
            : first,
          alive,
          asked,
        );
      }
      // It cannot be told for a host that is gone whether it sent the call: the turn can stop there.
      const mayStop = row.op === 'once' && row.fault.includes('its host');
      // A tool with the same arguments can be another payment, whatever is written. An answer that is
      // lost with its host is asked for again.
      const mayAsk = row.op === 'tool' ? (row.fault === 'is lost with its host' ? 2 : 1) : 0;
      if ((text !== 'receipt' && !mayStop) || world.paid.size !== 1 || asked.length > mayAsk) {
        wrong.push(`${nth}: ${text}, paid ${world.paid.size}, asked ${asked.join()}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 3e4);
});

/** What a host that is gone left, without its lease. */
async function copyOf(from: StorageAdapter, kind: Row['kind']): Promise<StorageAdapter> {
  const to = storageOf(kind);
  for (const key of await from.list('')) {
    if (!key.includes('lease')) {
      await to.set(key, structuredClone(await from.get(key)));
    }
  }
  return to;
}
