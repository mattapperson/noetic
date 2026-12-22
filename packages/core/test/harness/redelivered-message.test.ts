// What becomes of a message delivered again after the turn it belonged to was
// abandoned, aborted, interrupted or finished. See specs/23a-step-level-resume § Sessions.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { CallModelRequest, ContextData, DeliveryMode } from '@noetic-tools/types';
import { callModel, runCode } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { sleep, textOnlyResponse } from '../_helpers';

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
  return message.content.map((part) => ('text' in part ? part.text : '')).join('');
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
    await expect(next.getAgentResponse(scope)).rejects.toThrow('cancelled');
    expect(heard).toEqual([]);
    expect((await next.getStoredThread('t'))?.turn).toBeUndefined();
    expect(await next.wake()).toEqual([]);
    expect(await answerTo(next, 'go')).toBe('re: go');
  });

  it('a redelivery that reaches a crashed turn another host aborted ends it, and the next one runs', async () => {
    const disk = await crashedOnGo(() =>
      createInMemoryStorage({
        swap: true,
      }),
    );
    const heard: string[] = [];
    const next = host(disk, answers, heard);
    await next.abort(scope);
    await expect(answerTo(next, 'go')).rejects.toThrow('cancelled');
    expect(heard).toEqual([]);
    expect(await answerTo(next, 'go')).toBe('re: go');
  });
});
