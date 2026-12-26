// What becomes of a message delivered again after the turn it belonged to was
// abandoned, aborted, interrupted or finished. See specs/23a-step-level-resume § Sessions.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { CallModelRequest, ContextData, DeliveryMode } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel, runCode } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { sleep, textOnlyResponse, told } from '../_helpers';
import { textOf } from './_items';

//#region Fixtures

const TTL = 200;
const scope = {
  threadId: 't',
};

type Reply = (text: string, signal: AbortSignal | undefined) => Promise<string>;

/** Storage that can lease turns: with guarded writes, or with plain compare-and-set only. */
const leased: Record<string, () => StorageAdapter> = {
  'guarded swap': () =>
    createInMemoryStorage({
      swap: true,
    }),
  'plain swap': () => {
    const { swapGuarded, ...rest } = createInMemoryStorage({
      swap: true,
    });
    void swapGuarded;
    return rest;
  },
};

function lastText(request: CallModelRequest): string {
  const message = request.items.findLast((item) => item.type === 'message');
  assert(message?.type === 'message');
  return textOf(message);
}

/** A harness whose model hears one user message and answers with what `reply` makes of it. */
function host(storage: StorageAdapter, reply: Reply, heard: string[] = []): AgentHarness {
  return new AgentHarness({
    name: 'host',
    params: {},
    agentGraph: callModel<ContextData, string, string>({
      id: 'respond',
      model: 'test/model',
    }),
    environment: {
      storage: {
        adapter: storage,
        lease: {
          ttlMs: TTL,
          waitMs: TTL * 5,
        },
      },
    },
    _testCallModel: async (request) => {
      const text = lastText(request);
      heard.push(text);
      return textOnlyResponse(await reply(text, request.signal));
    },
  });
}

const answers: Reply = async (text) => `re: ${text}`;

/** What `storage` holds now, as the disk a dead host leaves. That host writes nothing more to it. */
async function diskOf(storage: StorageAdapter, copy: StorageAdapter): Promise<StorageAdapter> {
  for (const key of await storage.list('')) {
    await copy.set(key, structuredClone(await storage.get(key)));
  }
  return copy;
}

/** The disk of a host that died while its model was answering `go`. */
async function crashedOnGo(make: () => StorageAdapter): Promise<StorageAdapter> {
  const storage = make();
  const asked = Promise.withResolvers<void>();
  const dying = host(storage, async () => {
    asked.resolve();
    return new Promise<string>(() => undefined);
  });
  await dying.execute('go', {
    ...scope,
    messageId: 'go',
  });
  await asked.promise;
  return diskOf(storage, make());
}

function send(harness: AgentHarness, text: string, deliveryMode?: DeliveryMode): Promise<void> {
  return harness.execute(text, {
    ...scope,
    messageId: text,
    deliveryMode,
  });
}

async function answerTo(harness: AgentHarness, text: string): Promise<string> {
  await send(harness, text);
  return (await harness.getAgentResponse(scope)).text;
}

/** The text of every stored message of the thread. */
async function historyOf(storage: StorageAdapter): Promise<string> {
  return JSON.stringify(
    (
      await storage.get<{
        items: unknown[];
      }>('session:t')
    )?.items,
  );
}

type Meanwhile = (harness: AgentHarness) => Promise<void>;

const LeaseSchema = z.object({
  heldUntil: z.number(),
});

const StoredSchema = z.looseObject({
  turn: z.unknown(),
  steers: z.array(z.unknown()),
});

const HistorySchema = z.object({
  items: z.array(
    z.object({
      role: z.string(),
      content: z.tuple([
        z.object({
          text: z.string(),
        }),
      ]),
    }),
  ),
});

//#endregion

for (const [kind, make] of Object.entries(leased)) {
  describe(`a message delivered again, on ${kind}`, () => {
    it('runs as a new turn when another message abandoned its cut-off turn', async () => {
      const disk = await crashedOnGo(make);
      const heard: string[] = [];
      const next = host(disk, answers, heard);

      // `go` arrives while `z` still waits for the dead host's lease.
      await send(next, 'z');
      await send(next, 'go');
      const response = await next.getAgentResponse(scope);

      expect(heard).toEqual([
        'z',
        'go',
      ]);
      expect(response.text).toBe('re: go');
      expect(await historyOf(disk)).toContain('re: go');
    });

    it('runs as a new turn when an interrupt abandoned its cut-off turn', async () => {
      const disk = await crashedOnGo(make);
      const heard: string[] = [];
      const next = host(disk, answers, heard);
      await send(next, 'z', 'interrupt');
      await send(next, 'go');
      await next.getAgentResponse(scope);
      expect(heard).toEqual([
        'z',
        'go',
      ]);
    });

    it('runs once however often it is delivered after its turn was abandoned', async () => {
      const disk = await crashedOnGo(make);
      const heard: string[] = [];
      const next = host(disk, answers, heard);
      await send(next, 'z');
      await send(next, 'go');
      await send(next, 'go');
      await next.getAgentResponse(scope);
      await send(next, 'go');
      expect((await next.getAgentResponse(scope)).replayed).toBe(true);
      expect(heard).toEqual([
        'z',
        'go',
      ]);
    });

    it('is still dropped while its resumed turn waits to start', async () => {
      const disk = await crashedOnGo(make);
      const heard: string[] = [];
      const next = host(disk, answers, heard);
      await send(next, 'go');
      await send(next, 'go');
      expect(next.getQueueSize(scope)).toBe(0);
      await next.getAgentResponse(scope);
      expect(heard).toEqual([
        'go',
      ]);
    });

    it('runs when its turn is given up elsewhere while a wake waits to resume it', async () => {
      const disk = await crashedOnGo(make);
      const heard: string[] = [];
      const next = host(disk, answers, heard);
      // The wake waits for the dead host's lease, for a turn that is gone before it is free.
      const woken = next.wake(scope).catch(() => undefined);
      while (next.getStatus(scope).kind === 'idle') {
        await sleep(1);
      }
      await disk.set('session:t', {
        items: [],
      });
      await send(next, 'go');
      await woken;
      await next.waitForIdle();
      expect(heard).toEqual([
        'go',
      ]);
    });

    it('is resumed by a routine wake when its failed turn was decided about since', async () => {
      const disk = await crashedOnGo(make);
      const row = await disk.get<{
        turn: object;
      }>('session:t');
      assert(row);
      await disk.set('session:t', {
        ...row,
        turn: {
          ...row.turn,
          stopped: {
            at: 1,
            reason: 'it failed',
          },
          answerReady: true,
        },
      });
      await sleep(TTL + 20);
      const heard: string[] = [];
      const next = host(disk, answers, heard);
      expect(await next.getNextWakeTime()).toBeDefined();
      expect(await next.wake()).toEqual([
        't',
      ]);
      await next.waitForIdle();
      expect(heard).toEqual([
        'go',
      ]);
    });

    it('is answered, not run, when the host that has it finishes it meanwhile', async () => {
      const storage = make();
      const asked = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<string>();
      const first = host(storage, async () => {
        asked.resolve();
        return finish.promise;
      });
      await send(first, 'go');
      await asked.promise;

      const heard: string[] = [];
      const second = host(storage, answers, heard);
      await send(second, 'z');
      await send(second, 'go');
      await sleep(TTL / 4);
      finish.resolve('first answer');
      const response = await second.getAgentResponse(scope);

      expect(heard).toEqual([
        'z',
      ]);
      expect(response).toMatchObject({
        text: 'first answer',
        replayed: true,
      });
    });
  });
}

/** What the user said, as the thread's record has it. */
function userTexts(record: unknown): string[] {
  const { items } = HistorySchema.parse(record);
  return items.filter(({ role }) => role === 'user').map(({ content }) => content[0].text);
}

/**
 * `harness` has a kept message `one` in its queue, and waits for the lease to run it. Another
 * host's turn has just taken that message with `two`, and died.
 */
async function takenAsItWaits(make: () => StorageAdapter, meanwhile: Meanwhile): Promise<string[]> {
  const storage = await crashedOnGo(make);
  await storage.set('session:t', {
    ...(await storage.get<object>('session:t')),
    steers: [
      {
        id: 'one',
        input: 'one',
        deliveryMode: 'next-turn',
        enqueuedAt: 1,
      },
    ],
  });
  let taken: Promise<void> | undefined;
  const take = async (): Promise<void> => {
    const isDead = Promise.withResolvers<never>();
    let isAlive = true;
    const asked = Promise.withResolvers<void>();
    const other = host(
      {
        ...storage,
        swap: async (key, prev, next) =>
          isAlive ? ((await storage.swap?.(key, prev, next)) ?? false) : isDead.promise,
        swapGuarded: undefined,
      },
      async () => {
        asked.resolve();
        return isDead.promise;
      },
    );
    await send(other, 'two');
    await asked.promise;
    isAlive = false;
    await meanwhile(harness);
  };
  const harness: AgentHarness = host(
    {
      ...storage,
      swap: async (key, prev, next) => {
        const record = await storage.get<{
          turn?: unknown;
        }>('session:t');
        if (key === 'turn-lease:t' && !record?.turn && LeaseSchema.parse(next).heldUntil > 0) {
          taken ??= take();
          await taken;
        }
        return (await storage.swap?.(key, prev, next)) ?? false;
      },
    },
    answers,
  );
  await send(harness, 'go');
  while (!taken) {
    await sleep(5);
  }
  await taken;
  await harness.waitForIdle();
  return userTexts(await storage.get('session:t'));
}

for (const [kind, make] of Object.entries(leased)) {
  describe(`a message of a turn that took what a host waits to run, on ${kind}`, () => {
    it.each([
      'one',
      'two',
    ])('runs before the next one when it comes again to that host (%s)', async (again) => {
      const texts = await takenAsItWaits(make, async (harness) => {
        await send(harness, again);
        await send(harness, 'three');
      });
      expect(texts).toEqual([
        'go',
        again,
        'three',
      ]);
    });

    it.each([
      'one',
      'two',
    ])('brings that turn back when it comes again by its id alone (%s)', async (again) => {
      const texts = await takenAsItWaits(make, (harness) =>
        harness.execute('', {
          ...scope,
          messageId: again,
        }),
      );
      expect(texts).toEqual([
        'go',
        'one',
        'two',
      ]);
    });

    it.each([
      'taken elsewhere',
      'still on record',
    ])('runs once when it is a steer queued here that comes again (%s)', async (where) => {
      const storage = await crashedOnGo(make);
      await storage.set('turn-lease:t', {
        ...(await storage.get<object>('turn-lease:t')),
        holder: 'other',
        heldUntil: Date.now() + TTL,
      });
      const harness = host(storage, answers);
      await send(harness, 'go');
      await send(harness, 'steer', 'between-rounds');
      const { turn, steers, ...record } = StoredSchema.parse(await storage.get('session:t'));
      expect(steers).toHaveLength(1);
      if (where === 'taken elsewhere') {
        // The other host's turn applied it, and an interrupt ended that turn.
        await storage.set('session:t', record);
      }
      await send(harness, 'steer', 'between-rounds');
      await harness.waitForIdle();
      expect(userTexts(await storage.get('session:t')).toSorted()).toEqual([
        'go',
        'steer',
      ]);
    });
  });
}

/** Storage of any kind: with the leases above, or with none. */
const stores: Record<string, () => StorageAdapter> = {
  ...leased,
  'no swap': () => createInMemoryStorage(),
};

/** `storage`, which calls `on` with each value of the thread's record before it writes it. */
function watched(
  storage: StorageAdapter,
  on: (next: unknown, write: () => Promise<boolean>) => Promise<boolean>,
): StorageAdapter {
  const { swap, swapGuarded } = storage;
  return {
    ...storage,
    set: async (key, value) => {
      const write = async (): Promise<boolean> => {
        await storage.set(key, value);
        return true;
      };
      await (key === 'session:t' ? on(value, write) : write());
    },
    swap:
      swap &&
      ((key, prev, next) => {
        const write = (): Promise<boolean> => swap(key, prev, next);
        return key === 'session:t' ? on(next, write) : write();
      }),
    swapGuarded:
      swapGuarded &&
      ((change) => {
        const write = (): Promise<boolean> => swapGuarded(change);
        return change.key === 'session:t' ? on(change.next, write) : write();
      }),
  };
}

const TurnSchema = z.looseObject({
  turn: z.looseObject({
    messageIds: z.array(z.string()),
  }),
});

/** Whether `record` has a turn that `id` is a message of. */
function hasTurnOf(record: unknown, id: string): boolean {
  const parsed = TurnSchema.safeParse(record);
  return parsed.success && parsed.data.turn.messageIds.includes(id);
}

describe('a message that comes again while the write that begins its own turn is made', () => {
  it.each(
    Object.keys(stores).flatMap((kind) =>
      (
        [
          'next-turn',
          'between-rounds',
        ] as const
      ).flatMap((mode) =>
        [
          'before',
          'after',
        ].map((when) => [
          kind,
          mode,
          when,
        ]),
      ),
    ),
  )('does not run again when an interrupt then ends that turn (%s, as %s, %s it lands)', async (kind, mode, when) => {
    const storage = stores[kind]?.();
    assert(storage);
    const heard: string[] = [];
    const isAsked = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const isRunning = Promise.withResolvers<void>();
    let resent: Promise<void> | undefined;
    const harness: AgentHarness = host(
      watched(storage, async (next, write) => {
        if (resent || !hasTurnOf(next, 'one')) {
          return write();
        }
        const isSaved = when === 'after' && (await write());
        resent = send(harness, 'one', mode === 'next-turn' ? mode : 'between-rounds');
        // It gets as far as it can: to its look at the record, behind this write.
        await sleep(5);
        return isSaved || write();
      }),
      async (text, signal) => {
        if (text === 'go') {
          isAsked.resolve();
          await go.promise;
          return 'done';
        }
        if (text !== 'one' || heard.filter((each) => each === 'one').length > 1) {
          return `re: ${text}`;
        }
        isRunning.resolve();
        return new Promise<string>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('stopped')));
        });
      },
      heard,
    );
    await send(harness, 'go');
    await isAsked.promise;
    // The record keeps it for the turn that runs, which ends without it.
    await send(harness, 'one', 'between-rounds');
    go.resolve();
    await isRunning.promise;
    assert(resent);
    await resent;
    expect(harness.getQueueSize(scope)).toBe(0);
    await send(harness, 'stop', 'interrupt');
    await harness.waitForIdle();
    expect(heard).toEqual([
      'go',
      'one',
      'stop',
    ]);
  });
});

describe('an old message after the host chose to end its turn', () => {
  /** A harness whose first model call waits to be stopped; the rest answer. */
  async function stoppedOnGo(end: (harness: AgentHarness) => Promise<void>): Promise<{
    harness: AgentHarness;
    heard: string[];
  }> {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const asked = Promise.withResolvers<void>();
    const heard: string[] = [];
    const harness = host(
      storage,
      async (text, signal) => {
        if (heard.length > 1) {
          return `re: ${text}`;
        }
        asked.resolve();
        return new Promise<string>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('stopped')));
        });
      },
      heard,
    );
    await send(harness, 'go');
    const ended = harness.getAgentResponse(scope).catch(() => undefined);
    await asked.promise;
    await end(harness);
    await ended;
    return {
      harness,
      heard,
    };
  }

  /** Stop a turn after its first step, send its message again, and count that step's runs. */
  async function stepRunsAcross(
    storage: StorageAdapter,
    stop: 'abort' | 'failure',
  ): Promise<number> {
    let runs = 0;
    let calls = 0;
    const asked = Promise.withResolvers<void>();
    const harness = new AgentHarness({
      name: 'host',
      params: {},
      agentGraph: [
        runCode<ContextData, string, string>({
          id: 'first',
          execute: async (input) => {
            runs += 1;
            return input;
          },
        }),
        callModel<ContextData, string, string>({
          id: 'respond',
          model: 'test/model',
        }),
      ],
      environment: {
        storage: {
          adapter: storage,
        },
      },
      _testCallModel: async ({ signal }) => {
        calls += 1;
        if (calls > 1) {
          return textOnlyResponse('done');
        }
        asked.resolve();
        if (stop === 'failure') {
          throw new Error('the model broke');
        }
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('stopped')));
        });
      },
    });
    await send(harness, 'go');
    const ended = harness.getAgentResponse(scope).catch(() => 'stopped');
    await asked.promise;
    if (stop === 'abort') {
      await harness.abort(scope);
    }
    expect(await ended).toBe('stopped');
    expect(await harness.wake()).toEqual([]);
    expect(calls).toBe(1);
    expect(await answerTo(harness, 'go')).toBe('done');
    return runs;
  }

  // Only a guarded abort takes the turn off the record, so only there does the message start over.
  it.each([
    [
      'guarded swap',
      'abort',
      2,
    ],
    [
      'plain swap',
      'abort',
      1,
    ],
    [
      'no swap',
      'abort',
      1,
    ],
    [
      'guarded swap',
      'failure',
      1,
    ],
    [
      'plain swap',
      'failure',
      1,
    ],
    [
      'no swap',
      'failure',
      1,
    ],
  ] as const)('on %s, a turn ended by %s waits for its message, whose redelivery leaves its finished step run %i time(s)', async (kind, stop, runs) => {
    const make = leased[kind] ?? createInMemoryStorage;
    expect(await stepRunsAcross(make(), stop)).toBe(runs);
  });

  it('an interrupted message does not run by itself, and runs when it is sent again', async () => {
    const { harness, heard } = await stoppedOnGo((harness) => send(harness, 'stop', 'interrupt'));
    expect((await harness.getAgentResponse(scope)).text).toBe('re: stop');
    expect(await harness.wake()).toEqual([]);
    expect(heard).toEqual([
      'go',
      'stop',
    ]);
    expect(await answerTo(harness, 'go')).toBe('re: go');
  });

  it('an abandoned stuck turn does not run by itself, and its message runs when it is sent again', async () => {
    const disk = await crashedOnGo(() => createInMemoryStorage());
    const row = await disk.get<{
      turn: object;
    }>('session:t');
    assert(row);
    await disk.set('session:t', {
      ...row,
      turn: {
        ...row.turn,
        stuck: {
          path: 'respond',
          from: '1',
          to: '2',
        },
      },
    });
    const heard: string[] = [];
    const next = host(disk, answers, heard);
    await next.execute(
      {
        type: 'noetic:decision',
        action: 'abandon',
      },
      scope,
    );
    expect(await next.wake()).toEqual([]);
    expect(heard).toEqual([]);
    expect(await answerTo(next, 'go')).toBe('re: go');
  });

  it('a crashed turn another host aborted is ended by the wake, and its message runs when sent again', async () => {
    const disk = await crashedOnGo(() =>
      createInMemoryStorage({
        swap: true,
      }),
    );
    const heard: string[] = [];
    const next = host(disk, answers, heard);
    await next.abort(scope);
    await sleep(TTL + 50);
    await next.wake();
    expect(await told(next.getAgentResponse(scope))).toContain('cancelled');
    expect(heard).toEqual([]);
    expect((await next.getStoredThread('t'))?.turn).toBeUndefined();
    expect(await next.wake()).toEqual([]);
    expect(await answerTo(next, 'go')).toBe('re: go');
  });

  it.each([
    [
      'swapGuarded',
      'while its lease is live',
      0,
    ],
    [
      'swapGuarded',
      'once its lease has run out',
      TTL + 50,
    ],
    [
      'swap',
      'while its lease is live',
      0,
    ],
    [
      'swap',
      'once its lease has run out',
      TTL + 50,
    ],
  ])('a crashed turn aborted on %s %s runs once when sent again', async (kind, _when, ms) => {
    const disk = await crashedOnGo(() => {
      const { swapGuarded, ...plain } = createInMemoryStorage({
        swap: true,
      });
      return kind === 'swap'
        ? plain
        : {
            ...plain,
            swapGuarded,
          };
    });
    await sleep(ms);
    const heard: string[] = [];
    const next = host(disk, answers, heard);
    await next.abort(scope);
    expect(await answerTo(next, 'go')).toBe('re: go');
    expect(await answerTo(next, 'go')).toBe('re: go');
    expect(heard).toEqual([
      'go',
    ]);
  });
});
