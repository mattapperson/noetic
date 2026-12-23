/**
 * A session kept across turns (`keepAlive: 'harness'`) belongs to the harness,
 * not to the turn that opened it: an abort or an interrupt cancels the running
 * turn alone, and only a session that can no longer be used is replaced
 * (spec 27 § Session reuse and lifetime).
 */

import { afterEach, describe, expect, it } from 'bun:test';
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
  loop,
  step,
} from '@noetic-tools/core';
import type {
  AcpAgent,
  AcpKeepAlive,
  Context,
  ContextData,
  ContextLayer,
  StorageAdapter,
  SubprocessAdapter,
} from '@noetic-tools/types';
import { SteeringAction } from '@noetic-tools/types';
import { createLocalSubprocessAdapter } from '../../platform-node/src/local-subprocess-adapter';
import { customAcpAgent } from '../src/agents';
import { createAcpLoopbackPair } from '../src/transport-loopback';

//#region Agent

const MODES: acp.SessionModeState = {
  currentModeId: 'auto',
  availableModes: [
    {
      id: 'auto',
      name: 'Auto',
    },
  ],
};

/** One started agent process, as the test sees it from outside. */
interface Started {
  readonly prompts: string[];
  /** Messages it was sent into a running turn. */
  steers: number;
  cancels: number;
  closed: boolean;
  /** End the agent's stream, as a crash does. */
  die(): Promise<void>;
}

interface FakeOptions {
  /** The first agent can be steered, and never answers a steer. */
  ignoresSteers?: boolean;
  /** Holds `session/new` until it resolves. */
  opening?: Promise<void>;
  /** Holds `session/set_mode` until it resolves. */
  takingMode?: Promise<void>;
}

function textOf(params: acp.PromptRequest): string {
  return params.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('');
}

/**
 * Agents that act on a prompt's last word: `hold` works until it is cancelled
 * and reports what it still had to say before it answers; `deaf` never answers
 * a cancel; `wait` answers once told to; `ask` waits on a permission request and then ends as that was
 * answered; anything else is echoed.
 */
class FakeAgents {
  readonly started: Started[] = [];
  /** Lets `wait` answer. */
  readonly go = Promise.withResolvers<void>();
  /** While set, no agent can be started. */
  refusing = false;
  /** Holds a launch, which hears nothing of an abort meanwhile, until it resolves. */
  launching?: Promise<void>;
  /** Launches asked for, a held one included. */
  launches = 0;
  readonly adapter: SubprocessAdapter;

  constructor(private readonly opts: FakeOptions = {}) {
    this.adapter = createInMemorySubprocessAdapter({
      open: async () => ({
        reach: async (bridge) => bridge,
        launch: async () => {
          this.launches += 1;
          await this.launching;
          return this.launch();
        },
        spawn: async () => {
          throw new Error('runs no processes');
        },
        close: async () => undefined,
      }),
    });
  }

  private launch() {
    if (this.refusing) {
      throw new Error('cannot start');
    }
    const pair = createAcpLoopbackPair();
    const agent: Started = {
      prompts: [],
      steers: 0,
      cancels: 0,
      closed: false,
      die: () => pair.agent.close(),
    };
    this.started.push(agent);
    const number = this.started.length;
    const connection = new AgentSideConnection(
      (conn) => this.behaviour(conn, agent, number),
      ndJsonStream(pair.agent.writable, pair.agent.readable),
    );
    return {
      readable: pair.client.readable,
      writable: pair.client.writable,
      close: async () => {
        void connection;
        agent.closed = true;
        await pair.client.close();
      },
    };
  }

  private behaviour(conn: AgentSideConnection, agent: Started, number: number): acp.Agent {
    let cancelled = Promise.withResolvers<void>();
    const say = (sessionId: string, text: string) =>
      conn.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text,
          },
        },
      });
    return {
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: {},
        _meta: {
          steering: {
            supported: this.opts.ignoresSteers === true && number === 1,
          },
        },
      }),
      extMethod: async () => {
        agent.steers += 1;
        return await new Promise<never>(() => undefined);
      },
      newSession: async () => {
        await this.opts.opening;
        return {
          sessionId: `session-${number}`,
          modes: MODES,
        };
      },
      authenticate: async () => ({}),
      setSessionMode: async () => {
        await this.opts.takingMode;
        return {};
      },
      cancel: async () => {
        agent.cancels += 1;
        cancelled.resolve();
      },
      prompt: async (params) => {
        const text = textOf(params);
        agent.prompts.push(text);
        if (text.endsWith('deaf')) {
          await new Promise(() => undefined);
        }
        if (text.endsWith('ask')) {
          const { outcome } = await conn.requestPermission({
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: 'call-1',
              title: 'Write the file',
            },
            options: [
              {
                optionId: 'allow',
                name: 'Allow',
                kind: 'allow_once',
              },
            ],
          });
          return {
            stopReason: outcome.outcome === 'cancelled' ? 'cancelled' : 'refusal',
          };
        }
        if (text.endsWith('hold')) {
          await say(params.sessionId, 'working ');
          await cancelled.promise;
          cancelled = Promise.withResolvers<void>();
          await say(params.sessionId, 'LEFTOVER');
          return {
            stopReason: 'cancelled',
          };
        }
        if (text.endsWith('wait')) {
          await this.go.promise;
        }
        await say(params.sessionId, `agent ${number}: ${text.split('\n').at(-1)}`);
        return {
          stopReason: 'end_turn',
        };
      },
    };
  }
}

//#endregion

//#region Harness

const open: AgentHarness[] = [];

function harnessOn(
  adapter: SubprocessAdapter,
  {
    keepAlive = 'harness',
    mode,
    storage,
    layers,
    retry = false,
    agent = customAcpAgent({
      agentId: 'fake',
      command: 'fake',
    }),
  }: {
    keepAlive?: AcpKeepAlive;
    mode?: string | ((ctx: Context) => string | undefined);
    storage?: StorageAdapter;
    layers?: ContextLayer[];
    /** Run the step again whenever it fails. */
    retry?: boolean;
    agent?: AcpAgent;
  } = {},
): AgentHarness {
  const code = step.acpAgent<ContextData, string, string>({
    id: 'code',
    agent,
    mode,
    // Never answered: an abort must withdraw the request.
    onPermissionRequest: () => new Promise(() => undefined),
    tools: [],
    session:
      keepAlive === 'step'
        ? undefined
        : {
            reuse: 'k',
            keepAlive,
          },
    prompt: (ctx) => {
      const last = ctx.itemLog.items.findLast(
        (item) => item.type === 'message' && item.role === 'user',
      );
      const parts =
        last?.type === 'message' && typeof last.content !== 'string' ? last.content : [];
      return parts.map((part) => ('text' in part ? part.text : '')).join('');
    },
  });
  const harness = new AgentHarness({
    name: 'kept',
    params: {},
    contextLayers: layers,
    environment: {
      subprocess: adapter,
      storage: storage && {
        adapter: storage,
      },
    },
    agentGraph: retry
      ? loop<ContextData, string, string>({
          id: 'again',
          steps: [
            code,
          ],
          maxIterations: 5,
          until: () => ({
            stop: true,
          }),
          onError: () => 'retry',
        })
      : code,
  });
  open.push(harness);
  return harness;
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i += 1) {
    await Bun.sleep(10);
  }
  expect(condition()).toBe(true);
}

/** Everything the harness's one thread streamed as text. */
function collectText(harness: AgentHarness, threadId: string): () => string {
  let text = '';
  const collect = async (): Promise<void> => {
    for await (const delta of harness.getTextStream({
      threadId,
    })) {
      text += delta;
    }
  };
  void collect();
  return () => text;
}

const THREAD = {
  threadId: 't',
};
const OTHER = {
  threadId: 'other',
};

/** Only the other thread asks for a mode. */
const othersMode = (ctx: Context): string | undefined =>
  ctx.threadId === OTHER.threadId ? 'auto' : undefined;

async function answer(harness: AgentHarness, threadId = 't'): Promise<string> {
  const response = await harness.getAgentResponse({
    threadId,
  });
  return response.text;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((harness) => harness.close()));
});

//#endregion

describe('a session kept across turns', () => {
  it('outlives an aborted turn: the next one runs in it, without the cancelled output', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    await harness.execute('hold', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    await harness.abort(THREAD);
    expect(agents.started[0]?.cancels).toBe(1);

    await harness.execute('after', THREAD);
    expect(await answer(harness)).toBe('agent 1: after');
    // The same process and session, sent the message alone: it has its history.
    expect(agents.started).toHaveLength(1);
    expect(agents.started[0]?.prompts.at(-1)).toBe('after');
    expect(agents.started[0]?.closed).toBe(false);
  });

  it('outlives an interrupted turn, and the interrupting message runs in it', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    await harness.execute('hold', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    const response = new Promise<string>((resolve, reject) => {
      void harness
        .execute('after', {
          ...THREAD,
          deliveryMode: 'interrupt',
        })
        .then(() => until(() => agents.started[0]?.prompts.length === 2))
        .then(() => answer(harness))
        .then(resolve, reject);
    });
    expect(await response).toBe('agent 1: after');
    expect(agents.started).toHaveLength(1);
  });

  it('is cancelled by the turn that runs in it, however many came before', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    for (const round of [
      1,
      2,
    ]) {
      await harness.execute('hold', THREAD);
      await until(() => agents.started[0]?.prompts.length === round);
      await harness.abort(THREAD);
      expect(agents.started[0]?.cancels).toBe(round);
    }
    await harness.execute('after', THREAD);
    expect(await answer(harness)).toBe('agent 1: after');
  });

  it('still gets the conversation when the turn that opened it was aborted before its prompt', async () => {
    const mode = Promise.withResolvers<void>();
    const agents = new FakeAgents({
      takingMode: mode.promise,
    });
    const harness = harnessOn(agents.adapter, {
      mode: 'auto',
    });
    await harness.execute('unsent', THREAD);
    await until(() => agents.started.length === 1);
    await Bun.sleep(50);
    const aborted = harness.abort(THREAD);
    mode.resolve();
    await aborted;
    expect(agents.started[0]?.prompts).toEqual([]);

    await harness.execute('after', THREAD);
    await answer(harness);
    expect(agents.started).toHaveLength(1);
    expect(agents.started[0]?.prompts[0]).toContain('Conversation so far');
  });

  it('is not disturbed by the abort of a turn that only waits for its place in it', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    const other = {
      threadId: 'other',
    };
    await harness.execute('hold', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    await harness.execute('queued', other);
    await Bun.sleep(50);
    await harness.abort(other);
    // The other thread's turn goes on: nothing was cancelled, nothing closed.
    expect(agents.started[0]?.cancels).toBe(0);
    expect(agents.started[0]?.closed).toBe(false);
    await harness.abort(THREAD);
    await harness.execute('after', other);
    expect(await answer(harness, 'other')).toBe('agent 1: after');
  });

  it('outlives a turn aborted while its agent waits on a permission request', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    await harness.execute('ask', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    await Bun.sleep(20);
    const startedAt = Date.now();
    await harness.abort(THREAD);
    expect(Date.now() - startedAt).toBeLessThan(2e3);
    await harness.execute('after', THREAD);
    expect(await answer(harness)).toBe('agent 1: after');
  });

  it('is closed and replaced when the agent never answers the cancel', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    await harness.execute('deaf', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    await harness.abort(THREAD);
    expect(agents.started[0]?.cancels).toBe(1);
    expect(agents.started[0]?.closed).toBe(true);

    await harness.execute('after', THREAD);
    expect(await answer(harness)).toBe('agent 2: after');
  }, 15e3);

  for (const prompt of [
    'hold',
    'wait',
  ]) {
    const when = prompt === 'hold' ? 'while its prompt runs' : 'after its prompt was answered';
    it(`is replaced when the agent never answers a steer and the turn is interrupted ${when}`, async () => {
      const agents = new FakeAgents({
        ignoresSteers: true,
      });
      const harness = harnessOn(agents.adapter);
      await harness.execute(prompt, THREAD);
      await until(() => agents.started[0]?.prompts.length === 1);
      const said = collectText(harness, THREAD.threadId);
      await harness.execute('steered', {
        ...THREAD,
        deliveryMode: 'between-rounds',
      });
      await until(() => agents.started[0]?.steers === 1);
      await harness.execute('others', OTHER);
      if (prompt === 'wait') {
        agents.go.resolve();
        await until(() => said().includes('agent 1: wait'));
        // The answer follows what was said.
        await Bun.sleep(50);
      }
      await harness.execute('after', {
        ...THREAD,
        deliveryMode: 'interrupt',
      });

      for (let i = 0; i < 80 && agents.started[1]?.prompts.length !== 2; i += 1) {
        await Bun.sleep(100);
      }
      const { items } = await harness.getAgentResponse(THREAD);
      // One turn took both messages, and prompts with the last.
      expect(JSON.stringify(items)).toContain('after');
      const requests = agents.started.map(({ prompts }) =>
        prompts.map((text) => text.split('\n').at(-1)),
      );
      expect(requests).toEqual([
        [
          prompt,
        ],
        [
          'others',
          'steered',
        ],
      ]);
      expect(agents.started[1]?.prompts[0]).not.toContain('steered');
      expect(agents.started[0]?.cancels).toBe(prompt === 'hold' ? 1 : 0);
      expect(agents.started[0]?.closed).toBe(true);
    }, 2e4);
  }

  it('is closed and replaced when the agent never answers the mode it was asked for', async () => {
    const agents = new FakeAgents({
      takingMode: new Promise(() => undefined),
    });
    const harness = harnessOn(agents.adapter, {
      mode: 'auto',
    });
    await harness.execute('one', THREAD);
    await until(() => agents.started.length === 1);
    await Bun.sleep(50);
    await harness.abort(THREAD);
    expect(agents.started[0]?.closed).toBe(true);
  }, 15e3);

  it('is not closed under a running turn when another turn gives up on its mode', async () => {
    const agents = new FakeAgents({
      takingMode: new Promise(() => undefined),
    });
    const harness = harnessOn(agents.adapter, {
      mode: othersMode,
    });
    await harness.execute('before', THREAD);
    await answer(harness);
    await harness.execute('wait', THREAD);
    await until(() => agents.started[0]?.prompts.length === 2);
    await harness.execute('two', OTHER);
    await Bun.sleep(50);
    await harness.abort(OTHER);
    expect(agents.started[0]?.closed).toBe(false);

    agents.go.resolve();
    expect(await answer(harness)).toBe('agent 1: wait');
  }, 15e3);

  it('is replaced for the turn that waits for it when the one before gives up on its mode', async () => {
    const agents = new FakeAgents({
      takingMode: new Promise(() => undefined),
    });
    const harness = harnessOn(agents.adapter, {
      mode: othersMode,
    });
    await harness.execute('two', OTHER);
    await until(() => agents.started.length === 1);
    await Bun.sleep(50);
    await harness.execute('wait', THREAD);
    await Bun.sleep(50);
    expect(agents.started[0]?.prompts).toEqual([]);
    await harness.abort(OTHER);
    agents.go.resolve();
    expect(await answer(harness)).toBe('agent 2: wait');
    expect(agents.started[0]?.closed).toBe(true);
    expect(agents.started[0]?.prompts).toEqual([]);
  }, 15e3);

  it('is not closed under the turn that opened it, still waiting on its mode, when another gives up', async () => {
    const mode = Promise.withResolvers<void>();
    const agents = new FakeAgents({
      takingMode: mode.promise,
    });
    const harness = harnessOn(agents.adapter, {
      mode: 'auto',
    });
    await harness.execute('one', THREAD);
    await until(() => agents.started.length === 1);
    await Bun.sleep(50);
    await harness.execute('two', OTHER);
    await Bun.sleep(50);
    await harness.abort(OTHER);
    expect(agents.started[0]?.closed).toBe(false);

    mode.resolve();
    expect(await answer(harness)).toBe('agent 1: one');
  }, 15e3);

  it('is closed by the last turn on it when all of them give up on their mode', async () => {
    const agents = new FakeAgents({
      takingMode: new Promise(() => undefined),
    });
    const harness = harnessOn(agents.adapter, {
      mode: 'auto',
    });
    await harness.execute('one', THREAD);
    await until(() => agents.started.length === 1);
    await Bun.sleep(50);
    await harness.execute('two', OTHER);
    await Bun.sleep(50);
    await Promise.all([
      harness.abort(THREAD),
      harness.abort(OTHER),
    ]);
    expect(agents.started[0]?.closed).toBe(true);
  }, 15e3);

  it('is not closed between two prompts of a turn when another turn gives up on its mode', async () => {
    const agents = new FakeAgents({
      takingMode: new Promise(() => undefined),
    });
    const deciding = Promise.withResolvers<void>();
    let deciders = 0;
    const harness = harnessOn(agents.adapter, {
      mode: othersMode,
      layers: [
        {
          id: 'reviewer',
          slot: 1,
          scope: 'thread',
          hooks: {
            afterModelCall: async () => {
              deciders += 1;
              await deciding.promise;
              return {
                decision: {
                  action: SteeringAction.Allow,
                },
              };
            },
          },
        },
      ],
    });
    await harness.execute('one', THREAD);
    await until(() => deciders === 1);
    await harness.execute('two', OTHER);
    await Bun.sleep(50);
    await harness.abort(OTHER);
    expect(agents.started[0]?.closed).toBe(false);

    deciding.resolve();
    expect(await answer(harness)).toBe('agent 1: one');
  }, 15e3);

  it('is replaced for the turn that opened it when it ends as that turn waits on its mode', async () => {
    const agents = new FakeAgents({
      takingMode: new Promise(() => undefined),
    });
    const harness = harnessOn(agents.adapter, {
      mode: (ctx) => (agents.started.length < 2 ? othersMode(ctx) : undefined),
    });
    await harness.execute('two', OTHER);
    const answered = answer(harness, 'other');
    await until(() => agents.started.length === 1);
    await Bun.sleep(50);
    await agents.started[0]?.die();
    expect(await answered).toBe('agent 2: two');
  }, 15e3);

  it('takes no prompt once given up: a turn queued on it runs in its replacement', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    await harness.execute('before', OTHER);
    await answer(harness, 'other');
    await harness.execute('deaf', THREAD);
    await until(() => agents.started[0]?.prompts.length === 2);
    await harness.execute('queued', OTHER);
    const answered = answer(harness, 'other');
    await Bun.sleep(50);
    await harness.abort(THREAD);

    expect(await answered).toBe('agent 2: queued');
    expect(agents.started[0]?.prompts).toHaveLength(2);
    // The replacement knows nothing of the thread, so its first prompt says it.
    expect(agents.started[1]?.prompts).toHaveLength(1);
    expect(agents.started[1]?.prompts[0]).toContain('agent 1: before');
  }, 15e3);

  it('is replaced for a turn whose mode it never took because another turn gave it up', async () => {
    const agents = new FakeAgents({
      takingMode: new Promise(() => undefined),
    });
    const harness = harnessOn(agents.adapter, {
      mode: (ctx) => (agents.started.length === 1 ? othersMode(ctx) : undefined),
    });
    await harness.execute('deaf', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    await harness.execute('queued', OTHER);
    const answered = answer(harness, 'other');
    await Bun.sleep(50);
    await harness.abort(THREAD);
    // The mode is resolved again for the replacement, which is asked for none.
    expect(await answered).toBe('agent 2: queued');
  }, 15e3);

  it.each([
    [
      'guarded swap',
      () =>
        createInMemoryStorage({
          swap: true,
        }),
    ],
    [
      'no swap',
      () => createInMemoryStorage(),
    ],
  ] as const)(
    'answers a queued message once on durable storage (%s)',
    async (_kind, make) => {
      const agents = new FakeAgents();
      const storage = make();
      const harness = harnessOn(agents.adapter, {
        storage,
      });
      await harness.execute('deaf', THREAD);
      await until(() => agents.started[0]?.prompts.length === 1);
      const queued = {
        ...OTHER,
        messageId: 'm',
      };
      await harness.execute('queued', queued);
      const answered = answer(harness, 'other');
      await Bun.sleep(50);
      await harness.abort(THREAD);
      expect(await answered).toBe('agent 2: queued');

      await harness.execute('queued', queued);
      expect(await answer(harness, 'other')).toBe('agent 2: queued');
      expect(
        agents.started.map((agent) => agent.prompts.map((prompt) => prompt.split('\n').at(-1))),
      ).toEqual([
        [
          'deaf',
        ],
        [
          'queued',
        ],
      ]);
    },
    15e3,
  );

  it('leaves a message no agent could be asked free to be delivered again', async () => {
    const agents = new FakeAgents();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const harness = harnessOn(agents.adapter, {
      storage,
    });
    await harness.execute('deaf', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    const queued = {
      ...OTHER,
      messageId: 'm',
    };
    await harness.execute('queued', queued);
    const failed = answer(harness, 'other').catch((error: unknown) => error);
    await Bun.sleep(50);
    agents.refusing = true;
    await harness.abort(THREAD);
    expect(await failed).toMatchObject({
      noeticError: {
        kind: 'step_failed',
      },
    });

    agents.refusing = false;
    await harness.execute('queued', queued);
    expect(await answer(harness, 'other')).toBe('agent 2: queued');
  }, 15e3);

  it("sends a layer's guidance to the replacement, not the answered message again", async () => {
    const agents = new FakeAgents();
    const deciding = Promise.withResolvers<void>();
    let decisions = 0;
    const harness = harnessOn(agents.adapter, {
      layers: [
        {
          id: 'reviewer',
          slot: 1,
          scope: 'thread',
          hooks: {
            afterModelCall: async ({ ctx }) => {
              if (ctx.threadId !== OTHER.threadId || decisions > 0) {
                return {
                  decision: {
                    action: SteeringAction.Allow,
                  },
                };
              }
              decisions += 1;
              await deciding.promise;
              return {
                decision: {
                  action: SteeringAction.Guide,
                  guidance: 'say more',
                },
              };
            },
          },
        },
      ],
    });
    await harness.execute('first', OTHER);
    await until(() => decisions === 1);
    await agents.started[0]?.die();
    deciding.resolve();

    expect(await answer(harness, 'other')).toBe('agent 2: say more');
    expect(agents.started[0]?.prompts).toHaveLength(1);
    expect(agents.started[1]?.prompts).toHaveLength(1);
    const prompt = agents.started[1]?.prompts[0] ?? '';
    expect(prompt).toContain('User: first');
    expect(prompt).toContain('Assistant: agent 1: first');
    expect(prompt.split('say more')).toHaveLength(2);
  }, 15e3);

  it('lets go at once of an aborted turn that waits for another to open it', async () => {
    const opening = Promise.withResolvers<void>();
    const agents = new FakeAgents({
      opening: opening.promise,
    });
    const harness = harnessOn(agents.adapter);
    await harness.execute('one', THREAD);
    await until(() => agents.started.length === 1);
    await harness.execute('two', OTHER);
    await Bun.sleep(50);
    const aborted = await Promise.race([
      harness.abort(OTHER).then(() => 'aborted'),
      Bun.sleep(2e3).then(() => 'still waiting'),
    ]);
    // The other turn's open goes on.
    opening.resolve();
    expect(await answer(harness)).toBe('agent 1: one');
    expect(aborted).toBe('aborted');
    expect(agents.started).toHaveLength(1);
  });

  it('is replaced when its agent died between turns, seeded with the history', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    await harness.execute('before', THREAD);
    expect(await answer(harness)).toBe('agent 1: before');
    await agents.started[0]?.die();
    await Bun.sleep(20);

    await harness.execute('after', THREAD);
    expect(await answer(harness)).toBe('agent 2: after');
    expect(agents.started[1]?.prompts[0]).toContain('agent 1: before');
    // The dead one's connection was released, not left behind.
    expect(agents.started[0]?.closed).toBe(true);
  });

  it('is replaced after its agent died in a turn, which fails as unknown', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    await harness.execute('hold', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    const failed = answer(harness).catch((error: unknown) => error);
    await agents.started[0]?.die();
    expect(await failed).toMatchObject({
      noeticError: {
        kind: 'acp_outcome_unknown',
      },
    });

    await harness.execute('after', THREAD);
    expect(await answer(harness)).toBe('agent 2: after');
  });

  it('stops the launch when the turn is aborted while it opens', async () => {
    const opening = Promise.withResolvers<void>();
    const agents = new FakeAgents({
      opening: opening.promise,
    });
    const harness = harnessOn(agents.adapter);
    await harness.execute('one', THREAD);
    await until(() => agents.started.length === 1);
    await harness.abort(THREAD);
    expect(agents.started[0]?.closed).toBe(true);
    expect(agents.started[0]?.prompts).toEqual([]);

    opening.resolve();
    await harness.execute('after', THREAD);
    expect(await answer(harness)).toBe('agent 2: after');
  });

  it('opens for a waiting turn when the turn that was opening it is aborted', async () => {
    const opening = Promise.withResolvers<void>();
    const agents = new FakeAgents({
      opening: opening.promise,
    });
    const harness = harnessOn(agents.adapter);
    const other = {
      threadId: 'other',
    };
    await harness.execute('one', THREAD);
    await until(() => agents.started.length === 1);
    await harness.execute('two', other);
    await Bun.sleep(50);
    await harness.abort(THREAD);
    opening.resolve();
    expect(await answer(harness, 'other')).toBe('agent 2: two');
  });

  it('closes with the harness after an aborted turn', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    await harness.execute('hold', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    await harness.abort(THREAD);
    await harness.close();
    expect(agents.started[0]?.closed).toBe(true);
  });

  it('closes with the harness while another turn is queued on it, and starts no other agent', async () => {
    const agents = new FakeAgents();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const harness = harnessOn(agents.adapter, {
      storage,
      retry: true,
    });
    await harness.execute('hold', THREAD);
    const cut = answer(harness).catch(() => 'cut');
    await until(() => agents.started[0]?.prompts.length === 1);
    const queued = {
      ...OTHER,
      messageId: 'm',
    };
    await harness.execute('queued', queued);
    const failed = answer(harness, 'other').catch((error: unknown) => error);
    await Bun.sleep(50);
    await harness.close();
    expect(await failed).toMatchObject({
      noeticError: {
        kind: 'step_failed',
      },
    });
    expect(await cut).toBe('cut');
    await Bun.sleep(50);
    expect(agents.started.map((agent) => agent.closed)).toEqual([
      true,
    ]);

    // Never sent, so the next host runs it.
    const next = harnessOn(agents.adapter, {
      storage,
    });
    await next.execute('queued', queued);
    expect(await answer(next, 'other')).toBe('agent 2: queued');
  });

  it('closes with the harness while its turn waits on a mode, and starts no other agent', async () => {
    const agents = new FakeAgents({
      takingMode: new Promise(() => undefined),
    });
    const harness = harnessOn(agents.adapter, {
      mode: 'auto',
    });
    await harness.execute('one', THREAD);
    const failed = answer(harness).catch((error: unknown) => error);
    await until(() => agents.started.length === 1);
    await Bun.sleep(50);
    await harness.close();
    expect(await failed).toMatchObject({
      noeticError: {
        kind: 'step_failed',
      },
    });
    await Bun.sleep(50);
    expect(agents.started.map((agent) => agent.closed)).toEqual([
      true,
    ]);
  });

  it('leaves no replacement behind when the harness closes while it starts', async () => {
    const opening: {
      held?: Promise<void>;
    } = {};
    const agents = new FakeAgents(
      Object.defineProperty({}, 'opening', {
        get: () => opening.held,
      }),
    );
    const harness = harnessOn(agents.adapter);
    await harness.execute('deaf', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    await harness.execute('queued', OTHER);
    const failed = answer(harness, 'other').catch((error: unknown) => error);
    await Bun.sleep(50);
    const release = Promise.withResolvers<void>();
    opening.held = release.promise;
    await harness.abort(THREAD);
    await until(() => agents.started.length === 2);
    await harness.close();
    // Closed by the time `close()` resolves: the host may exit now.
    expect(agents.started.map((agent) => agent.closed)).toEqual([
      true,
      true,
    ]);
    release.resolve();
    expect(await failed).toMatchObject({
      noeticError: {
        kind: 'step_failed',
      },
    });
    expect(agents.started).toHaveLength(2);
  }, 15e3);

  it('holds the closing harness for 5 seconds at most when its replacement does not come up', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    await harness.execute('deaf', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    await harness.execute('queued', OTHER);
    const failed = answer(harness, 'other').catch((error: unknown) => error);
    await Bun.sleep(50);
    const held = Promise.withResolvers<void>();
    agents.launching = held.promise;
    await harness.abort(THREAD);
    await until(() => agents.launches === 2);
    const closed = await Promise.race([
      harness.close().then(() => 'closed'),
      Bun.sleep(7e3).then(() => 'still closing'),
    ]);
    expect(closed).toBe('closed');

    // One that comes up after all is closed, and takes no prompt.
    held.resolve();
    expect(await failed).toMatchObject({
      noeticError: {
        kind: 'step_failed',
      },
    });
    await until(() => agents.started[1]?.closed === true);
    expect(agents.launches).toBe(2);
  }, 20e3);

  it('is not opened by a waiting turn when its opener is aborted as the harness closes', async () => {
    const agents = new FakeAgents({
      opening: new Promise(() => undefined),
    });
    const harness = harnessOn(agents.adapter);
    await harness.execute('one', THREAD);
    await until(() => agents.started.length === 1);
    await harness.execute('two', OTHER);
    const failed = answer(harness, 'other').catch(() => 'failed');
    await Bun.sleep(50);
    await Promise.all([
      harness.abort(THREAD),
      harness.close(),
    ]);
    expect(await failed).toBe('failed');
    await Bun.sleep(50);
    expect(agents.started.every((agent) => agent.closed)).toBe(true);
  });

  it('does not stream the cancelled turn into the next', async () => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter);
    const text = collectText(harness, 't');
    await harness.execute('hold', THREAD);
    await until(() => text().includes('working'));
    await harness.abort(THREAD);
    const cut = text().length;
    await harness.execute('after', THREAD);
    await answer(harness);
    await until(() => text().includes('after'));
    expect(text().slice(cut)).toBe('agent 1: after');
  });
});

describe('a session that ends with its step or run', () => {
  it.each([
    'step',
    'run',
  ] as const)('is torn down by an abort at once (%s), even when the agent is deaf', async (keepAlive) => {
    const agents = new FakeAgents();
    const harness = harnessOn(agents.adapter, {
      keepAlive,
    });
    await harness.execute('deaf', THREAD);
    await until(() => agents.started[0]?.prompts.length === 1);
    const startedAt = Date.now();
    await harness.abort(THREAD);
    expect(Date.now() - startedAt).toBeLessThan(2e3);
    expect(agents.started[0]?.closed).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('a kept agent process', () => {
  const AGENT = fileURLToPath(new URL('./fixtures/keeper-agent.ts', import.meta.url));

  it('is not left behind by a turn aborted while it starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetic-kept-abort-'));
    const pids = join(dir, 'pids');
    try {
      const harness = harnessOn(createLocalSubprocessAdapter(), {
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
      await harness.execute('hold', THREAD);
      await until(() => existsSync(pids) && readFileSync(pids, 'utf8').endsWith('\n'));
      await harness.abort(THREAD);
      expect(() => process.kill(Number(readFileSync(pids, 'utf8')), 0)).toThrow();
    } finally {
      rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  }, 20e3);

  it('serves the turn after an aborted one, and stops with the harness', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetic-kept-abort-'));
    const pids = join(dir, 'pids');
    try {
      const harness = harnessOn(createLocalSubprocessAdapter(), {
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
      const text = collectText(harness, 't');
      await harness.execute('hold', THREAD);
      await until(() => text().includes('one'));
      await harness.abort(THREAD);
      await harness.execute('slow', THREAD);
      expect(await answer(harness)).toBe('one two');
      const started = readFileSync(pids, 'utf8').trim().split('\n');
      expect(started).toHaveLength(1);
      await harness.close();
      expect(() => process.kill(Number(started[0]), 0)).toThrow();
    } finally {
      rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  }, 20e3);
});
