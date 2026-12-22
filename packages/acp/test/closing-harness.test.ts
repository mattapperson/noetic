/**
 * Closing the harness stops every agent it is still starting and starts none
 * from then on, and what those turns were to do is left for another host
 * (spec 27 § Session reuse and lifetime).
 */

import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as acp from '@agentclientprotocol/sdk';
import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import {
  AgentHarness,
  createInMemoryStorage,
  createInMemorySubprocessAdapter,
  inParallel,
  loop,
  runCode,
  spawn,
  step,
} from '@noetic-tools/core';
import type {
  AcpSessionPolicy,
  Context,
  ContextData,
  ContextLayer,
  Step,
  StorageAdapter,
  SubprocessAdapter,
} from '@noetic-tools/types';
import { createLocalSubprocessAdapter } from '../../platform-node/src/local-subprocess-adapter';
import { customAcpAgent } from '../src/agents';
import { createAcpLoopbackPair } from '../src/transport-loopback';

type TextStep = Step<ContextData, string, string>;
type Flow = (gate: TextStep) => TextStep | TextStep[];

//#region Agent

/** One machine's agent processes: each echoes its prompt, and works on `hold` until it is stopped. */
class Agents {
  readonly prompts: string[] = [];
  launches = 0;
  running = 0;
  /** Holds `session/new` until it resolves. */
  opening?: Promise<void>;

  readonly adapter: SubprocessAdapter = createInMemorySubprocessAdapter({
    open: async () => ({
      reach: async (bridge) => bridge,
      launch: async () => this.launch(),
      spawn: async () => {
        throw new Error('runs no processes');
      },
      close: async () => undefined,
    }),
  });

  private launch() {
    this.launches += 1;
    this.running += 1;
    const pair = createAcpLoopbackPair();
    let isStopped = false;
    const connection = new AgentSideConnection(
      (conn) => this.behaviour(conn),
      ndJsonStream(pair.agent.writable, pair.agent.readable),
    );
    return {
      readable: pair.client.readable,
      writable: pair.client.writable,
      close: async () => {
        void connection;
        if (!isStopped) {
          isStopped = true;
          this.running -= 1;
        }
        await pair.client.close();
      },
    };
  }

  private behaviour(conn: AgentSideConnection): acp.Agent {
    return {
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: {},
      }),
      newSession: async () => {
        await this.opening;
        return {
          sessionId: 'session',
        };
      },
      authenticate: async () => ({}),
      cancel: async () => undefined,
      prompt: async ({ sessionId, prompt }) => {
        const all = prompt.map((block) => (block.type === 'text' ? block.text : '')).join('');
        const text = all.split('\n').at(-1) ?? '';
        this.prompts.push(text);
        if (text === 'hold') {
          await new Promise(() => undefined);
        }
        await conn.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: `did ${text}`,
            },
          },
        });
        return {
          stopReason: 'end_turn',
        };
      },
    };
  }
}

/** The message the turn answers. */
function lastMessage(ctx: Context): string {
  const last = ctx.itemLog.items.findLast(
    (item) => item.type === 'message' && item.role === 'user',
  );
  const parts = last?.type === 'message' && typeof last.content !== 'string' ? last.content : [];
  return parts.map((part) => ('text' in part ? part.text : '')).join('');
}

function agentStep(session?: AcpSessionPolicy, id = 'code'): TextStep {
  return step.acpAgent<ContextData, string, string>({
    id,
    agent: customAcpAgent({
      agentId: 'fake',
      command: 'fake',
    }),
    tools: [],
    prompt: lastMessage,
    session,
  });
}

//#endregion

//#region Harness

const TURN = {
  threadId: 't',
  messageId: 'm',
};

const STEP_FAILED = {
  noeticError: {
    kind: 'step_failed',
  },
};

function harnessOf(
  agentGraph: TextStep | TextStep[],
  adapter: SubprocessAdapter,
  {
    storage,
    contextLayers,
  }: {
    storage?: StorageAdapter;
    contextLayers?: ContextLayer[];
  } = {},
): AgentHarness {
  return new AgentHarness({
    name: 'closing',
    params: {},
    agentGraph,
    contextLayers,
    environment: {
      subprocess: adapter,
      storage: storage && {
        adapter: storage,
      },
    },
  });
}

/** The answer of the thread's turn, or what it failed with. */
function outcomeOf(harness: AgentHarness): Promise<unknown> {
  return harness
    .getAgentResponse({
      threadId: TURN.threadId,
    })
    .then(
      ({ text }) => text,
      (error: unknown) => error,
    );
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i += 1) {
    await Bun.sleep(10);
  }
  expect(condition()).toBe(true);
}

function durable(): StorageAdapter {
  return createInMemoryStorage({
    swap: true,
  });
}

//#endregion

describe('closing the harness while an agent starts', () => {
  const policies: Array<
    [
      string,
      AcpSessionPolicy | undefined,
    ]
  > = [
    [
      'step',
      undefined,
    ],
    [
      'run',
      {
        keepAlive: 'run',
      },
    ],
    [
      'run, reused',
      {
        keepAlive: 'run',
        reuse: 'k',
      },
    ],
    [
      'harness',
      {
        keepAlive: 'harness',
      },
    ],
    [
      'harness, reused',
      {
        keepAlive: 'harness',
        reuse: 'k',
      },
    ],
  ];

  it.each(
    policies,
  )('stops it before close() resolves, and leaves the message to another host (%s)', async (_name, session) => {
    const agents = new Agents();
    const release = Promise.withResolvers<void>();
    agents.opening = release.promise;
    const storage = durable();
    const harness = harnessOf(agentStep(session), agents.adapter, {
      storage,
    });
    await harness.execute('go', TURN);
    const failed = outcomeOf(harness);
    await until(() => agents.running === 1);
    await harness.close();
    expect(agents.running).toBe(0);
    release.resolve();
    expect(await failed).toMatchObject(STEP_FAILED);
    expect(agents.launches).toBe(1);

    const next = harnessOf(agentStep(session), agents.adapter, {
      storage,
    });
    await next.execute('go', TURN);
    expect(await outcomeOf(next)).toBe('did go');
    expect(agents.prompts).toEqual([
      'go',
    ]);
    await next.close();
    expect(agents.running).toBe(0);
  });
});

describe('once the harness has begun to close', () => {
  const both = (mode: 'all' | 'settle'): TextStep => {
    const paths = [
      agentStep(undefined, 'a'),
      agentStep(undefined, 'b'),
    ];
    return mode === 'all'
      ? inParallel<ContextData, string, string>({
          id: 'both',
          mode,
          paths: () => paths,
          merge: (results) => results.join(),
        })
      : inParallel<ContextData, string, string>({
          id: 'both',
          mode,
          paths: () => paths,
          merge: (results) => results.map(({ status }) => status).join(),
        });
  };
  /** Flows whose agent comes after `gate`, and what they answer. */
  const flows: Array<
    [
      string,
      {
        flow: Flow;
        answer: string;
        kind?: 'fork_partial';
      },
    ]
  > = [
    [
      'a later step',
      {
        flow: (gate) => [
          gate,
          agentStep(),
        ],
        answer: 'did go',
      },
    ],
    [
      'a loop that retries',
      {
        flow: (gate) =>
          loop<ContextData, string, string>({
            id: 'again',
            steps: [
              gate,
              agentStep(),
            ],
            maxIterations: 5,
            until: () => ({
              stop: true,
            }),
            onError: () => 'retry',
          }),
        answer: 'did go',
      },
    ],
    [
      'a child run',
      {
        flow: (gate) => [
          gate,
          spawn<ContextData, string, string>({
            id: 'child',
            child: agentStep(),
          }),
        ],
        answer: 'did go',
      },
    ],
    [
      'parallel paths',
      {
        flow: (gate) => [
          gate,
          both('all'),
        ],
        answer: 'did go,did go',
        kind: 'fork_partial',
      },
    ],
    [
      'paths whose failures would be collected',
      {
        flow: (gate) => [
          gate,
          both('settle'),
        ],
        answer: 'fulfilled,fulfilled',
      },
    ],
  ];

  it.each(flows)('starts no agent for %s, which another host goes on with', async (_name, {
    flow,
    answer,
    kind = 'step_failed',
  }) => {
    const agents = new Agents();
    const storage = durable();
    let gated = 0;
    const go = Promise.withResolvers<void>();
    const gate = runCode<ContextData, string, string>({
      id: 'gate',
      execute: async (_input, ctx) => {
        gated += 1;
        await go.promise;
        return lastMessage(ctx);
      },
    });
    const harness = harnessOf(flow(gate), agents.adapter, {
      storage,
    });
    await harness.execute('go', TURN);
    const failed = outcomeOf(harness);
    await until(() => gated === 1);
    await harness.close();
    go.resolve();
    expect(await failed).toMatchObject({
      noeticError: {
        kind,
      },
    });
    expect({
      gated,
      launches: agents.launches,
    }).toEqual({
      gated: 1,
      launches: 0,
    });

    const next = harnessOf(flow(gate), agents.adapter, {
      storage,
    });
    await next.execute('go', TURN);
    expect(await outcomeOf(next)).toBe(answer);
    await next.close();
    expect(agents.running).toBe(0);
  });

  it('starts none for a message queued on the thread, which another host runs', async () => {
    const agents = new Agents();
    const storage = durable();
    const harness = harnessOf(agentStep(), agents.adapter, {
      storage,
    });
    await harness.execute('hold', TURN);
    await until(() => agents.prompts.length === 1);
    const queued = {
      ...TURN,
      messageId: 'm2',
    };
    await harness.execute('queued', queued);
    await harness.close();
    await Bun.sleep(100);
    expect(agents.launches).toBe(1);

    const next = harnessOf(agentStep(), agents.adapter, {
      storage,
    });
    await next.execute('queued', queued);
    expect(await outcomeOf(next)).toBe('did queued');
    await next.close();
  });

  it('starts none while close() is still at work', async () => {
    const agents = new Agents();
    const harness = harnessOf(agentStep(), agents.adapter);
    const closing = harness.close();
    await harness.execute('go', TURN);
    expect(await outcomeOf(harness)).toMatchObject(STEP_FAILED);
    await closing;
    expect(agents.launches).toBe(0);
  });
});

describe.skipIf(process.platform === 'win32')('an agent process with no prompt yet', () => {
  const AGENT = fileURLToPath(new URL('./fixtures/keeper-agent.ts', import.meta.url));

  /** A layer that holds the first recall made through it. */
  function heldRecall(): {
    layer: ContextLayer;
    recalling: Promise<void>;
    release: () => void;
  } {
    const recalling = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    return {
      layer: {
        id: 'slow',
        slot: 100,
        scope: 'thread',
        hooks: {
          recall: async () => {
            recalling.resolve();
            await go.promise;
            return null;
          },
        },
      },
      recalling: recalling.promise,
      release: () => go.resolve(),
    };
  }

  it.each([
    'after close() resolved',
    'while close() is at work',
  ])('leaves the message to another host when a layer recalls until %s', async (when) => {
    const dir = mkdtempSync(join(tmpdir(), 'noetic-closing-'));
    const pids = join(dir, 'pids');
    const storage = durable();
    const kept = step.acpAgent<ContextData, string, string>({
      id: 'code',
      prompt: 'go',
      tools: [],
      agent: customAcpAgent({
        agentId: 'kept',
        command: process.execPath,
        args: [
          AGENT,
        ],
        env: {
          KEEPER_AGENT_PIDS: pids,
        },
      }),
    });
    try {
      const { layer, recalling, release } = heldRecall();
      const harness = harnessOf(kept, createLocalSubprocessAdapter(), {
        storage,
        contextLayers: [
          layer,
        ],
      });
      await harness.execute('go', TURN);
      const failed = outcomeOf(harness);
      await recalling;
      const closing = harness.close();
      if (when.startsWith('after')) {
        await closing;
      }
      release();
      expect(await failed).toMatchObject(STEP_FAILED);
      await closing;
      const [first] = readFileSync(pids, 'utf8').trim().split('\n').map(Number);
      expect(() => process.kill(first ?? 0, 0)).toThrow();

      const next = harnessOf(kept, createLocalSubprocessAdapter(), {
        storage,
      });
      await next.execute('go', TURN);
      expect(await outcomeOf(next)).toBe('one ');
      await next.close();
    } finally {
      rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  }, 20e3);
});

describe('a message queued behind a turn that close() cuts off', () => {
  it.each([
    true,
    false,
  ])('leaves that turn for another host to go on with (storage with swap: %p)', async (swap) => {
    const agents = new Agents();
    const storage = createInMemoryStorage({
      swap,
    });
    let gated = 0;
    const gate = runCode<ContextData, string, string>({
      id: 'gate',
      execute: async (_input, ctx) => {
        gated += 1;
        return lastMessage(ctx);
      },
    });
    const flow = [
      gate,
      agentStep(),
    ];
    const release = Promise.withResolvers<void>();
    agents.opening = release.promise;
    const harness = harnessOf(flow, agents.adapter, {
      storage,
    });
    await harness.execute('go', TURN);
    await until(() => agents.running === 1);
    const queued = {
      ...TURN,
      messageId: 'm2',
    };
    await harness.execute('queued', queued);
    await harness.close();
    release.resolve();
    await Bun.sleep(100);
    expect(gated).toBe(1);

    const next = harnessOf(flow, agents.adapter, {
      storage,
    });
    await next.execute('go', TURN);
    expect(await outcomeOf(next)).toBe('did go');
    // The step on record did not run again.
    expect(gated).toBe(1);
    await next.execute('queued', queued);
    expect(await outcomeOf(next)).toBe('did queued');
    expect(agents.prompts).toEqual([
      'go',
      'queued',
    ]);
    await next.close();
  });
});

describe.skipIf(process.platform === 'win32')('an agent process still starting', () => {
  it('is gone once the harness has closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetic-closing-'));
    const pids = join(dir, 'pids');
    try {
      const mute = step.acpAgent<ContextData, string, string>({
        id: 'code',
        prompt: 'go',
        agent: customAcpAgent({
          agentId: 'mute',
          command: '/bin/sh',
          args: [
            '-c',
            'echo $$ > "$PIDS"; exec sleep 60',
          ],
          env: {
            PIDS: pids,
          },
        }),
      });
      const harness = harnessOf(mute, createLocalSubprocessAdapter());
      await harness.execute('go', TURN);
      const failed = outcomeOf(harness);
      await until(() => existsSync(pids) && readFileSync(pids, 'utf8').endsWith('\n'));
      await harness.close();
      expect(() => process.kill(Number(readFileSync(pids, 'utf8')), 0)).toThrow();
      expect(await failed).toMatchObject(STEP_FAILED);
    } finally {
      rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  }, 20e3);
});
