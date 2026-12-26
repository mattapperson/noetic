import { contextInvocations, contextThread } from '../../src/runtime/durable/invocations';
// Parked turns under real conditions: storage that takes time, turns that took more
// than one message, flows that catch what a wait throws. Each of these lost or
// stranded a parked turn before. See specs/23-durable-execution § Parked turns.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { CallModelRequest, ContextData, LLMResponse } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { defineSource } from '../../src/connections/sources';
import { AgentHarness } from '../../src/harness/agent-harness';

import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { assistantMessage, messagesThat, slowStorage } from '../_helpers';
import { gated } from '../harness/_worker';

//#region Fixtures

const DAY = 864e5;
const THREAD = {
  threadId: 't',
};

async function tick(ms = 5): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 2e3; i += 1) {
    if (await done()) {
      return;
    }
    await tick(1);
  }
  assert(await done());
}

interface Model {
  calls: number;
  /** Resolve to let the first call return; later calls return at once. */
  release: () => void;
  call: (request: CallModelRequest) => Promise<LLMResponse>;
}

/** Answers `<tag>-<n>`. With `gated`, its first call waits for `release()`. */
function model(tag: string, gated = false): Model {
  let release: () => void = () => {};
  const gate = gated
    ? new Promise<void>((resolve) => {
        release = resolve;
      })
    : Promise.resolve();
  const m: Model = {
    calls: 0,
    release: () => release(),
    call: async () => {
      m.calls += 1;
      if (m.calls === 1) {
        await gate;
      }
      return {
        items: [
          assistantMessage(`${tag}-${m.calls}`),
        ],
        usage: {
          inputTokens: 1,
          outputTokens: 1,
        },
      };
    },
  };
  return m;
}

type Mailbox = string[];

/** A source over `mailbox` that replays from a cursor: the index of the last reply seen. */
function inbox(mailbox: Mailbox) {
  return defineSource({
    events: {
      reply: z.object({
        text: z.string(),
      }),
    },
    async start({ emit, cursor, signal }) {
      let next = cursor === null ? 0 : Number(cursor) + 1;
      while (!signal.aborted) {
        const text = mailbox[next];
        if (text === undefined) {
          await tick(2);
          continue;
        }
        await emit({
          type: 'reply',
          id: `reply-${next}`,
          cursor: String(next),
          payload: {
            text,
          },
        });
        next += 1;
      }
    },
  });
}

const WaitedSchema = z.object({
  event: z.object({
    payload: z.object({
      text: z.string(),
    }),
  }),
});

const answer = callModel<ContextData, string, string>({
  id: 'answer',
  model: 'test/model',
});

interface Rig {
  version?: string;
  fail?: boolean;
  storage: StorageAdapter;
  mailbox: Mailbox;
  m: Model;
  /** What a flow does with the wait. Default: wait a day for a reply, then answer with it. */
  body?: 'answer' | 'catch';
  filter?: () => Promise<boolean>;
  graceMs?: number;
  holder?: string;
  leaseNow?: () => number;
}

function harnessOn(rig: Rig): AgentHarness {
  const wait = step.wait({
    id: 'wait',
    connection: 'inbox',
    event: 'reply',
    timeoutMs: DAY,
    ...(rig.filter
      ? {
          filter: rig.filter,
        }
      : {}),
  });
  const flow = runCode<ContextData, string, string>({
    id: 'flow',
    execute: async (_input, execCtx) => {
      if (rig.body === 'catch') {
        try {
          await execCtx.harness.run(wait, undefined, execCtx);
        } catch {
          return 'nobody replied in a day';
        }
        return 'replied';
      }
      const waited = WaitedSchema.parse(await execCtx.harness.run(wait, undefined, execCtx));
      if (rig.fail) {
        throw new Error('remote resume failed');
      }
      return String(await execCtx.harness.run(answer, waited.event.payload.text, execCtx));
    },
  });
  return new AgentHarness({
    name: 'races',
    version: rig.version,
    params: {},
    agentGraph: flow,
    connections: {
      inbox: inbox(rig.mailbox),
    },
    environment: {
      storage: {
        adapter: rig.storage,
        lease: {
          waitMs: 0,
          holder: rig.holder,
          now: rig.leaseNow,
        },
        park: {
          graceMs: rig.graceMs ?? 0,
          autoWake: false,
        },
      },
    },
    _testCallModel: (request) => rig.m.call(request),
  });
}

interface StoredTurn {
  turn?: {
    executionId: string;
    messageIds: string[];
    parked?: object;
  };
}

function storedTurn(storage: StorageAdapter): Promise<StoredTurn['turn']> {
  return storage.get<StoredTurn>('session:t').then((record) => record?.turn);
}

/** `disk` for a host that dies as it is told of the write that `isLast`: nothing works after that. */
function crashingAfter(
  disk: StorageAdapter,
  reason: string,
  isLast: (key: string, next: unknown) => boolean | Promise<boolean>,
): StorageAdapter {
  let isDead = false;
  const live = gated(disk, () => {
    if (isDead) {
      throw new Error(reason);
    }
  });
  const land = async (key: string, next: unknown, saved = false): Promise<boolean> => {
    if (saved && (await isLast(key, next))) {
      isDead = true;
      throw new Error(reason);
    }
    return saved;
  };
  return {
    ...live,
    swap: async (key, prev, next) => land(key, next, await live.swap?.(key, prev, next)),
    swapGuarded: async (change) => land(change.key, change.next, await live.swapGuarded?.(change)),
  };
}

async function orphanedSteer(): Promise<StorageAdapter> {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const a = harnessOn({
    mailbox: [],
    m: model('a'),
    storage: disk,
  });
  await a.execute('park me', THREAD);
  expect((await a.getAgentResponse(THREAD)).parked).toBeDefined();
  await a.close();
  const sender = harnessOn({
    mailbox: [],
    m: model('a'),
    storage: crashingAfter(
      disk,
      'crash before waking the steer',
      (key, next) => key === 'session:t' && JSON.stringify(next).includes('must-be-dropped'),
    ),
  });
  await expect(
    sender.execute('must-be-dropped', {
      ...THREAD,
      deliveryMode: 'between-rounds',
      messageId: 'old-steer',
    }),
  ).rejects.toThrow('crash before waking the steer');
  await sender.close();

  const stopper = harnessOn({
    mailbox: [],
    m: model('b'),
    storage: crashingAfter(
      disk,
      'crash after removing the park',
      async (key) => key === 'session:t' && !(await storedTurn(disk)),
    ),
  });
  await expect(stopper.abort(THREAD)).rejects.toThrow('crash after removing the park');
  await stopper.close();
  return disk;
}

//#endregion

describe('a parked turn that took more than one message', () => {
  it.each([
    'wake',
    'redelivery',
  ])('resumes as the one turn it was via %s', async (mode) => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const mailbox: Mailbox = [
      'first',
    ];
    // Turn 1 runs while two more messages queue; turn 2 takes both and parks.
    const a = model('a', true);
    const first = harnessOn({
      storage,
      mailbox,
      m: a,
    });
    await first.execute('one', {
      ...THREAD,
      messageId: 'm-0',
    });
    await until(() => a.calls === 1);
    await first.execute('two', {
      ...THREAD,
      messageId: 'm-1',
    });
    await first.execute('three', {
      ...THREAD,
      messageId: 'm-2',
    });
    a.release();
    await until(async () => (await storedTurn(storage))?.parked !== undefined);
    const parked = await storedTurn(storage);
    assert(parked);
    expect(parked.messageIds).toEqual([
      'm-1',
      'm-2',
    ]);
    await first.close();

    const b = model('b');
    const second = harnessOn({
      storage,
      mailbox,
      m: b,
    });
    mailbox.push('second');
    if (mode === 'wake') {
      expect(await second.wake(THREAD)).toEqual([
        't',
      ]);
    } else {
      await second.execute('two', {
        ...THREAD,
        messageId: 'm-1',
      });
    }
    const response = await second.getAgentResponse(THREAD);
    expect(response.text).toBe('b-1');
    // One model call, for the one turn: not two fresh turns with nothing to say.
    expect(b.calls).toBe(1);
    expect(await storedTurn(storage)).toBeUndefined();
    await second.execute('three', {
      ...THREAD,
      messageId: 'm-2',
    });
    expect((await second.getAgentResponse(THREAD)).text).toBe(response.text);
    expect(b.calls).toBe(1);
    await second.close();
  });
});

describe('a message that arrives while a turn is closing out its park', () => {
  it('waits behind the parked turn instead of replacing it', async () => {
    const base = createInMemoryStorage({
      swap: true,
    });
    const m = model('a');
    const harness = harnessOn({
      storage: slowStorage(base, 5),
      mailbox: [],
      m,
    });
    await harness.execute('hello', {
      ...THREAD,
      messageId: 'm-1',
    });
    // The record says parked before the runner has finished closing the turn out.
    await until(async () => (await storedTurn(base))?.parked !== undefined);
    const parked = await storedTurn(base);
    assert(parked);
    await harness.execute('follow-up', {
      ...THREAD,
      messageId: 'm-2',
    });
    await tick(150);

    const after = await storedTurn(base);
    assert(after);
    expect(after.executionId).toBe(parked.executionId);
    expect(after.messageIds).toEqual([
      'm-1',
    ]);
    expect(after.parked).toBeDefined();
    await harness.close();
  });
});

describe('a flow that catches what its wait throws', () => {
  it('is still parked, in storage as well as in the response', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const harness = harnessOn({
      storage,
      mailbox: [],
      m: model('a'),
      body: 'catch',
    });
    await harness.execute('hello', {
      ...THREAD,
      messageId: 'm-1',
    });
    const response = await harness.getAgentResponse(THREAD);
    assert(response.parked);
    expect(response.text).toBe('');
    expect((await storedTurn(storage))?.parked).toBeDefined();
    expect(await harness.getNextWakeTime()).toBeDefined();
    await harness.close();
  });
});

describe('a wait whose filter takes longer than the grace', () => {
  it('lets the filter finish and delivers the event', async () => {
    let filterRuns = 0;
    const harness = harnessOn({
      storage: createInMemoryStorage({
        swap: true,
      }),
      mailbox: [
        'the reply',
      ],
      m: model('a'),
      graceMs: 20,
      filter: async () => {
        filterRuns += 1;
        await tick(80);
        return true;
      },
    });
    await harness.execute('hello', {
      ...THREAD,
      messageId: 'm-1',
    });
    const response = await harness.getAgentResponse(THREAD);
    expect(response.parked).toBeUndefined();
    expect(response.text).toBe('a-1');
    expect(filterRuns).toBe(1);
    await harness.close();
  });
});

describe('abort() on a thread whose turn is parked', () => {
  it('clears a park committed just before an abort reaches the live runner', async () => {
    const disk = createInMemoryStorage({
      swap: true,
    });
    const parked = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const storage: StorageAdapter = {
      ...disk,
      async swap<T>(key: string, prev: T | null, next: T) {
        const saved = (await disk.swap?.(key, prev, next)) ?? false;
        if (saved && key === 'turn-lease:t' && JSON.stringify(next).includes('"cancelled":{')) {
          stopped.resolve();
        }
        return saved;
      },
      async swapGuarded(args) {
        const saved = (await disk.swapGuarded?.(args)) ?? false;
        if (saved && args.key === 'session:t' && JSON.stringify(args.next).includes('"parked"')) {
          parked.resolve();
          await reply.promise;
        }
        return saved;
      },
    };
    const harness = harnessOn({
      storage,
      mailbox: [],
      m: model('a'),
    });
    await harness.execute('first', THREAD);
    await parked.promise;
    const abort = harness.abort(THREAD);
    await stopped.promise;
    const response = harness.getAgentResponse(THREAD).catch((error: unknown) => error);
    reply.resolve();
    await abort;
    expect(await storedTurn(disk)).toBeUndefined();
    expect(await harness.getNextWakeTime()).toBeUndefined();
    const cancelled = {
      noeticError: {
        kind: 'cancelled',
      },
    };
    expect(await response).toMatchObject(cancelled);
    await expect(harness.getAgentResponse(THREAD)).rejects.toMatchObject(cancelled);
    await harness.close();
  });

  it.each([
    'before',
    'after',
  ])('runs a queued follow-up when cancellation lands %s the park write', async (when) => {
    const disk = createInMemoryStorage({
      swap: true,
    });
    const running = Promise.withResolvers<void>();
    const listen = Promise.withResolvers<void>();
    const parking = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const storage: StorageAdapter = {
      ...disk,
      async swapGuarded(args) {
        if (args.key !== 'session:t' || !JSON.stringify(args.next).includes('"parked"')) {
          return disk.swapGuarded?.(args) ?? false;
        }
        if (when === 'after') {
          const saved = (await disk.swapGuarded?.(args)) ?? false;
          parking.resolve();
          await resume.promise;
          return saved;
        }
        parking.resolve();
        await resume.promise;
        return disk.swapGuarded?.(args) ?? false;
      },
    };
    const wait = step.wait({
      id: 'wait',
      connection: 'inbox',
      event: 'reply',
      timeoutMs: DAY,
    });
    let first = true;
    const harness = new AgentHarness({
      name: 'park',
      params: {},
      connections: {
        inbox: inbox([]),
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
      agentGraph: runCode({
        id: 'flow',
        execute: async (_input: string, ctx): Promise<string> => {
          if (first) {
            first = false;
            running.resolve();
            await listen.promise;
            await ctx.harness.run(wait, undefined, ctx);
          }
          return 'follow-up ran';
        },
      }),
    });
    await harness.execute('first', THREAD);
    await running.promise;
    await harness.execute('follow-up', {
      ...THREAD,
      deliveryMode: 'next-turn',
    });
    listen.resolve();
    await parking.promise;
    const stopper = harnessOn({
      storage: disk,
      mailbox: [],
      m: model('a'),
    });
    await stopper.abort(THREAD);
    resume.resolve();
    await harness.waitForIdle();
    expect((await harness.getAgentResponse(THREAD)).text).toBe('follow-up ran');
    await stopper.close();
    await harness.close();
  });

  it('cleans a cancelled park when the current runner has another revision', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const threadId = contextThread({
      account: 'a',
      workspace: 'w',
      agent: 'a',
      conversation: 't',
      key: 'reviewer',
      generation: '1',
    });
    const version = 'v1';
    const rig = {
      storage,
      mailbox: [],
      m: model('a'),
    };
    const old = harnessOn({
      ...rig,
      version,
    });
    const journal = contextInvocations(old, async () => true);
    const ticket = {
      threadId,
      id: 'review-call',
      fence: 1,
    };
    (await journal.prepare(ticket, version, [])).unwrap();
    (await journal.accept(ticket)).unwrap();
    expect(
      await old.wake({
        threadId,
      }),
    ).toEqual([
      threadId,
    ]);
    assert(
      (
        await old.getAgentResponse({
          threadId,
        })
      ).parked,
    );
    await old.close();

    const stopper = harnessOn({
      ...rig,
      version,
      storage: {
        ...storage,
        async swap(key, prev, next) {
          if (key === `session:${threadId}`) {
            throw new Error('crash before removing cancelled park');
          }
          return storage.swap?.(key, prev, next) ?? false;
        },
      },
    });
    await expect(
      stopper.abort({
        threadId,
      }),
    ).rejects.toThrow('crash before removing cancelled park');
    await stopper.close();

    const current = harnessOn({
      ...rig,
      version: 'v2',
    });
    expect(await current.getNextWakeTime()).toBeLessThanOrEqual(Date.now());
    expect(await current.wake()).toEqual([]);
    expect(await current.getNextWakeTime()).toBeUndefined();
    expect((await journal.receipt(ticket)).unwrap().status).toBe('withdrawn');
    await current.close();
  });

  it.each([
    'a concurrent wake',
    'a sender retry',
  ])('wakes a saved follow-up once despite %s', async (race) => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const rig = {
      storage,
      mailbox: [],
      m: model('a'),
    };
    const first = harnessOn(rig);
    await first.execute('park me', THREAD);
    assert((await first.getAgentResponse(THREAD)).parked);
    await first.execute('follow-up', {
      ...THREAD,
      messageId: 'follow-up',
    });
    await first.close();

    const stopper = harnessOn({
      ...rig,
      storage: crashingAfter(
        storage,
        'crash after removing cancelled park',
        async (key) => key === 'session:t' && !(await storedTurn(storage)),
      ),
    });
    await expect(stopper.abort(THREAD)).rejects.toThrow('crash after removing cancelled park');
    await stopper.close();

    const seen: Array<{
      text: string;
      resourceId?: string;
    }> = [];
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const worker = (wait = false) =>
      new AgentHarness({
        name: 'worker',
        params: {},
        environment: {
          storage: {
            adapter: storage,
          },
        },
        agentGraph: runCode({
          id: 'follow-up',
          execute: async (_input: string, ctx) => {
            const item = ctx.itemLog.items.at(-1);
            const part = item?.type === 'message' ? item.content.at(-1) : undefined;
            const text = part?.type === 'input_text' ? part.text : '';
            seen.push({
              text,
              resourceId: ctx.resourceId,
            });
            if (wait) {
              started.resolve();
              await finish.promise;
            }
            return text;
          },
        }),
      });
    const a = worker(true);
    const b = worker();
    expect(await a.getNextWakeTime()).toBeLessThanOrEqual(Date.now());
    await a.wake({
      ...THREAD,
      options: {
        resourceId: 'wake-scope',
      },
    });
    await started.promise;
    if (race === 'a concurrent wake') {
      await b.wake();
    } else {
      await b.execute('follow-up', {
        ...THREAD,
        messageId: 'follow-up',
      });
    }
    finish.resolve();
    await Promise.all([
      a.waitForIdle(),
      b.waitForIdle(),
    ]);
    expect(seen).toEqual([
      {
        text: 'follow-up',
        // It was sent for no resource: the wake's is for the turn that was cancelled.
        resourceId: undefined,
      },
    ]);
    if (race === 'a sender retry') {
      expect(await b.getAgentResponse(THREAD)).toMatchObject({
        text: 'follow-up',
        replayed: true,
      });
    }
    expect(await a.getNextWakeTime()).toBeUndefined();
    await Promise.all([
      a.close(),
      b.close(),
    ]);
  });

  it.each([
    'cancelled',
    'completed',
  ])('reports the recorded outcome when another worker has %s the parked turn', async (outcome) => {
    const disk = createInMemoryStorage({
      swap: true,
    });
    const checking = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    const mailbox: Mailbox = [];
    let released = false;
    const first = harnessOn({
      mailbox,
      m: model('old'),
      storage: {
        ...disk,
        async get<T>(key: string) {
          if (key === 'turn-lease:t' && released) {
            checking.resolve();
            await read.promise;
          }
          return disk.get<T>(key);
        },
        async swap(key, prev, next) {
          const saved = (await disk.swap?.(key, prev, next)) ?? false;
          if (saved && key === 'turn-lease:t' && JSON.stringify(next).includes('"heldUntil":0')) {
            released = true;
          }
          return saved;
        },
      },
    });
    await first.execute('old park', THREAD);
    const response = first.getAgentResponse(THREAD).catch((error: unknown) => error);
    await checking.promise;

    if (outcome === 'completed') {
      const second = harnessOn({
        mailbox,
        storage: disk,
        m: model('remote'),
        // The replies are there already: the turns answer rather than park before one is read.
        graceMs: 1e3,
      });
      mailbox.push('answer');
      expect(await second.wake(THREAD)).toEqual([
        't',
      ]);
      expect((await second.getAgentResponse(THREAD)).text).toBe('remote-1');
      mailbox.push('next answer');
      await second.execute('later input', THREAD);
      expect((await second.getAgentResponse(THREAD)).text).toBe('remote-2');
      read.resolve();
      expect(await response).toMatchObject({
        text: 'remote-1',
        replayed: true,
      });
      expect(JSON.stringify(await response)).not.toContain('later input');
      await Promise.all([
        first.close(),
        second.close(),
      ]);
      return;
    }

    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const newer = new AgentHarness({
      name: 'newer',
      params: {},
      environment: {
        storage: {
          adapter: disk,
        },
      },
      agentGraph: runCode({
        id: 'newer',
        execute: async () => {
          started.resolve();
          await finish.promise;
          return 'done';
        },
      }),
    });
    await newer.abort(THREAD);
    expect(await storedTurn(disk)).toBeUndefined();
    await newer.execute('newer run', THREAD);
    await started.promise;
    const stop = newer.abort(THREAD);
    finish.resolve();
    await stop;
    read.resolve();
    expect(await response).toMatchObject({
      noeticError: {
        kind: 'cancelled',
      },
    });
    await Promise.all([
      first.close(),
      newer.close(),
    ]);
  });

  it.each([
    'drop',
    'stale drop',
    'stale apply',
  ])('uses the live lease to decide a saved steer on %s', async (action) => {
    const disk = await orphanedSteer();
    let forwards = 0;
    let now = Date.now();
    const dropping = Promise.withResolvers<void>();
    const drop = Promise.withResolvers<void>();
    const sweeper = new AgentHarness({
      name: 'sweeper',
      params: {},
      environment: {
        storage: {
          adapter: {
            ...disk,
            async swapGuarded(args) {
              if (action !== 'drop' && args.key === 'session:t') {
                dropping.resolve();
                await drop.promise;
              }
              return disk.swapGuarded?.(args) ?? false;
            },
          },
          lease: {
            ttlMs: 300,
            now: () => now,
          },
        },
      },
      agentGraph: runCode({
        id: 'new',
        execute: async () => {
          forwards += 1;
          return 'forwarded';
        },
      }),
    });
    await sweeper.wake({
      ...THREAD,
      options: {
        keptSteers: action === 'stale apply' ? 'apply' : 'drop',
      },
    });
    if (action !== 'drop') {
      await dropping.promise;
      now += 1000;
      const taken = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const newer = new AgentHarness({
        name: 'newer',
        params: {},
        environment: {
          storage: {
            adapter: {
              ...disk,
              async swap<T>(key: string, prev: T | null, next: T) {
                const saved = (await disk.swap?.(key, prev, next)) ?? false;
                if (key === 'turn-lease:t' && saved) {
                  taken.resolve();
                  await resume.promise;
                }
                return saved;
              },
            },
            lease: {
              ttlMs: 300,
              now: () => now,
            },
          },
        },
        agentGraph: runCode({
          id: 'newer',
          execute: async () => {
            forwards += 1;
            return 'forwarded';
          },
        }),
      });
      await newer.wake({
        ...THREAD,
        options: {
          keptSteers: action === 'stale apply' ? 'drop' : 'apply',
        },
      });
      await taken.promise;
      if (action === 'stale apply') {
        resume.resolve();
        await newer.waitForIdle();
        drop.resolve();
      } else {
        drop.resolve();
        await sweeper.waitForIdle();
        resume.resolve();
        await newer.waitForIdle();
      }
      await newer.close();
    }
    await sweeper.waitForIdle();
    expect(await sweeper.getNextWakeTime()).toBeUndefined();
    expect(await storedTurn(disk)).toBeUndefined();
    expect(forwards).toBe(action === 'stale drop' ? 1 : 0);
    // The aborted turn's message gets no answer, nor does a dropped steer, and the record says so.
    expect(await messagesThat(sweeper, 'dropped')).toHaveLength(action === 'stale drop' ? 1 : 2);
    await sweeper.close();
  });

  it('cannot put a discarded steer behind a replacement park after losing the lease', async () => {
    const disk = await orphanedSteer();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let now = Date.now();
    let leased = false;
    let reads = 0;
    const stale = harnessOn({
      mailbox: [],
      m: model('stale'),
      leaseNow: () => now,
      storage: {
        ...disk,
        async get<T>(key: string) {
          const value = await disk.get<T>(key);
          // Let the stale worker see the saved input before the new owner drops it.
          if (leased && key === 'session:t' && ++reads === 2) {
            paused.resolve();
            await resume.promise;
          }
          return value;
        },
        async swap(key, prev, next) {
          const saved = (await disk.swap?.(key, prev, next)) ?? false;
          if (saved && key === 'turn-lease:t') {
            leased = true;
          }
          return saved;
        },
      },
    });
    await stale.wake({
      ...THREAD,
      options: {
        keptSteers: 'apply',
      },
    });
    await paused.promise;
    now += 60_000;
    const newer = harnessOn({
      storage: disk,
      mailbox: [],
      m: model('newer'),
      leaseNow: () => now,
    });
    await newer.execute('replacement', {
      ...THREAD,
      keptSteers: 'drop',
    });
    assert((await newer.getAgentResponse(THREAD)).parked);
    resume.resolve();
    await stale.waitForIdle();
    expect(await messagesThat(newer, 'waiting')).toEqual([]);
    await Promise.all([
      newer.close(),
      stale.close(),
    ]);
  });

  it('distinguishes a parked invocation failing on a new worker from cancellation', async () => {
    const disk = createInMemoryStorage({
      swap: true,
    });
    const checking = Promise.withResolvers<void>();
    const read = Promise.withResolvers<void>();
    const mailbox: Mailbox = [];
    let released = false;
    const version = 'v1';
    const threadId = contextThread({
      account: 'a',
      workspace: 'w',
      agent: 'a',
      conversation: 't',
      key: 'reviewer',
      generation: '1',
    });
    const scope = {
      threadId,
    };
    const a = harnessOn({
      mailbox,
      version,
      m: model('a'),
      storage: {
        ...disk,
        async get<T>(key: string) {
          if (key === `turn-lease:${threadId}` && released) {
            checking.resolve();
            await read.promise;
          }
          return disk.get<T>(key);
        },
        async swap<T>(key: string, prev: T | null, next: T) {
          const saved = (await disk.swap?.(key, prev, next)) ?? false;
          if (
            saved &&
            key === `turn-lease:${threadId}` &&
            JSON.stringify(next).includes('"heldUntil":0')
          ) {
            released = true;
          }
          return saved;
        },
      },
    });
    const journal = contextInvocations(a, async () => true);
    const ticket = {
      threadId,
      id: 'review-call',
      fence: 1,
    };
    (await journal.prepare(ticket, version, [])).unwrap();
    (await journal.accept(ticket)).unwrap();
    expect(await a.wake(scope)).toEqual([
      threadId,
    ]);
    const response = a.getAgentResponse(scope).catch((error: unknown) => error);
    await checking.promise;
    const b = harnessOn({
      mailbox,
      version,
      storage: disk,
      m: model('b'),
      fail: true,
    });
    mailbox.push('answer');
    expect(await b.wake(scope)).toEqual([
      threadId,
    ]);
    await expect(b.getAgentResponse(scope)).rejects.toThrow('remote resume failed');
    expect((await journal.receipt(ticket)).unwrap().status).toBe('failed');
    read.resolve();
    const result = await response;
    expect(result).toMatchObject({
      message: 'The message got no answer, as its turn failed. It can be sent again.',
    });
    await Promise.all([
      a.close(),
      b.close(),
    ]);
  });

  it('clears a replayed input kept behind a cancelled park', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const first = harnessOn({
      storage,
      mailbox: [
        'reply',
      ],
      m: model('first'),
    });
    await first.execute('finish', {
      ...THREAD,
      messageId: 'done',
    });
    expect((await first.getAgentResponse(THREAD)).text).toBe('first-1');
    await first.close();

    const second = harnessOn({
      storage,
      mailbox: [],
      m: model('second'),
    });
    await second.execute('park', THREAD);
    assert((await second.getAgentResponse(THREAD)).parked);
    await second.execute('retry', {
      ...THREAD,
      messageId: 'done',
    });
    await second.abort(THREAD);
    await second.waitForIdle();
    expect(await second.getAgentResponse(THREAD)).toMatchObject({
      text: 'first-1',
      replayed: true,
    });
    expect(await second.getNextWakeTime()).toBeUndefined();
    expect(await second.wake()).toEqual([]);
    await second.close();
  });

  it.each([
    'before taking a lease',
    'before saving the resume',
    'after saving the resume',
  ])('keeps a cancelled turn from recreating its park %s', async (when) => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const rig = {
      storage,
      mailbox: [],
      m: model('a'),
    };
    const first = harnessOn(rig);
    await first.execute('hello', THREAD);
    assert((await first.getAgentResponse(THREAD)).parked);
    await first.close();

    const saving = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const captured = Promise.withResolvers<void>();
    const finishAbort = Promise.withResolvers<void>();
    const after = when === 'after saving the resume';
    const before = when === 'before taking a lease';
    let pause = before;
    let capture = after;
    const waking = harnessOn({
      ...rig,
      storage: {
        ...storage,
        async get<T>(key: string) {
          if (pause && key === 'turn-lease:t' && waking.getStatus(THREAD).kind === 'generating') {
            pause = false;
            saving.resolve();
            await resume.promise;
          }
          return storage.get<T>(key);
        },
        async swap<T>(key: string, prev: T | null, next: T) {
          if (
            !before &&
            key === 'session:t' &&
            JSON.stringify(prev).includes('"parked"') &&
            !JSON.stringify(next).includes('"parked"')
          ) {
            const saved = after ? await storage.swap?.(key, prev, next) : undefined;
            saving.resolve();
            await resume.promise;
            if (after) {
              return saved ?? false;
            }
          }
          return storage.swap?.(key, prev, next) ?? false;
        },
      },
    });
    const stopper = harnessOn({
      ...rig,
      storage: {
        ...storage,
        async get<T>(key: string) {
          const row = await storage.get<T>(key);
          if (capture && key === 'session:t') {
            capture = false;
            captured.resolve();
            await finishAbort.promise;
          }
          return row;
        },
      },
    });
    const abort = after ? stopper.abort(THREAD) : undefined;
    if (after) {
      await captured.promise;
    }
    const connection = createInMemoryConnection({
      name: 'turn-connection',
      instance: 'turn',
      operations: {},
    });
    const wake = waking.wake(
      after
        ? {
            ...THREAD,
            options: {
              connections: [
                connection,
              ],
            },
          }
        : THREAD,
    );
    await saving.promise;
    finishAbort.resolve();
    await (abort ?? stopper.abort(THREAD));
    resume.resolve();
    await wake;
    await waking.waitForIdle();
    expect((await storedTurn(storage))?.parked).toBeUndefined();
    if (after) {
      expect(connection.connection.released).toBe(true);
    }
    if (!after) {
      expect(await storedTurn(storage)).toBeUndefined();
    }
    await waking.close();
    await stopper.close();
  });

  it.each([
    2,
    4,
  ])('does not change a replacement turn when an old wake pauses at read %i', async (pauseAt) => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const rig = {
      storage,
      mailbox: [],
      m: model('a'),
      holder: 'scope',
    };
    const first = harnessOn(rig);
    await first.execute('old', {
      ...THREAD,
      messageId: 'old-wake',
    });
    assert((await first.getAgentResponse(THREAD)).parked);
    const old = await storedTurn(storage);
    await first.close();

    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let reads = 0;
    const waking = harnessOn({
      ...rig,
      storage: {
        ...storage,
        async get<T>(key: string) {
          const value = await storage.get<T>(key);
          if (
            key === 'session:t' &&
            waking.getStatus(THREAD).kind === 'generating' &&
            ++reads === pauseAt
          ) {
            reading.resolve();
            await resume.promise;
          }
          return value;
        },
      },
    });
    const wake = waking.wake(THREAD);
    await reading.promise;
    const replacement = harnessOn(rig);
    await replacement.execute('new', {
      ...THREAD,
      deliveryMode: 'interrupt',
    });
    assert((await replacement.getAgentResponse(THREAD)).parked);
    const next = await storedTurn(storage);
    expect(next?.executionId).not.toBe(old?.executionId);
    resume.resolve();
    await wake;
    await waking.waitForIdle();
    expect((await storedTurn(storage))?.executionId).toBe(next?.executionId);
    // The record says the replaced message gets no answer, and names it nowhere else.
    const { unanswered: _named, ...session } = z
      .looseObject({
        unanswered: z.array(z.unknown()),
      })
      .parse(await storage.get('session:t'));
    expect(await messagesThat(replacement, 'dropped')).toEqual([
      'old-wake',
    ]);
    expect(JSON.stringify(session)).not.toContain('old-wake');
    await waking.close();
    await replacement.close();
  });

  it('recovers an acknowledged follow-up after cancelling a crashed resume', async () => {
    const disk = createInMemoryStorage({
      swap: true,
    });
    const original = harnessOn({
      storage: disk,
      mailbox: [],
      m: model('old'),
    });
    await original.execute('park', THREAD);
    expect((await original.getAgentResponse(THREAD)).parked).toBeDefined();
    const parked = await storedTurn(disk);
    await original.execute('run-next', {
      ...THREAD,
      deliveryMode: 'next-turn',
      messageId: 'next',
    });
    await original.close();
    const crashed = harnessOn({
      storage: {
        ...disk,
        async swap(key, prev, next) {
          const saved = (await disk.swap?.(key, prev, next)) ?? false;
          const turn = await storedTurn(disk);
          if (
            saved &&
            key === 'session:t' &&
            turn?.executionId === parked?.executionId &&
            !turn?.parked
          ) {
            throw new Error('crash after resume became running');
          }
          return saved;
        },
      },
      mailbox: [],
      m: model('crash'),
    });
    expect(await crashed.wake(THREAD)).toEqual([
      't',
    ]);
    // The record has the turn live, so nobody is told that it failed.
    const told = crashed.getAgentResponse(THREAD).then(
      () => 'an answer',
      () => 'a failure',
    );
    expect(
      await Promise.race([
        told,
        Bun.sleep(50).then(() => 'nothing'),
      ]),
    ).toBe('nothing');
    await crashed.close();
    let followed = 0;
    const recovering = new AgentHarness({
      name: 'recovering',
      params: {},
      environment: {
        storage: {
          adapter: disk,
        },
      },
      agentGraph: runCode({
        id: 'flow',
        execute: async (_input, ctx) => {
          if (JSON.stringify(ctx.itemLog.items).includes('run-next')) {
            followed += 1;
          }
          return 'done';
        },
      }),
    });
    await recovering.abort(THREAD);
    await recovering.wake();
    await recovering.waitForIdle();
    expect(await recovering.getNextWakeTime()).toBeUndefined();
    expect(await recovering.wake()).toEqual([]);
    await recovering.close();
    expect(followed).toBe(1);
  });

  it('drops the turn, so a later wake finds nothing', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const rig = {
      storage,
      mailbox: [],
      m: model('a'),
    };
    const first = harnessOn(rig);
    await first.execute('hello', {
      ...THREAD,
      messageId: 'm-1',
    });
    assert((await first.getAgentResponse(THREAD)).parked);
    await first.close();

    // Another harness, which never ran the thread, is the one asked to abort it.
    const second = harnessOn(rig);
    await second.abort(THREAD);
    expect(await storedTurn(storage)).toBeUndefined();
    expect(await second.wake(THREAD)).toEqual([]);
    // Its checkpoint and ledger go; the trail of what it did is kept.
    const left = await storage.list('execution:');
    expect(left.filter((key) => !key.includes(':trail:'))).toEqual([]);
    await second.close();
  });
});

describe('an answer that lands while the turn is parking', () => {
  // A test for each: together they take as long as one may.
  for (const delay of [
    0,
    15,
    40,
    90,
  ]) {
    it(`still finishes the turn, ${delay} ms after the call is held`, async () => {
      const base = createInMemoryStorage({
        swap: true,
      });
      const runs: number[] = [];
      const pay = invokeTool({
        id: 'pay',
        tool: tool({
          name: 'pay',
          description: 'Pay.',
          input: z.object({
            amount: z.number(),
          }),
          output: z.string(),
          needsApproval: true,
          execute: async ({ amount }) => {
            runs.push(amount);
            return `paid ${amount}`;
          },
        }),
      });
      const harness = new AgentHarness({
        name: 'races',
        params: {},
        agentGraph: runCode<ContextData, string, string>({
          id: 'flow',
          execute: async (_input, execCtx) =>
            String(
              await execCtx.harness.run(
                pay,
                {
                  amount: 5,
                },
                execCtx,
              ),
            ),
        }),
        environment: {
          storage: {
            adapter: slowStorage(base, 10),
            lease: {
              waitMs: 0,
            },
            park: {
              graceMs: 0,
              autoWake: false,
            },
          },
        },
      });
      await harness.execute('go', {
        ...THREAD,
        messageId: 'm-1',
      });
      let callId: string | undefined;
      await until(async () => {
        callId = (await harness.pending(THREAD))[0]?.callId;
        return callId !== undefined;
      });
      assert(callId);
      await tick(delay);
      await harness.execute(
        {
          type: 'noetic:decision',
          callId,
          action: 'allow',
        },
        THREAD,
      );
      await until(() => runs.length === 1);
      await until(async () => (await storedTurn(base)) === undefined);
      expect(runs).toEqual([
        5,
      ]);
      await harness.close();
    });
  }
});

it('lets a sibling park after a named branch cancels in its after-step hook', async () => {
  const waiting = Promise.withResolvers<void>();
  const harness = new AgentHarness({
    name: 'named-parking',
    model: 'test',
    params: {},
    agentGraph: inParallel<ContextData, string, string>({
      id: 'parallel',
      mode: 'settle',
      merge: () => 'done',
      paths: () => [
        callModel<ContextData, string, string>({
          id: 'named',
          context: 'reviewer',
        }),
        runCode<ContextData, string, string>({
          id: 'await-reply',
          async execute(input, ctx) {
            await ctx.harness.run(
              step.wait({
                id: 'wait',
                connection: 'inbox',
                event: 'reply',
                timeoutMs: 30_000,
              }),
              input,
              ctx,
            );
            return input;
          },
        }),
      ],
    }),
    connections: {
      inbox: inbox([]),
    },
    hooks: {
      async beforeStep(step) {
        if (step.id === 'wait') {
          waiting.resolve();
        }
      },
      async afterStep(step, _result, ctx) {
        if (step.id === 'named') {
          await waiting.promise;
          ctx.abort('stop named branch');
        }
      },
    },
    environment: {
      storage: {
        adapter: createInMemoryStorage({
          swap: true,
        }),
        park: {
          graceMs: 1,
          autoWake: false,
        },
      },
    },
    _testCallModel: model('draft').call,
  });
  try {
    await harness.execute('input', THREAD);
    const parked = await Promise.race([
      harness.getAgentResponse(THREAD).then((response) => response.parked !== undefined),
      Bun.sleep(1000).then(() => false),
    ]);
    expect(parked).toBe(true);
  } finally {
    await harness.close();
  }
});
