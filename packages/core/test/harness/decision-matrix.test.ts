/**
 * What becomes of a decided turn, and of the message sent with the decision, in every
 * state the turn can be in and every delivery mode. One rule holds throughout: the
 * message never starts, or stops, a turn before the decided turn has been resumed
 * (spec 08 § Sessions and the Message Queue).
 */

import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import type {
  ContextData,
  DecisionItem,
  DeliveryMode,
  Item,
  StorageAdapter,
} from '@noetic-tools/types';
import { isNoeticError } from '@noetic-tools/types';
import { z } from 'zod';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { SessionStoreOps } from '../../src/harness/session-store-ops';
import { leaseKey } from '../../src/runtime/durable/turn-lease';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import {
  allow,
  durable,
  park,
  STORAGES,
  sentTexts,
  stopServers,
  THREAD,
  twoHolds,
  userText,
  within,
} from './_two-holds';

afterEach(stopServers);

const MODES = [
  'next-turn',
  'between-rounds',
  'next-item',
  'interrupt',
] as const satisfies ReadonlyArray<DeliveryMode>;

const HELD = 6e4;
/** A turn on another host hears of an answer when it next looks, every two seconds. */
const SETTLE_MS = 4e3;

//#region States of a held turn

type Fixture = ReturnType<typeof twoHolds>;

interface Decided {
  /** The harness the decision is sent to. */
  readonly harness: AgentHarness;
  readonly storage: StorageAdapter;
  readonly end?: () => Promise<void>;
}

/** Start the turn and leave it holding both calls, not parked. */
async function hold(harness: AgentHarness): Promise<void> {
  await harness.execute('start', THREAD);
  while ((await harness.pending(THREAD)).length < 2) {
    await Bun.sleep(1);
  }
}

const RecordSchema = z.looseObject({
  turn: z.looseObject({
    executionId: z.string(),
  }),
});

const LeaseSchema = z.looseObject({
  heldUntil: z.number(),
});

/** What storage held when a host died while its turn held both calls. */
async function leftByDeadHost(
  { open }: Fixture,
  mark: Record<string, unknown> = {},
  left: StorageAdapter = durable(),
): Promise<StorageAdapter> {
  const storage = durable();
  const dying = open(storage, HELD);
  await hold(dying);
  for (const key of await storage.list('')) {
    if (key === leaseKey(THREAD.threadId)) {
      // Its lease has run out.
      await left.set(key, {
        ...LeaseSchema.parse(await storage.get(key)),
        heldUntil: 0,
      });
      continue;
    }
    const value = await storage.get(key);
    const record = RecordSchema.safeParse(value);
    await left.set(
      key,
      record.success
        ? {
            ...record.data,
            turn: {
              ...record.data.turn,
              ...mark,
            },
          }
        : structuredClone(value),
    );
  }
  await dying.abort(THREAD);
  return left;
}

/** Holds back the first read once `arm()` was called. */
function gatedReads(storage: StorageAdapter) {
  const gate = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  let isArmed = false;
  const adapter: StorageAdapter = {
    ...storage,
    get: async (key) => {
      if (isArmed) {
        isArmed = false;
        reading.resolve();
        await gate.promise;
      }
      return storage.get(key);
    },
  };
  return {
    adapter,
    arm: () => {
      isArmed = true;
    },
    reading: reading.promise,
    release: gate.resolve,
  };
}

const STATES: Record<string, (fixture: Fixture) => Promise<Decided>> = {
  'parked here': async ({ open }) => {
    const storage = durable();
    const harness = open(storage);
    await park(harness);
    return {
      harness,
      storage,
    };
  },
  'parked by a host that is gone': async ({ open }) => {
    const storage = durable();
    const first = open(storage);
    await park(first);
    await first.close();
    return {
      harness: open(storage),
      storage,
    };
  },
  'held by a host that died before parking it': async (fixture) => {
    const storage = await leftByDeadHost(fixture);
    return {
      harness: fixture.open(storage),
      storage,
    };
  },
  'held by a host that died, on storage without leases': async (fixture) => {
    const storage = await leftByDeadHost(fixture, {}, createInMemoryStorage());
    return {
      harness: fixture.open(storage),
      storage,
    };
  },
  'cut and backing off': async (fixture) => {
    const storage = await leftByDeadHost(fixture, {
      cut: {
        reason: 'ledger_write_failed',
        count: 1,
        at: Date.now() + 6e5,
      },
    });
    return {
      harness: fixture.open(storage),
      storage,
    };
  },
  'failed before': async (fixture) => {
    const storage = await leftByDeadHost(fixture, {
      stopped: {
        at: Date.now(),
        reason: 'the provider was down',
      },
    });
    return {
      harness: fixture.open(storage),
      storage,
    };
  },
  'running here': async ({ open }) => {
    const storage = durable();
    const harness = open(storage, HELD);
    await hold(harness);
    return {
      harness,
      storage,
    };
  },
  'running on another host': async ({ open }) => {
    const storage = durable();
    const other = open(storage, HELD);
    await hold(other);
    return {
      harness: open(storage, HELD),
      storage,
      end: () => other.close(),
    };
  },
  'being resumed': async ({ open }) => {
    const storage = durable();
    const first = open(storage);
    await park(first);
    await first.close();
    const reads = gatedReads(storage);
    const harness = open(reads.adapter, HELD);
    await harness.wake(THREAD);
    // The turn is starting; its next read waits until the decision is on its way.
    reads.arm();
    await reads.reading;
    setTimeout(reads.release, 20);
    return {
      harness,
      storage,
    };
  },
};

//#endregion

/** Rounds that asked for the calls: more than one, and the decided turn was thrown away. */
function askedRounds({ server }: Fixture): number {
  return server.rounds.filter(
    ({ input }) => !JSON.stringify(input).includes('function_call_output'),
  ).length;
}

function deny(name: 'a' | 'b'): DecisionItem {
  return {
    ...allow(name),
    action: 'deny',
  };
}

describe('a decision about held calls sent with a message', () => {
  for (const [state, arrange] of Object.entries(STATES)) {
    for (const deliveryMode of MODES) {
      // The one interrupt that stops the turn at once: it is resumed already.
      const stopsAtOnce = deliveryMode === 'interrupt' && state === 'running here';

      it(`${state}, ${deliveryMode}: allowed calls run once, then the message is taken`, async () => {
        const fixture = twoHolds();
        const { harness, end } = await arrange(fixture);
        await within(
          harness.execute(
            [
              allow('a'),
              allow('b'),
              userText('hurry'),
            ],
            {
              ...THREAD,
              deliveryMode,
            },
          ),
          'execute()',
        );
        await within(harness.waitForIdle(), 'the thread', SETTLE_MS);
        if (!stopsAtOnce) {
          expect(fixture.runs.toSorted()).toEqual([
            'a',
            'b',
          ]);
        }
        expect(askedRounds(fixture)).toBe(1);
        expect(sentTexts(fixture.server)).toEqual([
          'start',
          'hurry',
        ]);
        expect(await harness.pending(THREAD)).toEqual([]);
        await harness.close();
        await end?.();
      });

      it(`${state}, ${deliveryMode}: denied calls do not run, then the message is taken`, async () => {
        const fixture = twoHolds();
        const { harness, end } = await arrange(fixture);
        await within(
          harness.execute(
            [
              deny('a'),
              deny('b'),
              userText('hurry'),
            ],
            {
              ...THREAD,
              deliveryMode,
            },
          ),
          'execute()',
        );
        await within(harness.waitForIdle(), 'the thread', SETTLE_MS);
        expect(fixture.runs).toEqual([]);
        expect(askedRounds(fixture)).toBe(1);
        expect(sentTexts(fixture.server)).toEqual([
          'start',
          'hurry',
        ]);
        await harness.close();
        await end?.();
      });
    }
  }

  for (const deliveryMode of MODES) {
    it(`refused for a turn that is gone, ${deliveryMode}: the message is not sent`, async () => {
      const fixture = twoHolds();
      const harness = fixture.open(durable());
      await park(harness);
      await harness.execute(
        [
          allow('a'),
          allow('b'),
        ],
        THREAD,
      );
      await harness.waitForIdle();
      const rounds = fixture.server.rounds.length;
      const error = await harness
        .execute(
          [
            allow('a'),
            userText('hurry'),
          ],
          {
            ...THREAD,
            deliveryMode,
          },
        )
        .catch((cause: unknown) => cause);
      assert(isNoeticError(error));
      expect(error.noeticError.kind).toBe('hold_refused');
      await harness.waitForIdle();
      expect(fixture.server.rounds).toHaveLength(rounds);
    });
  }

  for (const state of [
    'parked here',
    'held by a host that died before parking it',
  ]) {
    it(`${state}: a message for the next turn waits for the call still held`, async () => {
      const fixture = twoHolds();
      const arrange = STATES[state];
      assert(arrange);
      const { harness } = await arrange(fixture);
      await harness.execute(
        [
          allow('a'),
          userText('hurry'),
        ],
        THREAD,
      );
      await within(harness.waitForIdle(), 'the turn');
      expect(fixture.runs).toEqual([
        'a',
      ]);
      expect(fixture.server.rounds.length).toBe(1);
      await harness.execute(allow('b'), THREAD);
      await within(harness.waitForIdle(), 'the thread');
      expect(sentTexts(fixture.server)).toEqual([
        'start',
        'hurry',
      ]);
      await harness.close();
    });

    it(`${state}: an interrupt lets the allowed call run and skips the one still held`, async () => {
      const fixture = twoHolds();
      const arrange = STATES[state];
      assert(arrange);
      const { harness } = await arrange(fixture);
      await harness.execute(
        [
          allow('a'),
          userText('hurry'),
        ],
        {
          ...THREAD,
          deliveryMode: 'interrupt',
        },
      );
      await within(harness.waitForIdle(), 'the thread');
      expect(fixture.runs).toEqual([
        'a',
      ]);
      expect(askedRounds(fixture)).toBe(1);
      expect(sentTexts(fixture.server)).toEqual([
        'start',
        'hurry',
      ]);
      await harness.close();
    });
  }
});

//#region A stuck turn

const SENT = {
  ...THREAD,
  messageId: 'm-1',
};

function settle(action: 'continue' | 'restart' | 'abandon'): DecisionItem {
  return {
    type: 'noetic:decision',
    action,
  };
}

function userTexts(items: ReadonlyArray<Item>): string[] {
  return items.flatMap((item) =>
    item.type === 'message' && item.role === 'user'
      ? item.content.flatMap((part) =>
          part.type === 'input_text'
            ? [
                part.text,
              ]
            : [],
        )
      : [],
  );
}

/** A turn that charged under v1 and is stuck under v2, which would charge something else. */
async function stuckTurn(storage: StorageAdapter) {
  const charges: string[] = [];
  /** The user texts each run of the flow saw. */
  const runs: string[][] = [];
  const open = (version: string, amount: string, fails: boolean): AgentHarness => {
    const charge = invokeTool({
      id: 'charge',
      tool: tool({
        name: 'charge',
        description: 'Charge a card.',
        input: z.object({
          amount: z.string(),
        }),
        output: z.string(),
        durable: true,
        execute: async (args) => {
          charges.push(args.amount);
          return args.amount;
        },
      }),
    });
    return new AgentHarness({
      name: 'stuck',
      params: {},
      version,
      agentGraph: runCode<ContextData, string, string>({
        id: 'flow',
        execute: async (_input, ctx) => {
          runs.push(userTexts(ctx.itemLog.items));
          await ctx.harness.run(
            charge,
            {
              amount,
            },
            ctx,
          );
          if (fails) {
            throw new Error('the host went down');
          }
          return 'done';
        },
      }),
      environment: {
        storage: {
          adapter: storage,
        },
      },
    });
  };
  const v1 = open('v1', 'old', true);
  await v1.execute('go', SENT);
  await v1.waitForIdle();
  const harness = open('v2', 'new', false);
  await harness.execute('go', SENT);
  await harness.waitForIdle();
  expect(await harness.listStuckRuns()).toHaveLength(1);
  expect(charges).toEqual([
    'old',
  ]);
  runs.length = 0;
  return {
    harness,
    runs,
  };
}

const WITH_AND_WITHOUT_LEASES: Record<string, () => StorageAdapter> = {
  'with leases': durable,
  'without leases': () => createInMemoryStorage(),
};

describe('the settling of a stuck turn sent with a message', () => {
  for (const [kind, storage] of Object.entries(WITH_AND_WITHOUT_LEASES)) {
    for (const deliveryMode of MODES) {
      for (const action of [
        'continue',
        'restart',
      ] as const) {
        it(`${action}, ${deliveryMode}, ${kind}: the turn runs, then what waited, then the message`, async () => {
          const { harness, runs } = await stuckTurn(storage());
          await harness.execute('KEPT', THREAD);
          await harness.waitForIdle();
          expect(runs).toEqual([]);
          await within(
            harness.execute(
              [
                settle(action),
                userText('NEXT'),
              ],
              {
                ...THREAD,
                deliveryMode,
              },
            ),
            'execute()',
          );
          await within(harness.waitForIdle(), 'the thread');
          expect(runs[0]).toEqual([
            'go',
          ]);
          expect(runs.at(-1)).toEqual([
            'go',
            'KEPT',
            'NEXT',
          ]);
          expect(await harness.listStuckRuns()).toEqual([]);
        });
      }

      it(`abandon, ${deliveryMode}, ${kind}: what waited runs, then the message`, async () => {
        const { harness, runs } = await stuckTurn(storage());
        await harness.execute('KEPT', THREAD);
        await harness.waitForIdle();
        await within(
          harness.execute(
            [
              settle('abandon'),
              userText('NEXT'),
            ],
            {
              ...THREAD,
              deliveryMode,
            },
          ),
          'execute()',
        );
        await within(harness.waitForIdle(), 'the thread');
        expect(runs[0]?.[0]).toBe('KEPT');
        expect(runs.at(-1)).toEqual([
          'KEPT',
          'NEXT',
        ]);
      });
    }

    it(`abandon alone runs what waited, ${kind}`, async () => {
      const { harness, runs } = await stuckTurn(storage());
      await harness.execute('KEPT', THREAD);
      await harness.waitForIdle();
      await harness.execute(settle('abandon'), THREAD);
      await within(harness.waitForIdle(), 'the thread');
      expect(runs).toEqual([
        [
          'KEPT',
        ],
      ]);
    });
  }
});

describe('the abort of a stuck turn', () => {
  /** Resolves once a turn has had `texts`. Nobody wakes the thread for it. */
  const untilRun = (runs: string[][], texts: string[]): Promise<void> => {
    const poll = async (): Promise<void> => {
      while (!runs.some((run) => run.join() === texts.join())) {
        await Bun.sleep(1);
      }
    };
    return within(poll(), `the run of ${texts.join()}`);
  };

  for (const { kind, make } of STORAGES) {
    it(`drops the turn, and what waited runs, ${kind}`, async () => {
      const { harness, runs } = await stuckTurn(make());
      await harness.execute('KEPT', THREAD);
      await harness.waitForIdle();
      await within(harness.abort(THREAD), 'abort()');
      await untilRun(runs, [
        'KEPT',
      ]);
      await harness.waitForIdle();
      expect(await harness.listStuckRuns()).toEqual([]);
      await expect(harness.execute(settle('continue'), THREAD)).rejects.toThrow('no stuck turn');
      expect(runs).toHaveLength(1);
    });

    it(`has its message run in a new turn when that is sent again, ${kind}`, async () => {
      const { harness, runs } = await stuckTurn(make());
      await within(harness.abort(THREAD), 'abort()');
      await harness.execute('go', SENT);
      await untilRun(runs, [
        'go',
      ]);
      await harness.waitForIdle();
      expect(await harness.listStuckRuns()).toEqual([]);
      expect(await harness.getAgentResponse(THREAD)).toMatchObject({
        text: 'done',
      });
    });

    it(`is finished by a wake when storage failed as it dropped the turn, ${kind}`, async () => {
      const storage = make();
      let isBroken = false;
      const isMarked = async (): Promise<boolean> =>
        JSON.stringify(await storage.get('session:t')).includes('"stopped"');
      // The turn is marked as aborted, and no later write lands.
      const failing =
        <A extends unknown[], R>(write: (...args: A) => Promise<R>) =>
        async (...args: A): Promise<R> => {
          if (isBroken && (await isMarked())) {
            throw new Error('storage is out');
          }
          return write(...args);
        };
      const { set, swap, swapGuarded } = storage;
      const { harness, runs } = await stuckTurn({
        ...storage,
        set: failing(set),
        swap: swap && failing(swap),
        swapGuarded: swapGuarded && failing(swapGuarded),
      });
      await harness.execute('KEPT', THREAD);
      await harness.waitForIdle();
      isBroken = true;
      await expect(harness.abort(THREAD)).rejects.toThrow();
      isBroken = false;
      expect(await harness.listStuckRuns()).toHaveLength(1);
      await harness.wake(THREAD);
      await untilRun(runs, [
        'KEPT',
      ]);
      await harness.waitForIdle();
      expect(await harness.listStuckRuns()).toEqual([]);
    });
  }
});

//#endregion

describe('a decided turn that cannot be woken', () => {
  /** Parked by one harness; the wake of the second fails until `mend()`. */
  async function unwakeable() {
    const fixture = twoHolds();
    const storage = durable();
    const first = fixture.open(storage);
    await park(first);
    await first.close();
    const harness = fixture.open(storage);
    const wake = spyOn(SessionStoreOps.prototype, 'wake').mockRejectedValue(
      new Error('storage is away'),
    );
    const warned = spyOn(console, 'warn').mockImplementation(() => {});
    return {
      fixture,
      harness,
      warned,
      mend: () => {
        wake.mockRestore();
        warned.mockRestore();
      },
    };
  }

  for (const deliveryMode of MODES) {
    it(`does not refuse the message that has its place, ${deliveryMode}`, async () => {
      const { fixture, harness, warned, mend } = await unwakeable();
      await harness.execute(
        [
          allow('a'),
          allow('b'),
          userText('hurry'),
        ],
        {
          ...THREAD,
          deliveryMode,
        },
      );
      expect(warned).toHaveBeenCalled();
      mend();
      // The routine wake, which names no thread.
      expect(await harness.wake()).toEqual([
        't',
      ]);
      await within(harness.waitForIdle(), 'the thread');
      expect(fixture.runs.toSorted()).toEqual([
        'a',
        'b',
      ]);
      expect(sentTexts(fixture.server)).toEqual([
        'start',
        'hurry',
      ]);
    });
  }

  it('goes on ahead of a message sent later', async () => {
    const fixture = twoHolds();
    const harness = fixture.open(await leftByDeadHost(fixture));
    const wake = spyOn(SessionStoreOps.prototype, 'wake').mockRejectedValue(
      new Error('storage is away'),
    );
    const answered = await harness
      .execute(
        [
          allow('a'),
          allow('b'),
        ],
        THREAD,
      )
      .catch((cause: unknown) => cause);
    expect(answered).toBeInstanceOf(Error);
    await harness.execute('later', THREAD);
    await within(harness.waitForIdle(), 'the thread');
    wake.mockRestore();
    expect(fixture.runs.toSorted()).toEqual([
      'a',
      'b',
    ]);
    expect(askedRounds(fixture)).toBe(1);
    expect(sentTexts(fixture.server)).toEqual([
      'start',
      'later',
    ]);
    await harness.close();
  });

  it('refuses decisions sent alone', async () => {
    const { harness, mend } = await unwakeable();
    const error = await harness.execute(allow('a'), THREAD).catch((cause: unknown) => cause);
    mend();
    assert(error instanceof Error);
    expect(error.message).toBe('storage is away');
  });
});
