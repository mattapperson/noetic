/**
 * Decisions about a stuck turn that land together, are cut short, or come just as a
 * message is set aside for the turn (spec 23 § Versions, § A message for a parked thread).
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, DecisionItem, Item, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { SessionRecord } from '../../src/runtime/durable/session-store';
import { leaseKey } from '../../src/runtime/durable/turn-lease';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { allow, durable, park, stopServers, twoHolds } from './_two-holds';

//#region Fixtures

const THREAD = {
  threadId: 't',
};
const RECORD = 'session:t';

type Settle = 'continue' | 'restart' | 'abandon';

function settle(action: Settle): DecisionItem {
  return {
    type: 'noetic:decision',
    action,
  };
}

const STORAGES: Record<string, () => StorageAdapter> = {
  none: () => createInMemoryStorage(),
  swap: () => {
    const { swapGuarded: _guarded, ...storage } = durable();
    return storage;
  },
  swapGuarded: durable,
};

/** Charges `same`, then what this version charges, then fails when it is the first one. */
function hostOn(storage: StorageAdapter, version: 'v1' | 'v2', charges: string[]): AgentHarness {
  const charge = tool({
    name: 'charge',
    description: 'Charge a card.',
    input: z.object({
      what: z.string(),
    }),
    output: z.string(),
    durable: true,
    execute: async ({ what }) => {
      charges.push(what);
      return what;
    },
  });
  const step = (id: string) =>
    invokeTool({
      id,
      tool: charge,
    });
  return new AgentHarness({
    name: 'settle',
    params: {},
    version,
    agentGraph: runCode<ContextData, string, string>({
      id: 'flow',
      execute: async (_input, ctx) => {
        await ctx.harness.run(
          step('first'),
          {
            what: 'same',
          },
          ctx,
        );
        await ctx.harness.run(
          step('second'),
          {
            what: version === 'v1' ? 'old' : 'new',
          },
          ctx,
        );
        if (version === 'v1') {
          throw new Error('the host is replaced here');
        }
        return 'done';
      },
    }),
    environment: {
      storage: {
        adapter: storage,
        lease: {
          ttlMs: 200,
        },
      },
    },
  });
}

/** Leaves a turn on `storage` that charged `same` and `old`, stuck where v2 charges `new`. */
async function stuckOn(storage: StorageAdapter): Promise<void> {
  const delivery = {
    ...THREAD,
    messageId: 'go',
  };
  const first = hostOn(storage, 'v1', []);
  await first.execute('go', delivery);
  await first.waitForIdle();
  const second = hostOn(storage, 'v2', []);
  await second.execute('go', delivery);
  await second.waitForIdle();
  expect(await second.listStuckRuns()).toHaveLength(1);
}

/** `storage` for a host that dies at the first operation `dies` picks, before or after it lands. */
function untilDeath(
  storage: StorageAdapter,
  dies: (operation: string, key: string, value?: unknown) => 'before' | 'after' | undefined,
) {
  const dead = Promise.withResolvers<void>();
  let isDead = false;
  const reach = async <T>(
    operation: string,
    key: string,
    work: () => Promise<T>,
    value?: unknown,
  ): Promise<T> => {
    const when = isDead ? 'before' : dies(operation, key, value);
    isDead ||= when !== undefined;
    if (when === 'after') {
      await work();
    }
    if (isDead) {
      dead.resolve();
      return await new Promise<never>(() => {});
    }
    return await work();
  };
  const adapter: StorageAdapter = {
    get: (key) => reach('get', key, () => storage.get(key)),
    set: (key, value) => reach('set', key, () => storage.set(key, value), value),
    delete: (key) => reach('delete', key, () => storage.delete(key)),
    list: (prefix) => reach('list', prefix, () => storage.list(prefix)),
    ...(storage.swap && {
      swap: (key, prev, next) =>
        reach('swap', key, async () => (await storage.swap?.(key, prev, next)) ?? false, next),
    }),
    ...(storage.swapGuarded && {
      swapGuarded: (write) =>
        reach(
          'swap',
          write.key,
          async () => (await storage.swapGuarded?.(write)) ?? false,
          write.next,
        ),
    }),
  };
  return {
    adapter,
    dead: dead.promise,
  };
}

function usersIn(items: ReadonlyArray<Item>): string[] {
  return items.flatMap((item) =>
    item.type === 'message' && item.role === 'user'
      ? item.content.map((part) => ('text' in part ? part.text : ''))
      : [],
  );
}

async function wasTaken(call: Promise<void>): Promise<boolean> {
  return call.then(
    () => true,
    () => false,
  );
}

//#endregion

describe.each(Object.entries(STORAGES))('a stuck turn (storage: %s)', (kind, storageOf) => {
  for (const [first, second] of [
    [
      'restart',
      'continue',
    ],
    [
      'continue',
      'restart',
    ],
  ] as const) {
    for (const hosts of kind === 'none'
      ? [
          1,
        ]
      : [
          1,
          2,
        ]) {
      it(`is settled once by ${first} and ${second} on ${hosts} host(s), and keeps what it did unless restarted`, async () => {
        const storage = storageOf();
        await stuckOn(storage);
        const charges: string[] = [];
        const one = hostOn(storage, 'v2', charges);
        const other = hosts === 1 ? one : hostOn(storage, 'v2', charges);
        const taken = await Promise.all([
          wasTaken(one.execute(settle(first), THREAD)),
          wasTaken(other.execute(settle(second), THREAD)),
        ]);
        await one.waitForIdle();
        await other.waitForIdle();
        expect(taken.filter(Boolean)).toHaveLength(1);
        const winner = taken[0] ? first : second;
        expect(charges).toEqual(
          winner === 'restart'
            ? [
                'same',
                'new',
              ]
            : [
                'new',
              ],
        );
      });
    }
  }

  it('keeps what it did when a host dies as it takes a restart that never lands', async () => {
    const storage = storageOf();
    await stuckOn(storage);
    const { adapter, dead } = untilDeath(storage, (operation, key) =>
      key === RECORD && operation !== 'get' ? 'before' : undefined,
    );
    void hostOn(adapter, 'v2', []).execute(settle('restart'), THREAD);
    await dead;
    const charges: string[] = [];
    const next = hostOn(storage, 'v2', charges);
    await next.execute(settle('continue'), THREAD);
    await next.waitForIdle();
    expect(charges).toEqual([
      'new',
    ]);
  });

  for (const [when, dies] of [
    [
      'once the restart is stored',
      (operation: string, key: string) =>
        key === RECORD && operation !== 'get' ? 'after' : undefined,
    ],
    [
      'part way through forgetting what the turn did',
      (operation: string) => (operation === 'delete' ? 'after' : undefined),
    ],
  ] as const) {
    it(`runs from the top on the next host when one dies ${when}`, async () => {
      const storage = storageOf();
      await stuckOn(storage);
      const { adapter, dead } = untilDeath(storage, dies);
      void hostOn(adapter, 'v2', []).execute(settle('restart'), THREAD);
      await dead;
      await Bun.sleep(220);
      const charges: string[] = [];
      const next = hostOn(storage, 'v2', charges);
      expect(await next.wake()).toEqual([
        't',
      ]);
      await next.waitForIdle();
      expect(charges).toEqual([
        'same',
        'new',
      ]);
      expect((await storage.get<SessionRecord>(RECORD))?.turn).toBeUndefined();
    });
  }

  it('does not count a decision that storage refuses', async () => {
    const storage = storageOf();
    await stuckOn(storage);
    const failing: StorageAdapter = {
      ...storage,
      set: async () => {
        throw new Error('full');
      },
      ...(storage.swap && {
        swap: async () => {
          throw new Error('full');
        },
      }),
    };
    await expect(hostOn(failing, 'v2', []).execute(settle('continue'), THREAD)).rejects.toThrow(
      'full',
    );
    expect(await hostOn(storage, 'v2', []).listStuckRuns()).toHaveLength(1);
  });

  it('runs a message that is set aside for it just as it is abandoned', async () => {
    let raced = 0;
    for (let at = 1; at <= 14; at += 1) {
      const storage = storageOf();
      await stuckOn(storage);
      let reads = 0;
      let abandoned: Promise<void> | undefined;
      // The abandon is taken as the message's delivery makes its read number `at` of the record.
      const adapter: StorageAdapter = {
        ...storage,
        getMany: undefined,
        async get<T>(key: string) {
          const value = await storage.get<T>(key);
          reads += key === RECORD ? 1 : 0;
          if (reads === at && !abandoned) {
            abandoned = harness.execute(settle('abandon'), THREAD);
          }
          await Bun.sleep(0);
          return value;
        },
      };
      const said: string[] = [];
      const harness: AgentHarness = new AgentHarness({
        name: 'settle',
        params: {},
        version: 'v2',
        agentGraph: runCode<ContextData, string, string>({
          id: 'flow',
          execute: async (_input, ctx) => {
            said.push(...usersIn(ctx.itemLog.items));
            return 'done';
          },
        }),
        environment: {
          storage: {
            adapter,
          },
        },
      });
      await harness.execute('hi', THREAD);
      await harness.waitForIdle();
      if (!abandoned) {
        break;
      }
      raced += 1;
      await abandoned;
      await harness.waitForIdle();
      expect([
        at,
        said,
      ]).toEqual([
        at,
        [
          'hi',
        ],
      ]);
      expect((await storage.get<SessionRecord>(RECORD))?.steers ?? []).toEqual([]);
    }
    expect(raced).toBeGreaterThan(3);
  });
});

describe('a message set aside for a stuck turn', () => {
  for (const action of [
    'continue',
    'restart',
  ] as const) {
    it(`leaves waitForIdle() to wait for a turn told to ${action} meanwhile`, async () => {
      for (let delay = 0; delay <= 60; delay += 6) {
        const storage = durable();
        await stuckOn(storage);
        const charges: string[] = [];
        const harness = hostOn(
          {
            ...storage,
            getMany: undefined,
            get: async (key) => {
              await Bun.sleep(3);
              return storage.get(key);
            },
          },
          'v2',
          charges,
        );
        await harness.execute('hi', THREAD);
        await Bun.sleep(delay);
        await harness.execute(settle(action), THREAD);
        await harness.waitForIdle();
        expect([
          delay,
          charges.at(-1),
        ]).toEqual([
          delay,
          'new',
        ]);
      }
      // Eleven rounds with a read of 3 ms each: 3.6 s on a machine that is not busy.
    }, 2e4);
  }

  it('runs when the turn is abandoned before its own runner came to rest', async () => {
    const { swapGuarded: _guarded, ...storage } = durable();
    await stuckOn(storage);
    const kept = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let isKept = false;
    const harness = hostOn(
      {
        ...storage,
        async swap(key, prev, next) {
          // The runner hands the lease back last.
          if (isKept && key === 'turn-lease:t') {
            kept.resolve();
            await release.promise;
          }
          const isStored = (await storage.swap?.(key, prev, next)) ?? false;
          isKept ||= key === RECORD && JSON.stringify(next).includes('"hi"');
          return isStored;
        },
      },
      'v2',
      [],
    );
    await harness.execute('hi', THREAD);
    await kept.promise;
    await harness.execute(settle('abandon'), THREAD);
    release.resolve();
    await harness.waitForIdle();
    const record = await storage.get<SessionRecord>(RECORD);
    expect(record?.steers ?? []).toEqual([]);
    expect(JSON.stringify(record?.items)).toContain('"hi"');
  });
});

describe('a restarted turn', () => {
  it('holds none of its calls from the moment the restart is taken', async () => {
    const { runs, open } = twoHolds();
    const storage = durable();
    const harness = open(storage);
    await park(harness);
    const record = await storage.get<SessionRecord>(RECORD);
    await storage.set(RECORD, {
      ...record,
      turn: {
        ...record?.turn,
        parked: undefined,
        stuck: {
          path: '/x',
          from: 'v1',
          to: 'v2',
        },
      },
    });
    await expect(
      harness.execute(
        [
          settle('restart'),
          allow('a'),
        ],
        THREAD,
      ),
    ).rejects.toThrow('no turn holding a call');
    await harness.waitForIdle();
    // It asked again, and waits for a new answer.
    expect(await harness.pending(THREAD)).toHaveLength(2);
    expect(runs).toEqual([]);
    stopServers();
  });
});

describe('a harness that forgets what a restarted turn did', () => {
  /** `storage` for a host whose first operation that `picks` accepts, and all after it, wait for `release`. */
  function stalling(storage: StorageAdapter, picks: (operation: string, key: string) => boolean) {
    const stalled = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let isStalled = false;
    const reach = async <T>(operation: string, key: string, work: () => Promise<T>) => {
      isStalled ||= picks(operation, key);
      if (isStalled) {
        stalled.resolve();
        await released.promise;
      }
      return work();
    };
    const adapter: StorageAdapter = {
      get: (key) => reach('get', key, () => storage.get(key)),
      set: (key, value) => reach('set', key, () => storage.set(key, value)),
      delete: (key) => reach('delete', key, () => storage.delete(key)),
      list: (prefix) => reach('list', prefix, () => storage.list(prefix)),
      swap: (key, prev, next) =>
        reach('swap', key, async () => (await storage.swap?.(key, prev, next)) ?? false),
      swapGuarded: (write) =>
        reach('swap', write.key, async () => (await storage.swapGuarded?.(write)) ?? false),
    };
    return {
      adapter,
      stalled: stalled.promise,
      release: released.resolve,
    };
  }

  const isMark = (operation: string, key: string): boolean =>
    operation === 'set' && key.includes(':trail:');

  async function executionOn(storage: StorageAdapter): Promise<string> {
    const id = (await storage.get<SessionRecord>(RECORD))?.turn?.executionId;
    assert(id);
    return id;
  }

  it('keeps its lease however long that takes', async () => {
    const storage = durable();
    await stuckOn(storage);
    const charges: string[] = [];
    const harness = hostOn(
      {
        ...storage,
        set: async (key, value) => {
          await Bun.sleep(isMark('set', key) ? 300 : 0);
          await storage.set(key, value);
        },
      },
      'v2',
      charges,
    );
    await harness.execute(settle('restart'), THREAD);
    await harness.waitForIdle();
    expect(charges).toEqual([
      'same',
      'new',
    ]);
    expect((await storage.get<SessionRecord>(RECORD))?.turn).toBeUndefined();
  });

  for (const [when, picks] of [
    [
      'before it deletes anything',
      isMark,
    ],
    [
      'as it deletes the first of it',
      (operation: string) => operation === 'delete',
    ],
  ] as const) {
    it(`leaves what the next host did alone when it stalls ${when}`, async () => {
      const storage = durable();
      await stuckOn(storage);
      const { adapter, stalled, release } = stalling(storage, picks);
      const slow = hostOn(adapter, 'v2', []);
      void slow.execute(settle('restart'), THREAD).catch(() => undefined);
      await stalled;
      await Bun.sleep(220);
      // The next host runs the turn, and dies as it is to write its end.
      const charges: string[] = [];
      const { adapter: dying, dead } = untilDeath(storage, (operation, key) =>
        charges.includes('new') && key === RECORD && operation === 'swap' ? 'before' : undefined,
      );
      void hostOn(dying, 'v2', charges).wake(THREAD);
      await dead;
      release();
      await slow.waitForIdle();
      await Bun.sleep(220);
      const last = hostOn(storage, 'v2', charges);
      await last.wake(THREAD);
      await last.waitForIdle();
      expect(charges).toEqual([
        'same',
        'new',
      ]);
      expect((await storage.get<SessionRecord>(RECORD))?.turn).toBeUndefined();
    });
  }

  for (const [when, picksAfterMarks, wait] of [
    [
      'before it deletes anything, though it knew the key',
      isMark,
      '/flow',
    ],
    [
      'once it has checked its lease, at a key it did not know',
      (operation: string) => operation === 'list',
      '/new',
    ],
  ] as const) {
    it(`leaves what the next host waits on alone when it stalls ${when}`, async () => {
      const storage = durable();
      await stuckOn(storage);
      const prefix = `execution:${await executionOn(storage)}:pending:`;
      await storage.set(`${prefix}/flow`, 'old');
      let hasMarked = false;
      const { adapter, stalled, release } = stalling(storage, (operation, key) => {
        hasMarked ||= isMark(operation, key);
        return hasMarked && picksAfterMarks(operation, key);
      });
      const slow = hostOn(adapter, 'v2', []);
      void slow.execute(settle('restart'), THREAD).catch(() => undefined);
      await stalled;
      await Bun.sleep(220);
      await storage.set(leaseKey('t'), {
        term: 1e3,
        holder: 'next',
        heldUntil: Date.now() + 1e4,
      });
      await storage.set(`${prefix}${wait}`, 'new');
      release();
      await slow.waitForIdle();
      expect(await storage.get<string>(`${prefix}${wait}`)).toBe('new');
    });
  }

  it('leaves the mark of a later restart, taken after it lost the lease', async () => {
    const storage = durable();
    await stuckOn(storage);
    const { adapter, stalled, release } = stalling(storage, (operation) => operation === 'delete');
    const charges: string[] = [];
    const slow = hostOn(adapter, 'v2', charges);
    void slow.execute(settle('restart'), THREAD).catch(() => undefined);
    await stalled;
    const record = await storage.get<SessionRecord>(RECORD);
    await storage.set(RECORD, {
      ...record,
      term: 1e3,
    });
    release();
    await slow.waitForIdle();
    expect((await storage.get<SessionRecord>(RECORD))?.turn?.restart).toBe(true);
    expect(charges).toEqual([]);
  });
});
