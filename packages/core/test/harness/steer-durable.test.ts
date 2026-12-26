// Steers on a durable thread: a turn cut off before it applied a steer resumes on a new
// harness and applies it there; a steer the cut-off run already applied comes back with
// the replayed rounds and is not applied twice. Drives the real model client against a
// fake server.

import { afterEach, describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/context';
import type { ContextData, ExecuteOptions, StreamEvent } from '@noetic-tools/types';
import { z } from 'zod';
import { callModel } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createSessionStore } from '../../src/runtime/durable/session-store';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import type { FakeOpenRouter } from '../_helpers';
import { messagesThat, startFakeOpenRouter } from '../_helpers';

//#region Fixtures

const LOOKUPS = 3;
const STEER = 'use the staging database';

/** Asks for `lookup` once per round until it has seen LOOKUPS results, then answers. */
function lookingModel(input: unknown[]): unknown[] {
  const done = input.filter(
    (entry) =>
      z
        .object({
          type: z.literal('function_call_output'),
        })
        .safeParse(entry).success,
  ).length;
  if (done < LOOKUPS) {
    return [
      {
        type: 'function_call',
        id: `fc_${done}`,
        call_id: `call_${done}`,
        name: 'lookup',
        arguments: JSON.stringify({
          n: done + 1,
        }),
        status: 'completed',
      },
    ];
  }
  return [
    {
      type: 'message',
      id: 'msg_done',
      role: 'assistant',
      status: 'completed',
      content: [
        {
          type: 'output_text',
          text: 'done',
          annotations: [],
        },
      ],
    },
  ];
}

const servers: FakeOpenRouter[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.stop();
  }
});

/**
 * A harness on `storage`. With `sendSteer`, its `lookup` tool sends a steer into the
 * turn on its first run — the way a user types while the agent works. With `next-turn` it
 * sends the same message as one for the next turn.
 */
function harnessOver(
  storage: StorageAdapter,
  server: FakeOpenRouter,
  sendSteer: boolean | 'next-turn',
): AgentHarness {
  let steered = !sendSteer;
  const lookup = tool({
    name: 'lookup',
    description: 'Look something up.',
    input: z.object({
      n: z.number(),
    }),
    output: z.object({
      ok: z.boolean(),
    }),
    execute: async () => {
      if (!steered) {
        steered = true;
        await harness.execute(STEER, {
          threadId: 't',
          messageId: 'steer-1',
          deliveryMode: sendSteer === true ? 'between-rounds' : 'next-turn',
        });
      }
      return {
        ok: true,
      };
    },
  });
  const harness = new AgentHarness({
    name: 'durable-steer',
    params: {},
    agentGraph: callModel<ContextData, string, string>({
      id: 'agent',
      model: 'test/model',
      tools: [
        lookup,
      ],
    }),
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: server.baseUrl,
    },
    environment: {
      storage: {
        adapter: storage,
      },
    },
  });
  return harness;
}

const send = (
  harness: AgentHarness,
  messageId: string,
  deliveryMode?: ExecuteOptions['deliveryMode'],
): Promise<void> =>
  harness.execute('go', {
    threadId: 't',
    messageId,
    deliveryMode,
  });

function startServer(): FakeOpenRouter {
  const server = startFakeOpenRouter(lookingModel);
  servers.push(server);
  return server;
}

function steerCount(server: FakeOpenRouter, round: number): number {
  return JSON.stringify(server.rounds[round]?.input ?? []).split(STEER).length - 1;
}

async function runCutOff(storage: StorageAdapter, server: FakeOpenRouter): Promise<void> {
  const first = harnessOver(storage, server, true);
  await first.execute('go', {
    threadId: 't',
    messageId: 'm-1',
  });
  await expect(
    first.getAgentResponse({
      threadId: 't',
    }),
  ).rejects.toThrow();
}

/** Collects `stream` into `into` until an event of type `last`. */
async function collectUntil(
  stream: AsyncIterable<StreamEvent>,
  last: string,
  into: StreamEvent[],
): Promise<void> {
  for await (const event of stream) {
    into.push(event);
    if (event.type === last) {
      return;
    }
  }
}

async function resume(
  storage: StorageAdapter,
  server: FakeOpenRouter,
  options: ExecuteOptions = {},
): Promise<{
  text: string;
  events: StreamEvent[];
}> {
  const next = harnessOver(storage, server, false);
  const events: StreamEvent[] = [];
  const watching = collectUntil(
    next.getFullStream({
      threadId: 't',
    }),
    'durable-steer:turn_completed',
    events,
  );
  await next.execute('go', {
    ...options,
    threadId: 't',
    messageId: 'm-1',
  });
  const response = await next.getAgentResponse({
    threadId: 't',
  });
  await watching;
  return {
    text: response.text,
    events,
  };
}

function droppedSteers(events: ReadonlyArray<StreamEvent>): unknown[] {
  return events
    .filter((event) => event.type === 'durable-steer:steer_dropped')
    .map((event) => ('data' in event ? event.data : undefined));
}

//#endregion

describe('durable steers', () => {
  it('a steer the cut-off run never recorded is applied by the resumed turn', async () => {
    const server = startServer();
    // Round 1 (request 2) carries the steer and drops, so no record of it lands.
    server.dropAt.add(2);
    const storage = createInMemoryStorage();
    await runCutOff(storage, server);
    const kept = await createSessionStore(storage).load('t');
    expect(kept?.steers?.map((steer) => steer.id)).toEqual([
      'steer-1',
    ]);

    expect((await resume(storage, server)).text).toBe('done');

    // Request 3 is the resumed round 1: round 0 replayed, the steer applied again.
    expect(steerCount(server, 2)).toBe(1);
    expect(steerCount(server, 3)).toBe(1);
    expect((await createSessionStore(storage).load('t'))?.steers ?? []).toEqual([]);
  });

  it('a steer in a recorded round is replayed, not applied twice', async () => {
    const server = startServer();
    // Round 1 applies the steer, runs its tool, and records; round 2 drops.
    server.dropAt.add(3);
    const storage = createInMemoryStorage();
    await runCutOff(storage, server);

    expect((await resume(storage, server)).text).toBe('done');

    // Request 4 is the resumed round 2, built on the replayed rounds.
    expect(steerCount(server, 3)).toBe(1);
    expect(server.rounds[3]?.input).toEqual(server.rounds[2]?.input);
    expect((await createSessionStore(storage).load('t'))?.steers ?? []).toEqual([]);
  });

  it('keeps no steers once the turn finishes', async () => {
    const server = startServer();
    const storage = createInMemoryStorage();
    const harness = harnessOver(storage, server, true);
    await harness.execute('go', {
      threadId: 't',
      messageId: 'm-1',
    });
    expect(
      (
        await harness.getAgentResponse({
          threadId: 't',
        })
      ).text,
    ).toBe('done');
    expect(steerCount(server, 1)).toBe(1);
    expect((await createSessionStore(storage).load('t'))?.steers ?? []).toEqual([]);
  });

  it('a steer of a finished turn is answered from the record when it comes again', async () => {
    const server = startServer();
    const storage = createInMemoryStorage();
    const harness = harnessOver(storage, server, true);
    await send(harness, 'm-1');
    await harness.waitForIdle();
    const rounds = server.rounds.length;
    expect(await messagesThat(harness, 'answered')).toEqual([
      'm-1',
      'steer-1',
    ]);
    const next = harnessOver(storage, server, false);
    await send(next, 'steer-1');
    expect(
      await next.getAgentResponse({
        threadId: 't',
      }),
    ).toMatchObject({
      text: 'done',
      replayed: true,
    });
    expect(server.rounds).toHaveLength(rounds);
  });

  it.each([
    'aborted',
    'interrupted',
  ])('gets no answer when the turn that took it is %s', async (how) => {
    let ended: Promise<unknown> | undefined;
    const end = () =>
      how === 'aborted'
        ? harness.abort({
            threadId: 't',
          })
        : send(harness, 'm-2', 'interrupt');
    const server = startFakeOpenRouter((input) => {
      ended ??= JSON.stringify(input).includes(STEER) ? end() : undefined;
      return lookingModel(input);
    });
    servers.push(server);
    const harness = harnessOver(createInMemoryStorage(), server, true);
    await send(harness, 'm-1');
    await harness.waitForIdle();
    await ended;
    expect(await messagesThat(harness, 'dropped')).toEqual([
      'm-1',
      'steer-1',
    ]);
  });

  it('does not run a taken steer again that comes again as a message while its turn runs', async () => {
    const server = startServer();
    // Round 1 applies the steer and is recorded; round 2 drops.
    server.dropAt.add(3);
    const storage = createInMemoryStorage();
    await runCutOff(storage, server);

    // While the resumed turn runs, the same message comes again, as one for the next turn.
    const next = harnessOver(storage, server, 'next-turn');
    await send(next, 'm-1');
    await next.waitForIdle();
    const { done = [] } = (await createSessionStore(storage).load('t')) ?? {};
    expect(done.map(({ messageIds }) => messageIds.join())).toEqual([
      'm-1',
    ]);
    expect(done[0]?.steers).toEqual([
      'steer-1',
    ]);
  });

  it("a turn resumed with keptSteers: 'drop' drops the kept steer and says so", async () => {
    const server = startServer();
    server.dropAt.add(2);
    const storage = createInMemoryStorage();
    await runCutOff(storage, server);

    const resumed = await resume(storage, server, {
      keptSteers: 'drop',
    });

    expect(resumed.text).toBe('done');
    // Request 3 is the resumed round 1: the steer is not in it.
    expect(steerCount(server, 3)).toBe(0);
    expect(droppedSteers(resumed.events)).toEqual([
      {
        messageId: 'steer-1',
        reason: 'kept_steers',
      },
    ]);
    expect((await createSessionStore(storage).load('t'))?.steers ?? []).toEqual([]);
  });

  it('replays an applied steer without reporting it as dropped', async () => {
    const server = startServer();
    server.dropAt.add(3);
    const storage = createInMemoryStorage();
    await runCutOff(storage, server);

    const resumed = await resume(storage, server, {
      keptSteers: 'drop',
    });

    expect(resumed.text).toBe('done');
    expect(steerCount(server, 3)).toBe(1);
    expect(droppedSteers(resumed.events)).toEqual([]);
  });

  it('keeps the steer and reports no drop when the start write fails without a lease', async () => {
    const server = startServer();
    server.dropAt.add(2);
    const storage = createInMemoryStorage();
    await runCutOff(storage, server);

    const next = harnessOver(
      {
        ...storage,
        set: async (key, value) => {
          if (key === 'session:t') {
            throw new Error('session write failed');
          }
          await storage.set(key, value);
        },
      },
      server,
      false,
    );
    const events: StreamEvent[] = [];
    const watching = collectUntil(
      next.getFullStream({
        threadId: 't',
      }),
      'durable-steer:turn_aborted',
      events,
    );
    await next.execute('go', {
      threadId: 't',
      messageId: 'm-1',
      keptSteers: 'drop',
    });

    await expect(
      next.getAgentResponse({
        threadId: 't',
      }),
    ).rejects.toThrow();
    await watching;
    expect(droppedSteers(events)).toEqual([]);
    expect(server.rounds).toHaveLength(2);
    expect((await resume(storage, server)).text).toBe('done');
    expect(steerCount(server, 2)).toBe(1);
  });

  it("keptSteers: 'apply' is the default", async () => {
    const server = startServer();
    server.dropAt.add(2);
    const storage = createInMemoryStorage();
    await runCutOff(storage, server);

    const resumed = await resume(storage, server, {
      keptSteers: 'apply',
    });

    expect(steerCount(server, 3)).toBe(1);
    expect(droppedSteers(resumed.events)).toEqual([]);
  });
});

describe('getStoredThread', () => {
  it('is undefined for a thread with no record', async () => {
    const harness = harnessOver(createInMemoryStorage(), startServer(), false);
    expect(await harness.getStoredThread('t')).toBeUndefined();
  });

  it('names the cut-off turn of a thread with no history yet', async () => {
    const server = startServer();
    server.dropAt.add(2);
    const storage = createInMemoryStorage();
    await runCutOff(storage, server);

    const stored = await harnessOver(storage, server, false).getStoredThread('t');

    expect(stored?.threadId).toBe('t');
    expect(stored?.hasHistory).toBe(false);
    expect(stored?.turn?.messageIds).toEqual([
      'm-1',
    ]);
    expect(stored?.turn?.threadId).toBe('t');
  });

  it('has history and no turn once a turn finishes', async () => {
    const server = startServer();
    const storage = createInMemoryStorage();
    const harness = harnessOver(storage, server, false);
    await harness.execute('go', {
      threadId: 't',
      messageId: 'm-1',
    });
    await harness.getAgentResponse({
      threadId: 't',
    });

    const response = await harness.getAgentResponse({
      threadId: 't',
    });
    expect(await harness.getStoredThread('t')).toEqual({
      threadId: 't',
      hasHistory: true,
      messages: [
        {
          id: 'm-1',
          status: 'answered',
          text: response.text,
        },
      ],
    });
  });

  it('has history once seeded', async () => {
    const harness = harnessOver(createInMemoryStorage(), startServer(), false);
    harness.seedSessionHistory('t', [
      {
        type: 'message',
        id: 'seed-1',
        role: 'user',
        status: 'completed',
        content: [
          {
            type: 'input_text',
            text: 'earlier',
          },
        ],
      },
    ]);

    expect((await harness.getStoredThread('t'))?.hasHistory).toBe(true);
  });

  it('is undefined on a harness without storage', async () => {
    const harness = new AgentHarness({
      name: 'no-storage',
      params: {},
    });
    expect(await harness.getStoredThread('t')).toBeUndefined();
  });
});
