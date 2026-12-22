// The ACP agent a cut-off turn left running is stopped once that turn is dropped for
// good, and left alone while the turn may resume.
// See specs/27-acp-agent-steps § A local agent outlives its host.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type {
  AcpAgent,
  AcpReattachHandle,
  AcpSession,
  AcpSessionPolicy,
  Context,
  ContextData,
  DeliveryMode,
  SubprocessAdapter,
} from '@noetic-tools/types';
import { createInMemorySubprocessAdapter } from '../../src/adapters/in-memory-subprocess-adapter';
import { runCode, step } from '../../src/builders/step-builders';
import { AgentHarness } from '../../src/harness/agent-harness';
import { leaseKey } from '../../src/runtime/durable/turn-lease';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { makeMessage, sleep } from '../_helpers';

//#region Fixtures

const TTL = 150;
const HANDLE = {
  kind: 'test-keeper',
  address: 'left-agent',
};
const scope = {
  threadId: 't',
};

/** What the hosts did to the agents, as the machine the agents run on sees it. */
interface Machine {
  readonly stopped: AcpReattachHandle[];
  readonly reattached: AcpReattachHandle[];
  /** What becomes of a host that connects to stop an agent. Default: it gets through. */
  answer?: () => Promise<void>;
}

function adapterOn(machine: Machine): SubprocessAdapter {
  return createInMemorySubprocessAdapter({
    open: async () => ({
      reach: async (bridge) => bridge,
      launch: async () => {
        throw new Error('launches nothing');
      },
      spawn: async () => {
        throw new Error('spawns nothing');
      },
      attach: async (handle) => {
        await machine.answer?.();
        return {
          readable: new ReadableStream<Uint8Array>(),
          writable: new WritableStream<Uint8Array>(),
          close: async () => {
            machine.stopped.push(handle);
          },
        };
      },
      close: async () => undefined,
    }),
  });
}

/** An agent that answers at once, or, given `prompted`, says so and works on its first prompt until it is cancelled. */
function agentOn(machine: Machine, prompted?: () => void): AcpAgent {
  let first = prompted !== undefined;
  const session = (reattached: boolean): AcpSession => ({
    sessionId: 'left-session',
    availableCommands: [],
    async prompt({ signal }) {
      if (first) {
        first = false;
        prompted?.();
        await new Promise((resolve) => signal?.addEventListener('abort', resolve));
        return {
          stopReason: 'cancelled',
          items: [],
          text: '',
        };
      }
      return {
        stopReason: 'end_turn',
        items: [
          makeMessage('assistant', 'done'),
        ],
        text: 'done',
      };
    },
    ...(reattached
      ? {
          resumeTurn: async ({ promptId }) => ({
            stopReason: 'end_turn',
            items: [
              makeMessage('assistant', 'collected'),
            ],
            text: 'collected',
            promptId,
          }),
        }
      : {}),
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
        newSession: async () => session(false),
        loadSession: async () => session(false),
        attachSession: async () => session(true),
        async close() {},
        async detach() {},
      };
    },
  };
}

function hostOn(
  storage: StorageAdapter,
  machine: Machine,
  opts: {
    prompted?: () => void;
    session?: AcpSessionPolicy;
    before?: (ctx: Context) => Promise<void>;
  } = {},
): AgentHarness {
  return new AgentHarness({
    name: 'left',
    params: {},
    agentGraph: [
      runCode<ContextData, string, string>({
        id: 'before',
        durable: false,
        execute: async (input, ctx) => {
          await opts.before?.(ctx);
          return input;
        },
      }),
      step.acpAgent<ContextData, string, string>({
        id: 'code',
        agent: agentOn(machine, opts.prompted),
        prompt: 'Work.',
        session: opts.session,
      }),
    ],
    environment: {
      subprocess: adapterOn(machine),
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

function newMachine(answer?: () => Promise<void>): Machine {
  return {
    stopped: [],
    reattached: [],
    answer,
  };
}

function send(harness: AgentHarness, text: string, deliveryMode?: DeliveryMode): Promise<void> {
  return harness.execute(text, {
    ...scope,
    messageId: text,
    deliveryMode,
  });
}

/** The disk of a host that died while its agent worked on `go`. */
async function crashedOnGo(swap = true): Promise<StorageAdapter> {
  const storage = createInMemoryStorage({
    swap,
  });
  const prompted = Promise.withResolvers<void>();
  const dying = hostOn(storage, newMachine(), {
    prompted: prompted.resolve,
  });
  await send(dying, 'go');
  await prompted.promise;
  const disk = createInMemoryStorage({
    swap,
  });
  for (const key of await storage.list('')) {
    await disk.set(key, structuredClone(await storage.get(key)));
  }
  return disk;
}

/** Mark the disk's turn stuck, as a host with another flow version leaves it. */
async function stick(disk: StorageAdapter): Promise<void> {
  const row = await disk.get<{
    turn: object;
  }>('session:t');
  assert(row);
  await disk.set('session:t', {
    ...row,
    turn: {
      ...row.turn,
      stuck: {
        path: 'code',
        from: '1',
        to: '2',
      },
    },
  });
}

//#endregion

describe('the agent a crashed turn left running', () => {
  for (const mode of [
    'next-turn',
    'interrupt',
  ] as const) {
    it(`is stopped when a different message (${mode}) abandons the turn`, async () => {
      const machine = newMachine();
      const next = hostOn(await crashedOnGo(), machine);
      await send(next, 'z', mode);
      expect((await next.getAgentResponse(scope)).text).toBe('done');
      await next.close();
      expect(machine).toMatchObject({
        stopped: [
          HANDLE,
        ],
        reattached: [],
      });
    });
  }

  for (const action of [
    'abandon',
    'restart',
  ] as const) {
    it(`is stopped when the turn is settled with '${action}'`, async () => {
      const disk = await crashedOnGo();
      await stick(disk);
      await sleep(TTL + 20);
      const machine = newMachine();
      const next = hostOn(disk, machine);
      await next.execute(
        {
          type: 'noetic:decision',
          action,
        },
        scope,
      );
      if (action === 'restart') {
        expect((await next.getAgentResponse(scope)).text).toBe('done');
      }
      await next.close();
      expect(machine.stopped).toEqual([
        HANDLE,
      ]);
    });
  }

  it('is stopped by an abort at once when nobody holds the turn', async () => {
    const disk = await crashedOnGo();
    await sleep(TTL + 20);
    const machine = newMachine();
    const next = hostOn(disk, machine);
    await next.abort(scope);
    await next.close();
    expect(machine.stopped).toEqual([
      HANDLE,
    ]);
  });

  it('is stopped by the wake that ends an aborted turn when the abort could not tell', async () => {
    const machine = newMachine();
    const next = hostOn(await crashedOnGo(), machine);
    // The dead host's lease still runs: for all this host knows, the turn does too.
    await next.abort(scope);
    await sleep(10);
    expect(machine.stopped).toEqual([]);
    await sleep(TTL);
    await next.wake();
    await expect(next.getAgentResponse(scope)).rejects.toThrow('cancelled');
    await next.close();
    expect(machine).toMatchObject({
      stopped: [
        HANDLE,
      ],
      reattached: [],
    });
  });

  it('is stopped when the resumed turn is interrupted before it got back to the agent', async () => {
    const machine = newMachine();
    const resumed = Promise.withResolvers<void>();
    let holding = true;
    const next = hostOn(await crashedOnGo(), machine, {
      before: async (ctx) => {
        if (!holding) {
          return;
        }
        holding = false;
        resumed.resolve();
        while (!ctx.aborted) {
          await sleep(1);
        }
        throw new Error('stopped');
      },
    });
    await send(next, 'go');
    const interrupted = next.getAgentResponse(scope).catch(() => 'interrupted');
    await resumed.promise;
    await send(next, 'z', 'interrupt');
    expect(await interrupted).toBe('interrupted');
    await next.getAgentResponse(scope);
    await next.close();
    expect(machine).toMatchObject({
      stopped: [
        HANDLE,
      ],
      reattached: [],
    });
  });

  it.each([
    true,
    false,
  ])('is stopped when the thread is forgotten (storage with swap: %p)', async (swap) => {
    const machine = newMachine();
    const next = hostOn(await crashedOnGo(swap), machine);
    await next.forget(scope, {
      waitMs: TTL * 5,
    });
    await next.close();
    expect(machine.stopped).toEqual([
      HANDLE,
    ]);
  });

  it('is left alone, and collected, when the turn resumes', async () => {
    const machine = newMachine();
    const next = hostOn(await crashedOnGo(), machine);
    await send(next, 'go');
    expect((await next.getAgentResponse(scope)).text).toBe('collected');
    await next.close();
    expect(machine).toMatchObject({
      stopped: [],
      reattached: [
        HANDLE,
      ],
    });
  });

  it('is left alone when this harness holds its session itself', async () => {
    const machine = newMachine();
    const prompted = Promise.withResolvers<void>();
    const harness = hostOn(
      createInMemoryStorage({
        swap: true,
      }),
      machine,
      {
        prompted: prompted.resolve,
        session: {
          keepAlive: 'harness',
        },
      },
    );
    await send(harness, 'go');
    const ended = harness.getAgentResponse(scope).catch(() => undefined);
    await prompted.promise;
    await send(harness, 'z', 'interrupt');
    await ended;
    expect((await harness.getAgentResponse(scope)).text).toBe('done');
    await harness.close();
    expect(machine.stopped).toEqual([]);
  });

  it('is left alone when another host took the thread as the turn was dropped', async () => {
    const disk = await crashedOnGo();
    const { swap } = disk;
    assert(swap);
    const machine = newMachine();
    const next = hostOn(
      {
        ...disk,
        async swap(key, prev, value) {
          const landed = await swap(key, prev, value);
          if (landed && key === 'session:t' && !JSON.stringify(value).includes('"turn"')) {
            const lease = await disk.get<{
              term: number;
            }>(leaseKey('t'));
            assert(lease);
            await disk.set(leaseKey('t'), {
              ...lease,
              holder: 'another host',
              term: lease.term + 1,
              heldUntil: Date.now() + 1e4,
            });
          }
          return landed;
        },
      },
      machine,
    );
    await send(next, 'z');
    await next.getAgentResponse(scope).catch(() => undefined);
    await next.close();
    expect((await disk.get<object>('session:t')) ?? {}).not.toHaveProperty('turn');
    expect(machine.stopped).toEqual([]);
  });

  it('delays nothing when it cannot be reached', async () => {
    const gone = newMachine(async () => {
      throw new Error('its keeper is gone');
    });
    const next = hostOn(await crashedOnGo(), gone);
    await send(next, 'z');
    expect((await next.getAgentResponse(scope)).text).toBe('done');
    await next.close();

    const silence = Promise.withResolvers<void>();
    const silent = newMachine(() => silence.promise);
    const other = hostOn(await crashedOnGo(), silent);
    await send(other, 'z');
    // The keeper has not answered, and the turn is over.
    expect((await other.getAgentResponse(scope)).text).toBe('done');
    expect(silent.stopped).toEqual([]);
    silence.resolve();
    await other.close();
    expect(silent.stopped).toEqual([
      HANDLE,
    ]);
  });
});
