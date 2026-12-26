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
import { AcpConnectError } from '@noetic-tools/types';
import { z } from 'zod';
import { createInMemorySubprocessAdapter } from '../../src/adapters/in-memory-subprocess-adapter';
import { inParallel } from '../../src/builders/control-flow-builders';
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
const BegunSchema = z.object({
  turn: z.object({
    messageIds: z.array(z.string()),
  }),
});

/** What the hosts did to the agents, as the machine the agents run on sees it. */
interface Machine {
  readonly stopped: AcpReattachHandle[];
  readonly reattached: AcpReattachHandle[];
  /** What becomes of a host that connects to stop an agent. Default: it gets through. */
  answer?: () => Promise<void>;
  /** What the hosts did with the connections they reattached. */
  readonly ended: Array<'closed' | 'detached'>;
  /** What the hosts did with the connections they opened afresh. */
  readonly launched: Array<'closed' | 'detached'>;
  /** Holds the agent's answer to a cancel until it resolves. */
  cancelling?: Promise<void>;
  /** Holds a host that reattaches until it resolves. */
  reattaching?: Promise<void>;
  /** Set while no host can reach the machine. */
  unreachable?: boolean;
  /** Set while a host's link only dials: it gives up when aborted, with nothing said to the agent. */
  dialling?: boolean;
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
        await machine.cancelling;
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
    async connect({ reattach, signal }) {
      if (reattach && machine.dialling) {
        await new Promise((resolve) => signal?.addEventListener('abort', resolve));
        throw new AcpConnectError({
          agentId: 'left',
          message: 'aborted before it opened',
        });
      }
      if (reattach) {
        if (machine.unreachable) {
          throw new AcpConnectError({
            agentId: 'left',
            message: 'cannot be reached',
          });
        }
        machine.reattached.push(reattach);
        await machine.reattaching;
      }
      const end = (how: 'closed' | 'detached') => async (): Promise<void> => {
        (reattach ? machine.ended : machine.launched).push(how);
      };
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
        close: end('closed'),
        detach: end('detached'),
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
    /** How often a turn may be cut before it fails. */
    attempts?: number;
    /** A path beside the agent's, in a race with it. */
    rival?: () => Promise<string>;
  } = {},
): AgentHarness {
  const { rival } = opts;
  const code = step.acpAgent<ContextData, string, string>({
    id: 'code',
    agent: agentOn(machine, opts.prompted),
    prompt: 'Work.',
    session: opts.session,
  });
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
      rival
        ? inParallel<ContextData, string, string>({
            id: 'race',
            mode: 'race',
            paths: [
              code,
              runCode<ContextData, string, string>({
                id: 'rival',
                execute: rival,
              }),
            ],
          })
        : code,
    ],
    environment: {
      subprocess: adapterOn(machine),
      storage: {
        adapter: storage,
        lease: {
          ttlMs: TTL,
          waitMs: TTL * 5,
          cut: {
            attempts: opts.attempts,
          },
        },
      },
    },
  });
}

function newMachine(answer?: () => Promise<void>): Machine {
  return {
    stopped: [],
    reattached: [],
    ended: [],
    launched: [],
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

/** What is on `storage` now, for a host that starts after this one died. */
async function copyOf(storage: StorageAdapter, swap = true): Promise<StorageAdapter> {
  const disk = createInMemoryStorage({
    swap,
  });
  for (const key of await storage.list('')) {
    await disk.set(key, structuredClone(await storage.get(key)));
  }
  return disk;
}

/** The disk of a host that died while its agent worked on `go`. */
async function crashedOnGo(swap = true, session?: AcpSessionPolicy): Promise<StorageAdapter> {
  const storage = createInMemoryStorage({
    swap,
  });
  const prompted = Promise.withResolvers<void>();
  const dying = hostOn(storage, newMachine(), {
    prompted: prompted.resolve,
    session,
  });
  await send(dying, 'go');
  await prompted.promise;
  return await copyOf(storage, swap);
}

/** The messages of the turn on a thread's `record`. */
function messagesOfTurn(record: unknown): string[] {
  const { turn } = BegunSchema.safeParse(record).data ?? {};
  return turn?.messageIds ?? [];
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

  it('is left alone when the turn fails for good, and collected when its message comes again', async () => {
    const disk = await crashedOnGo();
    const machine = newMachine();
    machine.unreachable = true;
    const failing = hostOn(disk, machine, {
      attempts: 0,
    });
    await send(failing, 'go');
    await expect(failing.getAgentResponse(scope)).rejects.toThrow();
    await failing.close();
    expect(machine.stopped).toEqual([]);

    machine.unreachable = false;
    const next = hostOn(disk, machine);
    await send(next, 'go');
    expect((await next.getAgentResponse(scope)).text).toBe('collected');
    await next.close();
    expect(machine.stopped).toEqual([]);
  });

  it('is left running for another host when the harness closes while it reattaches', async () => {
    const disk = await crashedOnGo();
    const machine = newMachine();
    const attached = Promise.withResolvers<void>();
    machine.reattaching = attached.promise;
    const closing = hostOn(disk, machine);
    await send(closing, 'go');
    while (machine.reattached.length === 0) {
      await sleep(5);
    }
    const closed = closing.close();
    await sleep(20);
    attached.resolve();
    await closed;
    expect(machine).toMatchObject({
      stopped: [],
      ended: [
        'detached',
      ],
      reattached: [
        HANDLE,
      ],
    });

    const next = hostOn(disk, machine);
    await send(next, 'go');
    expect((await next.getAgentResponse(scope)).text).toBe('collected');
    await next.close();
  });

  it.each([
    true,
    false,
  ])('is left alone by a message queued behind its turn as the harness closes (storage with swap: %p)', async (swap) => {
    const disk = await crashedOnGo(swap);
    const machine = newMachine();
    const attached = Promise.withResolvers<void>();
    machine.reattaching = attached.promise;
    const closing = hostOn(disk, machine);
    await send(closing, 'go');
    while (machine.reattached.length === 0) {
      await sleep(5);
    }
    await send(closing, 'z');
    const closed = closing.close();
    await sleep(20);
    attached.resolve();
    await closed;
    await sleep(100);
    expect(machine.stopped).toEqual([]);

    const next = hostOn(disk, machine);
    await send(next, 'go');
    // With `swap`, `z` was kept and is answered right after.
    expect((await next.getAgentResponse(scope)).text).toBe(swap ? 'done' : 'collected');
    expect(machine).toMatchObject({
      stopped: [],
      reattached: [
        HANDLE,
        HANDLE,
      ],
    });
    await next.close();
  });

  it('is left alone, and its turn to another host, when the harness closes before it reattaches', async () => {
    const disk = await crashedOnGo();
    const machine = newMachine();
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    let runs = 0;
    const closing = hostOn(disk, machine, {
      before: async () => {
        runs += 1;
        reached.resolve();
        await go.promise;
      },
    });
    await send(closing, 'go');
    await reached.promise;
    await closing.close();
    go.resolve();
    // Longer than a cut turn waits before it is due again: this host leaves it alone.
    await sleep(1.5e3);
    expect(runs).toBe(1);
    expect(machine).toMatchObject({
      stopped: [],
      ended: [],
      reattached: [],
    });

    const next = hostOn(disk, machine);
    await send(next, 'go');
    expect((await next.getAgentResponse(scope)).text).toBe('collected');
    await next.close();
  });

  it('is still known to have the prompt after a host that cannot reach it closed', async () => {
    // A shared session cannot be reattached to.
    const session: AcpSessionPolicy = {
      keepAlive: 'run',
      reuse: 'k',
    };
    const disk = await crashedOnGo(true, session);
    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    const closing = hostOn(disk, newMachine(), {
      session,
      before: async () => {
        reached.resolve();
        await go.promise;
      },
    });
    await send(closing, 'go');
    const ended = closing.getAgentResponse(scope).catch(() => undefined);
    await reached.promise;
    await closing.close();
    go.resolve();
    await ended;

    const next = hostOn(disk, newMachine(), {
      session,
    });
    await send(next, 'go');
    // Not prompted again: what the agent did with the prompt is unknown.
    await expect(next.getAgentResponse(scope)).rejects.toMatchObject({
      noeticError: {
        kind: 'acp_outcome_unknown',
      },
    });
    await next.close();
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

  it('is left alone when another host took the thread as the turn was replaced', async () => {
    const disk = await crashedOnGo();
    const { swap } = disk;
    assert(swap);
    const machine = newMachine();
    const next = hostOn(
      {
        ...disk,
        async swap(key, prev, value) {
          const landed = await swap(key, prev, value);
          if (landed && key === 'session:t' && messagesOfTurn(value).includes('z')) {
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
    expect(messagesOfTurn(await disk.get('session:t'))).toEqual([
      'z',
    ]);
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

  it('is stopped by close() when it lost a race and answered after the turn was over', async () => {
    const machine = newMachine();
    const cancelled = Promise.withResolvers<void>();
    machine.cancelling = cancelled.promise;
    const prompted = Promise.withResolvers<void>();
    const host = hostOn(
      createInMemoryStorage({
        swap: true,
      }),
      machine,
      {
        prompted: prompted.resolve,
        session: {
          keepAlive: 'harness',
        },
        rival: async () => {
          await prompted.promise;
          return 'won';
        },
      },
    );
    await send(host, 'go');
    expect((await host.getAgentResponse(scope)).text).toBe('won');
    await host.waitForIdle();
    cancelled.resolve();
    await sleep(50);
    expect(machine.launched).toEqual([]);
    await host.close();
    expect(machine.launched).toEqual([
      'closed',
    ]);
  });

  it('is stopped when its path loses the race before the host has reached it', async () => {
    const won = Promise.withResolvers<string>();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const prompted = Promise.withResolvers<void>();
    const dying = hostOn(storage, newMachine(), {
      prompted: prompted.resolve,
      rival: () => won.promise,
    });
    await send(dying, 'go');
    await prompted.promise;
    const machine = newMachine();
    machine.dialling = true;
    const host = hostOn(await copyOf(storage), machine, {
      rival: async () => {
        await sleep(50);
        return 'won';
      },
    });
    await send(host, 'go');
    expect((await host.getAgentResponse(scope)).text).toBe('won');
    await host.close();
    expect(machine.stopped).toEqual([
      HANDLE,
    ]);
  });

  it('is stopped when another host takes the turn once its result is stored', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const taken = Promise.withResolvers<void>();
    const watched: StorageAdapter = Object.assign(Object.create(storage), {
      swap: async (key: string, prev: unknown, next: unknown) => {
        const swapped = await storage.swap?.(key, prev, next);
        if (key.includes(':ledger:')) {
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
          taken.resolve();
        }
        return swapped;
      },
    });
    const machine = newMachine();
    const host = hostOn(watched, machine);
    await send(host, 'go');
    await taken.promise;
    await host.getAgentResponse(scope).catch(() => undefined);
    // The other host replays the step, and never attaches to its agent.
    expect(machine.launched).toEqual([
      'closed',
    ]);
    await host.close();
  });

  /** Each way a turn can end while its step reattaches, and what becomes of the agent. */
  const endings: Array<{
    name: string;
    end(host: AgentHarness, win: () => void): unknown;
    agent: 'closed' | 'detached';
    hasRival?: true;
  }> = [
    {
      name: 'is aborted',
      end: (host) => host.abort(scope),
      agent: 'closed',
    },
    {
      name: 'is interrupted',
      end: (host) => send(host, 'z', 'interrupt'),
      agent: 'closed',
    },
    {
      name: 'loses a race',
      end: (_host, win) => win(),
      agent: 'closed',
      hasRival: true,
    },
    {
      name: 'is cut off by close()',
      end: (host) => host.close(),
      agent: 'detached',
    },
  ];

  it.each(
    endings.flatMap(({ name, agent, end, hasRival }) =>
      [
        true,
        false,
      ].map(
        (isLate) =>
          [
            `${agent}, answering ${isLate ? 'too late' : 'in time'}, when the turn ${name}`,
            {
              agent,
              end,
              hasRival,
              isLate,
            },
          ] as const,
      ),
    ),
  )(
    'is, while it is reattached, %s',
    async (_name, { agent, end, hasRival, isLate }) => {
      const machine = newMachine();
      const attached = Promise.withResolvers<void>();
      const rival = Promise.withResolvers<string>();
      machine.reattaching = attached.promise;
      const prompted = Promise.withResolvers<void>();
      const storage = createInMemoryStorage({
        swap: true,
      });
      // A path beside the agent's holds the turn, so only the race has one.
      const withRival = hasRival
        ? {
            rival: () => rival.promise,
          }
        : {};
      const dying = hostOn(storage, newMachine(), {
        ...withRival,
        prompted: prompted.resolve,
      });
      await send(dying, 'go');
      await prompted.promise;
      const disk = await copyOf(storage);

      const host = hostOn(disk, machine, withRival);
      await send(host, 'go');
      while (machine.reattached.length === 0) {
        await sleep(5);
      }
      const ended = host.getAgentResponse(scope).catch(() => undefined);
      const ending = Promise.resolve(end(host, () => rival.resolve('won')));
      if (!isLate) {
        await sleep(20);
        attached.resolve();
      }
      // An agent that stays silent holds nobody for much longer than it has to answer.
      await Promise.all([
        ending,
        ended,
      ]);
      attached.resolve();
      await sleep(50);
      expect(machine.ended).toEqual([
        agent,
      ]);
      await host.close();
    },
    15e3,
  );
});
