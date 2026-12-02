import { expect, test } from 'bun:test';
import { z } from 'zod';
import type { ChannelReceipt, ChannelRoute } from '../../src/index';
import {
  AgentHarness,
  channel,
  contextThread,
  createInMemoryStorage,
  createMessage,
  DurableChannel,
  runCode,
} from '../../src/index';
import { ChannelMailbox } from '../../src/runtime/channel-mailbox';

const revision = 'r1';
const receiver = contextThread({
  account: 'account',
  workspace: 'workspace',
  conversation: 'chat',
  agent: 'agent',
  key: 'receiver',
  generation: '1',
});

const route: ChannelRoute = {
  id: 'route',
  version: '1',
  from: 'sender',
  to: receiver,
  revision,
};

test.each([
  'never',
  'before intake',
  'before denied intake',
  'after intake',
])('a restarted mailbox needs a definite intake receipt (retired: %s)', async (retired) => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  let now = 1;
  let receiptOffline = false;
  const seen: string[] = [];
  const harness = () =>
    new AgentHarness({
      name: 'recipient',
      params: {},
      version: revision,
      now: () => now,
      environment: {
        storage: {
          adapter: storage,
        },
      },
      agentGraph: runCode({
        id: 'receive',
        execute: async (_input: string, ctx) => {
          const item = ctx.itemLog.items.at(-1);
          if (item?.type === 'message') {
            const part = item.content[0];
            if (part && 'text' in part) {
              seen.push(part.text);
            }
          }
          return 'received';
        },
      }),
    });
  const queue = channel('inbox', {
    schema: z.string(),
    mode: 'queue',
    capacity: 2,
  });
  const mailbox = (h: AgentHarness, loseAck: boolean) => {
    const intake = h.contextInvocations(async () => true);
    return new DurableChannel(queue, {
      owner: 'chat',
      storage,
      now: () => now,
      intake: {
        prepare: intake.prepare.bind(intake),
        accept: async (ticket) => {
          const receipt = await intake.accept(ticket);
          if (loseAck) {
            throw new Error('lost intake response');
          }
          return receipt;
        },
        receipt: async (ticket) => {
          if (receiptOffline) {
            throw new Error('receipt store unavailable');
          }
          return intake.receipt(ticket);
        },
        withdraw: intake.withdraw.bind(intake),
      },
      ensureWake: async () => true,
      allowed: async (_route, action) => action !== 'intake' || retired !== 'before denied intake',
      items: ({ payload }) => [
        createMessage(payload, 'user'),
      ],
      leaseMs: 3,
      maxAttempts: 2,
      maxPayloadBytes: 16,
      maxReceipts: 50,
    });
  };
  const first = harness();
  const old = mailbox(first, true);
  const send = {
    route,
    executionId: 'parent',
    issuedAt: now,
    callId: '1',
    payload: 'first',
  };
  await old.publish(route);
  const duplicate = await Promise.all([
    old.send(send),
    old.send(send),
  ]);
  expect(duplicate[0].unwrap()).toEqual(duplicate[1].unwrap());
  expect(
    (
      await old.send({
        ...send,
        callId: '2',
        payload: 'second',
      })
    ).isOk(),
  ).toBe(true);
  expect(
    (
      await old.send({
        ...send,
        callId: '3',
      })
    ).isErr(),
  ).toBe(true);
  if (retired === 'before intake' || retired === 'before denied intake') {
    await first.forget({
      threadId: receiver,
    });
    expect((await old.dispatch(receiver)).unwrap()?.status).toBe('withdrawn');
    expect((await old.dispatch(receiver)).unwrap()?.status).toBe('withdrawn');
    await first.close();
    return;
  }
  expect((await old.dispatch(receiver)).isErr()).toBe(true);
  if (retired === 'after intake') {
    await first.forget({
      threadId: receiver,
    });
  }
  await first.close();

  now += 4;
  const second = harness();
  const recovered = mailbox(second, false);
  if (retired === 'after intake') {
    expect((await recovered.dispatch(receiver)).isErr()).toBe(true);
    now += 4;
    const blocked: ChannelReceipt = {
      ...duplicate[0].unwrap(),
      status: 'blocked',
    };
    expect((await recovered.dispatch(receiver)).unwrap()).toEqual(blocked);
    expect((await recovered.dispatch(receiver)).unwrap()).toEqual(blocked);
    receiptOffline = true;
    expect((await recovered.dispatch(receiver)).isErr()).toBe(true);
    receiptOffline = false;
    expect((await recovered.revoke(route)).isErr()).toBe(true);
    expect(
      (
        await recovered.send({
          ...send,
          callId: '2',
          payload: 'second',
        })
      ).unwrap().status,
    ).toBe('withdrawn');
    await second.close();
    return;
  }
  expect((await recovered.dispatch(receiver)).unwrap()?.id).toBe(duplicate[0].unwrap().id);
  expect((await recovered.dispatch(receiver)).unwrap()?.status).toBe('accepted');
  for (let turn = 0; turn < 2; turn += 1) {
    await second.wake();
    await second.waitForIdle();
  }
  expect(seen).toEqual([
    'first',
    'second',
  ]);
  expect((await recovered.prune(now)).unwrap()).toBe(2);
  expect((await recovered.send(send)).isErr()).toBe(true);
  const later = {
    ...send,
    callId: '4',
    issuedAt: now,
  };
  await recovered.send(later);
  const revoked = (await recovered.revoke(route)).unwrap();
  expect(revoked[0]?.status).toBe('withdrawn');
  expect((await recovered.publish(route)).isErr()).toBe(true);
  expect(await second.wake()).toEqual([]);
  await second.close();
});

test.each([
  'revoked',
  'expired',
  'cancelled',
] as const)('a restarted ask resumes with %s after a lost write', async (expected) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  let loseWake = expected !== 'cancelled';
  let stopOffline = false;
  let callerClosed = false;
  let loseReadiness = expected === 'revoked';
  const storage = {
    ...disk,
    async swap<T>(key: string, before: T | null, after: T): Promise<boolean> {
      if (
        loseReadiness &&
        key.startsWith('channel:') &&
        JSON.stringify(after).includes('"ready":true')
      ) {
        loseReadiness = false;
        throw new Error('readiness write lost');
      }
      if (
        loseWake &&
        key === 'session:' + route.from &&
        JSON.stringify(after).includes('"answerReady":true')
      ) {
        loseWake = false;
        throw new Error('wake write lost');
      }
      return disk.swap?.(key, before, after) ?? false;
    },
  };
  let now = 1;
  let permitted = true;
  let policyOffline = false;
  const graph = runCode({
    id: 'ask',
    execute: async (_input: string, ctx) => {
      const result = await mailbox.ask(ctx, {
        route,
        executionId: ctx.id,
        callId: 'call',
        issuedAt: 1,
        deadline: 3,
        payload: 'question',
      });
      return result.match({
        ok: (reply) => reply.status,
        err: (error) => error.reason,
      });
    },
  });
  const caller = () =>
    new AgentHarness({
      name: 'sender',
      params: {},
      now: () => now,
      agentGraph: graph,
      environment: {
        storage: {
          adapter: storage,
          park: {
            graceMs: 1,
            autoWake: false,
          },
        },
      },
    });
  let messageId = '';
  const callee = new AgentHarness({
    name: 'recipient',
    params: {},
    version: revision,
    now: () => now,
    environment: {
      storage: {
        adapter: storage,
      },
    },
    agentGraph: runCode({
      id: 'reply',
      execute: async (_input: string, ctx) => {
        const response = await mailbox.reply(ctx, messageId, 'private reply');
        expect(response.unwrap().status).toBe(expected === 'expired' ? 'expired' : 'reply');
        return 'sent';
      },
    }),
  });
  const intake = callee.contextInvocations(async () => true);
  const withdraw = intake.withdraw.bind(intake);
  intake.withdraw = (...args) => {
    if (stopOffline) {
      return Promise.reject(new Error('recipient unavailable'));
    }
    return withdraw(...args);
  };
  const mailbox = new DurableChannel(
    channel('asks', {
      schema: z.string(),
      mode: 'queue',
    }),
    {
      owner: 'chat',
      storage,
      now: () => now,
      intake,
      ensureWake: async () => true,
      allowed: async (_route, action) => {
        if (policyOffline) {
          throw new Error('policy store unavailable');
        }
        return action !== 'readReply' || permitted;
      },
      items: ({ id, payload }) => {
        messageId = id;
        return [
          createMessage(payload, 'user'),
        ];
      },
      requests: {
        reply: z.string(),
        maxOutstanding: 1,
        independent: async () => true,
        ensureCallerWake: async () => true,
        callerClosed: async () => callerClosed,
      },
      leaseMs: 4,
      maxAttempts: 2,
      maxPayloadBytes: 100,
      maxReceipts: 50,
    },
  );
  await mailbox.publish(route);
  const first = caller();
  await first.execute('ask', {
    threadId: route.from,
  });
  await first.waitForIdle();
  const stored = (await first.getStoredThread(route.from))?.turn;
  if (expected === 'revoked') {
    expect(stored?.cut).toBeDefined();
    expect((await mailbox.dispatch(receiver)).unwrap()).toBeUndefined();
    policyOffline = true;
    expect((await mailbox.deliverReplies(first)).isErr()).toBe(true);
    policyOffline = false;
    expect((await mailbox.deliverReplies(first)).unwrap()).toBe(0);
  } else {
    expect(stored?.parked).toBeDefined();
  }
  expect(
    await first.pending({
      threadId: route.from,
    }),
  ).toEqual([]);
  await first.close();
  expect((await mailbox.dispatch(receiver)).unwrap()?.status).toBe('accepted');
  if (expected === 'cancelled') {
    const second = caller();
    await mailbox.cancel(messageId);
    stopOffline = true;
    expect((await mailbox.deliverReplies(second)).isErr()).toBe(true);
    await second.waitForIdle();
    callerClosed = true;
    expect(
      await second.getAgentResponse({
        threadId: route.from,
      }),
    ).toMatchObject({
      text: 'cancelled',
    });
    now = 2;
    expect((await mailbox.prune(now)).unwrap()).toBe(0);
    stopOffline = false;
    expect((await mailbox.deliverReplies(second)).unwrap()).toBe(1);
    expect(await callee.wake()).toEqual([]);
    expect((await mailbox.prune(now)).unwrap()).toBe(1);
    await second.close();
    await callee.close();
    return;
  }
  if (expected === 'expired') {
    now = 3;
  }
  await callee.wake();
  await callee.waitForIdle();

  permitted = false;
  const second = caller();
  expect((await mailbox.deliverReplies(second)).unwrap()).toBe(0);
  expect((await second.getStoredThread(route.from))?.turn).toBeDefined();
  expect((await mailbox.deliverReplies(second)).unwrap()).toBe(1);
  await second.waitForIdle();
  expect((await second.getStoredThread(route.from))?.turn).toBeUndefined();
  expect(
    await second.getAgentResponse({
      threadId: route.from,
    }),
  ).toMatchObject({
    text: expected,
  });
  await second.close();
  await callee.close();
});

test('concurrent asks cannot commit a transitive cycle and cannot run before readiness', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const harness = new AgentHarness({
    name: 'wait-graph',
    params: {},
    environment: {
      storage: {
        adapter: storage,
      },
    },
  });
  const origin = (context: string) => receiver + context;
  const routes = [
    {
      ...route,
      id: 'ab',
      from: origin('a'),
      to: origin('b'),
    },
    {
      ...route,
      id: 'bc',
      from: origin('b'),
      to: origin('c'),
    },
    {
      ...route,
      id: 'ca',
      from: origin('c'),
      to: origin('a'),
    },
  ];
  const queue = channel('requests', {
    schema: z.string(),
    mode: 'queue',
  });
  const options = {
    owner: 'wait',
    storage,
    intake: harness.contextInvocations(async () => true),
    ensureWake: async () => true,
    allowed: async () => true,
    items: ({ payload }: { payload: string }) => [
      createMessage(payload, 'user'),
    ],
    now: () => 1,
    requests: {
      reply: z.string(),
      maxOutstanding: 3,
      independent: async () => true,
      ensureCallerWake: async () => true,
      callerClosed: async () => false,
    },
    leaseMs: 4,
    maxAttempts: 2,
    maxPayloadBytes: 100,
    maxReceipts: 20,
  };
  const mailbox = new ChannelMailbox(queue, options);
  const channelRun = new DurableChannel(queue, options);
  await Promise.all(routes.map((entry) => mailbox.publish(entry)));
  const results = await Promise.all(
    routes.map((entry) =>
      mailbox.admit(
        {
          route: entry,
          executionId: entry.from,
          callId: 'call',
          payload: 'question',
          issuedAt: 1,
        },
        {
          caller: {
            threadId: entry.from,
            executionId: entry.from,
          },
          deadline: 2,
          ready: false,
        },
      ),
    ),
  );
  expect(results.filter((result) => result.isOk())).toHaveLength(2);
  expect(
    results.flatMap((result) =>
      result.isErr()
        ? [
            result.error.reason,
          ]
        : [],
    ),
  ).toEqual([
    'cycle',
  ]);
  const destinations = (await channelRun.destinations()).unwrap();
  expect(destinations).toHaveLength(2);
  for (const to of destinations) {
    expect((await channelRun.dispatch(to)).unwrap()).toBeUndefined();
  }
  await harness.close();
});
