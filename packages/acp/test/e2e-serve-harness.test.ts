/**
 * The end-to-end proof the mock-based suite cannot give: a REAL `AgentHarness`
 * (real interpreter, real tool loop, real event bracket — only the model
 * client is faked) served through `toAcpAgent` over loopback and driven by
 * Noetic's own ACP client.
 *
 * This is what retires the mock-forced findings: the `failed`/`completed`
 * outcomes below come from core's own `tool_call_completed` events, the gate
 * runs inside core's real `beforeToolCall` pipeline, and the additive layer
 * injection is proven against a harness that HAS layers of its own.
 *
 * `@noetic-tools/core` is a devDependency of this package for exactly this
 * test; the src → src boundary (`acp` never imports `core`) is untouched.
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextData } from '@noetic-tools/context';
import type { StorageAdapter } from '@noetic-tools/core';
import {
  AgentHarness,
  channel,
  createInMemoryStorage,
  invokeTool,
  runCode,
  tool,
} from '@noetic-tools/core';
import type { AcpSessionNotification, ContextLayer, LLMResponse, Step } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { openAcpConnection } from '../src/connection';
import { toAcpAgent } from '../src/serve';
import type { AcpServeHarnessSource, AcpServeOptions } from '../src/serve-types';
import { loopbackTransport } from '../src/transport-loopback';
import { MemoryFs, RecordingShell } from './_helpers';

//#region Fake model clients

type MockModelResponse = LLMResponse & {
  id: string;
  output: LLMResponse['items'];
  status?: string;
};

function finalMessageResponse(text: string): MockModelResponse {
  return frameworkCast<MockModelResponse>({
    id: 'resp-final',
    status: 'completed',
    output: [
      {
        id: 'msg-final',
        status: 'completed',
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text,
          },
        ],
      },
    ],
    items: [],
    usage: {
      inputTokens: 5,
      outputTokens: 2,
    },
    cost: 0.001,
  });
}

/** Round 1 requests one tool call; round 2 finishes with a message. */
class ToolCallThenDoneClient {
  calls = 0;

  constructor(
    private readonly toolName: string,
    private readonly args: Record<string, unknown>,
  ) {}

  callModel(): {
    getFullResponsesStream: () => AsyncIterable<unknown>;
    getResponse: () => Promise<MockModelResponse>;
  } {
    return {
      async *getFullResponsesStream() {},
      getResponse: async () => {
        this.calls += 1;
        if (this.calls === 1) {
          return frameworkCast<MockModelResponse>({
            id: 'resp-tool-call',
            status: 'completed',
            output: [
              {
                id: 'fc-1',
                status: 'completed',
                type: 'function_call',
                callId: 'call-e2e-1',
                name: this.toolName,
                arguments: JSON.stringify(this.args),
              },
            ],
            items: [],
            usage: {
              inputTokens: 5,
              outputTokens: 2,
            },
          });
        }
        return finalMessageResponse('all done');
      },
    };
  }
}

function installClient(harness: AgentHarness<Record<string, never>>, client: unknown): void {
  frameworkCast<{
    llm: {
      client: unknown;
    };
  }>(harness).llm.client = client;
}

//#endregion

//#region Rig

interface E2eRig {
  updates: AcpSessionNotification[];
  connection: Awaited<ReturnType<typeof openAcpConnection>>;
  session: Awaited<ReturnType<Awaited<ReturnType<typeof openAcpConnection>>['newSession']>>;
  close(): Promise<void>;
}

async function serveRealHarness(
  harness: AcpServeHarnessSource,
  serveOptions: AcpServeOptions,
  clientPermissions?: {
    default: 'allow' | 'deny';
  },
): Promise<E2eRig> {
  const transport = await loopbackTransport(toAcpAgent(harness, serveOptions))({
    cwd: '/workspace',
  });
  const updates: AcpSessionNotification[] = [];
  const connection = await openAcpConnection({
    agentId: 'e2e-serve',
    transport,
    host: {
      cwd: '/workspace',
      fs: new MemoryFs(),
      shell: new RecordingShell(),
      threadId: 'e2e-client',
      permissions: clientPermissions,
      onSessionUpdate: (notification) => {
        updates.push(notification);
      },
    },
  });
  const session = await connection.newSession({
    cwd: '/workspace',
  });
  return {
    updates,
    connection,
    session,
    close: () => connection.close(),
  };
}

function toolCallUpdates(updates: AcpSessionNotification[]): Array<{
  status?: string | null;
  toolCallId: string;
  contentText: string;
}> {
  const out: Array<{
    status?: string | null;
    toolCallId: string;
    contentText: string;
  }> = [];
  for (const notification of updates) {
    const update = notification.update;
    if (update.sessionUpdate !== 'tool_call_update') {
      continue;
    }
    const texts: string[] = [];
    for (const entry of update.content ?? []) {
      if (entry.type === 'content' && entry.content.type === 'text') {
        texts.push(entry.content.text);
      }
    }
    out.push({
      status: update.status,
      toolCallId: update.toolCallId,
      contentText: texts.join(''),
    });
  }
  return out;
}

const DeployInput = z.object({
  what: z.string(),
});

//#endregion

describe('real AgentHarness served over ACP (end to end)', () => {
  it('a policy-denied tool NEVER runs and reports failed with the refusal', async () => {
    let toolRan = false;
    const deploy = tool({
      name: 'deploy',
      description: 'Deploy something',
      input: DeployInput,
      output: z.object({
        ok: z.boolean(),
      }),
      execute: async () => {
        toolRan = true;
        return {
          ok: true,
        };
      },
      acp: {
        kind: 'execute',
      },
    });
    /** The harness's OWN observational layer — proves additive injection. */
    const observedCallIds: Array<string | undefined> = [];
    const observerLayer = frameworkCast<ContextLayer>({
      id: 'observer',
      slot: 10,
      scope: 'execution',
      hooks: {
        beforeToolCall: async (params: { callId?: string }) => {
          observedCallIds.push(params.callId);
          return {
            decision: {
              action: 'allow',
            },
          };
        },
      },
    });
    const graph: Step<ContextData, string, string> = frameworkCast<
      Step<ContextData, string, string>
    >({
      kind: 'callModel',
      id: 'act',
      model: 'test/model',
      tools: [
        deploy,
      ],
    });
    const harness = new AgentHarness({
      name: 'e2e-deny',
      agentGraph: graph,
      params: {},
      contextLayers: [
        observerLayer,
      ],
    });
    installClient(
      harness,
      new ToolCallThenDoneClient('deploy', {
        what: 'prod',
      }),
    );

    const rig = await serveRealHarness(harness, {
      tools: [
        {
          name: 'deploy',
          acp: deploy.acp,
        },
      ],
      permissions: {
        rules: [
          {
            tool: 'deploy',
            decision: 'deny',
          },
        ],
      },
    });
    const result = await rig.session.prompt({
      content: [
        {
          type: 'text',
          text: 'deploy to prod',
        },
      ],
    });

    expect(result.stopReason).toBe('end_turn');
    expect(toolRan).toBe(false);
    const completions = toolCallUpdates(rig.updates);
    const failed = completions.find((u) => u.status === 'failed');
    assert(failed);
    expect(failed.toolCallId).toBe('call-e2e-1');
    expect(failed.contentText).toContain('denied');
    // The harness's own layer ran alongside the injected gate, and core
    // handed it the model's callId — the additive-injection + correlation
    // guarantees, proven on the real pipeline.
    expect(observedCallIds).toEqual([
      'call-e2e-1',
    ]);
    await rig.close();
  });

  it('an allowed tool runs, completes with its output, and the reply streams', async () => {
    let toolRan = false;
    const add = tool({
      name: 'add',
      description: 'Add two numbers',
      input: z.object({
        a: z.number(),
        b: z.number(),
      }),
      output: z.object({
        sum: z.number(),
      }),
      execute: async (args) => {
        toolRan = true;
        return {
          sum: args.a + args.b,
        };
      },
    });
    const graph: Step<ContextData, string, string> = frameworkCast<
      Step<ContextData, string, string>
    >({
      kind: 'callModel',
      id: 'act',
      model: 'test/model',
      tools: [
        add,
      ],
    });
    const harness = new AgentHarness({
      name: 'e2e-allow',
      agentGraph: graph,
      params: {},
    });
    installClient(
      harness,
      new ToolCallThenDoneClient('add', {
        a: 2,
        b: 3,
      }),
    );

    const rig = await serveRealHarness(harness, {});
    const result = await rig.session.prompt({
      content: [
        {
          type: 'text',
          text: 'add 2 and 3',
        },
      ],
    });

    expect(result.stopReason).toBe('end_turn');
    expect(toolRan).toBe(true);
    const completions = toolCallUpdates(rig.updates);
    const completed = completions.find((u) => u.status === 'completed');
    assert(completed);
    expect(completed.contentText).toContain('5');
    expect(completions.some((u) => u.status === 'failed')).toBe(false);
    await rig.close();
  });

  it('an ask flows pending → in_progress (grant) → completed over the wire', async () => {
    const add = tool({
      name: 'add',
      description: 'Add two numbers',
      input: z.object({
        a: z.number(),
        b: z.number(),
      }),
      output: z.object({
        sum: z.number(),
      }),
      execute: async (args) => ({
        sum: args.a + args.b,
      }),
    });
    const graph: Step<ContextData, string, string> = frameworkCast<
      Step<ContextData, string, string>
    >({
      kind: 'callModel',
      id: 'act',
      model: 'test/model',
      tools: [
        add,
      ],
    });
    const harness = new AgentHarness({
      name: 'e2e-ask',
      agentGraph: graph,
      params: {},
    });
    installClient(
      harness,
      new ToolCallThenDoneClient('add', {
        a: 1,
        b: 1,
      }),
    );

    const rig = await serveRealHarness(
      harness,
      {
        tools: [
          {
            name: 'add',
          },
        ],
        permissions: {
          rules: [
            {
              tool: 'add',
              decision: 'ask',
            },
          ],
        },
      },
      {
        default: 'allow',
      },
    );
    const result = await rig.session.prompt({
      content: [
        {
          type: 'text',
          text: 'add',
        },
      ],
    });

    expect(result.stopReason).toBe('end_turn');
    const toolCall = rig.updates.map((n) => n.update).find((u) => u.sessionUpdate === 'tool_call');
    assert(toolCall && toolCall.sessionUpdate === 'tool_call');
    expect(toolCall.status).toBe('pending');
    const statuses = toolCallUpdates(rig.updates).map((u) => u.status);
    // The grant moves the pending call to in_progress before the real
    // completion lands — the sendGrantProgress path, on the wire answerer.
    expect(statuses).toContain('in_progress');
    expect(statuses).toContain('completed');
    await rig.close();
  });

  it('session/cancel aborts a genuinely-running turn and resolves cancelled', async () => {
    const hangChannel = channel('e2e-hang', {
      schema: z.string(),
      mode: 'queue',
    });
    const graph: Step<ContextData, string, string> = frameworkCast<
      Step<ContextData, string, string>
    >({
      kind: 'runCode',
      id: 'hang',
      execute: async (
        _input: string,
        ctx: {
          recv: (c: unknown, o: unknown) => Promise<string>;
        },
      ) =>
        ctx.recv(hangChannel, {
          timeout: 60_000,
        }),
    });
    const harness = new AgentHarness({
      name: 'e2e-cancel',
      agentGraph: graph,
      params: {},
    });

    const rig = await serveRealHarness(harness, {});
    const turn = rig.session.prompt({
      content: [
        {
          type: 'text',
          text: 'hang forever',
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rig.session.cancel();

    const result = await turn;
    // Classified through the REAL chain: ctx.abort rejects the recv with a
    // cancelled NoeticError, the runner stamps errorKind: 'cancelled' on
    // turn_aborted, and the pump maps it — no fabricated events anywhere.
    expect(result.stopReason).toBe('cancelled');
    await rig.close();
  });
});

//#region Closing

// The turn that runs is stopped, and so is every prompt behind it (spec 31 § Sessions).

const durable = (): StorageAdapter =>
  createInMemoryStorage({
    swap: true,
  });

const STORAGES: Record<string, () => StorageAdapter | undefined> = {
  'no storage': () => undefined,
  'storage without swap': () => createInMemoryStorage(),
  'a plain swap': () => ({
    ...durable(),
    swapGuarded: undefined,
  }),
  'a guarded swap': durable,
};

/** Every read and write takes a while, as those of a database do. */
function slow(storage: StorageAdapter): StorageAdapter {
  const later = <T>(run: () => Promise<T>): Promise<T> => Bun.sleep(1).then(run);
  const { swap, swapGuarded } = storage;
  return {
    ...storage,
    get: <T>(key: string) => later(() => storage.get<T>(key)),
    set: (key, value) => later(() => storage.set(key, value)),
    swap: swap && ((key, prev, next) => later(() => swap(key, prev, next))),
    swapGuarded: swapGuarded && ((change) => later(() => swapGuarded(change))),
  };
}

const CLIENT = frameworkCast<Parameters<ReturnType<typeof toAcpAgent>>[0]>({
  sessionUpdate: async () => {},
  requestPermission: async () => ({
    outcome: {
      outcome: 'cancelled',
    },
  }),
});

/** A harness whose turns run until they are stopped, and the numbers of those that started. */
function served(
  storage: StorageAdapter | undefined,
  lease?: {
    waitMs: number;
  },
) {
  const started: number[] = [];
  const harness = new AgentHarness({
    name: 'served',
    params: {},
    agentGraph: runCode({
      id: 'wait',
      execute: async (_input: string, ctx) => {
        started.push(started.length + 1);
        while (!ctx.aborted) {
          await Bun.sleep(1);
        }
        return 'stopped';
      },
    }),
    environment: storage && {
      storage: {
        adapter: slow(storage),
        lease,
      },
    },
  });
  return {
    harness,
    started,
  };
}

async function open(source: AcpServeHarnessSource, options?: AcpServeOptions) {
  const agent = toAcpAgent(source, options)(CLIENT);
  const { sessionId } = await agent.newSession({
    cwd: '/tmp',
    mcpServers: [],
  });
  return {
    agent,
    sessionId,
    prompt: async (text: string): Promise<string> =>
      (
        await agent.prompt({
          sessionId,
          prompt: [
            {
              type: 'text',
              text,
            },
          ],
        })
      ).stopReason,
  };
}

async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) {
    await Bun.sleep(1);
  }
}

describe('session/cancel', () => {
  for (const [kind, make] of Object.entries(STORAGES)) {
    for (const [when, isReached] of [
      [
        'on its way to the harness',
        () => true,
      ],
      [
        'opening its turn',
        ({ status }) => status !== 'idle',
      ],
      [
        'in a turn that runs',
        ({ started }) => started > 0,
      ],
    ] satisfies Array<
      [
        string,
        (at: { status: string; started: number }) => boolean,
      ]
    >) {
      it(`answers a prompt that is ${when}, on ${kind}`, async () => {
        const { harness, started } = served(make());
        const { agent, sessionId, prompt } = await open(harness);
        const one = prompt('one');
        await until(() =>
          isReached({
            status: harness.getStatus({
              threadId: sessionId,
            }).kind,
            started: started.length,
          }),
        );
        await agent.cancel({
          sessionId,
        });
        expect(await one).toBe('cancelled');

        // The session goes on: the next prompt has a turn of its own.
        const before = started.length;
        const two = prompt('two');
        await until(() => started.length > before);
        await agent.cancel({
          sessionId,
        });
        expect(await two).toBe('cancelled');
      });
    }
  }

  it('answers with an error a prompt whose turn cannot open, as another host has the session', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const { harness, started } = served(storage, {
      waitMs: 20,
    });
    const { sessionId, prompt } = await open(harness);
    await storage.set(`turn-lease:${sessionId}`, {
      term: 1,
      holder: 'another host',
      heldUntil: Date.now() + 6e4,
    });
    await expect(prompt('one')).rejects.toThrow();
    expect(started).toEqual([]);
  });

  it('answers a prompt that history still saves', async () => {
    const { harness, started } = served(undefined);
    const saving = Promise.withResolvers<void>();
    const { agent, sessionId, prompt } = await open(harness, {
      history: {
        load: async () => null,
        save: () => saving.promise,
      },
    });
    const one = prompt('one');
    await Bun.sleep(5);
    await agent.cancel({
      sessionId,
    });
    saving.resolve();
    expect(await one).toBe('cancelled');
    expect(started).toEqual([]);
  });

  it('cancels no prompt that comes after it, whose turn fails', async () => {
    const saving = Promise.withResolvers<void>();
    const harness = new AgentHarness({
      name: 'fails',
      params: {},
      agentGraph: runCode({
        id: 'work',
        execute: async (): Promise<string> => {
          throw new Error('the model is down');
        },
      }),
    });
    const { agent, sessionId, prompt } = await open(harness, {
      history: {
        load: async () => null,
        save: () => saving.promise,
      },
    });
    const one = prompt('one');
    await Bun.sleep(5);
    await agent.cancel({
      sessionId,
    });
    saving.resolve();
    expect(await one).toBe('cancelled');
    await expect(prompt('two')).rejects.toThrow();
  });
});

describe('a prompt whose turn parks', () => {
  const pay = tool({
    name: 'pay',
    description: 'Pays.',
    input: z.object({}),
    output: z.string(),
    needsApproval: true,
    execute: async () => 'paid',
  });

  /** Send a prompt whose turn parks on a call held for a person. */
  async function parkOne() {
    const harness = new AgentHarness({
      name: 'parks',
      params: {},
      tools: [
        pay,
      ],
      agentGraph: runCode({
        id: 'pay',
        execute: (_input: string, ctx): Promise<string> =>
          ctx.harness.run(
            invokeTool({
              id: 'pay',
              tool: pay,
              args: {},
            }),
            {},
            ctx,
          ),
      }),
      environment: {
        storage: {
          adapter: slow(durable()),
          park: {
            graceMs: 5,
            autoWake: false,
          },
        },
      },
    });
    const { agent, sessionId, prompt } = await open(harness);
    const scope = {
      threadId: sessionId,
    };
    const answer = prompt('pay');
    await until(() => harness.getStatus(scope).kind !== 'idle');
    const { held } = await harness.getAgentResponse(scope);
    assert(held?.[0]);
    return {
      agent,
      answer,
      callId: held[0].callId,
      harness,
      scope,
    };
  }

  it('is answered once the woken turn ends', async () => {
    const { answer, callId, harness, scope } = await parkOne();
    await harness.resolveHeld(scope, {
      callId,
      action: 'allow',
    });
    expect(await answer).toBe('end_turn');
  });

  it('is answered when it is cancelled', async () => {
    const { agent, answer, scope } = await parkOne();
    await agent.cancel({
      sessionId: scope.threadId,
    });
    expect(await answer).toBe('cancelled');
  });
});

describe.each([
  'a plain swap',
  'a guarded swap',
])('a prompt whose turn is cut, on %s', (kind) => {
  /** Send a prompt whose turn is cut, as storage refuses what its first step came to. */
  async function cutOne() {
    const storage = STORAGES[kind]?.();
    assert(storage);
    let isArmed = false;
    let hasRun = false;
    const refuse = (key: string): void => {
      if (isArmed && key.includes(':ledger:')) {
        isArmed = false;
        throw new Error('disk');
      }
    };
    const { swap, swapGuarded } = storage;
    const failing: StorageAdapter = {
      ...storage,
      set: async (key, value) => {
        refuse(key);
        await storage.set(key, value);
      },
      swap:
        swap &&
        (async (key, prev, next) => {
          refuse(key);
          return swap.call(storage, key, prev, next);
        }),
      swapGuarded:
        swapGuarded &&
        (async (change) => {
          refuse(change.key);
          return swapGuarded.call(storage, change);
        }),
    };
    const over = (adapter: StorageAdapter) =>
      new AgentHarness({
        name: 'cuts',
        params: {},
        agentGraph: runCode({
          id: 'work',
          execute: (_input: string, ctx): Promise<string> =>
            ctx.harness.run(
              runCode({
                id: 'step',
                execute: async (): Promise<string> => {
                  isArmed = !hasRun;
                  hasRun = true;
                  return 'done';
                },
              }),
              '',
              ctx,
            ),
        }),
        environment: {
          storage: {
            adapter,
            park: {
              autoWake: false,
            },
          },
        },
      });
    const harness = over(slow(failing));
    const { agent, sessionId, prompt } = await open(harness);
    const scope = {
      threadId: sessionId,
    };
    const answer = prompt('one');
    await until(() => harness.getStatus(scope).kind !== 'idle');
    assert((await harness.getAgentResponse(scope)).cut);
    return {
      agent,
      answer,
      harness,
      other: over(storage),
      scope,
      storage,
    };
  }

  it('is answered when it is cancelled', async () => {
    const { agent, answer, scope } = await cutOne();
    await agent.cancel({
      sessionId: scope.threadId,
    });
    expect(await answer).toBe('cancelled');
  });

  it('is answered once another harness has ended it', async () => {
    const { answer, harness, other, scope } = await cutOne();
    await other.wake(scope);
    await other.waitForIdle();
    await harness.wake();
    expect(await answer).toBe('end_turn');
  });

  it('is cancelled when the thread is forgotten', async () => {
    const { answer, harness, scope } = await cutOne();
    await harness.forget(scope);
    expect(await answer).toBe('cancelled');
  });

  it('fails when its turn did on another harness, which took it off the record', async () => {
    const { answer, harness, scope, storage } = await cutOne();
    const key = `session:${scope.threadId}`;
    const row = await storage.get<{
      turn: {
        messageIds: string[];
      };
    }>(key);
    assert(row);
    const { turn, ...rest } = row;
    await storage.set(key, {
      ...rest,
      unanswered: turn.messageIds.map((id) => ({
        id,
        status: 'retry',
      })),
    });
    const end = answer.catch(() => 'failed');
    await harness.wake();
    expect(await end).toBe('failed');
  });
});

describe('a prompt that resumes a cut turn', () => {
  it('has the reply once, though the turn has an earlier message too', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const harness = new AgentHarness<Record<string, never>>({
      name: 'cut',
      params: {},
      agentGraph: frameworkCast<Step<ContextData, string, string>>({
        kind: 'callModel',
        id: 'answer',
        model: 'test/model',
      }),
      environment: {
        storage: {
          adapter: storage,
        },
      },
    });
    installClient(harness, {
      callModel: () => ({
        async *getFullResponsesStream() {
          yield {
            type: 'response.output_text.delta',
            delta: 'the answer',
          };
        },
        getResponse: async () => finalMessageResponse('the answer'),
      }),
    });
    const rig = await serveRealHarness(
      {
        // The thread as a host that died has left it: its turn has the prompt as the later message.
        execute: async (input, options) => {
          await storage.set(`session:${options?.threadId}`, {
            items: [],
            turn: {
              executionId: 'cut',
              messageIds: [
                'earlier',
                options?.messageId,
              ],
              inputItems: [],
            },
          });
          return harness.execute(input, options);
        },
        getFullStream: (scope) => harness.getFullStream(scope),
        getItemStream: (scope) => harness.getItemStream(scope),
        seedSessionHistory: (threadId, items) => harness.seedSessionHistory(threadId, items),
        abort: (scope) => harness.abort(scope),
      },
      {},
    );
    const { stopReason } = await rig.session.prompt({
      content: [
        {
          type: 'text',
          text: 'later',
        },
      ],
    });
    expect(stopReason).toBe('end_turn');
    const replies = rig.updates.flatMap(({ update }) =>
      update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
        ? [
            update.content.text,
          ]
        : [],
    );
    expect(replies.join('|')).toBe('the answer');
    await rig.close();
  });
});

describe('dispose()', () => {
  it('answers a prompt whose history never ends saving', async () => {
    const { harness, started } = served(undefined);
    const { agent, prompt } = await open(harness, {
      history: {
        load: async () => null,
        save: () => new Promise(() => undefined),
      },
    });
    const one = prompt('one');
    await Bun.sleep(5);
    await agent.dispose();
    expect(await one).toBe('cancelled');
    expect(started).toEqual([]);
  });

  for (const [kind, make] of Object.entries(STORAGES)) {
    it(`ends though a tool ignores its abort, and starts nothing behind it, on ${kind}`, async () => {
      const ending = Promise.withResolvers<void>();
      const inputs: string[] = [];
      const storage = make();
      const harness = new AgentHarness({
        name: 'stubborn',
        params: {},
        agentGraph: runCode({
          id: 'stubborn',
          execute: async () => {
            inputs.push('ran');
            await ending.promise;
            return 'late';
          },
        }),
        environment: storage && {
          storage: {
            adapter: slow(storage),
          },
        },
      });
      const { agent, sessionId, prompt } = await open(harness);
      const one = prompt('one');
      await until(() => inputs.length === 1);
      const two = prompt('two');
      await until(
        () =>
          harness.getQueueSize({
            threadId: sessionId,
          }) === 1,
      );
      const from = Date.now();
      await agent.dispose();
      expect(Date.now() - from).toBeLessThan(3e3);
      expect(
        await Promise.all([
          one,
          two,
        ]),
      ).toEqual([
        'cancelled',
        'cancelled',
      ]);

      // Its result counts for nothing, and what waited behind it does not run.
      const answer = harness
        .getAgentResponse({
          threadId: sessionId,
        })
        .then(
          () => 'answered',
          () => 'cancelled',
        );
      ending.resolve();
      expect(await answer).toBe('cancelled');
      await harness.waitForIdle();
      await Bun.sleep(30);
      expect(inputs).toEqual([
        'ran',
      ]);
    });
  }

  for (const [kind, make] of Object.entries(STORAGES)) {
    it(`stops the prompts queued behind a turn, and settles once nothing runs, on ${kind}`, async () => {
      const { harness, started } = served(make());
      const { agent, sessionId, prompt } = await open(harness);
      const scope = {
        threadId: sessionId,
      };
      const one = prompt('one');
      await until(() => started.length === 1);
      const behind = [
        prompt('two'),
        prompt('three'),
      ];
      await until(() => harness.getQueueSize(scope) === 2);

      await agent.dispose();

      expect(harness.getStatus(scope).kind).toBe('idle');
      expect(harness.getQueueSize(scope)).toBe(0);
      expect(await Promise.all(behind)).toEqual([
        'cancelled',
        'cancelled',
      ]);
      await one;
      await Bun.sleep(30);
      expect(started).toEqual([
        1,
      ]);
    });

    it(`stops a prompt that is on its way to the harness, on ${kind}`, async () => {
      const { harness, started } = served(make());
      const { agent, prompt } = await open(harness);
      const one = prompt('one');
      await agent.dispose();
      expect(await one).toBe('cancelled');
      await Bun.sleep(30);
      expect(started).toEqual([]);
    });
  }

  it('settles when the harness never starts what is queued', async () => {
    const { harness } = served(undefined);
    const { agent, prompt } = await open({
      execute: () => Promise.resolve(),
      abort: () => Promise.resolve(undefined),
      getFullStream: (scope) => harness.getFullStream(scope),
      getItemStream: (scope) => harness.getItemStream(scope),
      seedSessionHistory: () => {},
    });
    const one = prompt('one');
    await Bun.sleep(5);
    await agent.dispose();
    expect(await one).toBe('cancelled');
  });

  for (const [name, endsAfter] of [
    [
      'waits for a turn that ends after its abort() has settled',
      50,
    ],
    [
      'settles when a turn never ends',
      undefined,
    ],
  ] as const) {
    it(name, async () => {
      const { harness } = served(undefined);
      let isTurnRunning = true;
      let aborts = 0;
      const { agent } = await open({
        execute: () => Promise.resolve(),
        abort: async () => {
          aborts += 1;
          // Without a timer between two calls the turn's own timer never fires.
          expect(aborts).toBeLessThan(5e3);
          if (aborts === 1 && endsAfter !== undefined) {
            setTimeout(() => {
              isTurnRunning = false;
            }, endsAfter);
          }
          return undefined;
        },
        getFullStream: (scope) => harness.getFullStream(scope),
        getItemStream: (scope) => harness.getItemStream(scope),
        getStatus: () =>
          isTurnRunning
            ? {
                kind: 'generating',
              }
            : {
                kind: 'idle',
              },
        getQueueSize: () => 0,
        seedSessionHistory: () => {},
      });
      await agent.dispose();
      expect(isTurnRunning).toBe(endsAfter === undefined);
    });
  }

  it('opens no session after it, not even one its factory was still making', async () => {
    const { harness } = served(undefined);
    const making = Promise.withResolvers<void>();
    const agent = toAcpAgent(async () => {
      await making.promise;
      return harness;
    })(CLIENT);
    const opened = Promise.resolve(
      agent.newSession({
        cwd: '/tmp',
        mcpServers: [],
      }),
    ).then(
      () => 'opened',
      () => 'refused',
    );
    await agent.dispose();
    making.resolve();
    expect(await opened).toBe('refused');
  });
});

//#endregion
