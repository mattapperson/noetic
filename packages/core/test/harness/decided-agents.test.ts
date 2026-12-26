// The agent a crashed turn left running, when somebody decided about the turn: it goes with
// a turn that is given up, and never with one that goes on. See specs/23-durable-execution
// § Versions and specs/27-acp-agent-steps.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type {
  AcpAgent,
  AcpReattachHandle,
  AcpSession,
  ContextData,
  DecisionItem,
} from '@noetic-tools/types';
import { createInMemorySubprocessAdapter } from '../../src/adapters/in-memory-subprocess-adapter';
import { step } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { makeMessage } from '../_helpers';

//#region Fixtures

/** Longer than any test, so a busy machine cannot cost a host its lease. */
const TTL = 6e5;
const RECORD = 'session:t';
const LEASE = 'turn-lease:t';
const HANDLE: AcpReattachHandle = {
  kind: 'keeper',
  address: 'left-agent',
};
const scope = {
  threadId: 't',
};

/** What became of the agent, and the prompts new sessions were given. */
interface Machine {
  readonly stopped: AcpReattachHandle[];
  readonly reattached: AcpReattachHandle[];
  readonly prompts: string[];
}

function newMachine(): Machine {
  return {
    stopped: [],
    reattached: [],
    prompts: [],
  };
}

function agentOn(machine: Machine, prompted?: () => void): AcpAgent {
  const answer = (text: string) => ({
    stopReason: 'end_turn' as const,
    items: [
      makeMessage('assistant', text),
    ],
    text,
  });
  const session = (): AcpSession => ({
    sessionId: 'left-session',
    availableCommands: [],
    async prompt({ content }) {
      machine.prompts.push(JSON.stringify(content));
      if (prompted) {
        prompted();
        await new Promise<never>(() => {});
      }
      return answer('done');
    },
    async cancel() {},
    async setMode() {},
    async setModel() {},
  });
  return {
    specificationVersion: 'acp-v1',
    agentId: 'left',
    async connect({ reattach }) {
      if (reattach) {
        machine.reattached.push(reattach);
      }
      return {
        agentCapabilities: {},
        authMethods: [],
        protocolVersion: 1,
        fingerprintFor: () => 'same',
        reattach: HANDLE,
        async authenticate() {},
        newSession: async () => session(),
        loadSession: async () => session(),
        attachSession: async () => ({
          ...session(),
          resumeTurn: async ({ promptId }) => ({
            ...answer('collected'),
            promptId,
          }),
        }),
        async close() {},
        async detach() {},
      };
    },
  };
}

function hostOn(storage: StorageAdapter, machine: Machine, prompted?: () => void): AgentHarness {
  return new AgentHarness({
    name: 'decided',
    params: {},
    agentGraph: step.acpAgent<ContextData, string, string>({
      id: 'code',
      agent: agentOn(machine, prompted),
      prompt: ({ itemLog }) => JSON.stringify(itemLog.items),
    }),
    environment: {
      subprocess: createInMemorySubprocessAdapter({
        open: async () => ({
          reach: async (bridge) => bridge,
          launch: async () => {
            throw new Error('launches nothing');
          },
          spawn: async () => {
            throw new Error('spawns nothing');
          },
          attach: async (handle) => ({
            readable: new ReadableStream<Uint8Array>(),
            writable: new WritableStream<Uint8Array>(),
            close: async () => {
              machine.stopped.push(handle);
            },
          }),
          close: async () => undefined,
        }),
      }),
      storage: {
        adapter: storage,
        lease: {
          ttlMs: TTL,
          waitMs: TTL * 5,
        },
      },
    },
  });
}

type StoredTurn = Record<string, unknown>;

async function changeTurn(
  disk: StorageAdapter,
  change: (turn: StoredTurn) => StoredTurn,
  steers: unknown[] = [],
): Promise<void> {
  const row = await disk.get<{
    turn: StoredTurn;
  }>(RECORD);
  assert(row);
  await disk.set(RECORD, {
    ...row,
    turn: change(row.turn),
    steers,
  });
}

/** The disk of a host that died while its agent worked on `go`, once its lease is over. */
async function crashedOnGo(): Promise<StorageAdapter> {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const prompted = Promise.withResolvers<void>();
  const dying = hostOn(storage, newMachine(), prompted.resolve);
  await dying.execute('go', {
    ...scope,
    messageId: 'go',
  });
  await prompted.promise;
  const disk = createInMemoryStorage({
    swap: true,
  });
  for (const key of await storage.list('')) {
    await disk.set(key, structuredClone(await storage.get(key)));
  }
  const lease = await disk.get<Record<string, unknown>>(LEASE);
  assert(lease);
  await disk.set(LEASE, {
    ...lease,
    heldUntil: 0,
  });
  return disk;
}

/** As a host with another flow version leaves the turn, with `kept` waiting behind it. */
async function stuckOnGo(kept: string[] = []): Promise<StorageAdapter> {
  const disk = await crashedOnGo();
  await changeTurn(
    disk,
    (turn) => ({
      ...turn,
      stuck: {
        path: 'code',
        from: '1',
        to: '2',
      },
    }),
    kept.map((id) => ({
      id,
      input: id,
      deliveryMode: 'next-turn',
      enqueuedAt: 1,
    })),
  );
  return disk;
}

function settle(action: 'continue' | 'restart' | 'abandon', text?: string) {
  const decision: DecisionItem = {
    type: 'noetic:decision',
    action,
  };
  return [
    decision,
    ...(text === undefined
      ? []
      : [
          makeMessage('user', text),
        ]),
  ];
}

async function finish(harness: AgentHarness): Promise<void> {
  await harness.waitForIdle();
  await harness.close();
}

//#endregion

describe('the agent of a turn that was decided about', () => {
  it('is collected, not stopped, when a message comes with the decision to go on', async () => {
    const disk = await stuckOnGo();
    const machine = newMachine();
    const next = hostOn(disk, machine);
    await next.execute(settle('continue', 'hurry'), {
      ...scope,
      messageId: 'hurry',
    });
    await finish(next);
    expect(machine.reattached).toEqual([
      HANDLE,
    ]);
    expect(machine.stopped).toEqual([]);
    expect(machine.prompts.join()).toContain('hurry');
  });

  it('leaves the message that came with the decision to the next host when this one loses the thread', async () => {
    const disk = await stuckOnGo();
    const machine = newMachine();
    let isTaken = false;
    const next = hostOn(
      {
        ...disk,
        async get<T>(key: string): Promise<T | null> {
          // Another host takes the thread as the agent is collected, and dies.
          if (machine.reattached.length > 0 && !isTaken) {
            isTaken = true;
            await disk.set(LEASE, {
              term: 99,
              holder: 'elsewhere',
              heldUntil: 0,
            });
          }
          return disk.get<T>(key);
        },
      },
      machine,
    );
    await next.execute(settle('continue', 'hurry'), {
      ...scope,
      messageId: 'hurry',
    });
    await finish(next);
    expect(isTaken).toBe(true);
    expect(machine.prompts).toEqual([]);
    const later = newMachine();
    const other = hostOn(disk, later);
    await other.wake(scope);
    await finish(other);
    expect(later.prompts).toHaveLength(1);
    expect(later.prompts.join()).toContain('hurry');
  });

  it('is collected, not stopped, when a message comes before the decision is acted on', async () => {
    const disk = await crashedOnGo();
    await changeTurn(disk, (turn) => ({
      ...turn,
      answerReady: true,
    }));
    const machine = newMachine();
    const next = hostOn(disk, machine);
    await next.execute('z', scope);
    await finish(next);
    expect(machine.reattached).toEqual([
      HANDLE,
    ]);
    expect(machine.stopped).toEqual([]);
    expect(machine.prompts.join()).toContain('z');
  });

  it('is stopped when the turn is abandoned, and what was kept behind the turn runs', async () => {
    const machine = newMachine();
    const next = hostOn(
      await stuckOnGo([
        'kept',
      ]),
      machine,
    );
    await next.execute(settle('abandon', 'later'), scope);
    await finish(next);
    expect(machine.stopped).toEqual([
      HANDLE,
    ]);
    expect(machine.reattached).toEqual([]);
    const prompts = machine.prompts.join();
    expect(prompts).toContain('kept');
    expect(prompts).toContain('later');
  });

  it('is left alone by a restart that another host was ahead of', async () => {
    const disk = await stuckOnGo();
    const machine = newMachine();
    let isSettled = false;
    const next = hostOn(
      {
        ...disk,
        // The other host's decision lands just before this one would.
        async swap(key, prev, value) {
          if (key === RECORD && !isSettled) {
            isSettled = true;
            await changeTurn(disk, ({ stuck: _stuck, ...turn }) => ({
              ...turn,
              answerReady: true,
            }));
          }
          return (await disk.swap?.(key, prev, value)) ?? false;
        },
      },
      machine,
    );
    await expect(next.execute(settle('restart'), scope)).rejects.toThrow('no stuck turn');
    await next.close();
    expect(isSettled).toBe(true);
    expect(machine.stopped).toEqual([]);
  });
});
