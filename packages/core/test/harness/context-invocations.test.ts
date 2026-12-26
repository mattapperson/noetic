import { expect, test } from 'bun:test';
import assert from 'node:assert';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import type { SessionStoreOps } from '../../src/harness/session-store-ops';
import type { Context, ContextData, Step, StorageAdapter, TurnLeaseConfig } from '../../src/index';
import {
  AgentHarness,
  callModel,
  channel,
  contextInvocations,
  contextThread,
  createInMemoryStorage,
  createMessage,
  DurableChannel,
  invokeTool,
  NoeticErrorImpl,
  runCode,
  spawn,
  tool,
} from '../../src/index';
import { rootIdOf } from '../../src/runtime/context-impl';
import { isParkDue } from '../../src/runtime/durable/invocations';
import type { HoldHost } from '../../src/runtime/held-calls';
import { heldCallsOf, holdAndWait } from '../../src/runtime/held-calls';
import { makeLLMResponse } from '../_helpers';
import { storageOf } from './_worker';

const revision = 'r1';
const address = {
  account: 'account',
  workspace: 'workspace',
  agent: 'agent',
  conversation: 'conversation',
  key: 'planner',
  generation: '1',
};
const threadId = contextThread(address);
const ticket = {
  threadId,
  id: 'planner-call',
  fence: 1,
};

test('a fresh harness runs the stored input once, in the addressed context', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const seen: string[] = [];
  const harness = () =>
    new AgentHarness({
      name: 'context',
      params: {},
      version: revision,
      agentGraph: runCode({
        id: 'echo',
        execute: async (_input: string, ctx) => {
          const input = ctx.itemLog.items.at(-1);
          const text =
            input?.type === 'message'
              ? input.content.map((part) => ('text' in part ? part.text : '')).join('')
              : '';
          seen.push(text);
          return text;
        },
      }),
      environment: {
        storage: {
          adapter: storage,
        },
      },
    });
  const first = harness();
  const journal = contextInvocations(first, async () => true);
  const input = [
    createMessage('plan this', 'user'),
  ];
  expect((await journal.prepare(ticket, revision, input)).unwrap().status).toBe('pending');
  expect((await journal.accept(ticket)).unwrap().status).toBe('queued');
  await first.close();

  const second = harness();
  expect(await second.wake()).toEqual([
    threadId,
  ]);
  await second.waitForIdle();
  expect(seen).toEqual([
    'plan this',
  ]);
  const receipts = contextInvocations(second, async () => true);
  expect((await receipts.accept(ticket)).unwrap()).toMatchObject({
    status: 'completed',
    text: 'plan this',
  });
  expect(await second.wake()).toEqual([]);
  expect((await receipts.prune(ticket)).unwrap().text).toBeUndefined();
  expect((await receipts.prepare(ticket, revision, input)).unwrap().status).toBe('completed');
  expect(
    await second.getStoredThread(
      contextThread({
        ...address,
        key: 'builder',
      }),
    ),
  ).toBeUndefined();
  await second.forget({
    threadId,
  });
  expect((await receipts.prepare(ticket, revision, input)).isErr()).toBe(true);
  await second.close();
});

test('a harness on another revision leaves a queued invocation withdrawable', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const harness = new AgentHarness({
    name: 'context',
    params: {},
    version: 'other',
    environment: {
      storage: {
        adapter: storage,
      },
    },
  });
  const journal = contextInvocations(harness, async () => true);
  await journal.prepare(ticket, revision, []);
  await journal.accept(ticket);
  expect(
    await harness.wake({
      threadId,
    }),
  ).toEqual([]);
  expect((await journal.receipt(ticket)).unwrap().status).toBe('queued');
  expect((await journal.withdraw(ticket, revision)).unwrap().status).toBe('withdrawn');
  await harness.close();
});

test('a newer intake fence withdraws a delayed handoff and an unscheduled wake refuses intake', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const harness = new AgentHarness({
    name: 'context',
    params: {},
    environment: {
      storage: {
        adapter: storage,
      },
    },
  });
  const input = [
    createMessage('private', 'user'),
  ];
  const offline = contextInvocations(harness, async () => false);
  await offline.prepare(ticket, revision, input);
  expect((await offline.accept(ticket)).isErr()).toBe(true);
  const failedWake = contextInvocations(harness, async () => {
    throw new Error('wake binding unavailable');
  });
  expect((await failedWake.accept(ticket)).isErr()).toBe(true);
  const online = contextInvocations(harness, async () => true);
  expect(
    (
      await online.withdraw(
        {
          ...ticket,
          fence: 2,
        },
        revision,
      )
    ).unwrap().status,
  ).toBe('withdrawn');
  expect((await online.accept(ticket)).isErr()).toBe(true);
  expect(await harness.wake()).toEqual([]);
  await harness.close();
});

test('replays the child ledger after a crash before committing its outcome', async () => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  let loseResult = true;
  const storage: StorageAdapter = {
    ...disk,
    async swapGuarded(write) {
      if (
        loseResult &&
        write.key === 'session:' + threadId &&
        JSON.stringify(write.next).includes('"status":"completed","text":"done"')
      ) {
        loseResult = false;
        throw new Error('executor died before session commit');
      }
      return disk.swapGuarded?.(write) ?? false;
    },
  };
  let effects = 0;
  const target = () =>
    new AgentHarness({
      name: 'child',
      params: {},
      version: revision,
      environment: {
        storage: {
          adapter: storage,
        },
      },
      agentGraph: runCode({
        id: 'effect',
        execute: async () => {
          effects += 1;
          return 'done';
        },
      }),
    });
  const first = target();
  const intake = contextInvocations(first, async () => true);
  expect((await intake.prepare(ticket, revision, [])).isOk()).toBe(true);
  expect((await intake.accept(ticket)).unwrap().status).toBe('queued');
  const child = ticket;
  await first.wake({
    threadId,
  });
  await first.waitForIdle();
  expect((await intake.receipt(child)).unwrap().status).toBe('running');
  expect(effects).toBe(1);
  await first.close();

  const second = target();
  await second.wake({
    threadId,
  });
  await second.waitForIdle();
  expect(
    (await contextInvocations(second, async () => true).receipt(child)).unwrap(),
  ).toMatchObject({
    status: 'completed',
    text: 'done',
  });
  expect(effects).toBe(1);
  await second.close();
});

test.each([
  'thread',
  'step',
  'step inside a spawn',
  'step after a failed cancellation write',
  'thread with interrupt reason',
])('recovery cannot send to a peer after cancellation from the %s', async (source) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const caller = 'parent';
  let lostStop = false;
  let aborting = false;
  let failCancel = source === 'step after a failed cancellation write';
  const fromStep = source.startsWith('step');
  const nested = source === 'step inside a spawn';
  const saving = Promise.withResolvers<void>();
  const save = Promise.withResolvers<void>();
  const storage: StorageAdapter = {
    ...disk,
    async swap<T>(key: string, prev: T | null, next: T) {
      const row = JSON.stringify(next);
      if (key === `turn-lease:${caller}` && row.includes('"cancelled":{')) {
        if (failCancel) {
          failCancel = false;
          throw new Error('temporary cancellation write failure');
        }
        saving.resolve();
        await save.promise;
      }
      const stopped = row.includes('"stopped"');
      if (aborting && !lostStop && key === `session:${caller}` && stopped) {
        lostStop = true;
        throw new Error('host died before it saved the stopped turn');
      }
      return disk.swap?.(key, prev, next) ?? false;
    },
  };
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let runs = 0;
  const make = () => {
    const handoff = runCode<ContextData, string, string>({
      id: 'handoff',
      execute: async (_input, ctx) => {
        runs += 1;
        if (runs === 1) {
          ready.resolve();
          await finish.promise;
          if (source === 'step after a failed cancellation write') {
            await expect(harness.cancel(ctx)).rejects.toThrow(
              'temporary cancellation write failure',
            );
          }
          if (fromStep) {
            await harness.cancel(ctx);
          }
          throw new Error('the cancelled dispatch unwound');
        }
        const receipt = await peer.send(ctx);
        expect(receipt.isErr()).toBe(true);
        return 'branch refused';
      },
    });
    const harness = new AgentHarness({
      name: 'parent',
      params: {},
      environment: {
        storage: {
          adapter: storage,
        },
      },
      agentGraph: nested
        ? spawn({
            id: 'branch',
            child: handoff,
          })
        : handoff,
    });
    const peer = peerRoute(harness, storage, caller);
    return {
      harness,
      peer,
    };
  };
  const first = make();
  await first.harness.execute('start', {
    threadId: caller,
  });
  await ready.promise;
  aborting = true;
  const aborted = !fromStep
    ? first.harness.abort({
        threadId: caller,
        reason: source === 'thread with interrupt reason' ? 'interrupt' : undefined,
      })
    : undefined;
  finish.resolve();
  await saving.promise;
  let repeated: Promise<void> | undefined;
  if (aborted) {
    let repeatedDone = false;
    repeated = first.harness
      .abort({
        threadId: caller,
      })
      .then(() => {
        repeatedDone = true;
      });
    await Promise.resolve();
    expect(repeatedDone).toBe(false);
  }
  save.resolve();
  await Promise.all([
    aborted,
    repeated,
  ]);
  await first.harness.waitForIdle();
  expect(lostStop).toBe(true);
  await first.harness.close();

  const restarted = make();
  expect(
    await restarted.harness.wake({
      threadId: caller,
    }),
  ).toEqual([
    caller,
  ]);
  await restarted.harness.waitForIdle();
  expect(runs).toBe(nested ? 2 : 1);
  if (nested) {
    expect(
      (
        await restarted.harness.getAgentResponse({
          threadId: caller,
        })
      ).text,
    ).toBe('branch refused');
  }
  expect((await restarted.peer.destinations()).unwrap()).toEqual([]);
  await restarted.harness.close();
});

test('another harness can cancel the current turn before its first peer send', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const caller = {
    threadId: 'parent',
  };
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<boolean>();
  const make = () =>
    new AgentHarness({
      name: 'parent',
      params: {},
      environment: {
        storage: {
          adapter: storage,
        },
      },
      agentGraph: runCode({
        id: 'handoff',
        execute: async (_input: string, ctx) => {
          started.resolve();
          await resume.promise;
          const sent = await peer.send(ctx);
          prepared.resolve(sent.isOk());
          return '';
        },
      }),
    });
  const first = make();
  const peer = peerRoute(first, storage, caller.threadId);
  const other = make();
  await first.execute('start', caller);
  await started.promise;
  await other.abort(caller);
  resume.resolve();
  expect(await prepared.promise).toBe(false);
  expect((await peer.destinations()).unwrap()).toEqual([]);
  await first.close();
  await other.close();
});

test('cancels actual descendants without blocking a sibling whose ID contains path punctuation', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const marked = Promise.withResolvers<void>();
  const stopped = spawn({
    id: 'worker',
    child: runCode<ContextData, string, string>({
      id: 'stop',
      execute: async (_input, ctx) => {
        await harness.cancel(ctx);
        marked.resolve();
        return '';
      },
    }),
  });
  const peer = spawn({
    id: 'worker#0/peer',
    child: runCode<ContextData, string, string>({
      id: 'handoff',
      execute: async (_input, ctx): Promise<string> => {
        await marked.promise;
        return (await mailbox.send(ctx)).unwrap().status;
      },
    }),
  });
  const harness = new AgentHarness({
    name: 'parent',
    params: {},
    environment: {
      storage: {
        adapter: storage,
      },
    },
    agentGraph: runCode<ContextData, string, string>({
      id: 'driver',
      execute: async (input, ctx): Promise<string> => {
        const [, live] = await Promise.allSettled([
          harness.run(stopped, input, ctx),
          harness.run(peer, input, ctx),
        ]);
        if (live.status === 'rejected') {
          throw live.reason;
        }
        return live.value;
      },
    }),
  });
  const mailbox = peerRoute(harness, storage, 'parent');
  await harness.execute('start', {
    threadId: 'parent',
  });
  expect(
    (
      await harness.getAgentResponse({
        threadId: 'parent',
      })
    ).text,
  ).toBe('pending');
  await harness.close();
});

test('a startup abort cannot cancel the next delivery', async () => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const caller = {
    threadId: 'parent',
  };
  const taking = Promise.withResolvers<void>();
  const start = Promise.withResolvers<void>();
  const staged = Promise.withResolvers<void>();
  let firstRead = true;
  let crashed = false;
  const storage: StorageAdapter = {
    ...disk,
    async get<T>(key: string) {
      if (key === 'turn-lease:parent' && firstRead) {
        firstRead = false;
        taking.resolve();
        await start.promise;
      }
      return disk.get<T>(key);
    },
    async swap<T>(key: string, prev: T | null, next: T) {
      if (crashed && key === 'session:parent' && JSON.stringify(next).includes('"stopped"')) {
        throw new Error('replacement turn crashed before recording its stop');
      }
      return disk.swap?.(key, prev, next) ?? false;
    },
  };
  const make = () => {
    const harness = new AgentHarness({
      name: 'parent',
      params: {},
      environment: {
        storage: {
          adapter: storage,
        },
      },
      agentGraph: runCode({
        id: 'handoff',
        execute: async (_input: string, ctx): Promise<string> => {
          if (!crashed) {
            staged.resolve();
            crashed = true;
            throw new Error('exit while the replacement spawn is pending');
          }
          return (await peer.send(ctx)).unwrap().status;
        },
      }),
    });
    const peer = peerRoute(harness, storage, caller.threadId);
    return {
      harness,
      peer,
    };
  };
  const first = make();
  await first.harness.execute('first', caller);
  await taking.promise;
  await first.harness.execute('next', {
    ...caller,
    deliveryMode: 'next-turn',
  });
  const abort = first.harness.abort(caller);
  start.resolve();
  await staged.promise;
  await abort;
  await first.harness.close();

  const next = make();
  await next.harness.wake(caller);
  expect((await next.harness.getAgentResponse(caller)).text).toBe('pending');
  expect((await next.peer.destinations()).unwrap()).toEqual([
    threadId,
  ]);
  await next.harness.close();
});

test.each([
  'before storing the new turn',
  'before a replacement fails to start',
  'before sending to a peer',
])('an old parked abort cannot take a replacement lease %s', async (when) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const caller = {
    threadId: 'parent',
  };
  await disk.set('session:parent', {
    items: [],
    turn: {
      executionId: 'old',
      messageIds: [
        'old',
      ],
      parked: {},
    },
  });
  const taking = Promise.withResolvers<void>();
  const start = Promise.withResolvers<void>();
  const staged = Promise.withResolvers<void>();
  const admit = Promise.withResolvers<void>();
  const leased = Promise.withResolvers<void>();
  const begin = Promise.withResolvers<void>();
  const early = when !== 'before sending to a peer';
  const failing = when === 'before a replacement fails to start';
  let pause = early;
  let fail = failing;
  const stopped = new AgentHarness({
    name: 'stopper',
    params: {},
    environment: {
      storage: {
        lease: {
          holder: 'scope',
        },
        adapter: {
          ...disk,
          async get<T>(key: string) {
            if (key === 'turn-lease:parent') {
              taking.resolve();
              await start.promise;
            }
            return disk.get<T>(key);
          },
        },
      },
    },
  });
  const next = new AgentHarness({
    name: 'parent',
    params: {},
    environment: {
      storage: {
        lease: {
          holder: 'scope',
        },
        adapter: {
          ...disk,
          async get<T>(key: string) {
            if (fail && !pause && key === 'session:parent') {
              fail = false;
              throw new Error('replacement startup failed');
            }
            return disk.get<T>(key);
          },
          async swap<T>(key: string, prev: T | null, next: T) {
            const won = (await disk.swap?.(key, prev, next)) ?? false;
            if (won && pause && key === 'turn-lease:parent') {
              pause = false;
              leased.resolve();
              await begin.promise;
            }
            return won;
          },
        },
      },
    },
    agentGraph: runCode({
      id: 'handoff',
      execute: async (_input: string, ctx): Promise<string> => {
        staged.resolve();
        await admit.promise;
        return (await mailbox.send(ctx)).unwrap().status;
      },
    }),
  });
  const mailbox = peerRoute(next, disk, caller.threadId);
  const abort = stopped.abort(caller);
  await taking.promise;
  await next.execute('replacement', {
    ...caller,
    deliveryMode: 'interrupt',
  });
  await (early ? leased.promise : staged.promise);
  start.resolve();
  await abort;
  begin.resolve();
  admit.resolve();
  if (failing) {
    await expect(next.getAgentResponse(caller)).rejects.toThrow('replacement startup failed');
    await next.execute('new delivery', {
      ...caller,
      deliveryMode: 'next-turn',
    });
  }
  expect((await next.getAgentResponse(caller)).text).toBe('pending');
  await stopped.close();
  await next.close();
});

test.each([
  'after a lost reply',
  'during intake',
])('park cancellation does not block the next delivery %s', async (when) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const caller = {
    threadId: 'parent',
  };
  await disk.set('session:parent', {
    items: [],
    turn: {
      executionId: 'old',
      messageIds: [
        'old',
      ],
      parked: {},
    },
  });
  const lost = when === 'after a lost reply';
  const keeping = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const storage: StorageAdapter = {
    ...disk,
    async swapGuarded(args) {
      if (
        !lost &&
        args.key === 'session:parent' &&
        JSON.stringify(args.next).includes('"steers"')
      ) {
        keeping.resolve();
        await resume.promise;
      }
      const saved = (await disk.swapGuarded?.(args)) ?? false;
      if (lost && saved && args.key === 'turn-lease:parent') {
        throw new Error('lost cancellation reply');
      }
      return saved;
    },
  };
  const stopper = new AgentHarness({
    name: 'parent',
    params: {},
    environment: {
      storage: {
        adapter: lost ? storage : disk,
      },
    },
  });
  if (lost) {
    await expect(stopper.abort(caller)).rejects.toThrow('lost cancellation reply');
  }
  const next = new AgentHarness({
    name: 'parent',
    params: {},
    environment: {
      storage: {
        adapter: lost ? disk : storage,
      },
    },
    agentGraph: runCode({
      id: 'next',
      execute: async () => 'ran',
    }),
  });
  const delivery = next.execute('next', {
    ...caller,
    deliveryMode: 'next-turn',
  });
  if (!lost) {
    await keeping.promise;
    await stopper.abort(caller);
    resume.resolve();
  }
  await delivery;
  expect((await next.getAgentResponse(caller)).text).toBe('ran');
  await next.close();
  await stopper.close();
});

test.each([
  'parked',
  'starting',
  'redelivery',
  'lease release',
] as const)('orders cancellation during caller recovery through %s', async (when) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const caller = {
    threadId: 'parent',
    messageId: 'same-message',
  };
  const key = 'session:parent';
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  let recovering = false;
  let leaseTaken = false;
  let failStartup = when === 'starting' || when === 'redelivery';
  let startupReads = 0;
  const beforeLeaseWrite = async (row: string) => {
    if (when !== 'lease release' || recovering) {
      return;
    }
    if (row.includes('"heldUntil":0')) {
      paused.resolve();
      await resume.promise;
    } else if (row.includes('"cancelled":{')) {
      cancelled.resolve();
    }
  };
  const beforeSessionWrite = async <T>(prev: T | null, next: T) => {
    const row = JSON.stringify(next);
    if (!recovering && row.includes('"stopped"')) {
      throw new Error('host stopped before it saved the turn outcome');
    }
    const unparked = JSON.stringify(prev).includes('"parked"') && !row.includes('"parked"');
    const hasTurn = next && typeof next === 'object' && 'turn' in next && next.turn;
    if (recovering && when === 'parked' && unparked && hasTurn) {
      paused.resolve();
      await resume.promise;
    }
  };
  const storage: StorageAdapter = {
    ...disk,
    async get<T>(name: string) {
      if (
        recovering &&
        leaseTaken &&
        failStartup &&
        name === key &&
        ++startupReads === (when === 'starting' ? 2 : 1)
      ) {
        failStartup = false;
        paused.resolve();
        await resume.promise;
        throw new Error('storage failed before building the turn context');
      }
      return disk.get<T>(name);
    },
    async swap<T>(name: string, prev: T | null, next: T) {
      if (name === 'turn-lease:parent') {
        await beforeLeaseWrite(JSON.stringify(next));
      } else if (name === key) {
        await beforeSessionWrite(prev, next);
      }
      const saved = (await disk.swap?.(name, prev, next)) ?? false;
      if (saved && recovering && name === 'turn-lease:parent') {
        leaseTaken = true;
      }
      return saved;
    },
  };
  const staged = Promise.withResolvers<void>();
  const make = () => {
    const harness = new AgentHarness({
      name: 'parent',
      params: {},
      environment: {
        storage: {
          adapter: storage,
          lease: {
            holder: 'scope',
          },
        },
      },
      agentGraph: runCode({
        id: 'handoff',
        execute: async (_input: string, ctx) => {
          if (!recovering) {
            staged.resolve();
            throw new Error('exit while the spawn is pending');
          }
          return (await peer.send(ctx)).unwrap().status;
        },
      }),
    });
    const peer = peerRoute(harness, storage, caller.threadId);
    return {
      harness,
      peer,
    };
  };
  const first = make();
  await first.harness.execute('start', caller);
  await staged.promise;
  if (when === 'lease release') {
    await paused.promise;
    const abort = first.harness.abort(caller);
    await cancelled.promise;
    resume.resolve();
    await abort;
  }
  await first.harness.waitForIdle();
  await first.harness.close();
  recovering = true;
  if (when === 'parked') {
    const row = await disk.get<{
      turn: Record<string, unknown>;
    }>(key);
    await disk.set(key, {
      ...row,
      turn: {
        ...row?.turn,
        parked: {},
      },
    });
  }
  const second = make();
  const other = make();
  if (when === 'redelivery') {
    await second.harness.execute('start', caller);
  } else if (when !== 'lease release') {
    await second.harness.wake(caller);
  }
  await paused.promise;
  if (when === 'parked') {
    await other.harness.abort(caller);
    resume.resolve();
  } else if (when !== 'lease release') {
    const abort = second.harness.abort(caller);
    resume.resolve();
    if (when === 'redelivery') {
      await expect(abort).rejects.toThrow('storage failed before building the turn context');
    } else {
      await abort;
    }
  }
  await second.harness.waitForIdle();
  await other.harness.wake(caller);
  await other.harness.waitForIdle();
  // An abort counts from the moment it is asked for, also when what it stops fails as it opens.
  expect((await other.peer.destinations()).unwrap()).toEqual([]);
  await second.harness.close();
  await other.harness.close();
});

test.each([
  'swap',
  'guarded',
] as const)('plain input cannot interrupt an accepted recipient invocation, and gives nothing up, %s', async (kind) => {
  const storage = storageOf(kind);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const harness = new AgentHarness({
    name: 'recipient',
    params: {},
    version: revision,
    agentGraph: runCode({
      id: 'receive',
      execute: async (_input: string, ctx) => {
        entered.resolve();
        await release.promise;
        return ctx.aborted ? 'aborted' : 'received';
      },
    }),
    environment: {
      storage: {
        adapter: storage,
      },
    },
  });
  const intake = contextInvocations(harness, async () => true);
  const scope = {
    threadId,
  };
  try {
    (
      await intake.prepare(ticket, revision, [
        createMessage('message', 'user'),
      ])
    ).unwrap();
    (await intake.accept(ticket)).unwrap();
    await harness.wake(scope);
    await entered.promise;
    await expect(
      harness.execute('interrupt', {
        ...scope,
        messageId: 'interrupt',
        deliveryMode: 'interrupt',
      }),
    ).rejects.toMatchObject({
      code: 'CONTEXT_INVOCATION_REQUIRED',
    });
    expect(JSON.stringify(await storage.get(`session:${threadId}`))).not.toContain('sentAgain');
    release.resolve();
    expect((await harness.getAgentResponse(scope)).text).toBe('received');
    expect((await intake.receipt(ticket)).unwrap().status).toBe('completed');
  } finally {
    release.resolve();
    await harness.close();
  }
});

function peerRoute(harness: AgentHarness, storage: StorageAdapter, from: string) {
  const route = {
    id: 'peer',
    version: '1',
    from,
    to: threadId,
    revision,
  };
  const mailbox = new DurableChannel(
    channel('peer', {
      mode: 'queue',
      schema: z.string(),
    }),
    {
      owner: from,
      storage,
      intake: contextInvocations(harness, async () => true),
      ensureWake: async () => true,
      allowed: async () => true,
      items: ({ payload }) => [
        createMessage(payload, 'user'),
      ],
      leaseMs: 100,
      maxAttempts: 2,
      maxPayloadBytes: 100,
      maxReceipts: 100,
    },
  );
  return {
    async send(ctx: Context) {
      expect((await mailbox.publish(route)).isOk()).toBe(true);
      return mailbox.send(
        {
          route,
          executionId: rootIdOf(ctx),
          callId: 'handoff',
          issuedAt: 0,
          payload: 'peer input',
        },
        ctx,
      );
    },
    destinations: () => mailbox.destinations(),
  };
}

/** A harness over `storage` that answers with `run`, and its invocation journal. */
function hostOver(
  storage: StorageAdapter,
  agentGraph: Step<ContextData, string, string>,
  {
    lease,
    ...opts
  }: Partial<ConstructorParameters<typeof AgentHarness>[0]> & {
    lease?: TurnLeaseConfig;
  } = {},
) {
  const harness = new AgentHarness({
    name: 'context',
    params: {},
    version: revision,
    agentGraph,
    ...opts,
    environment: {
      storage: {
        adapter: storage,
        lease,
        park: {
          graceMs: 0,
          autoWake: false,
        },
      },
    },
  });
  return {
    harness,
    journal: contextInvocations(harness, async () => true),
  };
}

async function queue(journal: ReturnType<typeof contextInvocations>, id: string) {
  const next = {
    ...ticket,
    id,
  };
  await journal.prepare(next, revision, [
    createMessage(id, 'user'),
  ]);
  return (await journal.accept(next)).unwrap();
}

test('wake({ executionId }) runs that invocation and no other', async () => {
  const runs: string[] = [];
  const { harness, journal } = hostOver(
    createInMemoryStorage({
      swap: true,
    }),
    runCode({
      id: 'work',
      execute: async (input: string) => {
        runs.push(input);
        return input;
      },
    }),
  );
  const first = await queue(journal, 'first');
  const second = await queue(journal, 'second');

  // The second waits behind the first, so naming it starts nothing.
  expect(
    await harness.wake({
      threadId,
      executionId: second.executionId,
    }),
  ).toEqual([]);
  expect((await journal.next(threadId))?.status).toBe('queued');

  const wakeFirst = () =>
    harness.wake({
      threadId,
      executionId: first.executionId,
    });
  expect(await wakeFirst()).toEqual([
    threadId,
  ]);
  await harness.waitForIdle();
  expect(
    (
      await journal.receipt({
        threadId,
        id: 'first',
      })
    ).unwrap().status,
  ).toBe('completed');
  // A late wake for the finished run leaves the next invocation queued.
  expect(await wakeFirst()).toEqual([]);
  expect(runs).toHaveLength(1);
  await harness.close();
});

test('a receipt says when its run waits for a person, and stops saying so once answered', async () => {
  const { harness, journal } = hostOver(
    createInMemoryStorage({
      swap: true,
    }),
    invokeTool({
      id: 'refund-step',
      tool: tool({
        name: 'refund',
        description: 'Refund.',
        input: z.string(),
        output: z.string(),
        needsApproval: true,
        execute: async () => 'refunded',
      }),
    }),
  );
  const { executionId } = await queue(journal, 'refund');
  const receipt = async () =>
    (
      await journal.receipt({
        threadId,
        id: 'refund',
      })
    ).unwrap();
  expect((await receipt()).waiting).toBeUndefined();
  await harness.wake({
    threadId,
    executionId,
  });
  await harness.waitForIdle();
  expect(await receipt()).toMatchObject({
    status: 'running',
    waiting: true,
  });
  expect((await journal.next(threadId))?.waiting).toBe(true);

  const [held] = await harness.pending({
    threadId,
  });
  assert(held);
  await harness.execute(
    {
      type: 'noetic:decision',
      callId: held.callId,
      action: 'allow',
    },
    {
      threadId,
    },
  );
  await harness.waitForIdle();
  expect(await receipt()).toMatchObject({
    status: 'completed',
    text: 'refunded',
  });
  expect((await receipt()).waiting).toBeUndefined();
  await harness.close();
});

test('a receipt keeps what the run spent and the kind of error that ended it, until pruned', async () => {
  let output = '"done"';
  const { harness, journal } = hostOver(
    createInMemoryStorage({
      swap: true,
    }),
    callModel<ContextData, string, string>({
      id: 'agent',
      model: 'test/model',
      output: z.literal('done'),
    }),
    {
      _testCallModel: async () =>
        makeLLMResponse(output, {
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            cachedTokens: 4,
          },
        }),
    },
  );
  const usage = {
    input: 10,
    output: 5,
    total: 15,
    cached: 4,
  };
  const run = async (id: string) => {
    const { executionId } = await queue(journal, id);
    await harness.wake({
      threadId,
      executionId,
    });
    await harness.waitForIdle();
    return (
      await journal.receipt({
        threadId,
        id,
      })
    ).unwrap();
  };

  const completed = await run('ok');
  expect(completed).toMatchObject({
    status: 'completed',
    usage,
  });
  expect(completed.failure).toBeUndefined();

  output = 'a private answer';
  const failed = await run('bad');
  expect(failed).toMatchObject({
    status: 'failed',
    failure: 'model_parse_error',
    usage,
  });
  expect(JSON.stringify(failed)).not.toContain('private');

  for (const receipt of [
    completed,
    failed,
  ]) {
    const pruned = (
      await journal.prune({
        threadId,
        id: receipt.id,
        fence: receipt.fence,
      })
    ).unwrap();
    expect(pruned.status).toBe(receipt.status);
    expect(pruned.usage).toBeUndefined();
    expect(pruned.failure).toBeUndefined();
  }
  await harness.close();
});

/** A refund that needs approval, one call after the other. */
function refunds(count: number) {
  const refund = tool({
    name: 'refund',
    description: 'Refund.',
    input: z.string(),
    output: z.string(),
    needsApproval: true,
    execute: async () => 'refunded',
  });
  return sequence(
    Array.from(
      {
        length: count,
      },
      (_, index) =>
        invokeTool({
          id: `refund-${index}`,
          tool: refund,
        }),
    ),
  );
}

function sequence(steps: ReadonlyArray<Step<ContextData, string, string>>) {
  return runCode<ContextData, string, string>({
    id: 'sequence',
    execute: async (input: string, ctx) => {
      let last = input;
      for (const next of steps) {
        last = await ctx.harness.run(next, last, ctx);
      }
      return last;
    },
  });
}

test('a run whose held call was answered is not waiting, though nobody woke it', async () => {
  const { harness, journal } = hostOver(
    createInMemoryStorage({
      swap: true,
    }),
    refunds(2),
  );
  const { executionId } = await queue(journal, 'refund');
  const sweep = async () => {
    await harness.wake({
      threadId,
      executionId,
    });
    await harness.waitForIdle();
    return (await journal.next(threadId))?.waiting;
  };
  const answer = async () => {
    const [held] = await harness.pending({
      threadId,
    });
    assert(held);
    // The host died after recording the answer, before it could wake the turn.
    await heldCallsOf(harness).resolve(executionId, {
      callId: held.callId,
      resolution: {
        action: 'allow',
      },
    });
  };
  expect(await sweep()).toBe(true);
  await answer();
  expect((await journal.next(threadId))?.waiting).toBeUndefined();
  // It goes on to ask its second question, and waits for that one.
  expect(await sweep()).toBe(true);
  await answer();
  expect(await sweep()).toBeUndefined();
  expect(await journal.next(threadId)).toBeUndefined();
  await harness.close();
});

test('an answer the run already read does not hide that it waits for the next one', async () => {
  let runs = 0;
  const { harness, journal } = hostOver(
    createInMemoryStorage({
      swap: true,
    }),
    runCode<ContextData, string, string>({
      id: 'asks-then-refunds',
      execute: async (input: string, ctx) => {
        runs += 1;
        const args = {
          message: 'Which branch?',
        };
        // The record of a kept answer stays until the run ends.
        await holdAndWait({
          harness: frameworkCast<HoldHost>(ctx.harness),
          ctx,
          keepAnswer: true,
          record: {
            callId: 'kept',
            name: 'question',
            args,
            argsHash: 'kept',
            reason: 'result',
          },
        });
        return await ctx.harness.run(refunds(1), input, ctx);
      },
    }),
  );
  const { executionId } = await queue(journal, 'refund');
  const wake = async () => {
    await harness.wake({
      threadId,
      executionId,
    });
    await harness.waitForIdle();
  };
  const waiting = async () => (await journal.next(threadId))?.waiting;
  await wake();
  expect(await waiting()).toBe(true);
  await heldCallsOf(harness).resolve(executionId, {
    callId: 'kept',
    resolution: {
      output: 'main',
    },
  });
  expect(await waiting()).toBeUndefined();
  await wake();
  expect(await waiting()).toBe(true);
  // Nothing wakes the run again until the approval is answered.
  const settled = runs;
  await Bun.sleep(100);
  await harness.waitForIdle();
  expect(runs).toBe(settled);

  // Giving the kept answer again is still accepted.
  await heldCallsOf(harness).resolve(executionId, {
    callId: 'kept',
    resolution: {
      output: 'main',
    },
  });
  expect(await waiting()).toBe(true);
  const held = (
    await harness.pending({
      threadId,
    })
  ).find((call) => call.callId !== 'kept');
  assert(held);
  await harness.execute(
    {
      type: 'noetic:decision',
      callId: held.callId,
      action: 'allow',
    },
    {
      threadId,
    },
  );
  await harness.waitForIdle();
  expect(await journal.next(threadId)).toBeUndefined();
  await harness.close();
});

test('a cancelled run that is parked is not waiting: the wake that finds it ends it', async () => {
  const { harness, journal } = hostOver(
    createInMemoryStorage({
      swap: true,
    }),
    sequence([
      callModel<ContextData, string, string>({
        id: 'agent',
        model: 'test/model',
      }),
      refunds(1),
    ]),
    {
      _testCallModel: async () =>
        makeLLMResponse('go', {
          usage: {
            inputTokens: 10,
            outputTokens: 5,
          },
        }),
    },
  );
  const { executionId } = await queue(journal, 'refund');
  const wake = async () => {
    await harness.wake({
      threadId,
      executionId,
    });
    await harness.waitForIdle();
  };
  await wake();
  expect((await journal.next(threadId))?.waiting).toBe(true);
  await frameworkCast<{
    storedSessions: SessionStoreOps;
  }>(harness).storedSessions.cancelSpawn(threadId, executionId);
  expect((await journal.next(threadId))?.waiting).toBeUndefined();
  await wake();
  const receipt = (
    await journal.receipt({
      threadId,
      id: 'refund',
    })
  ).unwrap();
  expect(receipt).toMatchObject({
    status: 'withdrawn',
    usage: {
      input: 10,
      output: 5,
    },
  });
  await harness.close();
});

test('a run that was cut off is waiting until its back-off is over', async () => {
  let now = 1e6;
  let cuts = 1;
  const { harness, journal } = hostOver(
    createInMemoryStorage({
      swap: true,
    }),
    runCode({
      id: 'flaky',
      execute: async () => {
        if (cuts > 0) {
          cuts -= 1;
          throw new NoeticErrorImpl({
            kind: 'acp_link_lost',
            stepId: 'flaky',
            cause: new Error('gone'),
          });
        }
        return 'done';
      },
    }),
    {
      now: () => now,
      lease: {
        cut: {
          delayMs: 1e3,
        },
      },
    },
  );
  const { executionId } = await queue(journal, 'flaky');
  await harness.wake({
    threadId,
    executionId,
  });
  await harness.waitForIdle();
  const cutAt = now;
  const waiting: Array<true | undefined> = [];
  for (const after of [
    999,
    1000,
    1001,
  ]) {
    now = cutAt + after;
    waiting.push((await journal.next(threadId))?.waiting);
  }
  expect(waiting).toEqual([
    true,
    undefined,
    undefined,
  ]);
  await harness.close();
});

test('a parked turn is due from its deadline on, or once an answer came', () => {
  const parked = (until: number | undefined, answerReady?: true) => ({
    executionId: 'e',
    messageIds: [],
    parked: {
      until,
    },
    answerReady,
  });
  expect(
    [
      999,
      1000,
      1001,
    ].map((now) => isParkDue(parked(1e3), now)),
  ).toEqual([
    false,
    true,
    true,
  ]);
  expect(isParkDue(parked(undefined), 1e9)).toBe(false);
  expect(isParkDue(parked(undefined, true), 0)).toBe(true);
});

test('an invocation whose setup can never succeed says which setting refused it', async () => {
  const { harness, journal } = hostOver(
    createInMemoryStorage({
      swap: true,
    }),
    runCode({
      id: 'work',
      execute: async (input: string) => input,
    }),
    {
      turnOptions: () => ({
        contextLayers: [
          {
            id: 'broken',
            slot: 100,
            scope: 'thread',
            budget: {
              min: 10,
              max: 1,
            },
            hooks: {},
          },
        ],
      }),
    },
  );
  await queue(journal, 'refused');
  await harness.wake({
    threadId,
  });
  await harness.waitForIdle();
  expect(
    (
      await journal.receipt({
        threadId,
        id: 'refused',
      })
    ).unwrap(),
  ).toMatchObject({
    status: 'failed',
    failure: 'INVALID_BUDGET_INPUT',
  });
  await harness.close();
});

test('a turn cut for the last time ends its invocation as failed, not withdrawn', async () => {
  const harness = new AgentHarness({
    name: 'context',
    params: {},
    version: revision,
    agentGraph: runCode({
      id: 'cut',
      execute: async (_input: string, ctx) => {
        ctx.abort('turn_cut');
        throw new NoeticErrorImpl({
          kind: 'acp_link_lost',
          stepId: 'cut',
          cause: new Error('gone'),
        });
      },
    }),
    environment: {
      storage: {
        adapter: createInMemoryStorage({
          swap: true,
        }),
        lease: {
          cut: {
            attempts: 0,
          },
        },
      },
    },
  });
  const journal = contextInvocations(harness, async () => true);
  await journal.prepare(ticket, revision, []);
  await journal.accept(ticket);
  await harness.wake({
    threadId,
  });
  await harness.waitForIdle();
  expect((await journal.receipt(ticket)).unwrap()).toMatchObject({
    status: 'failed',
    failure: 'acp_link_lost',
  });
  await harness.close();
});
