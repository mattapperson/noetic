import { expect, test } from 'bun:test';
import {
  AgentHarness,
  contextThread,
  createInMemoryStorage,
  createMessage,
  invocationId,
  runCode,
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
  const journal = first.contextInvocations(async () => true);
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
  const receipts = second.contextInvocations(async () => true);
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
  const journal = harness.contextInvocations(async () => true);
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
  const offline = harness.contextInvocations(async () => false);
  await offline.prepare(ticket, revision, input);
  expect((await offline.accept(ticket)).isErr()).toBe(true);
  const online = harness.contextInvocations(async () => true);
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
  const storage = {
    ...disk,
    async swap<T>(key: string, before: T | null, after: T): Promise<boolean> {
      if (
        loseResult &&
        key === 'session:' + threadId &&
        JSON.stringify(after).includes('"status":"completed","text":"done"')
      ) {
        loseResult = false;
        throw new Error('executor died before session commit');
      }
      return disk.swap?.(key, before, after) ?? false;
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
  const intake = first.contextInvocations(async () => true);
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
  expect((await second.contextInvocations(async () => true).receipt(child)).unwrap()).toMatchObject(
    {
      status: 'completed',
      text: 'done',
    },
  );
  expect(effects).toBe(1);
  await second.close();
  await parent.close();
});
