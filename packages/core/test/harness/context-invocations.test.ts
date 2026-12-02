import { expect, test } from 'bun:test';
import type { ContextData, StorageAdapter } from '../../src/index';
import {
  AgentHarness,
  contextInvocations,
  contextThread,
  createInMemoryStorage,
  createMessage,
  invocationId,
  runCode,
  spawn,
} from '../../src/index';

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
  id: invocationId('parent', '/loop#1/planner', revision),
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

test('a newer parent fence withdraws a delayed handoff and an unscheduled wake refuses intake', async () => {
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
  const parent = new AgentHarness({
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
        const ticket = (await intake.prepareChild(ctx, threadId, revision, [])).unwrap();
        expect((await intake.acceptChild(ctx, ticket)).unwrap().status).toBe('queued');
        return ticket.id;
      },
    }),
  });
  await parent.execute('delegate', {
    threadId: 'parent',
  });
  await parent.waitForIdle();
  const receipt = await intake.next(threadId);
  expect(receipt?.status).toBe('queued');
  const child = {
    threadId,
    id: receipt?.id ?? '',
  };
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
  await parent.close();
});

test.each([
  'cancelled',
  'past its deadline',
  'expired',
  'replaced',
  'from another storage owner',
] as const)('refuses a caller that is %s at the guarded write', async (reason) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const write = disk.swapGuarded;
  if (!write) {
    throw new Error('Test storage needs guarded writes.');
  }
  // An empty thread ID still names a caller and must require its lease.
  const caller = reason === 'cancelled' ? '' : 'parent';
  let beforeWrite = async () => {};
  let now = 100;
  const storage: StorageAdapter = {
    ...disk,
    async swapGuarded(args) {
      await beforeWrite();
      return write(args);
    },
  };
  const harness = new AgentHarness({
    name: 'parent',
    params: {},
    now: () => now,
    environment: {
      storage: {
        adapter: storage,
        lease: {
          now: () => now,
        },
      },
    },
    agentGraph: runCode({
      id: 'spawn',
      execute: async (_input: string, ctx) => {
        const child = (await intake.prepareChild(ctx, threadId, revision, [])).unwrap();
        expect((await intake.accept(child)).isErr()).toBe(true);
        beforeWrite = async () => {
          beforeWrite = async () => {};
          if (reason === 'cancelled') {
            ctx.abort('cancel before admission');
          } else if (reason === 'past its deadline') {
            now += 2;
          } else if (reason === 'expired') {
            now += 60_000;
          } else {
            const key = 'turn-lease:' + caller;
            const lease = await disk.get<{
              id: string;
              term: number;
              holder: string;
              heldUntil: number;
            }>(key);
            if (lease) {
              await disk.set(key, {
                ...lease,
                ...(reason === 'replaced'
                  ? {
                      term: lease.term + 1,
                    }
                  : {
                      id: 'other lease',
                    }),
              });
            }
          }
        };
        const ticket =
          reason === 'past its deadline'
            ? {
                ...child,
                until: now + 1,
              }
            : child;
        expect((await intake.acceptChild(ctx, ticket)).isErr()).toBe(true);
        expect((await intake.receipt(child)).unwrap().status).toBe('pending');
        checked = true;
        return '';
      },
    }),
  });
  const intake = contextInvocations(harness, async () => true);
  let checked = false;
  await harness.execute('start', {
    threadId: caller,
  });
  await harness.waitForIdle();
  expect(checked).toBe(true);
  await harness.close();
});

test.each([
  'thread',
  'step',
  'step inside a spawn',
  'step after a failed cancellation write',
  'thread with interrupt reason',
  'thread before prepare',
])('recovery cannot admit a pending spawn after cancellation from the %s', async (source) => {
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
      const cleared = source === 'thread with interrupt reason' && !row.includes('"turn":');
      if (aborting && !lostStop && key === `session:${caller}` && (stopped || cleared)) {
        lostStop = true;
        throw new Error('host died before it saved the stopped turn');
      }
      return disk.swap?.(key, prev, next) ?? false;
    },
  };
  const ready = Promise.withResolvers<typeof ticket | undefined>();
  const finish = Promise.withResolvers<void>();
  let runs = 0;
  const make = () => {
    const handoff = runCode<ContextData, string, string>({
      id: 'handoff',
      execute: async (_input, ctx) => {
        runs += 1;
        if (runs === 1 && source === 'thread before prepare') {
          ready.resolve(undefined);
          await finish.promise;
          throw new Error('exit before preparing a spawn');
        }
        const prepared = await intake.prepareChild(ctx, threadId, revision, []);
        if (nested && runs > 1) {
          expect(prepared.isErr()).toBe(true);
          return 'branch refused';
        }
        const child = prepared.unwrap();
        if (runs === 1) {
          ready.resolve(child);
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
        await intake.acceptChild(ctx, child);
        return '';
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
    const intake = contextInvocations(harness, async () => true);
    return {
      harness,
      intake,
    };
  };
  const first = make();
  await first.harness.execute('start', {
    threadId: caller,
  });
  const child = await ready.promise;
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
  if (child) {
    expect((await restarted.intake.receipt(child)).unwrap().status).toBe('pending');
  } else {
    expect(await restarted.intake.next(threadId)).toBeUndefined();
  }
  await restarted.harness.close();
});

test('another harness can cancel the current turn before it prepares its first spawn', async () => {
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
          const child = await intake.prepareChild(ctx, threadId, revision, []);
          prepared.resolve(child.isOk());
          return '';
        },
      }),
    });
  const first = make();
  const intake = contextInvocations(first, async () => true);
  const other = make();
  await first.execute('start', caller);
  await started.promise;
  await other.abort(caller);
  resume.resolve();
  expect(await prepared.promise).toBe(false);
  expect(await intake.next(threadId)).toBeUndefined();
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
        const child = (await intake.prepareChild(ctx, threadId, revision, [])).unwrap();
        return (await intake.acceptChild(ctx, child)).unwrap().status;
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
  const intake = contextInvocations(harness, async () => true);
  await harness.execute('start');
  expect((await harness.getAgentResponse()).text).toBe('queued');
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
  const staged = Promise.withResolvers<typeof ticket>();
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
          const child = (await intake.prepareChild(ctx, threadId, revision, [])).unwrap();
          if (!crashed) {
            staged.resolve(child);
            crashed = true;
            throw new Error('exit while the replacement spawn is pending');
          }
          return (await intake.acceptChild(ctx, child)).unwrap().status;
        },
      }),
    });
    const intake = contextInvocations(harness, async () => true);
    return {
      harness,
      intake,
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
  const child = await staged.promise;
  await abort;
  await first.harness.close();

  const next = make();
  await next.harness.wake(caller);
  expect((await next.harness.getAgentResponse(caller)).text).toBe('queued');
  expect((await next.intake.receipt(child)).unwrap().status).toBe('queued');
  await next.harness.close();
});

test.each([
  'before storing the new turn',
  'before a replacement fails to start',
  'after preparing a spawn',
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
  const early = when !== 'after preparing a spawn';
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
        const child = (await intake.prepareChild(ctx, threadId, revision, [])).unwrap();
        staged.resolve();
        await admit.promise;
        return (await intake.acceptChild(ctx, child)).unwrap().status;
      },
    }),
  });
  const intake = contextInvocations(next, async () => true);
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
  expect((await next.getAgentResponse(caller)).text).toBe('queued');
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
  'read',
  'write',
] as const)('returns a typed result when spawn preparation cannot %s storage', async (operation) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const storage: StorageAdapter = {
    ...disk,
    get: <T>(key: string) =>
      operation === 'read' && key === `session:${threadId}`
        ? Promise.reject(new Error('destination read failed'))
        : disk.get<T>(key),
    async swapGuarded(args) {
      if (operation === 'write') {
        throw new Error('destination write failed');
      }
      return disk.swapGuarded?.(args) ?? false;
    },
  };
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
        const prepared = await intake.prepareChild(ctx, threadId, revision, []);
        return prepared.isErr() ? prepared.error.reason : 'prepared';
      },
    }),
  });
  const caller = {
    threadId: 'parent',
  };
  const intake = contextInvocations(harness, async () => true);
  await harness.execute('start', caller);
  expect((await harness.getAgentResponse(caller)).text).toBe('unavailable');
  if (operation === 'read') {
    const receipt = await intake.receipt(ticket);
    expect(receipt.isErr() && receipt.error.reason).toBe('unavailable');
  }
  await harness.close();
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
  const staged = Promise.withResolvers<typeof ticket>();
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
          const child = (await intake.prepareChild(ctx, threadId, revision, [])).unwrap();
          if (!recovering) {
            staged.resolve(child);
            throw new Error('exit while the spawn is pending');
          }
          await intake.acceptChild(ctx, child);
          return '';
        },
      }),
    });
    const intake = contextInvocations(harness, async () => true);
    return {
      harness,
      intake,
    };
  };
  const first = make();
  await first.harness.execute('start', caller);
  const child = await staged.promise;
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
  expect((await other.intake.receipt(child)).unwrap().status).toBe(
    when === 'redelivery' ? 'queued' : 'pending',
  );
  await second.harness.close();
  await other.harness.close();
});
