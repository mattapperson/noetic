/**
 * A message sent into a turn while its ACP step runs (spec 27 § Messages for a
 * running step): the agent takes it, or it runs as the thread's next turn.
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type {
  AcpAgent,
  AcpClientHost,
  AcpReattachHandle,
  AcpResumeTurnOptions,
  AcpSession,
  AcpSteerOptions,
  AcpTurnResult,
  ContextData,
  ContextLayer,
  Tool,
} from '@noetic-tools/types';
import { AcpConnectError, isNoeticConfigError, SteerAction } from '@noetic-tools/types';
import { z } from 'zod';
import { acpAgentTool } from '../../src/builders/acp-agent-tool';
import { callModel, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { makeLayer, makeMessage, startFakeOpenRouter } from '../_helpers';

//#region Fixtures

const DataSchema = z.record(z.string(), z.unknown());

const HANDLE: AcpReattachHandle = {
  kind: 'test-keeper',
  address: 'fake-1',
};

type Answer = 'taken' | 'late' | 'error';

interface SeenEvent {
  name: string;
  data: Record<string, unknown>;
}

interface FakeAgent {
  agent: AcpAgent;
  prompts: string[];
  steers: AcpSteerOptions[];
  /** Resolves once prompt number `n` (from 1) is running. */
  running(n: number): Promise<void>;
  /** Ends the running turn. */
  finish(): void;
  /** Ends it with an error. */
  fail(): void;
  /** Calls one of the step's tools, as the agent does over MCP. */
  callTool(name: string, args: unknown): Promise<unknown>;
}

function result(text: string): AcpTurnResult {
  return {
    stopReason: 'end_turn',
    items: [
      makeMessage('assistant', text),
    ],
    text,
  };
}

function textOf(content: AcpSteerOptions['content']): string {
  return content.map((block) => (block.type === 'text' ? block.text : `<${block.type}>`)).join('');
}

/** An agent whose turns run until `finish()`; `answer` says what a steer comes to. */
function fakeAgent({
  steerable = true,
  kept = false,
  reply = (turn) => `answer ${turn}`,
  answer = async () => 'taken',
}: {
  steerable?: boolean;
  /** A later host can reattach to it, and collects the turn it finds running. */
  kept?: boolean;
  /** What its turn number `turn` (from 1) answers. */
  reply?: (turn: number) => string;
  answer?: (opts: AcpSteerOptions) => Promise<Answer>;
} = {}): FakeAgent {
  const prompts: string[] = [];
  const steers: AcpSteerOptions[] = [];
  let end: (() => void) | undefined;
  let fail: ((cause: Error) => void) | undefined;
  let host: AcpClientHost | undefined;
  const steer = async (opts: AcpSteerOptions) => {
    steers.push(opts);
    const outcome = await answer(opts);
    if (outcome === 'error') {
      throw new AcpConnectError({
        agentId: 'fake',
        message: 'it failed',
      });
    }
    return {
      taken: outcome === 'taken',
    };
  };
  const runTurn = async (
    prompt: string,
    { signal, onStart }: AcpResumeTurnOptions,
  ): Promise<AcpTurnResult> => {
    const turn = Promise.withResolvers<void>();
    end = turn.resolve;
    fail = turn.reject;
    signal?.addEventListener('abort', () => turn.resolve());
    if (signal?.aborted) {
      turn.resolve();
    }
    prompts.push(prompt);
    onStart?.(steer);
    await turn.promise;
    end = undefined;
    return signal?.aborted
      ? {
          ...result(''),
          stopReason: 'cancelled',
        }
      : result(reply(prompts.length));
  };
  const session: AcpSession = {
    sessionId: 's',
    availableCommands: [],
    steerable,
    prompt: (opts) => runTurn(textOf(opts.content), opts),
    steer,
    async cancel() {},
    async setMode() {},
    async setModel() {},
  };
  return {
    prompts,
    steers,
    agent: {
      specificationVersion: 'acp-v1',
      agentId: 'fake',
      async connect(connect) {
        host = connect.host;
        return {
          agentCapabilities: {},
          authMethods: [],
          protocolVersion: 1,
          fingerprintFor: () => 'fake',
          async authenticate() {},
          newSession: async () => session,
          loadSession: async () => session,
          async close() {},
          ...(kept && {
            reattach: HANDLE,
            attachSession: async () => ({
              ...session,
              resumeTurn: async (opts: AcpResumeTurnOptions) => ({
                ...(await runTurn('(collected)', opts)),
                promptId: opts.promptId,
              }),
            }),
            async detach() {},
          }),
        };
      },
    },
    async running(n) {
      await until(() => prompts.length === n && end !== undefined);
    },
    finish() {
      assert(end);
      end();
    },
    fail() {
      assert(fail);
      fail(new Error('the agent failed'));
    },
    async callTool(name, args) {
      assert(host?.tools);
      return await host.tools.call({
        name,
        args,
        signal: new AbortController().signal,
      });
    },
  };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 2e3 && !done(); i += 1) {
    await Bun.sleep(1);
  }
  assert(done());
}

function harnessOf(
  { agent }: FakeAgent,
  opts: {
    storage?: StorageAdapter;
    layers?: ContextLayer[];
    tools?: Tool[];
    baseUrl?: string;
  } = {},
): AgentHarness {
  return new AgentHarness({
    name: 'acp-steers',
    params: {},
    agentGraph: step.acpAgent<ContextData, string, string>({
      id: 'code',
      agent,
      prompt: 'work',
      tools: opts.tools,
    }),
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: opts.baseUrl,
    },
    contextLayers: opts.layers,
    ...(opts.storage
      ? {
          environment: {
            storage: {
              adapter: opts.storage,
            },
          },
        }
      : {}),
  });
}

/** What a fake model answers. */
const DONE = [
  {
    type: 'message',
    id: 'msg_1',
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

/** A tool that asks a model of its own, once `before` is done. */
function thinkTool(before: () => Promise<void> = async () => {}): Tool {
  return tool({
    name: 'think',
    description: 'Ask a model.',
    input: z.object({}),
    output: z.string(),
    execute: async (_args, { harness, ctx }) => {
      await before();
      return await harness.run(
        callModel<ContextData, string, string>({
          id: 'inner',
          model: 'test/model',
        }),
        'inner question',
        ctx,
      );
    },
  });
}

/** Hosts on one storage that take a thread's turn from each other once `lapse()` ends a lease. */
function leasedHosts() {
  const ttlMs = 1e4;
  let now = 0;
  const storage = createInMemoryStorage({
    swap: true,
  });
  return {
    storage,
    lapse: () => {
      now += ttlMs * 2;
    },
    build: ({ agent }: FakeAgent) =>
      new AgentHarness({
        name: 'acp-steers',
        params: {},
        agentGraph: step.acpAgent<ContextData, string, string>({
          id: 'code',
          agent,
          prompt: 'work',
        }),
        environment: {
          storage: {
            adapter: storage,
            lease: {
              ttlMs,
              now: () => now,
            },
          },
        },
      }),
  };
}

/** The framework events of thread `t`, by name without the harness's prefix. */
function eventsOf(harness: AgentHarness): SeenEvent[] {
  const seen: SeenEvent[] = [];
  const read = async () => {
    for await (const event of harness.getFullStream({
      threadId: 't',
    })) {
      if (event.source === 'framework') {
        seen.push({
          name: event.type.replace('acp-steers:', ''),
          data: DataSchema.parse(event.data),
        });
      }
    }
  };
  void read();
  return seen;
}

function send(harness: AgentHarness, text: string, id: string): Promise<unknown> {
  return harness.execute(text, {
    threadId: 't',
    messageId: id,
    deliveryMode: 'between-rounds',
  });
}

async function start(harness: AgentHarness, agent: FakeAgent): Promise<void> {
  await harness.execute('go', {
    threadId: 't',
    messageId: 'go',
  });
  await agent.running(1);
}

//#endregion

describe('a message sent while an ACP step runs', () => {
  it('goes into the running turn, and into the conversation once', async () => {
    const agent = fakeAgent();
    const harness = harnessOf(agent);
    const events = eventsOf(harness);
    await start(harness, agent);
    await send(harness, 'leave the snapshots', 'm1');
    await until(() => events.some(({ name }) => name === 'inbox_injected'));
    agent.finish();
    const answer = await harness.getAgentResponse({
      threadId: 't',
    });

    expect(answer.text).toBe('answer 1');
    expect(agent.prompts).toHaveLength(1);
    expect(agent.steers).toEqual([
      {
        content: [
          {
            type: 'text',
            text: 'leave the snapshots',
          },
        ],
        steerId: 'm1',
      },
    ]);
    expect(events.find(({ name }) => name === 'inbox_injected')?.data).toMatchObject({
      count: 1,
      messageIds: [
        'm1',
      ],
    });
    expect(JSON.stringify(answer.items).split('leave the snapshots').length - 1).toBe(1);
    await harness.close();
  });

  for (const outcome of [
    'late',
    'error',
  ] as const) {
    it(`runs as the next turn when the steer comes to '${outcome}'`, async () => {
      const agent = fakeAgent({
        answer: async () => outcome,
      });
      const harness = harnessOf(agent);
      const events = eventsOf(harness);
      await start(harness, agent);
      await send(harness, 'one', 'm1');
      await send(harness, 'two', 'm2');
      await until(() => events.some(({ name }) => name === 'steer_not_taken'));
      agent.finish();
      await agent.running(2);
      agent.finish();
      await harness.getAgentResponse({
        threadId: 't',
      });

      // The second waits behind the first, so they keep their order.
      expect(agent.steers.map(({ steerId }) => steerId)).toEqual([
        'm1',
      ]);
      expect(agent.prompts[1]).toContain('one');
      expect(events.find(({ name }) => name === 'steer_not_taken')?.data).toMatchObject({
        messageId: 'm1',
        ...(outcome === 'error' && {
          error: 'it failed',
        }),
      });
      await harness.close();
    });
  }

  it('runs as the next turn when the agent cannot be steered', async () => {
    const agent = fakeAgent({
      steerable: false,
    });
    const harness = harnessOf(agent);
    await start(harness, agent);
    await send(harness, 'one', 'm1');
    agent.finish();
    await agent.running(2);
    agent.finish();
    expect(agent.steers).toEqual([]);
    expect(agent.prompts[1]).toContain('one');
    await harness.close();
  });

  it('holds the step until the agent has said whether it took it', async () => {
    const answer = Promise.withResolvers<Answer>();
    const agent = fakeAgent({
      answer: () => answer.promise,
    });
    const harness = harnessOf(agent);
    await start(harness, agent);
    await send(harness, 'one', 'm1');
    await until(() => agent.steers.length === 1);
    agent.finish();
    await Bun.sleep(20);
    expect(agent.prompts).toHaveLength(1);
    answer.resolve('taken');
    const { items } = await harness.getAgentResponse({
      threadId: 't',
    });
    expect(JSON.stringify(items)).toContain('one');
    expect(agent.prompts).toHaveLength(1);
    await harness.close();
  });

  it('is kept for the next turn when the turn is cancelled with it unanswered', async () => {
    const agent = fakeAgent({
      answer: () => new Promise(() => undefined),
    });
    const harness = harnessOf(agent);
    await start(harness, agent);
    await send(harness, 'one', 'm1');
    await until(() => agent.steers.length === 1);
    await harness.execute('stop, do this', {
      threadId: 't',
      deliveryMode: 'interrupt',
    });
    await agent.running(2);
    agent.finish();
    await until(() => agent.prompts.slice(1).join().includes('one'));
    await harness.close();
  });

  it('can be dropped or rewritten by a layer first', async () => {
    const agent = fakeAgent();
    const harness = harnessOf(agent, {
      layers: [
        makeLayer('gate', {
          hooks: {
            onSteer: async ({ steer }) =>
              steer.id === 'm1'
                ? {
                    action: SteerAction.Drop,
                  }
                : {
                    action: SteerAction.Apply,
                    items: [
                      makeMessage('user', 'rewritten'),
                    ],
                  },
          },
        }),
      ],
    });
    const events = eventsOf(harness);
    await start(harness, agent);
    await send(harness, 'one', 'm1');
    await send(harness, 'two', 'm2');
    await until(() => events.some(({ name }) => name === 'inbox_injected'));
    agent.finish();
    await harness.getAgentResponse({
      threadId: 't',
    });
    expect(agent.steers.map(({ content }) => textOf(content))).toEqual([
      'rewritten',
    ]);
    expect(events.some(({ name }) => name === 'steer_dropped')).toBe(true);
    expect(agent.prompts).toHaveLength(1);
    await harness.close();
  });

  it('is kept when the turn is interrupted while layers take it in', async () => {
    const agent = fakeAgent();
    const appending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = harnessOf(agent, {
      storage: createInMemoryStorage(),
      layers: [
        makeLayer('slow', {
          hooks: {
            onItemAppend: async ({ items }) => {
              if (JSON.stringify(items).includes('MSG')) {
                appending.resolve();
                await release.promise;
              }
              return {
                items,
              };
            },
          },
        }),
      ],
    });
    await start(harness, agent);
    await send(harness, 'MSG', 'm1');
    await appending.promise;
    await harness.execute('stop, do this', {
      threadId: 't',
      deliveryMode: 'interrupt',
    });
    release.resolve();
    await agent.running(2);
    agent.finish();
    await until(() => agent.prompts.slice(1).join().includes('MSG') || agent.steers.length > 1);
    await harness.close();
  });

  it('is given to the agent only once a durable thread has stored it', async () => {
    const backing = createInMemoryStorage();
    const gate = Promise.withResolvers<void>();
    let isHeld = false;
    const agent = fakeAgent();
    const harness = harnessOf(agent, {
      storage: {
        ...backing,
        async set(key, value) {
          if (isHeld) {
            await gate.promise;
          }
          await backing.set(key, value);
        },
      },
    });
    await start(harness, agent);
    isHeld = true;
    let isAccepted = false;
    const sent = send(harness, 'one', 'm1').then(() => {
      isAccepted = true;
    });
    await Bun.sleep(20);
    expect(agent.steers).toEqual([]);
    expect(isAccepted).toBe(false);
    gate.resolve();
    await sent;
    await until(() => agent.steers.length === 1);
    agent.finish();
    await harness.close();
  });

  it('is given to the next attempt when a named context is rewound for it', async () => {
    const agent = fakeAgent({
      reply: (turn) => (turn === 1 ? 'not what was asked for' : '"fine"'),
    });
    const harness = new AgentHarness({
      name: 'acp-steers',
      params: {},
      agentGraph: step.acpAgent<ContextData, string, string>({
        id: 'code',
        agent: agent.agent,
        prompt: 'work',
        context: 'side',
        output: z.string(),
        execution: {
          retry: {
            maxAttempts: 2,
            backoff: 'fixed',
            initialDelay: 1,
          },
        },
      }),
    });
    const events = eventsOf(harness);
    await start(harness, agent);
    await send(harness, 'one', 'm1');
    await send(harness, 'two', 'm2');
    await until(() => events.filter(({ name }) => name === 'inbox_injected').length === 2);
    agent.finish();
    await agent.running(2);
    await until(() => agent.steers.length === 4);
    agent.finish();
    await harness.getAgentResponse({
      threadId: 't',
    });
    expect(agent.steers.map(({ steerId }) => steerId)).toEqual([
      'm1',
      'm2',
      'm1',
      'm2',
    ]);
    expect(agent.prompts).toHaveLength(2);
    await harness.close();
  });

  it('is not taken by an agent inside a step whose own agent cannot be steered', async () => {
    const inner = fakeAgent();
    const outer = fakeAgent({
      steerable: false,
    });
    const harness = harnessOf(outer, {
      tools: [
        acpAgentTool({
          name: 'delegate',
          agent: inner.agent,
        }),
      ],
    });
    await start(harness, outer);
    const call = outer.callTool('delegate', {
      prompt: 'inner work',
    });
    await inner.running(1);
    await send(harness, 'for the thread', 'm1');
    await Bun.sleep(20);
    expect(inner.steers).toEqual([]);
    inner.finish();
    await call;
    outer.finish();
    await outer.running(2);
    expect(outer.prompts[1]).toContain('for the thread');
    outer.finish();
    await harness.close();
  });

  it('is not taken by a model inside the step while the agent has it', async () => {
    const answer = Promise.withResolvers<Answer>();
    const agent = fakeAgent({
      answer: () => answer.promise,
    });
    const server = startFakeOpenRouter(() => DONE);
    const harness = harnessOf(agent, {
      baseUrl: server.baseUrl,
      tools: [
        thinkTool(),
      ],
    });
    await start(harness, agent);
    await send(harness, 'MSG', 'm1');
    await until(() => agent.steers.length === 1);
    await agent.callTool('think', {});
    expect(server.rounds).toHaveLength(1);
    expect(JSON.stringify(server.rounds[0]?.input)).not.toContain('MSG');
    answer.resolve('taken');
    agent.finish();
    await harness.getAgentResponse({
      threadId: 't',
    });
    expect(agent.prompts).toHaveLength(1);
    await harness.close();
    server.stop();
  });

  it('is not taken by a model still running when the agent has answered', async () => {
    const agent = fakeAgent();
    const server = startFakeOpenRouter(() => DONE);
    const called = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const harness = harnessOf(agent, {
      baseUrl: server.baseUrl,
      tools: [
        thinkTool(async () => {
          called.resolve();
          await gate.promise;
        }),
      ],
    });
    await start(harness, agent);
    const call = agent.callTool('think', {});
    await called.promise;
    agent.finish();
    await Bun.sleep(20);
    await send(harness, 'LATEMSG', 'm1');
    gate.resolve();
    await call;
    await agent.running(2);
    expect(JSON.stringify(server.rounds)).not.toContain('LATEMSG');
    expect(agent.prompts[1]).toContain('LATEMSG');
    agent.finish();
    await harness.close();
    server.stop();
  });

  it('is left to the model whose tool call runs the agent', async () => {
    const agent = fakeAgent();
    const server = startFakeOpenRouter((input) => {
      const seen = JSON.stringify(input);
      return seen.includes('inner question') || seen.includes('function_call_output')
        ? DONE
        : [
            {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: 'delegate',
              arguments: JSON.stringify({
                prompt: 'go',
              }),
              status: 'completed',
            },
          ];
    });
    const harness = new AgentHarness({
      name: 'acp-steers',
      params: {},
      agentGraph: callModel<ContextData, string, string>({
        id: 'main',
        model: 'test/model',
        tools: [
          acpAgentTool({
            name: 'delegate',
            agent: agent.agent,
            tools: [
              thinkTool(),
            ],
          }),
        ],
      }),
      callModelDefaults: {
        provider: 'openrouter',
        apiKey: 'sk-test',
        baseUrl: server.baseUrl,
      },
    });
    await start(harness, agent);
    await send(harness, 'for the model', 'm1');
    // Nor does a model that the agent's own tool runs take it.
    await agent.callTool('think', {});
    agent.finish();
    await harness.getAgentResponse({
      threadId: 't',
    });
    expect(agent.steers).toEqual([]);
    expect(server.rounds).toHaveLength(3);
    expect(JSON.stringify(server.rounds[1]?.input)).not.toContain('for the model');
    expect(JSON.stringify(server.rounds[2]?.input)).toContain('for the model');
    await harness.close();
    server.stop();
  });
});

describe('a durable turn', () => {
  it('is not offered a message a step still to be replayed took', async () => {
    const storage = createInMemoryStorage();
    let dead = true;
    let after = 0;
    const build = (one: FakeAgent, two: FakeAgent) =>
      new AgentHarness({
        name: 'acp-steers',
        params: {},
        agentGraph: [
          step.acpAgent<ContextData, string, string>({
            id: 'one',
            agent: one.agent,
            prompt: 'one',
            execution: {
              durable: false,
            },
          }),
          step.acpAgent<ContextData, string, string>({
            id: 'two',
            agent: two.agent,
            prompt: 'two',
          }),
          runCode<ContextData, string, string>({
            id: 'after',
            execute: async (text) => {
              after += 1;
              return dead ? await new Promise<string>(() => undefined) : text;
            },
          }),
        ],
        environment: {
          storage: {
            adapter: storage,
          },
        },
      });
    const one = fakeAgent();
    const two = fakeAgent();
    const first = build(one, two);
    const events = eventsOf(first);
    await start(first, one);
    one.finish();
    await two.running(1);
    await send(first, 'STEER', 'm1');
    await until(() => events.some(({ name }) => name === 'inbox_injected'));
    two.finish();
    await until(() => after === 1);

    dead = false;
    const oneAgain = fakeAgent();
    const twoAgain = fakeAgent();
    const second = build(oneAgain, twoAgain);
    await start(second, oneAgain);
    await Bun.sleep(20);
    oneAgain.finish();
    const { items } = await second.getAgentResponse({
      threadId: 't',
    });
    await Bun.sleep(20);
    expect(oneAgain.steers).toEqual([]);
    expect(oneAgain.prompts).toHaveLength(1);
    expect(twoAgain.prompts).toEqual([]);
    expect(JSON.stringify(items)).toContain('STEER');
    await second.close();
  });

  it('does not run a message a finished spawn took again when its host dies after it', async () => {
    const storage = createInMemoryStorage();
    let dead = true;
    let after = 0;
    const build = (inner: FakeAgent, outer: FakeAgent) =>
      new AgentHarness({
        name: 'acp-steers',
        params: {},
        agentGraph: [
          {
            kind: 'spawn',
            id: 'worker',
            steers: 'forward',
            child: step.acpAgent<ContextData, string, string>({
              id: 'code',
              agent: inner.agent,
              prompt: 'work',
            }),
          },
          runCode<ContextData, string, string>({
            id: 'after',
            execute: async (text) => {
              after += 1;
              return dead ? await new Promise<string>(() => undefined) : text;
            },
          }),
          step.acpAgent<ContextData, string, string>({
            id: 'review',
            agent: outer.agent,
            prompt: 'review',
          }),
        ],
        environment: {
          storage: {
            adapter: storage,
          },
        },
      });
    const inner = fakeAgent();
    const first = build(inner, fakeAgent());
    const events = eventsOf(first);
    await start(first, inner);
    await send(first, 'one', 'm1');
    await until(() => events.some(({ name }) => name === 'inbox_injected'));
    inner.finish();
    await until(() => after === 1);

    dead = false;
    const innerAgain = fakeAgent();
    const outer = fakeAgent();
    const second = build(innerAgain, outer);
    await second.execute('go', {
      threadId: 't',
      messageId: 'go',
    });
    await outer.running(1);
    await Bun.sleep(20);
    outer.finish();
    await second.getAgentResponse({
      threadId: 't',
    });
    await Bun.sleep(20);
    expect(innerAgain.prompts).toEqual([]);
    expect(outer.steers).toEqual([]);
    expect(outer.prompts).toHaveLength(1);
    await second.close();
  });

  for (const holder of [
    'finishes',
    'dies in',
  ] as const) {
    it(`leaves a stored message to the host that replaced this one and ${holder} the turn`, async () => {
      const { storage, build, lapse } = leasedHosts();
      const answer = Promise.withResolvers<Answer>();
      const agent = fakeAgent({
        kept: true,
        answer: () => answer.promise,
      });
      const first = build(agent);
      await start(first, agent);
      await send(first, 'STEER', 'm1');
      await until(() => agent.steers.length === 1);

      lapse();
      const next = fakeAgent({
        kept: true,
      });
      const second = build(next);
      const events = eventsOf(second);
      await start(second, next);
      await until(() => events.some(({ name }) => name === 'inbox_injected'));
      if (holder === 'finishes') {
        next.finish();
        await second.getAgentResponse({
          threadId: 't',
        });
      } else {
        lapse();
      }

      const outcomes: string[] = [];
      const ask = () =>
        first
          .getAgentResponse({
            threadId: 't',
          })
          .then(
            () => outcomes.push('answered'),
            () => outcomes.push('failed'),
          );
      const asked = ask().then(ask);
      answer.resolve('late');
      agent.finish();
      await asked;
      await Bun.sleep(100);
      // Whoever asks while the dropped message is looked at is answered too.
      expect(outcomes).toHaveLength(2);
      expect(agent.prompts).toHaveLength(1);
      const { done, ...session } = z
        .looseObject({
          done: z
            .array(
              z.object({
                steers: z.array(z.string()).optional(),
              }),
            )
            .optional(),
        })
        .parse(await storage.get('session:t'));
      // Still waiting only when its turn is. A finished turn names it among those it took.
      expect(JSON.stringify(session).includes('"m1"')).toBe(holder === 'dies in');
      expect(done?.map(({ steers }) => steers)).toEqual(
        holder === 'dies in'
          ? undefined
          : [
              [
                'm1',
              ],
            ],
      );
    });
  }

  it('does not run a message twice when the host that took it over is replaced as well', async () => {
    const { build, lapse } = leasedHosts();
    const hanging = () =>
      fakeAgent({
        kept: true,
        answer: () => new Promise(() => undefined),
      });
    const dead = hanging();
    const zero = build(dead);
    await start(zero, dead);
    await send(zero, 'STEER', 'm1');
    await until(() => dead.steers.length === 1);

    lapse();
    const answer = Promise.withResolvers<Answer>();
    const agent = fakeAgent({
      kept: true,
      answer: () => answer.promise,
    });
    const first = build(agent);
    await start(first, agent);
    await until(() => agent.steers.length === 1);

    lapse();
    const last = fakeAgent({
      kept: true,
    });
    const second = build(last);
    const events = eventsOf(second);
    await start(second, last);
    await until(() => events.some(({ name }) => name === 'inbox_injected'));
    last.finish();
    await second.getAgentResponse({
      threadId: 't',
    });

    answer.resolve('late');
    agent.finish();
    await Bun.sleep(100);
    expect(agent.prompts).toHaveLength(1);
  });

  for (const isLeased of [
    true,
    false,
  ]) {
    it(`gives a taken message up with its turn when that is aborted ${isLeased ? 'under' : 'without'} a lease`, async () => {
      const agent = fakeAgent();
      const harness = isLeased
        ? leasedHosts().build(agent)
        : harnessOf(agent, {
            storage: createInMemoryStorage(),
          });
      const events = eventsOf(harness);
      await start(harness, agent);
      await send(harness, 'STEER', 'm1');
      await until(() => events.some(({ name }) => name === 'inbox_injected'));
      await harness.abort({
        threadId: 't',
      });
      await Bun.sleep(20);
      expect(agent.prompts).toHaveLength(1);

      await harness.execute('something else', {
        threadId: 't',
        messageId: 'm2',
      });
      await agent.running(2);
      await Bun.sleep(20);
      expect(agent.steers).toHaveLength(1);
      agent.finish();
      await harness.close();
    });
  }

  it('does not offer a message waiting behind another when a second host applied it', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const build = ({ agent }: FakeAgent) =>
      new AgentHarness({
        name: 'acp-steers',
        params: {},
        agentGraph: {
          kind: 'spawn',
          id: 'worker',
          steers: 'forward',
          child: step.acpAgent<ContextData, string, string>({
            id: 'code',
            agent,
            prompt: 'work',
          }),
        },
        environment: {
          storage: {
            adapter: storage,
            lease: {
              ttlMs: 1e4,
            },
          },
        },
      });
    const agentA = fakeAgent();
    const agentB = fakeAgent();
    const a = build(agentA);
    const b = build(agentB);
    const events = eventsOf(a);
    await start(a, agentA);
    await b.execute('for b', {
      threadId: 't',
      messageId: 'm2',
    });
    await send(b, 'STEER', 'm1');
    // Whichever host gets the lease next, one agent alone is given the steer.
    await a.execute('next', {
      threadId: 't',
      messageId: 'm3',
    });
    agentA.finish();
    await until(() => agentA.prompts.length === 2 || agentB.prompts.length === 1);
    if (agentA.prompts.length === 2) {
      await until(() => events.some(({ name }) => name === 'inbox_injected'));
      agentA.finish();
    }
    await agentB.running(1);
    await Bun.sleep(20);
    expect(agentA.steers.length + agentB.steers.length).toBe(1);
    agentB.finish();
    await Promise.all([
      a.close(),
      b.close(),
    ]);
  });

  for (const isLeased of [
    true,
    false,
  ]) {
    it(`still gives it up when the turn failed, resumed and is aborted before it is offered ${isLeased ? 'under' : 'without'} a lease`, async () => {
      const agent = fakeAgent({
        kept: true,
      });
      const connecting = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let isGated = false;
      const { connect } = agent.agent;
      agent.agent.connect = async (opts) => {
        if (isGated) {
          connecting.resolve();
          await gate.promise;
        }
        return await connect(opts);
      };
      const harness = isLeased
        ? leasedHosts().build(agent)
        : harnessOf(agent, {
            storage: createInMemoryStorage(),
          });
      const events = eventsOf(harness);
      await start(harness, agent);
      await send(harness, 'STEER', 'm1');
      await until(() => events.some(({ name }) => name === 'inbox_injected'));
      agent.fail();
      await expect(
        harness.getAgentResponse({
          threadId: 't',
        }),
      ).rejects.toThrow();

      isGated = true;
      await harness.execute('go', {
        threadId: 't',
        messageId: 'go',
      });
      await connecting.promise;
      const aborted = harness.abort({
        threadId: 't',
      });
      gate.resolve();
      await aborted;
      await Bun.sleep(50);
      // Whoever sent it is told so, and once.
      const told = events.findIndex(
        ({ name, data }) => name === 'turn_started' && JSON.stringify(data).includes('m1'),
      );
      expect(events.slice(told).map(({ name }) => name)).toEqual([
        'turn_started',
        'turn_aborted',
      ]);

      isGated = false;
      const before = agent.prompts.length;
      await harness.execute('something else', {
        threadId: 't',
        messageId: 'm2',
      });
      await agent.running(before + 1);
      await Bun.sleep(20);
      expect(agent.steers).toHaveLength(1);
      agent.finish();
      await harness.close();
    });
  }

  it('leaves a message to the turn of the host that replaced this one when that took it and failed', async () => {
    const { storage, build, lapse } = leasedHosts();
    const answer = Promise.withResolvers<Answer>();
    const agent = fakeAgent({
      kept: true,
      answer: () => answer.promise,
    });
    const first = build(agent);
    await start(first, agent);
    await send(first, 'STEER', 'm1');
    await until(() => agent.steers.length === 1);

    lapse();
    const next = fakeAgent({
      kept: true,
    });
    const second = build(next);
    const events = eventsOf(second);
    await start(second, next);
    await until(() => events.some(({ name }) => name === 'inbox_injected'));
    next.fail();
    await expect(
      second.getAgentResponse({
        threadId: 't',
      }),
    ).rejects.toThrow();

    answer.resolve('late');
    agent.finish();
    await Bun.sleep(100);
    expect(agent.prompts).toHaveLength(1);
    // Redelivering its messages can still resume it.
    expect(await storage.get('session:t')).toMatchObject({
      turn: {
        messageIds: [
          'go',
        ],
        takenSteers: [
          'm1',
        ],
      },
    });
  });

  it('keeps the order of messages sent before and after a host took the turn over', async () => {
    const { build, lapse } = leasedHosts();
    const dead = fakeAgent({
      kept: true,
      answer: () => new Promise(() => undefined),
    });
    const first = build(dead);
    await start(first, dead);
    await send(first, 'one', 'm1');
    await until(() => dead.steers.length === 1);

    const next = fakeAgent({
      kept: true,
    });
    const second = build(next);
    await second.execute('go', {
      threadId: 't',
      messageId: 'go',
    });
    await send(second, 'two', 'm2');
    lapse();
    await until(() => next.steers.length === 2);
    expect(next.steers.map(({ steerId }) => steerId)).toEqual([
      'm1',
      'm2',
    ]);
    next.finish();
    await second.close();
  });

  it('forgets a taken message in the write that ends it', async () => {
    const storage = createInMemoryStorage();
    const agent = fakeAgent();
    const harness = harnessOf(agent, {
      storage,
    });
    const events = eventsOf(harness);
    await start(harness, agent);
    await send(harness, 'one', 'm1');
    await until(() => events.some(({ name }) => name === 'inbox_injected'));
    agent.finish();
    await harness.getAgentResponse({
      threadId: 't',
    });
    await harness.close();

    const next = fakeAgent();
    const second = harnessOf(next, {
      storage,
    });
    await second.execute('again', {
      threadId: 't',
      messageId: 'again',
    });
    await next.running(1);
    next.finish();
    await second.getAgentResponse({
      threadId: 't',
    });
    await Bun.sleep(20);
    expect(next.prompts).toHaveLength(1);
    expect(next.steers).toEqual([]);
    await second.close();
  });

  it('does not run a taken message again when its host dies after the step', async () => {
    const storage = createInMemoryStorage();
    const agent = fakeAgent();
    let dead = true;
    let after = 0;
    const build = ({ agent }: FakeAgent) =>
      new AgentHarness({
        name: 'acp-steers',
        params: {},
        agentGraph: [
          step.acpAgent<ContextData, string, string>({
            id: 'code',
            agent,
            prompt: 'work',
          }),
          runCode<ContextData, string, string>({
            id: 'after',
            execute: async (text) => {
              after += 1;
              return dead ? await new Promise<string>(() => undefined) : text;
            },
          }),
        ],
        environment: {
          storage: {
            adapter: storage,
          },
        },
      });
    const first = build(agent);
    const events = eventsOf(first);
    await start(first, agent);
    await send(first, 'one', 'm1');
    await until(() => events.some(({ name }) => name === 'inbox_injected'));
    agent.finish();
    await until(() => after === 1);

    dead = false;
    const next = fakeAgent();
    const second = build(next);
    await second.execute('go', {
      threadId: 't',
      messageId: 'go',
    });
    const answer = await second.getAgentResponse({
      threadId: 't',
    });
    expect(answer.text).toBe('answer 1');
    expect(JSON.stringify(answer.items).split('"one"').length - 1).toBe(1);
    await Bun.sleep(20);
    expect(next.prompts).toEqual([]);
    expect(after).toBe(2);
    await second.close();
  });
});

describe('the order of messages sent while an ACP step runs', () => {
  /** Sent in one tick; Items take longer to check than a string. */
  function sendMixed(harness: AgentHarness): Promise<unknown> {
    return Promise.all(
      [
        'm1',
        'm2',
        'm3',
        'm4',
        'm5',
      ].map((id, index) =>
        harness.execute(
          index % 2 === 0
            ? [
                makeMessage('user', `text ${id}`, id),
              ]
            : `text ${id}`,
          {
            threadId: 't',
            messageId: id,
            deliveryMode: index < 2 ? 'next-item' : 'between-rounds',
          },
        ),
      ),
    );
  }

  const ORDER = [
    'text m1',
    'text m2',
    'text m3',
    'text m4',
    'text m5',
  ];

  /** The messages `text` holds, in order. */
  function sentIn(text: string): string[] {
    return [
      ...text.matchAll(/text m\d/g),
    ].map(([found]) => found);
  }

  for (const isDurable of [
    false,
    true,
  ]) {
    const kind = isDurable ? 'a durable thread' : 'a thread in memory';
    const storageOf = (): StorageAdapter | undefined =>
      isDurable
        ? createInMemoryStorage({
            swap: true,
          })
        : undefined;

    it(`is the order the agent takes them in, on ${kind}`, async () => {
      const agent = fakeAgent();
      const harness = harnessOf(agent, {
        storage: storageOf(),
      });
      await start(harness, agent);
      await sendMixed(harness);
      await until(() => agent.steers.length === ORDER.length);
      agent.finish();
      const { items } = await harness.getAgentResponse({
        threadId: 't',
      });
      expect(agent.steers.map(({ content }) => textOf(content))).toEqual(ORDER);
      expect(sentIn(JSON.stringify(items))).toEqual(ORDER);
      expect(agent.prompts).toHaveLength(1);
      await harness.close();
    });

    it(`is the order they run in when the agent takes none, on ${kind}`, async () => {
      const agent = fakeAgent({
        steerable: false,
      });
      const harness = harnessOf(agent, {
        storage: storageOf(),
      });
      await start(harness, agent);
      await sendMixed(harness);
      const sent = () => sentIn(agent.prompts.slice(1).join(' '));
      for (let turn = 1; sent().length < ORDER.length; turn += 1) {
        agent.finish();
        await agent.running(turn + 1);
      }
      agent.finish();
      expect(sent()).toEqual(ORDER);
      expect(agent.steers).toEqual([]);
      await harness.close();
    });
  }
});

describe('an empty message sent while an ACP step runs', () => {
  for (const deliveryMode of [
    'between-rounds',
    'next-item',
  ] as const) {
    for (const [kind, input] of [
      [
        'blank text',
        ' \n',
      ],
      [
        'no Items',
        [],
      ],
      [
        'a blank user item',
        [
          makeMessage('user', ' '),
        ],
      ],
    ] as const) {
      it(`is refused and never offered to the agent: ${kind} as ${deliveryMode}`, async () => {
        const storage = createInMemoryStorage({
          swap: true,
        });
        const agent = fakeAgent();
        const harness = harnessOf(agent, {
          storage,
        });
        await start(harness, agent);
        const refused = harness.execute(
          typeof input === 'string'
            ? input
            : [
                ...input,
              ],
          {
            threadId: 't',
            messageId: 'empty',
            deliveryMode,
          },
        );
        const taken = send(harness, 'one', 'm1');
        const error = await refused.then(
          () => undefined,
          (cause: unknown) => cause,
        );
        assert(isNoeticConfigError(error));
        expect(error.code).toBe('EMPTY_MESSAGE');
        await taken;
        await until(() => agent.steers.length > 0);
        expect(JSON.stringify(await storage.get('session:t'))).not.toContain('"empty"');
        agent.finish();
        await harness.getAgentResponse({
          threadId: 't',
        });
        await Bun.sleep(20);
        expect(agent.steers.map(({ steerId }) => steerId)).toEqual([
          'm1',
        ]);
        expect(agent.prompts).toHaveLength(1);
        await harness.close();
      });
    }
  }
});
