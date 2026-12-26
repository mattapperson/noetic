/**
 * Turns that share one agent session (`session.reuse`) take it one at a time: until a
 * turn's prompt is answered, everything the agent asks or says is that turn's
 * (spec 27 § Session reuse and lifetime).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type {
  AcpAgent,
  AcpClientHost,
  AcpPromptOptions,
  AcpSession,
  AcpTurnResult,
  Context,
  ContextData,
  ContextLayer,
  Item,
} from '@noetic-tools/types';
import { frameworkCast, SteeringAction } from '@noetic-tools/types';
import { z } from 'zod';
import { AgentHarness, createInMemorySubprocessAdapter, step, tool } from '../../src/index';
import { makeMessage, sleep } from '../_helpers';

//#region Agent

const REQUEST = {
  sessionId: 's',
  toolCall: {
    toolCallId: 'call-1',
    title: 'Write the file',
  },
  options: [],
} satisfies Parameters<NonNullable<AcpClientHost['onPermissionRequest']>>[0];

interface Fake {
  readonly agent: AcpAgent;
  readonly host: AcpClientHost;
  /** What was asked of the agent, in order. */
  readonly log: string[];
  /** Set to make a prompt do something with the host before it is answered. */
  during?: (text: string, opts: AcpPromptOptions) => Promise<void>;
  cancels: number;
}

/** An agent with one session, which takes whatever it is asked at once: it queues nothing. */
function fakeAgent(): Fake {
  let host: AcpClientHost | undefined;
  const fake: Fake = {
    log: [],
    cancels: 0,
    get host() {
      if (!host) {
        throw new Error('The agent is not connected.');
      }
      return host;
    },
    agent: {
      specificationVersion: 'acp-v1',
      agentId: 'shared',
      async connect(options) {
        host = options.host;
        return {
          agentCapabilities: {},
          authMethods: [],
          protocolVersion: 1,
          fingerprintFor: () => 'same',
          async authenticate() {},
          newSession: async () => session,
          loadSession: async () => session,
          async close() {},
        };
      },
    },
  };
  const session: AcpSession = {
    sessionId: 's',
    availableCommands: [],
    prompt: async (opts): Promise<AcpTurnResult> => {
      const text = opts.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('')
        .split('\n')
        .at(-1);
      fake.log.push(`prompt ${text}`);
      await fake.during?.(text ?? '', opts);
      fake.log.push(`answer ${text}`);
      return {
        stopReason: opts.signal?.aborted ? 'cancelled' : 'end_turn',
        items: [
          makeMessage('assistant', `did ${text}`),
        ],
        text: `did ${text}`,
      };
    },
    async cancel() {
      fake.cancels += 1;
    },
    setMode: async (mode) => {
      fake.log.push(`mode ${mode}`);
    },
    setModel: async (model) => {
      fake.log.push(`model ${model}`);
    },
  };
  return fake;
}

//#endregion

//#region Harness

const open: AgentHarness[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((harness) => harness.close()));
});

function lastUserText(ctx: Context): string {
  const last = ctx.itemLog.items.findLast(
    (item) => item.type === 'message' && item.role === 'user',
  );
  const parts = last?.type === 'message' && typeof last.content !== 'string' ? last.content : [];
  return parts.map((part) => ('text' in part ? part.text : '')).join('');
}

/** One step, whose permission handler and mode tell the thread it runs on. */
function harnessOn(
  fake: Fake,
  opts: {
    asked?: string[];
    mode?: (ctx: Context) => string | undefined;
    tools?: (ctx: Context) => ReturnType<typeof tool>[];
    layers?: ContextLayer[];
  } = {},
): AgentHarness {
  const harness = new AgentHarness({
    name: 'shared',
    params: {},
    contextLayers: opts.layers,
    environment: {
      subprocess: createInMemorySubprocessAdapter(),
    },
    agentGraph: step.acpAgent<ContextData, string, string>({
      id: 'code',
      agent: fake.agent,
      mode: opts.mode,
      prompt: (ctx) => lastUserText(ctx),
      tools: opts.tools ?? [],
      onPermissionRequest: async (_request, ctx) => {
        opts.asked?.push(ctx.threadId);
        return {
          decision: 'allow',
        };
      },
      session: {
        reuse: 'k',
        keepAlive: 'harness',
      },
    }),
  });
  open.push(harness);
  return harness;
}

const on = (threadId: string) => ({
  threadId,
});

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i += 1) {
    await sleep(5);
  }
  expect(condition()).toBe(true);
}

/** Start `first` on thread `a`, and send `second` to thread `b` while the agent works on it. */
async function overlap(
  harness: AgentHarness,
  fake: Fake,
  whileBothRun: () => Promise<void>,
): Promise<void> {
  const go = Promise.withResolvers<void>();
  const earlier = fake.during;
  fake.during = async (text, opts) => {
    if (text === 'first') {
      await go.promise;
      await whileBothRun();
    }
    await earlier?.(text, opts);
  };
  await harness.execute('first', on('a'));
  await until(() => fake.log.includes('prompt first'));
  await harness.execute('second', on('b'));
  await sleep(50);
  go.resolve();
}

//#endregion

describe('turns on a shared session', () => {
  it('each answer the permission requests of their own prompt', async () => {
    const fake = fakeAgent();
    const asked: string[] = [];
    const harness = harnessOn(fake, {
      asked,
    });
    fake.during = async (text) => {
      if (text === 'second') {
        await fake.host.onPermissionRequest?.(REQUEST);
      }
    };
    await overlap(harness, fake, async () => {
      await fake.host.onPermissionRequest?.(REQUEST);
    });
    expect((await harness.getAgentResponse(on('b'))).text).toBe('did second');
    expect(asked).toEqual([
      'a',
      'b',
    ]);
  });

  it('each stream what the agent says to their own prompt', async () => {
    const fake = fakeAgent();
    const harness = harnessOn(fake);
    const heard: Record<string, string> = {
      a: '',
      b: '',
    };
    const listen = async (threadId: string): Promise<void> => {
      for await (const delta of harness.getTextStream(on(threadId))) {
        heard[threadId] += delta;
      }
    };
    void listen('a');
    void listen('b');
    await overlap(harness, fake, async () => {
      fake.host.onSessionUpdate({
        sessionId: 's',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'for the first',
          },
        },
      });
    });
    await harness.getAgentResponse(on('b'));
    expect(heard.a).toContain('for the first');
    expect(heard.b).not.toContain('for the first');
  });

  it('keep the tools of the prompt that runs when the turn that waits gives none', async () => {
    const fake = fakeAgent();
    const look = tool({
      name: 'look',
      description: 'Look.',
      input: z.object({}),
      output: z.string(),
      execute: async () => 'seen',
    });
    const harness = harnessOn(fake, {
      tools: (ctx) =>
        ctx.threadId === 'a'
          ? [
              look,
            ]
          : [],
    });
    let output: string | undefined;
    await overlap(harness, fake, async () => {
      const result = await fake.host.tools?.call({
        name: 'look',
        args: {},
        signal: new AbortController().signal,
      });
      output = result?.output;
    });
    await harness.getAgentResponse(on('a'));
    await harness.getAgentResponse(on('b'));
    expect(output).toBe('seen');
  });

  it('select their mode when the prompt before theirs is answered, never under it', async () => {
    const fake = fakeAgent();
    const harness = harnessOn(fake, {
      mode: (ctx) => `mode-${ctx.threadId}`,
    });
    await overlap(harness, fake, async () => undefined);
    await harness.getAgentResponse(on('b'));
    expect(fake.log).toEqual([
      'mode mode-a',
      'prompt first',
      'answer first',
      'mode mode-b',
      'prompt second',
      'answer second',
    ]);
  });

  it("finish a layer's guidance, under their own handlers and mode, before another turn starts", async () => {
    const fake = fakeAgent();
    const asked: string[] = [];
    let guided = false;
    const harness = harnessOn(fake, {
      asked,
      mode: (ctx) => `mode-${ctx.threadId}`,
      layers: [
        {
          id: 'guide',
          slot: 1,
          scope: 'execution',
          hooks: {
            afterModelCall: async ({ ctx }) => {
              if (ctx.threadId !== 'a' || guided) {
                return {
                  decision: {
                    action: SteeringAction.Allow,
                  },
                };
              }
              guided = true;
              await sleep(20);
              return {
                decision: {
                  action: SteeringAction.Guide,
                  guidance: 'again',
                },
              };
            },
          },
        },
      ],
    });
    fake.during = async (text) => {
      if (text === 'again') {
        await fake.host.onPermissionRequest?.(REQUEST);
      }
    };
    await overlap(harness, fake, async () => undefined);
    await harness.getAgentResponse(on('a'));
    await harness.getAgentResponse(on('b'));
    expect(asked).toEqual([
      'a',
    ]);
    // The guidance is about the answer just given, so nothing may come between the two.
    expect(fake.log).toEqual([
      'mode mode-a',
      'prompt first',
      'answer first',
      'prompt again',
      'answer again',
      'mode mode-b',
      'prompt second',
      'answer second',
    ]);
  });

  it('fail for their own tool that breaks after the agent answered, while a turn without tools waits', async () => {
    const fake = fakeAgent();
    const work = Promise.withResolvers<void>();
    const broken = tool({
      name: 'broken',
      description: 'Decorates its result into an invalid item.',
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        await work.promise;
        return 'worked';
      },
      decorateResultItem: () =>
        frameworkCast<Item>({
          type: 'not-an-item',
        }),
    });
    const harness = harnessOn(fake, {
      tools: (ctx) =>
        ctx.threadId === 'a'
          ? [
              broken,
            ]
          : [],
    });
    await overlap(harness, fake, async () => {
      void fake.host.tools?.call({
        name: 'broken',
        args: {},
        signal: new AbortController().signal,
      });
      await sleep(20);
    });
    await until(() => fake.log.includes('answer first'));
    await sleep(50);
    work.resolve();
    await expect(harness.getAgentResponse(on('a'))).rejects.toThrow();
    expect((await harness.getAgentResponse(on('b'))).text).toBe('did second');
  });

  it('refuse a step that a tool of the one that has the session runs on it', async () => {
    const fake = fakeAgent();
    const failures: unknown[] = [];
    const inner = step.acpAgent<ContextData, string, string>({
      id: 'inner',
      agent: fake.agent,
      prompt: 'inner',
      session: {
        reuse: 'k',
        keepAlive: 'harness',
      },
    });
    const harness = harnessOn(fake, {
      tools: () => [
        tool({
          name: 'delegate',
          description: 'Run a step.',
          input: z.object({}),
          output: z.string(),
          execute: async (_args, { ctx }) => {
            await harness.run(inner, '', ctx).catch((error: unknown) => failures.push(error));
            return 'asked';
          },
        }),
      ],
    });
    fake.during = async () => {
      await fake.host.tools?.call({
        name: 'delegate',
        args: {},
        signal: new AbortController().signal,
      });
    };
    await harness.execute('first', on('a'));
    expect((await harness.getAgentResponse(on('a'))).text).toBe('did first');
    expect(failures).toMatchObject([
      {
        code: 'ACP_REUSE_NESTED',
      },
    ]);
  });

  it('let go of an aborted turn that waits, and leave the one that runs its handlers', async () => {
    const fake = fakeAgent();
    const asked: string[] = [];
    const harness = harnessOn(fake, {
      asked,
    });
    await overlap(harness, fake, async () => {
      await harness.abort(on('b'));
      await until(() => harness.getStatus(on('b')).kind === 'idle');
      await fake.host.onPermissionRequest?.(REQUEST);
    });
    expect((await harness.getAgentResponse(on('a'))).text).toBe('did first');
    expect(asked).toEqual([
      'a',
    ]);
    expect(fake.log).not.toContain('prompt second');
    expect(fake.cancels).toBe(0);
    // The place it gave up is passed on.
    await harness.execute('third', on('b'));
    expect((await harness.getAgentResponse(on('b'))).text).toBe('did third');
  });
});

describe('a permission request that nobody but the harness answers', () => {
  it('does not wait for itself when its approver asks under its id', async () => {
    const fake = fakeAgent();
    const answers: unknown[] = [];
    fake.during = async () => {
      answers.push(await fake.host.approvePermission?.(REQUEST));
    };
    const harness: AgentHarness = new AgentHarness({
      name: 'asks',
      params: {},
      environment: {
        subprocess: createInMemorySubprocessAdapter(),
      },
      agentGraph: step.acpAgent<ContextData, string, string>({
        id: 'code',
        agent: fake.agent,
        prompt: () => 'go',
        tools: [],
      }),
      onHeld: async ({ name }) => {
        expect(name).toBe('manager');
        return {
          action: 'allow',
        };
      },
      approveToolCall: async ({ toolName, toolArgs, callId, ctx }) => {
        assert(ctx.harness.approve && callId !== undefined);
        return toolName === 'manager'
          ? {
              action: 'hold',
            }
          : ctx.harness.approve({
              toolName: 'manager',
              toolArgs,
              callId,
              ctx,
            });
      },
    });
    open.push(harness);
    await harness.execute('go', on('a'));
    await until(() => answers.length === 1);
    expect(answers).toEqual([
      {
        decision: 'allow',
      },
    ]);
  });
});
