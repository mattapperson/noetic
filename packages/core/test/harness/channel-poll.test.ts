// Polled asks: a caller that keeps its own external call open polls for the reply
// instead of holding the turn. See specs/06-channels § Durable adapter.

import { afterEach, expect, test } from 'bun:test';
import { z } from 'zod';
import type { ChannelAsk, ChannelRoute, Context, Item } from '../../src/index';
import {
  AgentHarness,
  channel,
  contextInvocations,
  contextThread,
  createInMemoryStorage,
  createMessage,
  DurableChannel,
  runCode,
} from '../../src/index';

//#region Fixtures

const DEADLINE = 1e3;

const route: ChannelRoute = {
  id: 'route',
  version: '1',
  from: 'sender',
  to: contextThread({
    account: 'account',
    workspace: 'workspace',
    conversation: 'chat',
    agent: 'agent',
    key: 'receiver',
    generation: '1',
  }),
  revision: 'r1',
};

const harnesses: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

function textOf(item: Item | undefined): string {
  return item?.type === 'message'
    ? item.content.map((part) => ('text' in part ? part.text : '')).join('')
    : '';
}

function setup({ maxOutstanding = 4, capacity = 8, maxReceipts = 20 } = {}) {
  const adapter = createInMemoryStorage({
    swap: true,
  });
  const state = {
    now: 100,
    denied: new Set<string>(),
    closed: new Set<string>(),
  };
  const environment = {
    storage: {
      adapter,
    },
  };
  const destination = new AgentHarness({
    name: 'peer',
    params: {},
    version: route.revision,
    now: () => state.now,
    environment,
    agentGraph: runCode({
      id: 'answer',
      execute: async (_input: string, ctx) => {
        // The message is the request's id.
        const id = textOf(ctx.itemLog.items.at(-1));
        (await mailbox.reply(ctx, id, 'the answer')).unwrap();
        return 'done';
      },
    }),
  });
  const mailbox = new DurableChannel<string, string>(
    channel('asks', {
      mode: 'queue',
      schema: z.string(),
      capacity,
    }),
    {
      owner: 'session',
      storage: adapter,
      intake: contextInvocations(destination, async () => true),
      ensureWake: async () => true,
      allowed: async (_route, action) => !state.denied.has(action),
      items: ({ id }) => [
        createMessage(id, 'user'),
      ],
      now: () => state.now,
      leaseMs: 100,
      maxAttempts: 2,
      maxPayloadBytes: 100,
      maxReceipts,
      requests: {
        reply: z.string(),
        maxOutstanding,
        independent: async () => true,
        ensureCallerWake: async () => true,
        callerClosed: async (_threadId, executionId) => state.closed.has(executionId),
      },
    },
  );
  /** Run `body` as one turn of the caller's thread. */
  const inTurn = async <T>(body: (ctx: Context) => Promise<T>): Promise<T> => {
    const result = Promise.withResolvers<T>();
    const sender = new AgentHarness({
      name: 'sender',
      params: {},
      environment,
      agentGraph: runCode({
        id: 'call',
        execute: async (_input: string, ctx) => {
          await body(ctx).then(result.resolve, result.reject);
          return '';
        },
      }),
    });
    harnesses.push(sender);
    await sender.execute('go', {
      threadId: route.from,
    });
    const value = await result.promise;
    await sender.waitForIdle();
    return value;
  };
  harnesses.push(destination);
  return {
    state,
    destination,
    mailbox,
    inTurn,
    /** Hand the oldest message over and let the recipient answer it. */
    deliver: async () => {
      const receipt = (await mailbox.dispatch(route.to)).unwrap();
      await destination.wake();
      await destination.waitForIdle();
      return receipt;
    },
  };
}

function askFrom(ctx: Context, over: Partial<ChannelAsk> = {}): ChannelAsk {
  return {
    route,
    executionId: ctx.id,
    callId: 'call-1',
    issuedAt: 100,
    payload: 'question',
    deadline: DEADLINE,
    ...over,
  };
}

const poll = {
  mode: 'poll',
} as const;
const cancel = {
  mode: 'cancel',
} as const;

//#endregion

test('a polled ask is pending until the recipient replies, and never holds the turn', async () => {
  const { mailbox, inTurn, deliver, state, destination } = setup();
  await mailbox.publish(route);
  await inTurn(async (ctx) => {
    const ask = askFrom(ctx);
    expect((await mailbox.ask(ctx, ask, poll)).unwrap()).toEqual({
      status: 'pending',
    });
    // A repeat reads the same request.
    expect((await mailbox.ask(ctx, ask, poll)).unwrap().status).toBe('pending');
    expect((await deliver())?.status).toBe('accepted');
    expect((await mailbox.ask(ctx, ask, poll)).unwrap()).toEqual({
      status: 'reply',
      value: 'the answer',
    });
    // Access to the reply is checked at each read.
    state.denied.add('readReply');
    expect((await mailbox.ask(ctx, ask, poll)).unwrap()).toEqual({
      status: 'revoked',
    });
  });
  expect(await destination.wake()).toEqual([]);
});

test('a polled ask is for the live execution that names itself', async () => {
  const { mailbox, inTurn } = setup();
  await mailbox.publish(route);
  await inTurn(async (ctx) => {
    for (const over of [
      {
        executionId: 'another',
      },
      {
        route: {
          ...route,
          from: 'someone-else',
        },
      },
    ]) {
      const refused = await mailbox.ask(ctx, askFrom(ctx, over), poll);
      expect(refused.isErr() && refused.error.reason).toBe('denied');
    }
    // The same call cannot switch between polling and holding.
    await mailbox.ask(ctx, askFrom(ctx), poll);
    const held = await mailbox.ask(ctx, askFrom(ctx));
    expect(held.isErr() && held.error.reason).toBe('denied');
  });
});

test('cancelling before the request was admitted keeps it from ever running', async () => {
  // Both limits are used up by another call, and a cancel still lands.
  const { mailbox, inTurn, deliver } = setup({
    maxOutstanding: 1,
    capacity: 1,
  });
  await mailbox.publish(route);
  await inTurn(async (ctx) => {
    await mailbox.ask(
      ctx,
      askFrom(ctx, {
        callId: 'other',
      }),
      poll,
    );
    const ask = askFrom(ctx);
    expect((await mailbox.ask(ctx, ask, cancel)).unwrap().status).toBe('cancelled');
    expect((await mailbox.ask(ctx, ask, poll)).unwrap().status).toBe('cancelled');
    expect((await deliver())?.id).toContain('other');
    expect(await deliver()).toBeUndefined();
  });
});

test.each([
  [
    'one receipt left',
    3,
    'cancelled',
  ],
  [
    'no receipt left',
    2,
    'full',
  ],
])('a cancel before admission needs a receipt: %s', async (_name, maxReceipts, outcome) => {
  const { mailbox, inTurn } = setup({
    maxReceipts,
  });
  await mailbox.publish(route);
  await inTurn(async (ctx) => {
    for (const callId of [
      'a',
      'b',
    ]) {
      const ask = askFrom(ctx, {
        callId,
      });
      (await mailbox.ask(ctx, ask, poll)).unwrap();
    }
    const cancelled = await mailbox.ask(ctx, askFrom(ctx), cancel);
    expect<string>(cancelled.isErr() ? cancelled.error.reason : cancelled.value.status).toBe(
      outcome,
    );
  });
});

test('cancelling an admitted request stops it, unless its reply came first', async () => {
  const { mailbox, inTurn, deliver, destination } = setup();
  await mailbox.publish(route);
  await inTurn(async (ctx) => {
    const ask = askFrom(ctx);
    await mailbox.ask(ctx, ask, poll);
    await mailbox.dispatch(route.to);
    expect((await mailbox.ask(ctx, ask, cancel)).unwrap().status).toBe('cancelled');
    (await mailbox.deliverReplies(destination)).unwrap();
    expect(await destination.wake()).toEqual([]);

    const answered = askFrom(ctx, {
      callId: 'answered',
    });
    await mailbox.ask(ctx, answered, poll);
    await deliver();
    expect((await mailbox.ask(ctx, answered, cancel)).unwrap().status).toBe('reply');
  });
});

test('a polled ask expires at its deadline, admitted or not', async () => {
  const { mailbox, inTurn, state } = setup();
  await mailbox.publish(route);
  await inTurn(async (ctx) => {
    await mailbox.ask(ctx, askFrom(ctx), poll);
    state.now = DEADLINE;
    expect((await mailbox.ask(ctx, askFrom(ctx), poll)).unwrap().status).toBe('expired');
    const late = askFrom(ctx, {
      callId: 'late',
    });
    expect((await mailbox.ask(ctx, late, poll)).unwrap().status).toBe('expired');
  });
});

test('one sweep settles a request and delivers it, and hasWork() says when none is left', async () => {
  const { mailbox, inTurn, state, destination } = setup();
  await mailbox.publish(route);
  expect((await mailbox.hasWork()).unwrap()).toBe(false);
  const caller = await inTurn(async (ctx) => {
    await mailbox.ask(ctx, askFrom(ctx), poll);
    return ctx.id;
  });
  expect((await mailbox.hasWork()).unwrap()).toBe(true);
  await mailbox.dispatch(route.to);
  // The recipient took it. Its reply is still owed to the caller.
  expect((await mailbox.destinations()).unwrap()).toEqual([]);
  expect((await mailbox.hasWork()).unwrap()).toBe(true);
  // The caller can still poll, so nothing is delivered on its behalf.
  expect((await mailbox.deliverReplies(destination)).unwrap()).toBe(0);
  state.closed.add(caller);
  expect((await mailbox.deliverReplies(destination)).unwrap()).toBe(1);
  expect((await mailbox.hasWork()).unwrap()).toBe(false);
});

test('pruning keeps a message until the execution that sent it can no longer replay it', async () => {
  const { mailbox, inTurn, state } = setup();
  await mailbox.publish(route);
  const { executionId, sent } = await inTurn(async (ctx) => {
    const { deadline: _deadline, ...send } = askFrom(ctx);
    const outside = {
      ...send,
      executionId: 'outside',
    };
    await mailbox.send(outside);
    return {
      executionId: ctx.id,
      sent: (await mailbox.send(send, ctx)).unwrap(),
    };
  });
  await mailbox.dispatch(route.to);
  await mailbox.dispatch(route.to);
  state.now = 200;
  // Only the message from a producer outside any execution goes at the cutoff.
  expect((await mailbox.prune(200)).unwrap()).toBe(1);
  expect(sent.id).toContain(executionId);
  expect((await mailbox.prune(200)).unwrap()).toBe(0);
  state.closed.add(executionId);
  expect((await mailbox.prune(200)).unwrap()).toBe(1);
});
