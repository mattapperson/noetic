// The agent of a path that lost a race answers its cancel after the turn is over and its
// lease handed back. It is still this harness's, unless another host took the turn.
// See specs/27-acp-agent-steps § Session reuse and lifetime.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { AcpAgent, AcpKeepAlive, ContextData } from '@noetic-tools/types';
import { inParallel } from '../../src/builders/control-flow-builders';
import { runCode, step } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { leaseKey } from '../../src/runtime/durable/turn-lease';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { makeMessage, sleep } from '../_helpers';

//#region Fixtures

const scope = {
  threadId: 't',
};

/** One agent that works on its first prompt until `answer`, and answers any later one at once. */
class Loser {
  readonly prompted = Promise.withResolvers<void>();
  readonly cancelled = Promise.withResolvers<void>();
  readonly answer = Promise.withResolvers<void>();
  /** What was done with each connection, in order. */
  readonly ended: string[] = [];
  connects = 0;
  private prompts = 0;

  readonly agent: AcpAgent = {
    specificationVersion: 'acp-v1',
    agentId: 'loser',
    connect: async () => {
      this.connects += 1;
      let closed = false;
      const end = (how: string) => async (): Promise<void> => {
        if (!closed) {
          closed = true;
          this.ended.push(how);
        }
      };
      const session = {
        sessionId: `session-${this.connects}`,
        availableCommands: [],
        prompt: ({ signal }: { signal?: AbortSignal }) => this.prompt(signal),
        async cancel() {},
        async setMode() {},
        async setModel() {},
      };
      return {
        agentCapabilities: {},
        authMethods: [],
        protocolVersion: 1,
        get closed() {
          return closed;
        },
        fingerprintFor: () => 'same',
        reattach: {
          kind: 'test-keeper',
          address: 'loser',
        },
        async authenticate() {},
        newSession: async () => session,
        loadSession: async () => session,
        close: end('closed'),
        detach: end('detached'),
      };
    },
  };

  private async prompt(signal: AbortSignal | undefined) {
    this.prompts += 1;
    if (this.prompts > 1) {
      return {
        stopReason: 'end_turn' as const,
        items: [
          makeMessage('assistant', 'again'),
        ],
        text: 'again',
      };
    }
    this.prompted.resolve();
    signal?.addEventListener('abort', () => this.cancelled.resolve());
    await this.answer.promise;
    return {
      stopReason: 'cancelled' as const,
      items: [],
      text: '',
    };
  }
}

function hostOn(
  storage: StorageAdapter,
  loser: Loser,
  {
    keepAlive,
    reuse,
    after = async () => undefined,
  }: {
    keepAlive: AcpKeepAlive;
    reuse?: string;
    /** What the turn does once the race is decided. */
    after?: () => Promise<void>;
  },
): AgentHarness {
  let turns = 0;
  return new AgentHarness({
    name: 'race',
    params: {},
    agentGraph: [
      inParallel<ContextData, string, string>({
        id: 'race',
        mode: 'race',
        paths: [
          step.acpAgent<ContextData, string, string>({
            id: 'code',
            agent: loser.agent,
            prompt: 'Work.',
            session: {
              keepAlive,
              reuse,
            },
          }),
          runCode<ContextData, string, string>({
            id: 'rival',
            execute: async (_input, ctx) => {
              turns += 1;
              if (turns === 1) {
                await loser.prompted.promise;
                return 'won';
              }
              while (!ctx.aborted) {
                await sleep(1);
              }
              return 'lost';
            },
          }),
        ],
      }),
      runCode<ContextData, string, string>({
        id: 'after',
        execute: async (input) => {
          await after();
          return input;
        },
      }),
    ],
    environment: {
      storage: {
        adapter: storage,
        lease: {
          ttlMs: 200,
          waitMs: 1e3,
        },
      },
    },
  });
}

function storageWithSwap(): StorageAdapter {
  return createInMemoryStorage({
    swap: true,
  });
}

async function takeOver(storage: StorageAdapter): Promise<void> {
  const lease = await storage.get<{
    term: number;
  }>(leaseKey(scope.threadId));
  assert(lease);
  await storage.set(leaseKey(scope.threadId), {
    ...lease,
    id: 'other',
    term: lease.term + 1,
    holder: 'other',
    heldUntil: Date.now() + 6e4,
  });
}

async function contentsOf(storage: StorageAdapter): Promise<Record<string, unknown>> {
  const keys = (await storage.list('')).sort();
  return Object.fromEntries(
    await Promise.all(
      keys.map(async (key) => [
        key,
        structuredClone(await storage.get(key)),
      ]),
    ),
  );
}

/** Run a turn whose agent loses the race, up to where the agent still winds down. */
async function decide(host: AgentHarness, loser: Loser): Promise<void> {
  await host.execute('go', scope);
  expect((await host.getAgentResponse(scope)).text).toBe('won');
  await loser.cancelled.promise;
  // The turn is over; let it hand its lease back.
  await sleep(20);
}

//#endregion

describe('the agent of a path that lost a race, answering after the turn', () => {
  it.each([
    [
      'harness',
      [],
    ],
    [
      'run',
      [
        'closed',
      ],
    ],
    [
      'step',
      [
        'closed',
      ],
    ],
  ] as const)("is stopped at the latest by close() (keepAlive: '%s')", async (keepAlive, before) => {
    const loser = new Loser();
    const host = hostOn(storageWithSwap(), loser, {
      keepAlive,
    });
    await decide(host, loser);
    loser.answer.resolve();
    await sleep(20);
    expect(loser.ended).toEqual([
      ...before,
    ]);
    await host.close();
    expect(loser.ended).toEqual([
      'closed',
    ]);
  });

  it('writes nothing, whoever has the thread by then', async () => {
    const storage = storageWithSwap();
    const loser = new Loser();
    const host = hostOn(storage, loser, {
      keepAlive: 'harness',
    });
    await decide(host, loser);
    await takeOver(storage);
    const before = await contentsOf(storage);
    loser.answer.resolve();
    await sleep(20);
    expect(await contentsOf(storage)).toEqual(before);
    // The turn was over before the other host came, so the agent is nobody else's.
    expect(loser.ended).toEqual([]);
    await host.close();
    expect(loser.ended).toEqual([
      'closed',
    ]);
  });

  it('serves the next turn that asks for its session', async () => {
    const loser = new Loser();
    const host = hostOn(storageWithSwap(), loser, {
      keepAlive: 'harness',
      reuse: 'k',
    });
    await decide(host, loser);
    loser.answer.resolve();
    await sleep(20);
    await host.execute('next', scope);
    expect((await host.getAgentResponse(scope)).text).toBe('again');
    expect(loser.connects).toBe(1);
    await host.close();
    expect(loser.ended).toEqual([
      'closed',
    ]);
  });

  it('is left to the host that took the turn after the race was decided', async () => {
    const storage = storageWithSwap();
    const loser = new Loser();
    const decided = Promise.withResolvers<void>();
    const taken = Promise.withResolvers<void>();
    const host = hostOn(storage, loser, {
      keepAlive: 'harness',
      after: async () => {
        decided.resolve();
        await taken.promise;
      },
    });
    await host.execute('go', scope);
    const ended = host.getAgentResponse(scope).catch(() => undefined);
    await decided.promise;
    await takeOver(storage);
    taken.resolve();
    await ended;
    await sleep(20);
    loser.answer.resolve();
    await sleep(20);
    expect(loser.ended).toEqual([
      'detached',
    ]);
    await host.close();
    expect(loser.ended).toEqual([
      'detached',
    ]);
  });
});
