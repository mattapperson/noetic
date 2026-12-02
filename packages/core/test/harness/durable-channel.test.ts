import { expect, test } from 'bun:test';
import { z } from 'zod';
import type { ChannelRoute } from '../../src/index';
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
  entry: 'receive',
  revision,
};

test('a restarted mailbox recovers a lost intake acknowledgment without changing order', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  let now = 1;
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
        receipt: intake.receipt.bind(intake),
        withdraw: intake.withdraw.bind(intake),
      },
      ensureWake: async () => true,
      allowed: async () => true,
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
  expect((await old.dispatch(receiver)).isErr()).toBe(true);
  await first.close();

  now += 4;
  const second = harness();
  const recovered = mailbox(second, false);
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
] as const)('a restarted ask resumes with %s after lost wake write', async (expected) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  let loseWake = true;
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
  const mailbox = new DurableChannel(
    channel('asks', {
      schema: z.string(),
      mode: 'queue',
    }),
    {
      owner: 'chat',
      storage,
      now: () => now,
      intake: callee.contextInvocations(async () => true),
      ensureWake: async () => true,
      allowed: async (_route, action) => action !== 'readReply' || permitted,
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
        callerClosed: async () => false,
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
  const destinations = await channelRun.destinations();
  expect(destinations).toHaveLength(2);
  for (const to of destinations) {
    expect((await channelRun.dispatch(to)).unwrap()).toBeUndefined();
  }
  await harness.close();
});
