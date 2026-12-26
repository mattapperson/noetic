import { describe, expect, test } from 'bun:test';
import type { ContextData } from '@noetic-tools/context';
import { instructions, layerStateId, scratchpad, temporal } from '@noetic-tools/context';
import type {
  CallModelRequest,
  DecideRequest,
  DecideResponse,
  LLMResponse,
} from '@noetic-tools/types';
import {
  createMessage,
  frameworkCast,
  isNoeticConfigError,
  isNoeticError,
  SteeringAction,
} from '@noetic-tools/types';
import { z } from 'zod';
import {
  AgentHarness,
  callModel,
  conditional,
  createInMemoryStorage,
  decide,
  embeddingMatch,
  hold,
  inParallel,
  invokeTool,
  loop,
  otherwise,
  runCode,
  semanticRoute,
  tool,
  when,
} from '../src/index';
import { notRunResult } from '../src/util/not-run';
import type { FakeOpenRouter } from './_helpers';
import { sleep, startFakeOpenRouter } from './_helpers';

function assistantReply(
  text: string,
  opts?: {
    id?: string;
    cost?: number;
  },
): LLMResponse {
  return {
    items: [
      {
        id: opts?.id ?? `msg-${crypto.randomUUID()}`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text,
          },
        ],
      },
    ],
    usage: {
      inputTokens: 10,
      outputTokens: 5,
    },
    cost: opts?.cost ?? 0.01,
  };
}

describe('Cassette Replay Mode (spec 39)', () => {
  //#region Group 1: Cold record -> warm offline replay

  test('1. cold record then warm offline replay with zero live calls and billedCost 0', async () => {
    const cassetteStorage = createInMemoryStorage();
    let modelCalls = 0;

    const graph = callModel<ContextData, string, string>({
      id: 'chat',
      model: 'mock/model',
      instructions: 'Be concise.',
    });

    const recordHarness = new AgentHarness({
      name: 'cassette-test',
      params: {},
      agentGraph: graph,
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async (req: CallModelRequest) => {
        modelCalls += 1;
        return assistantReply(`Live reply #${modelCalls} to ${req.items.length} items`, {
          cost: 0.05,
        });
      },
    });

    await recordHarness.execute('hello', {
      threadId: 't1',
    });
    const first = await recordHarness.getAgentResponse({
      threadId: 't1',
    });
    expect(first.text).toBe('Live reply #1 to 1 items');
    expect(first.cost).toBe(0.05);
    expect(modelCalls).toBe(1);

    await recordHarness.execute('follow up', {
      threadId: 't1',
    });
    const second = await recordHarness.getAgentResponse({
      threadId: 't1',
    });
    expect(second.text).toBe('Live reply #2 to 3 items');
    expect(modelCalls).toBe(2);
    await recordHarness.close();

    // Fresh harness over the same cassette storage — NO live calls allowed
    let replayCalls = 0;
    const replayHarness = new AgentHarness({
      name: 'cassette-test',
      params: {},
      agentGraph: graph,
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => {
        replayCalls += 1;
        throw new Error('Must not call live model on replay');
      },
    });

    const streamedText: string[] = [];
    async function collectText(): Promise<void> {
      for await (const chunk of replayHarness.getTextStream({
        threadId: 't1',
      })) {
        streamedText.push(chunk);
        if (streamedText.length >= 2) {
          break;
        }
      }
    }
    const textPromise = collectText();

    await replayHarness.execute('hello', {
      threadId: 't1',
    });
    const r1 = await replayHarness.getAgentResponse({
      threadId: 't1',
    });
    expect(r1.text).toBe('Live reply #1 to 1 items');
    expect(r1.billedCost).toBeUndefined();
    expect(r1.cost).toBe(0.05);

    await replayHarness.execute('follow up', {
      threadId: 't1',
    });
    const r2 = await replayHarness.getAgentResponse({
      threadId: 't1',
    });
    expect(r2.text).toBe('Live reply #2 to 3 items');
    expect(r2.billedCost).toBeUndefined();
    expect(replayCalls).toBe(0);

    await textPromise;
    expect(streamedText).toEqual([
      'Live reply #1 to 1 items',
      'Live reply #2 to 3 items',
    ]);
    await replayHarness.close();
  });

  test('1a. a call that was not run replays the same, and its repeat has its own result', async () => {
    const adapter = createInMemoryStorage();
    const call = {
      type: 'function_call',
      id: 'fc_1',
      callId: 'p1',
      name: 'pay',
      arguments: '{}',
      status: 'completed',
    } as const;
    const asked: string[] = [];
    let runs = 0;
    const harnessOf = (server: FakeOpenRouter, strict: boolean) =>
      new AgentHarness({
        name: 'not-run-cassette',
        params: {},
        agentGraph: callModel<ContextData, string, string>({
          id: 'chat',
          model: 'mock/model',
          tools: [
            tool({
              name: 'pay',
              description: 'Pays.',
              input: z.object({}),
              output: z.string(),
              execute: async () => {
                runs += 1;
                return 'paid';
              },
            }),
          ],
        }),
        environment: {
          storage: {
            adapter,
          },
        },
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: server.baseUrl,
        },
        cassette: {
          strict,
        },
      });
    // The model asks again, with the id that the call had.
    const server = startFakeOpenRouter((input) => {
      asked.push(JSON.stringify(input));
      return asked.length === 1
        ? [
            {
              type: 'function_call',
              id: 'fc_2',
              call_id: 'p1',
              name: 'pay',
              arguments: '{}',
              status: 'completed',
            },
          ]
        : [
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
    });
    const turn = async (strict: boolean) => {
      const harness = harnessOf(server, strict);
      await harness.execute(
        [
          createMessage('one', 'user'),
          call,
          notRunResult(call),
          createMessage('go on', 'user'),
        ],
        {
          threadId: 't1',
        },
      );
      const { text, items } = await harness.getAgentResponse({
        threadId: 't1',
      });
      await harness.close();
      return {
        text,
        results: items.flatMap((item) => (item.type === 'function_call_output' ? item.output : [])),
      };
    };
    try {
      const recorded = await turn(false);
      expect(asked[0]).toContain('Not run');
      expect(asked).toHaveLength(2);
      expect(runs).toBe(1);
      expect(recorded.text).toBe('done');
      expect(recorded.results.at(-1)).toBe('paid');

      expect(await turn(true)).toEqual(recorded);
      expect(asked).toHaveLength(2);
      expect(runs).toBe(1);
    } finally {
      server.stop();
    }
  });

  test('1b. temporal layer clock is frozen across cold record and warm replay', async () => {
    const cassetteStorage = createInMemoryStorage();
    const seenInstructions: string[] = [];

    const makeHarness = (strict: boolean) =>
      new AgentHarness({
        name: 'temporal-cassette',
        params: {},
        contextLayers: [
          instructions({
            load: async () => 'System prompt',
          }),
          temporal(),
        ],
        agentGraph: callModel({
          id: 'chat',
          model: 'mock/model',
        }),
        environment: {
          storage: {
            adapter: cassetteStorage,
          },
        },
        cassette: strict
          ? {
              strict: true,
            }
          : true,
        _testCallModel: async (req) => {
          seenInstructions.push(req.instructions ?? '');
          return assistantReply('ok');
        },
      });

    const h1 = makeHarness(false);
    await h1.execute('what time is it?', {
      threadId: 'tz-thread',
    });
    await h1.getAgentResponse({
      threadId: 'tz-thread',
    });
    await h1.close();
    expect(seenInstructions.length).toBe(1);

    // Wait briefly so wall-clock advances, then replay strictly — must still hit!
    await new Promise((r) => setTimeout(r, 20));
    const h2 = makeHarness(true);
    await h2.execute('what time is it?', {
      threadId: 'tz-thread',
    });
    const res = await h2.getAgentResponse({
      threadId: 'tz-thread',
    });
    expect(res.text).toBe('ok');
    expect(seenInstructions.length).toBe(1);
    await h2.close();
  });

  //#endregion

  //#region Group 2: Prefix replay + divergence + tail replacement + retries

  test('2. prompt edit replays prefix hits, runs live from divergence, and replaces tail', async () => {
    const cassetteStorage = createInMemoryStorage();
    let step1Calls = 0;
    let step2Calls = 0;

    const makeGraph = (step2Prompt: string) =>
      [
        callModel<ContextData, string, string>({
          id: 'step1',
          model: 'mock/model',
          instructions: 'first',
        }),
        callModel<ContextData, string, string>({
          id: 'step2',
          model: 'mock/model',
          instructions: step2Prompt,
        }),
      ] as const;

    const h1 = new AgentHarness({
      name: 'diverge-test',
      params: {},
      agentGraph: makeGraph('second-v1'),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async (req) => {
        if (req.instructions?.includes('first')) {
          step1Calls += 1;
          return assistantReply('s1-out');
        }
        step2Calls += 1;
        return assistantReply(`s2-v1-${step2Calls}`);
      },
    });

    await h1.execute('go', {
      threadId: 'div',
    });
    const r1 = await h1.getAgentResponse({
      threadId: 'div',
    });
    expect(r1.text).toBe('s2-v1-1');
    expect(step1Calls).toBe(1);
    expect(step2Calls).toBe(1);
    await h1.close();

    // Edit step2 prompt: step1 must hit cassette, step2 must run live and overwrite tail
    const h2 = new AgentHarness({
      name: 'diverge-test',
      params: {},
      agentGraph: makeGraph('second-v2'),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async (req) => {
        if (req.instructions?.includes('first')) {
          step1Calls += 1;
          return assistantReply('should-not-run');
        }
        step2Calls += 1;
        return assistantReply('s2-v2-live');
      },
    });

    await h2.execute('go', {
      threadId: 'div',
    });
    const r2 = await h2.getAgentResponse({
      threadId: 'div',
    });
    expect(r2.text).toBe('s2-v2-live');
    expect(step1Calls).toBe(1); // step1 replayed from cassette!
    expect(step2Calls).toBe(2); // step2 ran live!
    await h2.close();

    // Now replay v2 strictly — both steps hit with 0 live calls
    const h3 = new AgentHarness({
      name: 'diverge-test',
      params: {},
      agentGraph: makeGraph('second-v2'),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => {
        throw new Error('Should not run live');
      },
    });
    await h3.execute('go', {
      threadId: 'div',
    });
    const r3 = await h3.getAgentResponse({
      threadId: 'div',
    });
    expect(r3.text).toBe('s2-v2-live');
    await h3.close();
  });

  test('2b. retried step drops stale attempt entries and folds unnamed-lane side channels', async () => {
    const cassetteStorage = createInMemoryStorage();
    let attempts = 0;

    const flakyStep = callModel<ContextData, string, string>({
      id: 'flaky',
      model: 'mock/model',
      instructions: 'flaky',
      execution: {
        retry: {
          maxAttempts: 2,
          backoff: 'fixed',
          initialDelay: 1,
        },
      },
    });

    const h1 = new AgentHarness({
      name: 'retry-cassette',
      params: {},
      agentGraph: flakyStep,
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('transient provider error');
        }
        return assistantReply('recovered');
      },
    });

    await h1.execute('try', {
      threadId: 'retry-t',
    });
    const r1 = await h1.getAgentResponse({
      threadId: 'retry-t',
    });
    expect(r1.text).toBe('recovered');
    expect(attempts).toBe(2);
    await h1.close();

    // Strict replay must hit cleanly with zero live calls and zero unconsumed entries
    const h2 = new AgentHarness({
      name: 'retry-cassette',
      params: {},
      agentGraph: flakyStep,
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => {
        throw new Error('Must not call live');
      },
    });
    await h2.execute('try', {
      threadId: 'retry-t',
    });
    const r2 = await h2.getAgentResponse({
      threadId: 'retry-t',
    });
    expect(r2.text).toBe('recovered');
    await h2.close();
  });

  //#endregion

  //#region Group 3: Tool calls, versions, schemas, side channels

  test('3. invokeTool replays regardless of durable, detects version & output schema changes, and captures side channels', async () => {
    const cassetteStorage = createInMemoryStorage();
    let execCount = 0;

    const makeTool = (opts: { version?: string; outputSchema?: z.ZodType<unknown> } = {}) =>
      tool({
        name: 'fetch_data',
        description: 'Fetch data',
        durable: false,
        version: opts.version,
        input: z.object({
          q: z.string(),
        }),
        output:
          opts.outputSchema ??
          z.object({
            value: z.string(),
          }),
        execute: async ({ q }, toolCtx) => {
          execCount += 1;
          toolCtx.ctx.cwdState.cwd = '/replayed-dir';
          toolCtx.harness.setLayerState(toolCtx.ctx.id, 'custom-layer', {
            q,
            n: execCount,
          });
          return {
            value: `res:${q}:${execCount}`,
          };
        },
      });

    const h1 = new AgentHarness({
      name: 'tool-cassette',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
    });
    const ctx1 = h1.createContext({
      threadId: 'tool-t',
    });
    const out1 = await h1.run(
      invokeTool({
        id: 'fetch',
        tool: makeTool({
          version: 'v1',
        }),
      }),
      {
        q: 'abc',
      },
      ctx1,
    );
    expect(out1).toEqual({
      value: 'res:abc:1',
    });
    expect(ctx1.cwdState.cwd).toBe('/replayed-dir');
    expect(execCount).toBe(1);
    await h1.close();

    // Strict replay with same version hits and reapplies cwd side channel
    const h2 = new AgentHarness({
      name: 'tool-cassette',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
    });
    const ctx2 = h2.createContext({
      threadId: 'tool-t',
    });
    const out2 = await h2.run(
      invokeTool({
        id: 'fetch',
        tool: makeTool({
          version: 'v1',
        }),
      }),
      {
        q: 'abc',
      },
      ctx2,
    );
    expect(out2).toEqual({
      value: 'res:abc:1',
    });
    expect(ctx2.cwdState.cwd).toBe('/replayed-dir');
    expect(h2.getLayerState(ctx2.id, 'custom-layer')).toEqual({
      q: 'abc',
      n: 1,
    });
    expect(execCount).toBe(1);
    await h2.close();

    // Strict replay with bumped tool.version fails with request_changed
    const h3 = new AgentHarness({
      name: 'tool-cassette',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
    });
    const ctx3 = h3.createContext({
      threadId: 'tool-t',
    });
    let versionErr: unknown;
    try {
      await h3.run(
        invokeTool({
          id: 'fetch',
          tool: makeTool({
            version: 'v2',
          }),
        }),
        {
          q: 'abc',
        },
        ctx3,
      );
    } catch (e) {
      versionErr = e;
    }
    expect(isNoeticError(versionErr) && versionErr.noeticError.kind === 'replay_diverged').toBe(
      true,
    );
    if (isNoeticError(versionErr) && versionErr.noeticError.kind === 'replay_diverged') {
      expect(versionErr.noeticError.reason).toBe('request_changed');
    }

    // Strict replay with changed output JSON schema fails with request_changed (fingerprint mismatch)
    const h4 = new AgentHarness({
      name: 'tool-cassette',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
    });
    const ctx4 = h4.createContext({
      threadId: 'tool-t',
    });
    let schemaErr: unknown;
    try {
      await h4.run(
        invokeTool({
          id: 'fetch',
          tool: makeTool({
            version: 'v1',
            outputSchema: z.object({
              value: z.number(),
            }),
          }),
        }),
        {
          q: 'abc',
        },
        ctx4,
      );
    } catch (e) {
      schemaErr = e;
    }
    expect(isNoeticError(schemaErr) && schemaErr.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(schemaErr) && schemaErr.noeticError.kind === 'replay_diverged') {
      expect(schemaErr.noeticError.reason).toBe('request_changed');
    }

    // Strict replay with identical JSON schema but stricter runtime refine() fails with schema_changed
    const h5 = new AgentHarness({
      name: 'tool-cassette',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
    });
    const ctx5 = h5.createContext({
      threadId: 'tool-t',
    });
    let refineErr: unknown;
    try {
      await h5.run(
        invokeTool({
          id: 'fetch',
          tool: makeTool({
            version: 'v1',
            outputSchema: z
              .object({
                value: z.string(),
              })
              .refine(() => false, {
                message: 'strict refinement rejected',
              }),
          }),
        }),
        {
          q: 'abc',
        },
        ctx5,
      );
    } catch (e) {
      refineErr = e;
    }
    expect(isNoeticError(refineErr) && refineErr.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(refineErr) && refineErr.noeticError.kind === 'replay_diverged') {
      expect(refineErr.noeticError.reason).toBe('schema_changed');
    }
  });

  test('3b. tool mutating ctx.state is marked non-replayable and re-runs live', async () => {
    const cassetteStorage = createInMemoryStorage();
    let runs = 0;

    const mutatingTool = tool({
      name: 'mutate_state',
      description: 'Mutates ctx.state',
      input: z.object({}),
      output: z.string(),
      execute: async (_args, toolCtx) => {
        runs += 1;
        frameworkCast<{
          count: number;
        }>(toolCtx.ctx.state).count += 1;
        return `run-${runs}`;
      },
    });

    const h1 = new AgentHarness({
      name: 'state-mut',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
    });
    const c1 = h1.createContext({
      threadId: 'sm',
      state: {
        count: 0,
      },
    });
    await h1.run(
      invokeTool({
        id: 'm',
        tool: mutatingTool,
      }),
      {},
      c1,
    );
    expect(runs).toBe(1);
    await h1.close();

    // Non-strict replay: because it was non-replayable, it was not recorded and runs live again
    const h2 = new AgentHarness({
      name: 'state-mut',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
    });
    const c2 = h2.createContext({
      threadId: 'sm',
      state: {
        count: 0,
      },
    });
    await h2.run(
      invokeTool({
        id: 'm',
        tool: mutatingTool,
      }),
      {},
      c2,
    );
    expect(runs).toBe(2);
    await h2.close();
  });

  //#endregion

  //#region Group 4: decide, layer callModel, and embed memoization

  test('4. decide and embeddingMatch replay offline with zero live calls', async () => {
    const cassetteStorage = createInMemoryStorage();
    let decideCalls = 0;
    let embedCalls = 0;

    const embedFn = async (texts: readonly string[]): Promise<number[][]> => {
      embedCalls += 1;
      return texts.map((t) =>
        t.includes('billing')
          ? [
              1,
              0,
            ]
          : [
              0,
              1,
            ],
      );
    };

    const routeStep = conditional<ContextData, string, string>({
      id: 'route',
      route: semanticRoute<ContextData, string, string>(
        when(embeddingMatch<string>(embedFn, 'billing question', 0.9), [
          decide({
            id: 'classify',
            model: 'mock/decide',
            instructions: 'Pick priority',
            questions: {
              priority: {
                type: 'choice',
                choices: [
                  'low',
                  'high',
                ] as const,
              },
            },
          }),
          runCode({
            id: 'format',
            execute: async (res: {
              priority?: {
                value?: unknown;
              };
            }) => `priority:${String(res.priority?.value)}`,
          }),
        ]),
        otherwise(
          runCode({
            id: 'fallback',
            execute: async () => 'other',
          }),
        ),
      ),
    });

    const h1 = new AgentHarness({
      name: 'decide-embed',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testDecide: async (_req: DecideRequest): Promise<DecideResponse> => {
        decideCalls += 1;
        return {
          answers: {
            priority: {
              type: 'choice',
              value: 'high',
              confidence: 0.95,
              probabilities: {
                high: 0.95,
                low: 0.05,
              },
            },
          },
          source: 'native',
          modelId: 'mock/decide',
          usage: {
            inputTokens: 5,
            outputTokens: 2,
          },
          cost: 0.002,
        };
      },
    });

    const c1 = h1.createContext({
      threadId: 'de-1',
    });
    const out1 = await h1.run(routeStep, 'my billing invoice', c1);
    expect(out1).toBe('priority:high');
    expect(decideCalls).toBe(1);
    expect(embedCalls).toBe(1);
    await h1.close();

    // Fresh harness in strict mode: zero decide calls, zero embed calls!
    const h2 = new AgentHarness({
      name: 'decide-embed',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testDecide: async () => {
        throw new Error('Must not call live decide');
      },
    });
    const c2 = h2.createContext({
      threadId: 'de-1',
    });
    const out2 = await h2.run(routeStep, 'my billing invoice', c2);
    expect(out2).toBe('priority:high');
    expect(decideCalls).toBe(1);
    expect(embedCalls).toBe(1);
    await h2.close();
  });

  //#endregion

  //#region Group 5: Storage isolation & config errors

  test('5. storage isolation (only cassette:* keys) and config validation errors', async () => {
    const adapter = createInMemoryStorage();

    // Missing storage adapter
    expect(
      () =>
        new AgentHarness({
          name: 'bad1',
          params: {},
          cassette: true,
        }),
    ).toThrow(/CASSETTE_STORAGE_REQUIRED|environment\.storage\.adapter/);

    // Durability conflict
    expect(
      () =>
        new AgentHarness({
          name: 'bad2',
          params: {},
          durability: true,
          environment: {
            storage: {
              adapter,
            },
          },
          cassette: true,
        }),
    ).toThrow(/CASSETTE_DURABILITY_CONFLICT|durability/);

    // Valid cassette harness writes ONLY cassette:* keys to adapter
    const h = new AgentHarness({
      name: 'iso',
      params: {},
      contextLayers: [
        scratchpad(),
      ],
      agentGraph: callModel({
        id: 'c',
        model: 'mock/m',
      }),
      environment: {
        storage: {
          adapter,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('isolated'),
    });

    // Missing threadId on createContext throws CASSETTE_THREAD_ID_REQUIRED
    let noThreadErr: unknown;
    try {
      h.createContext();
    } catch (e) {
      noThreadErr = e;
    }
    expect(
      isNoeticConfigError(noThreadErr) && noThreadErr.code === 'CASSETTE_THREAD_ID_REQUIRED',
    ).toBe(true);

    // Empty step id on a hand-constructed key-owning step throws CASSETTE_EMPTY_STEP_ID
    const emptyCtx = h.createContext({
      threadId: 'empty-id',
    });
    let emptyErr: unknown;
    try {
      const rawStep = {
        ...callModel({
          id: 'temp',
          model: 'mock/m',
        }),
        id: '',
      };
      await h.run(rawStep, 'hi', emptyCtx);
    } catch (e) {
      emptyErr = e;
    }
    expect(isNoeticConfigError(emptyErr) && emptyErr.code === 'CASSETTE_EMPTY_STEP_ID').toBe(true);

    // Normal execute writes only cassette:* keys
    await h.execute('hello', {
      threadId: 'iso-t',
    });
    await h.getAgentResponse({
      threadId: 'iso-t',
    });
    await h.close();

    const allKeys = await adapter.list('');
    expect(allKeys.length).toBeGreaterThan(0);
    for (const k of allKeys) {
      expect(k.startsWith('cassette:')).toBe(true);
    }
  });

  //#endregion

  //#region Group 6: inParallel sibling isolation, modes all/settle/race, null bridge

  test('6. inParallel sibling taint isolation and layer-less mode all/settle/race replay', async () => {
    const cassetteStorage = createInMemoryStorage();
    let legACalls = 0;
    let legBCalls = 0;

    const makeGraph = (promptA: string) =>
      inParallel({
        id: 'par',
        mode: 'all',
        paths: () => [
          callModel({
            id: 'legA',
            model: 'mock/m',
            instructions: promptA,
          }),
          callModel({
            id: 'legB',
            model: 'mock/m',
            instructions: 'constB',
          }),
        ],
        merge: (results) => results.join('+'),
      });

    const h1 = new AgentHarness({
      name: 'par-test',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async (req) => {
        if (req.instructions?.includes('constB')) {
          legBCalls += 1;
          return assistantReply('B-recorded');
        }
        legACalls += 1;
        return assistantReply(`A-${req.instructions}`);
      },
    });
    const c1 = h1.createContext({
      threadId: 'par-t',
    });
    const out1 = await h1.run(makeGraph('v1'), 'go', c1);
    expect(out1).toBe('A-v1+B-recorded');
    expect(legACalls).toBe(1);
    expect(legBCalls).toBe(1);
    await h1.close();

    // Edit legA prompt -> legA runs live, legB STILL hits cassette!
    const h2 = new AgentHarness({
      name: 'par-test',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async (req) => {
        if (req.instructions?.includes('constB')) {
          legBCalls += 1;
          return assistantReply('B-should-not-run');
        }
        legACalls += 1;
        return assistantReply(`A-${req.instructions}`);
      },
    });
    const c2 = h2.createContext({
      threadId: 'par-t',
    });
    const out2 = await h2.run(makeGraph('v2'), 'go', c2);
    expect(out2).toBe('A-v2+B-recorded');
    expect(legACalls).toBe(2);
    expect(legBCalls).toBe(1); // legB replayed!
    await h2.close();
  });

  //#endregion

  //#region Group 7: strict mode & unconsumed entries/turns

  test('7. strict mode catches unconsumed_entries and unconsumed_turns and never writes', async () => {
    const cassetteStorage = createInMemoryStorage();
    const makeTwoStep = (includeSecond: boolean) =>
      [
        callModel<ContextData, string, string>({
          id: 's1',
          model: 'mock/m',
          instructions: 'one',
        }),
        conditional<ContextData, string, string>({
          id: 'opt',
          route: () =>
            includeSecond
              ? callModel<ContextData, string, string>({
                  id: 's2',
                  model: 'mock/m',
                  instructions: 'two',
                })
              : null,
        }),
      ] as const;

    const h1 = new AgentHarness({
      name: 'strict-test',
      params: {},
      agentGraph: makeTwoStep(true),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('ok'),
    });
    await h1.execute('turn 1', {
      threadId: 'st',
    });
    await h1.getAgentResponse({
      threadId: 'st',
    });
    await h1.execute('turn 2', {
      threadId: 'st',
    });
    await h1.getAgentResponse({
      threadId: 'st',
    });
    await h1.close();

    // 1) Deleted second step -> unconsumed_entries
    const h2 = new AgentHarness({
      name: 'strict-test',
      params: {},
      agentGraph: makeTwoStep(false),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => assistantReply('nope'),
    });
    await h2.execute('turn 1', {
      threadId: 'st',
    });
    let errEntries: unknown;
    try {
      await h2.getAgentResponse({
        threadId: 'st',
      });
    } catch (e) {
      errEntries = e;
    }
    expect(isNoeticError(errEntries) && errEntries.noeticError.kind === 'replay_diverged').toBe(
      true,
    );
    if (isNoeticError(errEntries) && errEntries.noeticError.kind === 'replay_diverged') {
      expect(errEntries.noeticError.reason).toBe('unconsumed_entries');
    }
    await h2.close();

    // 2) Only replaying turn 1 of 2 -> close() throws unconsumed_turns
    const h3 = new AgentHarness({
      name: 'strict-test',
      params: {},
      agentGraph: makeTwoStep(true),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => assistantReply('nope'),
    });
    await h3.execute('turn 1', {
      threadId: 'st',
    });
    await h3.getAgentResponse({
      threadId: 'st',
    });
    let errTurns: unknown;
    try {
      await h3.close();
    } catch (e) {
      errTurns = e;
    }
    expect(isNoeticError(errTurns) && errTurns.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(errTurns) && errTurns.noeticError.kind === 'replay_diverged') {
      expect(errTurns.noeticError.reason).toBe('unconsumed_turns');
    }
  });

  //#endregion

  //#region Group 8 & 9 & 10: Draft safety, effect prefix guard, holds, loop elapsed, forget, steers

  test('8. failed turn leaves prior recorded cassette untouched', async () => {
    const cassetteStorage = createInMemoryStorage();
    const h1 = new AgentHarness({
      name: 'draft-safe',
      params: {},
      agentGraph: callModel({
        id: 'c',
        model: 'mock/m',
        instructions: 'v1',
      }),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('good-v1'),
    });
    await h1.execute('hi', {
      threadId: 'ds',
    });
    await h1.getAgentResponse({
      threadId: 'ds',
    });
    await h1.close();

    // Diverge and throw mid-turn — must NOT overwrite good-v1
    const h2 = new AgentHarness({
      name: 'draft-safe',
      params: {},
      agentGraph: callModel({
        id: 'c',
        model: 'mock/m',
        instructions: 'v2',
      }),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => {
        throw new Error('boom');
      },
    });
    await h2.execute('hi', {
      threadId: 'ds',
    });
    await expect(
      h2.getAgentResponse({
        threadId: 'ds',
      }),
    ).rejects.toThrow('boom');
    await h2.close();

    // Original v1 still replays strictly!
    const h3 = new AgentHarness({
      name: 'draft-safe',
      params: {},
      agentGraph: callModel({
        id: 'c',
        model: 'mock/m',
        instructions: 'v1',
      }),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => {
        throw new Error('Must not call live');
      },
    });
    await h3.execute('hi', {
      threadId: 'ds',
    });
    const res = await h3.getAgentResponse({
      threadId: 'ds',
    });
    expect(res.text).toBe('good-v1');
    await h3.close();
  });

  test('9. effect prefix guard rejects live divergence after replaying a durable tool', async () => {
    const cassetteStorage = createInMemoryStorage();
    const chargeTool = tool({
      name: 'charge_card',
      description: 'Charges card',
      durable: true,
      input: z.object({
        amount: z.number(),
      }),
      output: z.string(),
      execute: async ({ amount }) => `charged:${amount}`,
    });

    const makeGraph = (prompt: string) => [
      invokeTool({
        id: 'charge',
        tool: chargeTool,
      }),
      callModel({
        id: 'after',
        model: 'mock/m',
        instructions: prompt,
      }),
    ];

    const h1 = new AgentHarness({
      name: 'effect-guard',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('receipt-v1'),
    });
    const c1 = h1.createContext({
      threadId: 'eg',
    });
    await h1.run(
      makeGraph('v1'),
      {
        amount: 100,
      },
      c1,
    );
    await h1.close();

    // Replay charge_card (effect), then diverge at `after` -> effect_prefix_required!
    const h2 = new AgentHarness({
      name: 'effect-guard',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('receipt-v2'),
    });
    const c2 = h2.createContext({
      threadId: 'eg',
    });
    let err: unknown;
    try {
      await h2.run(
        makeGraph('v2'),
        {
          amount: 100,
        },
        c2,
      );
    } catch (e) {
      err = e;
    }
    expect(isNoeticError(err) && err.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(err) && err.noeticError.kind === 'replay_diverged') {
      expect(err.noeticError.reason).toBe('effect_prefix_required');
    }
    await h2.close();
  });

  test('10. approval hold replay, loop elapsed replay, forget(), and mid-turn steer rejection', async () => {
    const cassetteStorage = createInMemoryStorage();
    let approverCalls = 0;

    const gatedTool = tool({
      name: 'gated',
      description: 'Needs approval',
      needsApproval: true,
      input: z.object({}),
      output: z.string(),
      execute: async () => 'approved-result',
    });

    const elapsedSeen: number[] = [];
    const loopGraph = [
      invokeTool({
        id: 'gate',
        tool: gatedTool,
      }),
      loop({
        id: 'lp',
        steps: [
          runCode({
            id: 'tick',
            execute: async () => 'tick',
          }),
        ],
        until: (snap) => {
          elapsedSeen.push(snap.elapsed);
          return {
            stop: snap.stepCount >= 1,
          };
        },
      }),
    ];

    const h1 = new AgentHarness({
      name: 'misc-cassette',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      approveToolCall: async () => {
        approverCalls += 1;
        return {
          action: SteeringAction.Allow,
        };
      },
    });
    const c1 = h1.createContext({
      threadId: 'misc',
    });
    await h1.run(loopGraph, {}, c1);
    expect(approverCalls).toBe(1);
    expect(elapsedSeen.length).toBe(1);
    await h1.close();

    // Strict replay: approver is consulted and its decision must match the recorded one; loop elapsed matches
    const h2 = new AgentHarness({
      name: 'misc-cassette',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      approveToolCall: async () => {
        approverCalls += 1;
        return {
          action: SteeringAction.Allow,
        };
      },
    });
    const c2 = h2.createContext({
      threadId: 'misc',
    });
    await h2.run(loopGraph, {}, c2);
    expect(approverCalls).toBe(2);
    expect(elapsedSeen.length).toBe(2);
    expect(elapsedSeen[1]).toBe(elapsedSeen[0]);

    // Strict forget() is a no-op (zero storage writes in strict mode)
    await h2.forget({
      threadId: 'misc',
    });
    expect((await cassetteStorage.list('cassette:misc:')).length).toBeGreaterThan(0);
    await h2.close();

    // Non-strict forget({ threadId }) wipes all cassette keys for the thread
    await h1.forget({
      threadId: 'misc',
    });
    const remaining = await cassetteStorage.list('cassette:misc:');
    expect(remaining).toEqual([]);

    // Mid-turn steer rejection
    let releaseTurn!: () => void;
    const turnStarted = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    let finishTurn!: () => void;
    const blockTurn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });

    const h3 = new AgentHarness({
      name: 'steer-reject',
      params: {},
      agentGraph: runCode({
        id: 'slow',
        execute: async () => {
          releaseTurn();
          await blockTurn;
          return 'done';
        },
      }),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
    });

    const p1 = h3.execute('start', {
      threadId: 'steer-t',
    });
    await turnStarted;
    let steerErr: unknown;
    try {
      await h3.execute(createMessage('interrupt!', 'user'), {
        threadId: 'steer-t',
        deliveryMode: 'between-rounds',
      });
    } catch (e) {
      steerErr = e;
    }
    expect(isNoeticError(steerErr) && steerErr.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(steerErr) && steerErr.noeticError.kind === 'replay_diverged') {
      expect(steerErr.noeticError.reason).toBe('steer_unsupported');
    }
    finishTurn();
    await p1;
    await h3.getAgentResponse({
      threadId: 'steer-t',
    });
    await h3.close();
  });

  test('3c. named-context tool layerState writes replay onto a fresh harness.run() context', async () => {
    const cassetteStorage = createInMemoryStorage();
    let toolRuns = 0;
    let serverCalls = 0;

    const noteTool = tool({
      name: 'write_ns_note',
      description: 'Writes layer state under the active named context',
      input: z.object({
        note: z.string(),
      }),
      output: z.string(),
      execute: async ({ note }, toolCtx) => {
        toolRuns += 1;
        toolCtx.harness.setLayerState(layerStateId(toolCtx.ctx), 'ns-notes', {
          note,
        });
        return `saved:${note}`;
      },
    });

    const workflow = callModel({
      id: 'research-step',
      model: 'mock/model',
      context: 'research',
      tools: [
        noteTool,
      ],
    });

    const server = startFakeOpenRouter(() => {
      serverCalls += 1;
      if (serverCalls === 1) {
        return [
          {
            type: 'function_call',
            id: 'fc-ns-1',
            call_id: 'call-ns-1',
            name: 'write_ns_note',
            arguments: JSON.stringify({
              note: 'alpha',
            }),
            status: 'completed',
          },
        ];
      }
      return [
        {
          type: 'message',
          id: 'msg-ns-done',
          role: 'assistant',
          status: 'completed',
          content: [
            {
              type: 'output_text',
              text: 'done-alpha',
              annotations: [],
            },
          ],
        },
      ];
    });

    try {
      const h1 = new AgentHarness({
        name: 'ns-cassette',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: server.baseUrl,
        },
        environment: {
          storage: {
            adapter: cassetteStorage,
          },
        },
        cassette: true,
      });
      const ctx1 = h1.createContext({
        threadId: 'ns-t',
      });
      const r1 = await h1.run(workflow, 'record alpha', ctx1);
      expect(r1).toBe('done-alpha');
      expect(serverCalls).toBe(2);
      expect(toolRuns).toBe(1);

      // Replay on a fresh harness + fresh root context (different root ctx.id) in strict mode.
      const h2 = new AgentHarness({
        name: 'ns-cassette',
        params: {},
        environment: {
          storage: {
            adapter: cassetteStorage,
          },
        },
        cassette: {
          strict: true,
        },
      });
      const ctx2 = h2.createContext({
        threadId: 'ns-t',
      });
      expect(ctx2.id).not.toBe(ctx1.id);
      const r2 = await h2.run(workflow, 'record alpha', ctx2);
      expect(r2).toBe('done-alpha');
      expect(serverCalls).toBe(2);
      expect(toolRuns).toBe(1);

      const replayedState = h2.getLayerState<{
        note: string;
      }>(
        layerStateId({
          id: ctx2.id,
          contextNamespace: 'research',
        }),
        'ns-notes',
      );
      expect(replayedState).toEqual({
        note: 'alpha',
      });
    } finally {
      server.stop();
    }
  });

  test('11. multi-thread isolation on a single harness prevents executionId and layer-state collisions', async () => {
    const cassetteStorage = createInMemoryStorage();
    const h = new AgentHarness({
      name: 'multi-thread',
      params: {},
      agentGraph: runCode({
        id: 'stamp',
        execute: async (_input: string, ctx) => {
          ctx.harness.setLayerState(ctx.id, 'owner-layer', {
            owner: ctx.threadId,
          });
          return ctx.id;
        },
      }),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
    });

    await h.execute('A', {
      threadId: 'thread-A',
    });
    const resA = await h.getAgentResponse({
      threadId: 'thread-A',
    });
    await h.execute('B', {
      threadId: 'thread-B',
    });
    const resB = await h.getAgentResponse({
      threadId: 'thread-B',
    });
    const idA = resA.text;
    const idB = resB.text;

    expect(idA).not.toBe(idB);
    expect(h.getLayerState(idA, 'owner-layer')).toEqual({
      owner: 'thread-A',
    });
    expect(h.getLayerState(idB, 'owner-layer')).toEqual({
      owner: 'thread-B',
    });
    await h.close();
  });

  test('12. inParallel deferred-leg fallback runs cancelled leg live when failing leg is fixed', async () => {
    const cassetteStorage = createInMemoryStorage();
    let failLegA = true;
    let legBRuns = 0;

    const makeGraph = () =>
      inParallel<ContextData, string, string>({
        id: 'par-fix',
        mode: 'all',
        concurrency: 1,
        paths: () => [
          runCode({
            id: 'legA',
            execute: async () => {
              if (failLegA) {
                throw new Error('legA boom');
              }
              return 'A-ok';
            },
          }),
          runCode({
            id: 'legB',
            execute: async () => {
              legBRuns += 1;
              return 'B-ok';
            },
          }),
        ],
        merge: (results) => results.join('+'),
      });

    // Record: legA fails, legB is cancelled behind concurrency: 1
    const h1 = new AgentHarness({
      name: 'par-fallback',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
    });
    const c1 = h1.createContext({
      threadId: 'pf',
    });
    let err1: unknown;
    try {
      await h1.run(makeGraph(), '', c1);
    } catch (e) {
      err1 = e;
    }
    expect(isNoeticError(err1) && err1.noeticError.kind === 'fork_partial').toBe(true);
    expect(legBRuns).toBe(0);
    await h1.close();

    // Fix legA and replay non-strict: deferred legB must now run live and merge succeeds
    failLegA = false;
    const h2 = new AgentHarness({
      name: 'par-fallback',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
    });
    const c2 = h2.createContext({
      threadId: 'pf',
    });
    const res = await h2.run(makeGraph(), '', c2);
    expect(res).toBe('A-ok+B-ok');
    expect(legBRuns).toBe(1);
    await h2.close();
  });

  test('13. tail truncation on new msg: key removes stale turns so strict replay passes', async () => {
    const cassetteStorage = createInMemoryStorage();
    const graph = callModel<ContextData, string, string>({
      id: 'chat',
      model: 'mock/model',
    });

    const h1 = new AgentHarness({
      name: 'tail-msg',
      params: {},
      agentGraph: graph,
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async (req) => assistantReply(`reply-${req.items.length}`),
    });
    for (const id of [
      'm1',
      'm2',
      'm3',
    ]) {
      await h1.execute(`hi-${id}`, {
        threadId: 'tm',
        messageId: id,
      });
      await h1.getAgentResponse({
        threadId: 'tm',
      });
    }
    await h1.close();

    // Replay m1 (hit), then send mX (new msg: key at turn index 1) -> truncates m2, m3
    const h2 = new AgentHarness({
      name: 'tail-msg',
      params: {},
      agentGraph: graph,
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async (req) => assistantReply(`reply-v2-${req.items.length}`),
    });
    await h2.execute('hi-m1', {
      threadId: 'tm',
      messageId: 'm1',
    });
    await h2.getAgentResponse({
      threadId: 'tm',
    });
    await h2.execute('hi-mX', {
      threadId: 'tm',
      messageId: 'mX',
    });
    await h2.getAgentResponse({
      threadId: 'tm',
    });
    await h2.close();

    // Strict replay of m1, mX must succeed with zero unconsumed_turns
    const h3 = new AgentHarness({
      name: 'tail-msg',
      params: {},
      agentGraph: graph,
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => {
        throw new Error('no live calls in strict');
      },
    });
    await h3.execute('hi-m1', {
      threadId: 'tm',
      messageId: 'm1',
    });
    await h3.getAgentResponse({
      threadId: 'tm',
    });
    await h3.execute('hi-mX', {
      threadId: 'tm',
      messageId: 'mX',
    });
    await h3.getAgentResponse({
      threadId: 'tm',
    });
    await h3.close();
  });

  test('14. decide preserves ctx.cost with billedCost 0, and facade createContext works without threadId', async () => {
    const cassetteStorage = createInMemoryStorage();
    let decideCalls = 0;

    const childTool = tool({
      name: 'child_ctx_tool',
      description: 'Creates a throwaway context without threadId inside tool.execute',
      input: z.object({}),
      output: z.string(),
      execute: async (_args, toolCtx) => {
        const temp = toolCtx.harness.createContext();
        toolCtx.harness.setLayerState(temp.id, 'temp-layer', {
          ephemeral: true,
        });
        return 'ok-temp';
      },
    });

    const graph = [
      decide({
        id: 'route-cost',
        model: 'mock/decide',
        questions: {
          go: {
            type: 'boolean',
            instructions: 'proceed?',
          },
        },
      }),
      invokeTool({
        id: 'use-temp',
        tool: childTool,
      }),
    ];

    const h1 = new AgentHarness({
      name: 'cost-and-temp',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testDecide: async (): Promise<DecideResponse> => {
        decideCalls += 1;
        return {
          answers: {
            go: {
              type: 'boolean',
              value: true,
              probability: 1,
            },
          },
          source: 'native',
          modelId: 'mock/decide',
          usage: {
            inputTokens: 10,
            outputTokens: 2,
          },
          cost: 0.02,
        };
      },
    });
    const c1 = h1.createContext({
      threadId: 'ct',
    });
    const r1 = await h1.run(graph, '', c1);
    expect(r1).toBe('ok-temp');
    expect(decideCalls).toBe(1);
    expect(c1.cost).toBeCloseTo(0.02, 5);
    await h1.close();

    // Strict replay: ctx.cost stays 0.02, billedCost is 0, and child_ctx_tool replays cleanly
    const h2 = new AgentHarness({
      name: 'cost-and-temp',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testDecide: async () => {
        throw new Error('no live decide');
      },
    });
    const c2 = h2.createContext({
      threadId: 'ct',
    });
    const r2 = await h2.run(graph, '', c2);
    expect(r2).toBe('ok-temp');
    expect(c2.cost).toBeCloseTo(0.02, 5);
    expect(c2.billedCost).toBe(0);
    await h2.close();
  });

  test('15. CASSETTE_CONCURRENT_ROOT, latched strict error swallowed by runCode, and waitForIdle shortfall', async () => {
    const cassetteStorage = createInMemoryStorage();

    // 1. Concurrent root run on same threadId throws CASSETTE_CONCURRENT_ROOT
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h1 = new AgentHarness({
      name: 'conc-root',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
    });
    const c1a = h1.createContext({
      threadId: 'cr',
    });
    const c1b = h1.createContext({
      threadId: 'cr',
    });
    const slow = runCode({
      id: 'slow',
      execute: async () => {
        await gate;
        return 'done';
      },
    });
    const pA = h1.run(slow, '', c1a);
    let concErr: unknown;
    try {
      await h1.run(slow, '', c1b);
    } catch (e) {
      concErr = e;
    }
    expect(isNoeticConfigError(concErr) && concErr.code === 'CASSETTE_CONCURRENT_ROOT').toBe(true);
    release();
    await pA;
    await h1.close();

    // 2. Swallowed strict replay_diverged inside runCode is still surfaced via latchStrict
    const h2 = new AgentHarness({
      name: 'latch-strict',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => assistantReply('live'),
    });
    const c2 = h2.createContext({
      threadId: 'ls',
    });
    const swallowGraph = runCode({
      id: 'swallow',
      execute: async (_input, ctx) => {
        try {
          await ctx.harness.callModel({
            model: 'mock/model',
            items: [],
            ctx,
          });
        } catch {
          // Swallowed!
        }
        return 'swallowed';
      },
    });
    let latchErr: unknown;
    try {
      await h2.run(swallowGraph, '', c2);
    } catch (e) {
      latchErr = e;
    }
    expect(isNoeticError(latchErr) && latchErr.noeticError.kind === 'replay_diverged').toBe(true);
    await h2.close();
  });

  test('16. effect-guard isolates active inParallel siblings and still enforces across turns', async () => {
    const cassetteStorage = createInMemoryStorage();
    let chargeRuns = 0;
    let legBPrompt = 'v1';

    const durableTool = tool({
      name: 'charge_sibling',
      description: 'Durable tool in leg A',
      durable: true,
      input: z.string(),
      output: z.string(),
      execute: async () => {
        chargeRuns += 1;
        return `charged-${chargeRuns}`;
      },
    });

    const makePar = () =>
      inParallel<ContextData, string, string>({
        id: 'par-eff',
        mode: 'all',
        paths: () => [
          invokeTool({
            id: 'leg-a',
            tool: durableTool,
          }),
          callModel<ContextData, string, string>({
            id: 'leg-b',
            model: 'mock/model',
            instructions: legBPrompt,
          }),
        ],
        merge: (results) => results.join('|'),
      });

    const h1 = new AgentHarness({
      name: 'eff-sib',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('b-v1'),
    });
    const c1 = h1.createContext({
      threadId: 'es',
    });
    expect(await h1.run(makePar(), '', c1)).toBe('charged-1|b-v1');
    await h1.close();

    // Edit leg B's prompt: leg A replays durable tool, leg B diverges live without effect_prefix_required
    legBPrompt = 'v2';
    const h2 = new AgentHarness({
      name: 'eff-sib',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('b-v2'),
    });
    const c2 = h2.createContext({
      threadId: 'es',
    });
    expect(await h2.run(makePar(), '', c2)).toBe('charged-1|b-v2');
    expect(chargeRuns).toBe(1);
    await h2.close();

    // Cross-turn effect guard: turn 1 replays durable tool, turn 2 diverges -> effect_prefix_required
    const crossStorage = createInMemoryStorage();
    let turn2Prompt = 't2-v1';
    let turnIdx = 0;
    const crossGraph = runCode<ContextData, string, string>({
      id: 'router',
      execute: async (_in: string, ctx) => {
        turnIdx += 1;
        if (turnIdx === 1) {
          return ctx.harness.run(
            invokeTool({
              id: 't1-charge',
              tool: durableTool,
            }),
            'go',
            ctx,
          );
        }
        return ctx.harness.run(
          callModel<ContextData, string, string>({
            id: 't2-chat',
            model: 'mock/model',
            instructions: turn2Prompt,
          }),
          'go',
          ctx,
        );
      },
    });
    const hc1 = new AgentHarness({
      name: 'eff-cross',
      params: {},
      agentGraph: crossGraph,
      environment: {
        storage: {
          adapter: crossStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('t2-ok'),
    });
    await hc1.execute('turn1', {
      threadId: 'ec',
    });
    await hc1.getAgentResponse({
      threadId: 'ec',
    });
    await hc1.execute('turn2', {
      threadId: 'ec',
    });
    await hc1.getAgentResponse({
      threadId: 'ec',
    });
    await hc1.close();

    turnIdx = 0;
    turn2Prompt = 't2-v2';
    const hc2 = new AgentHarness({
      name: 'eff-cross',
      params: {},
      agentGraph: crossGraph,
      environment: {
        storage: {
          adapter: crossStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('t2-live'),
    });
    await hc2.execute('turn1', {
      threadId: 'ec',
    });
    await hc2.getAgentResponse({
      threadId: 'ec',
    });
    await hc2.execute('turn2', {
      threadId: 'ec',
    });
    let crossErr: unknown;
    try {
      await hc2.getAgentResponse({
        threadId: 'ec',
      });
    } catch (e) {
      crossErr = e;
    }
    expect(isNoeticError(crossErr) && crossErr.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(crossErr) && crossErr.noeticError.kind === 'replay_diverged') {
      expect(crossErr.noeticError.reason).toBe('effect_prefix_required');
    }
    await hc2.close();
  });

  test('17. settle mode preserves settleOrder across expected rejection, and race drops loser subtrees', async () => {
    const settleStorage = createInMemoryStorage();
    const recordDelays = [
      30,
      5,
      15,
    ];
    let delays = recordDelays;
    const observedOrder1: string[] = [];
    const observedOrder2: string[] = [];
    const makeOrderLayer = (log: string[]) => ({
      id: 'order-obs',
      scope: 'execution' as const,
      slot: 100,
      hooks: {
        onSpawn: async () => ({
          childState: {
            tag: 'child',
          },
        }),
        onReturn: async ({ result }: { result: unknown }) => {
          log.push(String(result));
          return {
            parentState: {
              last: String(result),
            },
          };
        },
      },
    });

    const makeSettle = () =>
      inParallel<ContextData, string, string>({
        id: 'par-settle',
        mode: 'settle',
        paths: () => [
          runCode({
            id: 's0',
            execute: async () => {
              await new Promise((r) => setTimeout(r, delays[0]));
              return 'r0';
            },
          }),
          runCode({
            id: 's1-fail',
            execute: async () => {
              await new Promise((r) => setTimeout(r, 1));
              throw new Error('expected reject');
            },
          }),
          runCode({
            id: 's2',
            execute: async () => {
              await new Promise((r) => setTimeout(r, delays[1]));
              return 'r2';
            },
          }),
          runCode({
            id: 's3',
            execute: async () => {
              await new Promise((r) => setTimeout(r, delays[2]));
              return 'r3';
            },
          }),
        ],
        merge: (results) =>
          results.map((r) => (r.status === 'fulfilled' ? r.value : 'ERR')).join(','),
      });

    const hs1 = new AgentHarness({
      name: 'settle-ord',
      params: {},
      contextLayers: [
        makeOrderLayer(observedOrder1),
      ],
      environment: {
        storage: {
          adapter: settleStorage,
        },
      },
      cassette: true,
    });
    const cs1 = hs1.createContext({
      threadId: 'so',
    });
    expect(await hs1.run(makeSettle(), '', cs1)).toBe('r0,ERR,r2,r3');
    expect(observedOrder1).toEqual([
      'r2',
      'r3',
      'r0',
    ]);
    await hs1.close();

    // Reverse timing on strict replay: onReturn order must match recorded ['r2', 'r3', 'r0']
    delays = [
      1,
      25,
      10,
    ];
    const hs2 = new AgentHarness({
      name: 'settle-ord',
      params: {},
      contextLayers: [
        makeOrderLayer(observedOrder2),
      ],
      environment: {
        storage: {
          adapter: settleStorage,
        },
      },
      cassette: {
        strict: true,
      },
    });
    const cs2 = hs2.createContext({
      threadId: 'so',
    });
    expect(await hs2.run(makeSettle(), '', cs2)).toBe('r0,ERR,r2,r3');
    expect(observedOrder2).toEqual(observedOrder1);
    await hs2.close();

    // Race mode with a rejected loser that made a model call: strict replay must not throw unconsumed_entries
    const raceStorage = createInMemoryStorage();
    let winnerDelay = 5;
    const makeRace = () =>
      inParallel<ContextData, string, string>({
        id: 'par-race',
        mode: 'race',
        paths: () => [
          runCode({
            id: 'fast-win',
            execute: async (_in, ctx) => {
              await new Promise((r) => setTimeout(r, winnerDelay));
              return ctx.harness.run(
                callModel({
                  id: 'win-m',
                  model: 'mock/model',
                }),
                'win',
                ctx,
              );
            },
          }),
          runCode({
            id: 'slow-lose',
            execute: async (_in, ctx) => {
              await ctx.harness.run(
                callModel({
                  id: 'lose-m',
                  model: 'mock/model',
                }),
                'lose',
                ctx,
              );
              await new Promise((r) => setTimeout(r, 30));
              throw new Error('loser failed');
            },
          }),
        ],
      });

    const hr1 = new AgentHarness({
      name: 'race-drop',
      params: {},
      environment: {
        storage: {
          adapter: raceStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('race-ok'),
    });
    const cr1 = hr1.createContext({
      threadId: 'rd',
    });
    expect(await hr1.run(makeRace(), '', cr1)).toBe('race-ok');
    await hr1.close();

    winnerDelay = 0;
    const hr2 = new AgentHarness({
      name: 'race-drop',
      params: {},
      environment: {
        storage: {
          adapter: raceStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => {
        throw new Error('no live model in strict race replay');
      },
    });
    const cr2 = hr2.createContext({
      threadId: 'rd',
    });
    expect(await hr2.run(makeRace(), '', cr2)).toBe('race-ok');
    await hr2.close();
  });

  test('18. waitForIdle() registered before a messageCount shortfall wakes it cleanly', async () => {
    const cassetteStorage = createInMemoryStorage();
    let slowTurn0 = false;
    let turn0Calls = 0;

    const graph = callModel<ContextData, string, string>({
      id: 'chat',
      model: 'mock/model',
    });

    // Record turn 0 (1 msg) and turn 1 (2 batched msgs)
    const h1 = new AgentHarness({
      name: 'idle-sf',
      params: {},
      agentGraph: graph,
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async (req) => {
        turn0Calls += 1;
        if (turn0Calls === 1) {
          await new Promise((r) => setTimeout(r, 25));
        }
        return assistantReply(`r-${req.items.length}`);
      },
    });
    await h1.execute('t0', {
      threadId: 'sf',
    });
    // Queue 2 messages while turn 0 is running so turn 1 records messageCount = 2
    await h1.execute('t1-a', {
      threadId: 'sf',
    });
    await h1.execute('t1-b', {
      threadId: 'sf',
    });
    await h1.waitForIdle();
    await h1.close();

    // Replay: send t0 and only 1 message for t1 while t0 is still running, then call waitForIdle()
    slowTurn0 = true;
    const h2 = new AgentHarness({
      name: 'idle-sf',
      params: {},
      agentGraph: runCode({
        id: 'slow-wrap',
        execute: async (_in: string, ctx) => {
          if (slowTurn0) {
            slowTurn0 = false;
            await new Promise((r) => setTimeout(r, 20));
          }
          return ctx.harness.run(graph, '', ctx);
        },
      }),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async (req) => assistantReply(`live-${req.items.length}`),
    });
    await h2.execute('t0', {
      threadId: 'sf',
    });
    await h2.execute('t1-a', {
      threadId: 'sf',
    });
    // Must not hang: waitForIdle registers shortfallWaiter before turn 1 enters messageCount wait
    await h2.waitForIdle();
    await h2.close();
  });

  test('19. step_diverged event emitted on non-strict divergence and corrupt turn/meta throws schema_changed', async () => {
    const cassetteStorage = createInMemoryStorage();
    let instr = 'v1';

    const makeGraph = () =>
      callModel<ContextData, string, string>({
        id: 'div-chat',
        model: 'mock/model',
        instructions: instr,
      });

    const h1 = new AgentHarness({
      name: 'div-evt',
      params: {},
      agentGraph: makeGraph(),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('ok-v1'),
    });
    await h1.execute('hi', {
      threadId: 'de',
    });
    await h1.getAgentResponse({
      threadId: 'de',
    });
    await h1.close();

    // Non-strict divergence emits step_diverged
    instr = 'v2';
    const divergedEvents: unknown[] = [];
    const h2 = new AgentHarness({
      name: 'div-evt',
      params: {},
      agentGraph: makeGraph(),
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('ok-v2'),
    });
    const stream = h2.getFullStream({
      threadId: 'de',
    });
    async function readDiverged(): Promise<void> {
      for await (const ev of stream) {
        if (ev.type === 'div-evt:step_diverged') {
          divergedEvents.push(ev);
          break;
        }
      }
    }
    const reader = readDiverged();
    await h2.execute('hi', {
      threadId: 'de',
    });
    await h2.getAgentResponse({
      threadId: 'de',
    });
    await h2.close();
    await reader;
    expect(divergedEvents.length).toBe(1);

    // Corrupt turn document throws schema_changed instead of silently overwriting
    await cassetteStorage.set(`cassette:corrupt:turn:${encodeURIComponent('turn:0')}`, {
      schemaVersion: 99,
      entries: {},
    });
    const h3 = new AgentHarness({
      name: 'corrupt-doc',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('never'),
    });
    const c3 = h3.createContext({
      threadId: 'corrupt',
    });
    let corruptErr: unknown;
    try {
      await h3.run(makeGraph(), 'hi', c3);
    } catch (e) {
      corruptErr = e;
    }
    expect(isNoeticError(corruptErr) && corruptErr.noeticError.kind === 'replay_diverged').toBe(
      true,
    );
    if (isNoeticError(corruptErr) && corruptErr.noeticError.kind === 'replay_diverged') {
      expect(corruptErr.noeticError.reason).toBe('schema_changed');
    }
    await h3.close();
  });

  test('20. invokeTool result hold replays as a live hold, preserves body layerWrites, and detects decision mismatch', async () => {
    const cassetteStorage = createInMemoryStorage();
    let bodyRuns = 0;

    const confirmTool = tool({
      name: 'ask_human',
      description: 'Writes layer state and returns a result hold',
      input: z.object({
        prompt: z.string(),
      }),
      output: z.string(),
      execute: async ({ prompt }, toolCtx) => {
        bodyRuns += 1;
        toolCtx.harness.setLayerState(toolCtx.ctx.id, 'hold-layer', {
          asked: prompt,
        });
        return hold({
          request: {
            prompt,
          },
        });
      },
    });

    const graph = invokeTool({
      id: 'human-step',
      tool: confirmTool,
    });

    async function waitAndAnswer(
      h: AgentHarness,
      executionId: string,
      output: string,
    ): Promise<void> {
      for (let i = 0; i < 40; i++) {
        const list = await h.pending({
          executionId,
        });
        if (list.length > 0) {
          await h.execute({
            type: 'noetic:decision',
            callId: list[0]!.callId,
            executionId,
            output,
          });
          return;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error('expected pending result hold');
    }

    // 1. Record: tool body runs once, holds, host answers 'approved-yes'
    const h1 = new AgentHarness({
      name: 'res-hold',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
    });
    const c1 = h1.createContext({
      threadId: 'rh',
    });
    const p1 = h1.run(
      graph,
      {
        prompt: 'Ship it?',
      },
      c1,
    );
    await waitAndAnswer(h1, c1.id, 'approved-yes');
    expect(await p1).toBe('approved-yes');
    expect(bodyRuns).toBe(1);
    await h1.close();

    // 2. Strict replay with matching decision: pending() surfaces, body does NOT re-run, layerWrites reapplied
    const h2 = new AgentHarness({
      name: 'res-hold',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
    });
    const c2 = h2.createContext({
      threadId: 'rh',
    });
    const p2 = h2.run(
      graph,
      {
        prompt: 'Ship it?',
      },
      c2,
    );
    await waitAndAnswer(h2, c2.id, 'approved-yes');
    expect(await p2).toBe('approved-yes');
    expect(bodyRuns).toBe(1);
    expect(h2.getLayerState(c2.id, 'hold-layer')).toEqual({
      asked: 'Ship it?',
    });
    await h2.close();

    // 3. Strict replay with different decision: throws replay_diverged (request_changed)
    const h3 = new AgentHarness({
      name: 'res-hold',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: {
        strict: true,
      },
    });
    const c3 = h3.createContext({
      threadId: 'rh',
    });
    const p3 = h3.run(
      graph,
      {
        prompt: 'Ship it?',
      },
      c3,
    );
    await waitAndAnswer(h3, c3.id, 'changed-no');
    let mismatchErr: unknown;
    try {
      await p3;
    } catch (e) {
      mismatchErr = e;
    }
    expect(isNoeticError(mismatchErr) && mismatchErr.noeticError.kind === 'replay_diverged').toBe(
      true,
    );
    if (isNoeticError(mismatchErr) && mismatchErr.noeticError.kind === 'replay_diverged') {
      expect(mismatchErr.noeticError.reason).toBe('request_changed');
    }
    await h3.close();
  });

  test('21. corrupt meta throws schema_changed before writing, decide headers are hashed, and retry-after-hit throws live_call_blocked', async () => {
    const cassetteStorage = createInMemoryStorage();

    // 1. Corrupt meta document throws schema_changed before writing any turn doc
    await cassetteStorage.set('cassette:badmeta:meta', {
      schemaVersion: 99,
      turnKeys: [],
    });
    const hMeta = new AgentHarness({
      name: 'bad-meta',
      params: {},
      environment: {
        storage: {
          adapter: cassetteStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('live'),
    });
    const cMeta = hMeta.createContext({
      threadId: 'badmeta',
    });
    let metaErr: unknown;
    try {
      await hMeta.run(
        callModel({
          id: 'cm',
          model: 'mock/model',
        }),
        'hi',
        cMeta,
      );
    } catch (e) {
      metaErr = e;
    }
    expect(isNoeticError(metaErr) && metaErr.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(metaErr) && metaErr.noeticError.kind === 'replay_diverged') {
      expect(metaErr.noeticError.reason).toBe('schema_changed');
    }
    // Verify no turn document was written before meta validation failed
    expect(await cassetteStorage.list('cassette:badmeta:turn:')).toEqual([]);
    await hMeta.close();

    // 2. Decide headers are hashed (never stored in plaintext in cassette storage)
    const headerStorage = createInMemoryStorage();
    const hDec = new AgentHarness({
      name: 'dec-hdr',
      params: {},
      environment: {
        storage: {
          adapter: headerStorage,
        },
      },
      cassette: true,
      _testDecide: async (): Promise<DecideResponse> => ({
        answers: {
          ok: {
            type: 'boolean',
            value: true,
            probability: 1,
          },
        },
        source: 'native',
        modelId: 'mock/decide',
        usage: {
          inputTokens: 5,
          outputTokens: 1,
        },
        cost: 0.01,
      }),
    });
    const cDec = hDec.createContext({
      threadId: 'dh',
    });
    await hDec.run(
      runCode({
        id: 'call-dec',
        execute: async (_in, ctx) => {
          await ctx.harness.decide({
            model: 'mock/decide',
            state: [],
            questions: {
              ok: {
                type: 'boolean',
                instructions: 'ok?',
              },
            },
            headers: {
              Authorization: 'Bearer super-secret-token-123',
            },
            _billTo: ctx,
          });
          return 'ok';
        },
      }),
      '',
      cDec,
    );
    await hDec.close();
    const decKeys = await headerStorage.list('cassette:dh:turn:');
    expect(decKeys.length).toBe(1);
    const storedTurn = JSON.stringify(await headerStorage.get(decKeys[0]!));
    expect(storedTurn).not.toContain('super-secret-token-123');
    expect(storedTurn).toContain('headersHash');

    // 3. Retry after a hit throws live_call_blocked in strict mode
    const retryStorage = createInMemoryStorage();
    let failOnPostCheck = false;
    const retryStep = runCode({
      id: 'retry-after-hit',
      retry: {
        maxAttempts: 2,
        backoff: 'fixed',
        initialDelay: 1,
      },
      execute: async (_in, ctx) => {
        await ctx.harness.callModel({
          model: 'mock/model',
          items: [],
          ctx,
        });
        if (failOnPostCheck) {
          throw new Error('post-call failure');
        }
        return 'ok';
      },
    });
    const hr1 = new AgentHarness({
      name: 'retry-strict',
      params: {},
      environment: {
        storage: {
          adapter: retryStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => assistantReply('m-ok'),
    });
    const cr1 = hr1.createContext({
      threadId: 'rs',
    });
    expect(await hr1.run(retryStep, '', cr1)).toBe('ok');
    await hr1.close();

    failOnPostCheck = true;
    const hr2 = new AgentHarness({
      name: 'retry-strict',
      params: {},
      environment: {
        storage: {
          adapter: retryStorage,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => {
        throw new Error('must not call live');
      },
    });
    const cr2 = hr2.createContext({
      threadId: 'rs',
    });
    let retryErr: unknown;
    try {
      await hr2.run(retryStep, '', cr2);
    } catch (e) {
      retryErr = e;
    }
    expect(isNoeticError(retryErr) && retryErr.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(retryErr) && retryErr.noeticError.kind === 'replay_diverged') {
      expect(retryErr.noeticError.reason).toBe('live_call_blocked');
    }
    await hr2.close();
  });

  test('22. durable invokeTool result-hold mismatch enforces effect_prefix_required on subsequent live call, and corrupt meta fails before any live call', async () => {
    // 1. Corrupt meta fails in openTurn BEFORE any live model call runs
    const badMetaStorage = createInMemoryStorage();
    await badMetaStorage.set('cassette:early-meta:meta', {
      schemaVersion: 99,
      turnKeys: [],
    });
    let liveModelBeforeMeta = 0;
    const hBad = new AgentHarness({
      name: 'early-meta',
      params: {},
      environment: {
        storage: {
          adapter: badMetaStorage,
        },
      },
      cassette: true,
      _testCallModel: async () => {
        liveModelBeforeMeta += 1;
        return assistantReply('should-not-run');
      },
    });
    const cBad = hBad.createContext({
      threadId: 'early-meta',
    });
    let badErr: unknown;
    try {
      await hBad.run(
        callModel({
          id: 'm',
          model: 'mock/model',
        }),
        'hi',
        cBad,
      );
    } catch (e) {
      badErr = e;
    }
    expect(isNoeticError(badErr) && badErr.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(badErr) && badErr.noeticError.kind === 'replay_diverged') {
      expect(badErr.noeticError.reason).toBe('schema_changed');
    }
    expect(liveModelBeforeMeta).toBe(0);
    await hBad.close();

    // 2. Durable invokeTool result-hold answer mismatch puts the replayed tool effect in
    //    replayedEffects so a subsequent live model call throws effect_prefix_required
    const storage = createInMemoryStorage();
    let bodyRuns = 0;
    let modelRuns = 0;
    const durableHoldTool = tool({
      name: 'durable_hold_tool',
      description: 'Durable tool that returns a result hold',
      durable: true,
      input: z.object({
        key: z.string(),
      }),
      output: z.string(),
      execute: async ({ key }) => {
        bodyRuns += 1;
        return hold({
          request: {
            ask: key,
          },
        });
      },
    });
    const workflow = [
      invokeTool({
        id: 'do-durable-hold',
        tool: durableHoldTool,
        args: () => ({
          key: 'k1',
        }),
      }),
      callModel<ContextData, string, string>({
        id: 'after-hold',
        model: 'mock/model',
      }),
    ];

    // Record run: answer 'ans-A', then model responds
    const h1 = new AgentHarness({
      name: 'durable-hold-eff',
      params: {},
      environment: {
        storage: {
          adapter: storage,
        },
      },
      cassette: true,
      _testCallModel: async () => {
        modelRuns += 1;
        return assistantReply('done');
      },
    });
    const c1 = h1.createContext({
      threadId: 'dhe',
    });
    const p1 = h1.run(workflow, '', c1);
    for (let i = 0; i < 40; i++) {
      const pending = await h1.pending({
        executionId: c1.id,
      });
      if (pending.length > 0) {
        await h1.execute({
          type: 'noetic:decision',
          callId: pending[0]!.callId,
          executionId: c1.id,
          output: 'ans-A',
        });
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await p1).toBe('done');
    expect(bodyRuns).toBe(1);
    expect(modelRuns).toBe(1);
    await h1.close();

    // Non-strict replay: answer 'ans-B' (diverges on result hold); body does not re-run,
    // and the subsequent live model call MUST fail with effect_prefix_required.
    const h2 = new AgentHarness({
      name: 'durable-hold-eff',
      params: {},
      environment: {
        storage: {
          adapter: storage,
        },
      },
      cassette: true,
      _testCallModel: async () => {
        modelRuns += 1;
        return assistantReply('should-not-run');
      },
    });
    const c2 = h2.createContext({
      threadId: 'dhe',
    });
    const p2 = h2.run(workflow, '', c2);
    for (let i = 0; i < 40; i++) {
      const pending = await h2.pending({
        executionId: c2.id,
      });
      if (pending.length > 0) {
        await h2.execute({
          type: 'noetic:decision',
          callId: pending[0]!.callId,
          executionId: c2.id,
          output: 'ans-B',
        });
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    let effErr: unknown;
    try {
      await p2;
    } catch (e) {
      effErr = e;
    }
    expect(isNoeticError(effErr) && effErr.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(effErr) && effErr.noeticError.kind === 'replay_diverged') {
      expect(effErr.noeticError.reason).toBe('effect_prefix_required');
    }
    expect(bodyRuns).toBe(1);
    expect(modelRuns).toBe(1);
    await h2.close();
  });

  test('23. model-invoked result hold preserves layerWrites across mismatch re-record, and strict close() rethrows unobserved openTurn failure', async () => {
    // 1. Model-invoked result hold: record -> strict match -> non-strict mismatch -> strict replay after mismatch
    const storage = createInMemoryStorage();
    let bodyRuns = 0;
    let modelRuns = 0;
    const askLayer = {
      id: 'ask-layer',
      slot: 10,
      scope: 'execution' as const,
      hooks: {},
    };
    const askTool = tool({
      name: 'ask_user',
      description: 'Writes layer state then holds for user answer',
      input: z.object({
        question: z.string(),
      }),
      output: z.string(),
      execute: async ({ question }, toolCtx) => {
        bodyRuns += 1;
        toolCtx.harness.setLayerState(layerStateId(toolCtx.ctx), 'ask-layer', {
          asked: question,
        });
        return hold({
          request: {
            question,
          },
        });
      },
    });
    const server = startFakeOpenRouter((inputItems) => {
      modelRuns += 1;
      const toolOut = inputItems.find(
        (it): it is Record<string, unknown> =>
          typeof it === 'object' &&
          it !== null &&
          'type' in it &&
          it.type === 'function_call_output',
      );
      if (toolOut && typeof toolOut.output === 'string') {
        return [
          {
            type: 'message',
            id: `msg-ask-done-${modelRuns}`,
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: `final:${toolOut.output}`,
                annotations: [],
              },
            ],
          },
        ];
      }
      return [
        {
          id: 'fc-ask',
          type: 'function_call',
          call_id: 'call-ask-1',
          name: 'ask_user',
          arguments: JSON.stringify({
            question: 'Q?',
          }),
          status: 'completed',
        },
      ];
    });
    const liveLlm = {
      provider: 'openrouter' as const,
      apiKey: 'sk-test',
      baseUrl: server.baseUrl,
    };
    const offlineLlm = {
      provider: 'openrouter' as const,
      apiKey: 'sk-test',
      baseUrl: 'http://127.0.0.1:1',
    };
    let observedLayerState: unknown;
    const makeGraph = () => [
      callModel<ContextData, string, string>({
        id: 'ask-step',
        model: 'mock/model',
        tools: [
          askTool,
        ],
      }),
      runCode<ContextData, string, string>({
        id: 'read-layer',
        execute: async (text, ctx) => {
          observedLayerState = ctx.harness.getLayerState(layerStateId(ctx), 'ask-layer');
          return text;
        },
      }),
    ];
    const answerHold = async (h: AgentHarness, threadId: string, answer: string) => {
      for (let i = 0; i < 40; i++) {
        const pending = await h.pending({
          threadId,
        });
        if (pending.length > 0) {
          await h.execute(
            {
              type: 'noetic:decision',
              callId: pending[0]!.callId,
              output: answer,
            },
            {
              threadId,
            },
          );
          return;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error('Expected pending hold');
    };

    try {
      // Cold record with answer 'ans-A'
      const h1 = new AgentHarness({
        name: 'model-res-hold',
        params: {},
        callModelDefaults: liveLlm,
        agentGraph: makeGraph(),
        contextLayers: [
          askLayer,
        ],
        environment: {
          storage: {
            adapter: storage,
          },
        },
        cassette: true,
      });
      observedLayerState = undefined;
      await h1.execute('go', {
        threadId: 'mrh',
      });
      await answerHold(h1, 'mrh', 'ans-A');
      const r1 = await h1.getAgentResponse({
        threadId: 'mrh',
      });
      expect(r1.text).toBe('final:ans-A');
      expect(bodyRuns).toBe(1);
      expect(modelRuns).toBe(2);
      expect(observedLayerState).toEqual({
        asked: 'Q?',
      });
      await h1.close();

      // Strict replay match with 'ans-A' (zero live calls)
      const h2 = new AgentHarness({
        name: 'model-res-hold',
        params: {},
        callModelDefaults: offlineLlm,
        agentGraph: makeGraph(),
        contextLayers: [
          askLayer,
        ],
        environment: {
          storage: {
            adapter: storage,
          },
        },
        cassette: {
          strict: true,
        },
      });
      observedLayerState = undefined;
      await h2.execute('go', {
        threadId: 'mrh',
      });
      await answerHold(h2, 'mrh', 'ans-A');
      const r2 = await h2.getAgentResponse({
        threadId: 'mrh',
      });
      expect(r2.text).toBe('final:ans-A');
      expect(bodyRuns).toBe(1);
      expect(modelRuns).toBe(2);
      expect(observedLayerState).toEqual({
        asked: 'Q?',
      });
      await h2.close();

      // Non-strict replay mismatch with 'ans-B' (tool body does not re-run; round 1 runs live)
      const h3 = new AgentHarness({
        name: 'model-res-hold',
        params: {},
        callModelDefaults: liveLlm,
        agentGraph: makeGraph(),
        contextLayers: [
          askLayer,
        ],
        environment: {
          storage: {
            adapter: storage,
          },
        },
        cassette: true,
      });
      observedLayerState = undefined;
      await h3.execute('go', {
        threadId: 'mrh',
      });
      await answerHold(h3, 'mrh', 'ans-B');
      const r3 = await h3.getAgentResponse({
        threadId: 'mrh',
      });
      expect(r3.text).toBe('final:ans-B');
      expect(bodyRuns).toBe(1);
      expect(modelRuns).toBe(3);
      expect(observedLayerState).toEqual({
        asked: 'Q?',
      });
      await h3.close();

      // Strict replay of re-recorded 'ans-B' MUST still restore layerWrites ({ asked: 'Q?' })
      const h4 = new AgentHarness({
        name: 'model-res-hold',
        params: {},
        callModelDefaults: offlineLlm,
        agentGraph: makeGraph(),
        contextLayers: [
          askLayer,
        ],
        environment: {
          storage: {
            adapter: storage,
          },
        },
        cassette: {
          strict: true,
        },
      });
      observedLayerState = undefined;
      await h4.execute('go', {
        threadId: 'mrh',
      });
      await answerHold(h4, 'mrh', 'ans-B');
      const r4 = await h4.getAgentResponse({
        threadId: 'mrh',
      });
      expect(r4.text).toBe('final:ans-B');
      expect(bodyRuns).toBe(1);
      expect(modelRuns).toBe(3);
      expect(observedLayerState).toEqual({
        asked: 'Q?',
      });
      await h4.close();
    } finally {
      server.stop();
    }

    // 2. Strict mode: execute() + close() without getAgentResponse() rethrows openTurn schema_changed
    const badMetaStore = createInMemoryStorage();
    await badMetaStore.set('cassette:obs:meta', {
      schemaVersion: 99,
      turnKeys: [],
    });
    const h5 = new AgentHarness({
      name: 'strict-open-close',
      params: {},
      agentGraph: callModel({
        id: 'm',
        model: 'mock/model',
      }),
      environment: {
        storage: {
          adapter: badMetaStore,
        },
      },
      cassette: {
        strict: true,
      },
      _testCallModel: async () => assistantReply('never'),
    });
    await h5.execute('hi', {
      threadId: 'obs',
    });
    let closeErr: unknown;
    try {
      await h5.close();
    } catch (e) {
      closeErr = e;
    }
    expect(isNoeticError(closeErr) && closeErr.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(closeErr) && closeErr.noeticError.kind === 'replay_diverged') {
      expect(closeErr.noeticError.reason).toBe('schema_changed');
    }
  });

  test('24. replayed result hold preserves body side channels when a later sibling tool in the same round taints the lane', async () => {
    const storage = createInMemoryStorage();
    let askBodyRuns = 0;
    let nanRuns = 0;
    const askLayer = {
      id: 'ask-sib-layer',
      slot: 10,
      scope: 'execution' as const,
      hooks: {},
    };
    const askTool = tool({
      name: 'ask_sib',
      description: 'Writes layer state then holds',
      input: z.object({
        question: z.string(),
      }),
      output: z.string(),
      execute: async ({ question }, toolCtx) => {
        askBodyRuns += 1;
        toolCtx.harness.setLayerState(layerStateId(toolCtx.ctx), 'ask-sib-layer', {
          asked: question,
        });
        return hold({
          request: {
            question,
          },
        });
      },
    });
    const nanTool = tool({
      name: 'nan_sib',
      description:
        'Returns non-JSON-compatible NaN so it is non-replayable and taints the lane on replay',
      input: z.object({}),
      output: z.object({
        n: z.number(),
      }),
      execute: async () => {
        nanRuns += 1;
        return {
          n: Number.NaN,
        };
      },
    });
    const server = startFakeOpenRouter((inputItems) => {
      const hasOut = inputItems.some(
        (it) =>
          typeof it === 'object' &&
          it !== null &&
          'type' in it &&
          it.type === 'function_call_output',
      );
      if (hasOut) {
        return [
          {
            type: 'message',
            id: `msg-sib-${crypto.randomUUID()}`,
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'sib-done',
                annotations: [],
              },
            ],
          },
        ];
      }
      return [
        {
          id: 'fc-sib-1',
          type: 'function_call',
          call_id: 'call-sib-ask',
          name: 'ask_sib',
          arguments: JSON.stringify({
            question: 'Q?',
          }),
          status: 'completed',
        },
        {
          id: 'fc-sib-2',
          type: 'function_call',
          call_id: 'call-sib-nan',
          name: 'nan_sib',
          arguments: '{}',
          status: 'completed',
        },
      ];
    });
    const liveLlm = {
      provider: 'openrouter' as const,
      apiKey: 'sk-test',
      baseUrl: server.baseUrl,
    };

    try {
      for (let runIdx = 0; runIdx < 3; runIdx++) {
        let observed: unknown;
        const h = new AgentHarness({
          name: 'hold-taint-sib',
          params: {},
          callModelDefaults: liveLlm,
          contextLayers: [
            askLayer,
          ],
          agentGraph: [
            callModel<ContextData, string, string>({
              id: 'sib-step',
              model: 'mock/model',
              tools: [
                askTool,
                nanTool,
              ],
            }),
            runCode<ContextData, string, string>({
              id: 'read-sib-layer',
              execute: async (text, ctx) => {
                observed = ctx.harness.getLayerState(layerStateId(ctx), 'ask-sib-layer');
                return text;
              },
            }),
          ],
          environment: {
            storage: {
              adapter: storage,
            },
          },
          cassette: true,
        });
        await h.execute('go', {
          threadId: 'hts',
        });
        for (let i = 0; i < 40; i++) {
          const pending = await h.pending({
            threadId: 'hts',
          });
          if (pending.length > 0) {
            await h.execute(
              {
                type: 'noetic:decision',
                callId: pending[0]!.callId,
                output: 'same-answer',
              },
              {
                threadId: 'hts',
              },
            );
            break;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        const res = await h.getAgentResponse({
          threadId: 'hts',
        });
        expect(res.text).toBe('sib-done');
        expect(observed).toEqual({
          asked: 'Q?',
        });
        await h.close();
      }
      expect(askBodyRuns).toBe(1);
      expect(nanRuns).toBe(3);

      // Part B: replayable siblings writing the same layer and appending to itemLog keep exact order and count
      const orderStorage = createInMemoryStorage();
      let orderAskRuns = 0;
      let orderLayerSibRuns = 0;
      let orderAppendSibRuns = 0;
      const orderAskTool = tool({
        name: 'order_ask',
        description: 'Writes layer state then holds',
        input: z.object({}),
        output: z.string(),
        execute: async (_args, toolCtx) => {
          orderAskRuns += 1;
          toolCtx.harness.setLayerState(layerStateId(toolCtx.ctx), 'ask-sib-layer', {
            asked: 'Q?',
          });
          return hold({
            request: {
              q: 'Q?',
            },
          });
        },
      });
      const layerSibTool = tool({
        name: 'layer_sib',
        description: 'Reads and extends ask-sib-layer',
        input: z.object({}),
        output: z.string(),
        execute: async (_args, toolCtx) => {
          orderLayerSibRuns += 1;
          const prev = frameworkCast<Record<string, unknown> | undefined>(
            toolCtx.harness.getLayerState(layerStateId(toolCtx.ctx), 'ask-sib-layer'),
          );
          toolCtx.harness.setLayerState(layerStateId(toolCtx.ctx), 'ask-sib-layer', {
            ...prev,
            b: true,
          });
          return 'layered';
        },
      });
      const appendSibTool = tool({
        name: 'append_sib',
        description: 'Appends one item to ctx.itemLog',
        input: z.object({}),
        output: z.string(),
        execute: async (_args, toolCtx) => {
          orderAppendSibRuns += 1;
          toolCtx.ctx.itemLog.append(createMessage('sib-appended-note', 'user'));
          return 'appended';
        },
      });
      const orderServer = startFakeOpenRouter((inputItems) => {
        const hasOut = inputItems.some(
          (it) =>
            typeof it === 'object' &&
            it !== null &&
            'type' in it &&
            it.type === 'function_call_output',
        );
        if (hasOut) {
          return [
            {
              type: 'message',
              id: `msg-ord-${crypto.randomUUID()}`,
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'ord-done',
                  annotations: [],
                },
              ],
            },
          ];
        }
        return [
          {
            id: 'fc-ord-1',
            type: 'function_call',
            call_id: 'call-ord-ask',
            name: 'order_ask',
            arguments: '{}',
            status: 'completed',
          },
          {
            id: 'fc-ord-2',
            type: 'function_call',
            call_id: 'call-ord-layer',
            name: 'layer_sib',
            arguments: '{}',
            status: 'completed',
          },
          {
            id: 'fc-ord-3',
            type: 'function_call',
            call_id: 'call-ord-append',
            name: 'append_sib',
            arguments: '{}',
            status: 'completed',
          },
        ];
      });
      try {
        for (const strict of [
          false,
          true,
        ]) {
          let observedLayer: unknown;
          let appendedCount = 0;
          const h = new AgentHarness({
            name: 'hold-order-sib',
            params: {},
            callModelDefaults: {
              provider: 'openrouter',
              apiKey: 'sk-test',
              baseUrl: strict ? 'http://127.0.0.1:1' : orderServer.baseUrl,
            },
            contextLayers: [
              askLayer,
            ],
            agentGraph: [
              callModel<ContextData, string, string>({
                id: 'ord-step',
                model: 'mock/model',
                tools: [
                  orderAskTool,
                  layerSibTool,
                  appendSibTool,
                ],
              }),
              runCode<ContextData, string, string>({
                id: 'read-ord',
                execute: async (text, ctx) => {
                  observedLayer = ctx.harness.getLayerState(layerStateId(ctx), 'ask-sib-layer');
                  appendedCount = ctx.itemLog.items.filter((it) =>
                    JSON.stringify(it).includes('sib-appended-note'),
                  ).length;
                  return text;
                },
              }),
            ],
            environment: {
              storage: {
                adapter: orderStorage,
              },
            },
            cassette: strict
              ? {
                  strict: true,
                }
              : true,
          });
          await h.execute('go', {
            threadId: 'ord',
          });
          for (let i = 0; i < 40; i++) {
            const pending = await h.pending({
              threadId: 'ord',
            });
            if (pending.length > 0) {
              await h.execute(
                {
                  type: 'noetic:decision',
                  callId: pending[0]!.callId,
                  output: 'ok',
                },
                {
                  threadId: 'ord',
                },
              );
              break;
            }
            await new Promise((r) => setTimeout(r, 5));
          }
          expect(
            (
              await h.getAgentResponse({
                threadId: 'ord',
              })
            ).text,
          ).toBe('ord-done');
          expect(observedLayer).toEqual({
            asked: 'Q?',
            b: true,
          });
          expect(appendedCount).toBe(1);
          await h.close();
        }
        expect(orderAskRuns).toBe(1);
        expect(orderLayerSibRuns).toBe(1);
        expect(orderAppendSibRuns).toBe(1);
      } finally {
        orderServer.stop();
      }

      // Part C: durable held tool blocks a subsequent live sibling in the same round with effect_prefix_required
      const durStorage = createInMemoryStorage();
      let durAskRuns = 0;
      let durNanRuns = 0;
      const durAskTool = tool({
        name: 'ask_sib',
        description: 'Durable tool that holds',
        durable: true,
        input: z.object({
          question: z.string(),
        }),
        output: z.string(),
        execute: async ({ question }) => {
          durAskRuns += 1;
          return hold({
            request: {
              question,
            },
          });
        },
      });
      const durNanTool = tool({
        name: 'nan_sib',
        description: 'Always-live sibling',
        input: z.object({}),
        output: z.object({
          n: z.number(),
        }),
        execute: async () => {
          durNanRuns += 1;
          return {
            n: Number.NaN,
          };
        },
      });
      // Cold record
      const hd1 = new AgentHarness({
        name: 'dur-hold-sib',
        params: {},
        callModelDefaults: liveLlm,
        agentGraph: callModel<ContextData, string, string>({
          id: 'dur-sib-step',
          model: 'mock/model',
          tools: [
            durAskTool,
            durNanTool,
          ],
        }),
        environment: {
          storage: {
            adapter: durStorage,
          },
        },
        cassette: true,
      });
      await hd1.execute('go', {
        threadId: 'dhs',
      });
      for (let i = 0; i < 40; i++) {
        const pending = await hd1.pending({
          threadId: 'dhs',
        });
        if (pending.length > 0) {
          await hd1.execute(
            {
              type: 'noetic:decision',
              callId: pending[0]!.callId,
              output: 'ok',
            },
            {
              threadId: 'dhs',
            },
          );
          break;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(
        (
          await hd1.getAgentResponse({
            threadId: 'dhs',
          })
        ).text,
      ).toBe('sib-done');
      expect(durAskRuns).toBe(1);
      expect(durNanRuns).toBe(1);
      await hd1.close();

      // Replay: durAskTool replays hold (entering replayedEffects immediately), so durNanTool
      // MUST fail with effect_prefix_required BEFORE running live (durNanRuns stays 1).
      const hd2 = new AgentHarness({
        name: 'dur-hold-sib',
        params: {},
        callModelDefaults: liveLlm,
        agentGraph: callModel<ContextData, string, string>({
          id: 'dur-sib-step',
          model: 'mock/model',
          tools: [
            durAskTool,
            durNanTool,
          ],
        }),
        environment: {
          storage: {
            adapter: durStorage,
          },
        },
        cassette: true,
      });
      await hd2.execute('go', {
        threadId: 'dhs',
      });
      let durErr: unknown;
      try {
        await hd2.getAgentResponse({
          threadId: 'dhs',
        });
      } catch (e) {
        durErr = e;
      }
      expect(isNoeticError(durErr) && durErr.noeticError.kind === 'replay_diverged').toBe(true);
      if (isNoeticError(durErr) && durErr.noeticError.kind === 'replay_diverged') {
        expect(durErr.noeticError.reason).toBe('effect_prefix_required');
      }
      expect(durAskRuns).toBe(1);
      expect(durNanRuns).toBe(1);
      await hd2.close();
    } finally {
      server.stop();
    }
  });

  test('25. deadline result & approval holds with siblings replay in live round order, and durable model-invoked result-hold mismatch throws effect_prefix_required at round#1', async () => {
    // 1. Deadline result hold + sibling in one round -> strict replay passes offline
    const resDlStorage = createInMemoryStorage();
    let resDlAskRuns = 0;
    let resDlSibRuns = 0;
    const resDlAsk = tool({
      name: 'ask_dl',
      description: 'Returns a short-deadline result hold',
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        resDlAskRuns += 1;
        return hold({
          dueAt: Date.now() + 30,
          request: {
            q: 'timeout?',
          },
        });
      },
    });
    const resDlSib = tool({
      name: 'sib_dl',
      description: 'Sibling tool in the same round',
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        resDlSibRuns += 1;
        return 'sib-ok';
      },
    });
    const makePairServer = (firstToolName: string) =>
      startFakeOpenRouter((inputItems) => {
        const hasOut = inputItems.some(
          (it) =>
            typeof it === 'object' &&
            it !== null &&
            'type' in it &&
            it.type === 'function_call_output',
        );
        if (hasOut) {
          return [
            {
              type: 'message',
              id: `msg-dl-${crypto.randomUUID()}`,
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'dl-done',
                  annotations: [],
                },
              ],
            },
          ];
        }
        return [
          {
            id: 'fc-dl-1',
            type: 'function_call',
            call_id: 'call-dl-1',
            name: firstToolName,
            arguments: '{}',
            status: 'completed',
          },
          {
            id: 'fc-dl-2',
            type: 'function_call',
            call_id: 'call-dl-2',
            name: 'sib_dl',
            arguments: '{}',
            status: 'completed',
          },
        ];
      });

    const resDlServer = makePairServer('ask_dl');
    try {
      for (const strict of [
        false,
        true,
      ]) {
        const h = new AgentHarness({
          name: 'dl-res-sib',
          params: {},
          callModelDefaults: {
            provider: 'openrouter',
            apiKey: 'sk-test',
            baseUrl: strict ? 'http://127.0.0.1:1' : resDlServer.baseUrl,
          },
          agentGraph: callModel<ContextData, string, string>({
            id: 'dl-res-step',
            model: 'mock/model',
            tools: [
              resDlAsk,
              resDlSib,
            ],
          }),
          environment: {
            storage: {
              adapter: resDlStorage,
            },
          },
          cassette: strict
            ? {
                strict: true,
              }
            : true,
        });
        await h.execute('go', {
          threadId: 'dlr',
        });
        expect(
          (
            await h.getAgentResponse({
              threadId: 'dlr',
            })
          ).text,
        ).toBe('dl-done');
        await h.close();
      }
      expect(resDlAskRuns).toBe(1);
      expect(resDlSibRuns).toBe(1);
    } finally {
      resDlServer.stop();
    }

    // 2. Deadline approval hold + sibling in one round -> strict replay passes offline
    const appDlStorage = createInMemoryStorage();
    let appDlApproverCalls = 0;
    let appDlToolRuns = 0;
    let appDlSibRuns = 0;
    const appDlTool = tool({
      name: 'app_dl',
      description: 'Needs approval and times out',
      needsApproval: true,
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        appDlToolRuns += 1;
        return 'should-not-run';
      },
    });
    const appDlSib = tool({
      name: 'sib_dl',
      description: 'Sibling tool in the same round',
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        appDlSibRuns += 1;
        return 'sib-ok';
      },
    });
    const appDlServer = makePairServer('app_dl');
    try {
      for (const strict of [
        false,
        true,
      ]) {
        const h = new AgentHarness({
          name: 'dl-app-sib',
          params: {},
          callModelDefaults: {
            provider: 'openrouter',
            apiKey: 'sk-test',
            baseUrl: strict ? 'http://127.0.0.1:1' : appDlServer.baseUrl,
          },
          approveToolCall: async () => {
            appDlApproverCalls += 1;
            return {
              action: SteeringAction.Hold,
              dueAt: Date.now() + 30,
            };
          },
          agentGraph: callModel<ContextData, string, string>({
            id: 'dl-app-step',
            model: 'mock/model',
            tools: [
              appDlTool,
              appDlSib,
            ],
          }),
          environment: {
            storage: {
              adapter: appDlStorage,
            },
          },
          cassette: strict
            ? {
                strict: true,
              }
            : true,
        });
        await h.execute('go', {
          threadId: 'dla',
        });
        expect(
          (
            await h.getAgentResponse({
              threadId: 'dla',
            })
          ).text,
        ).toBe('dl-done');
        await h.close();
      }
      expect(appDlApproverCalls).toBe(1);
      expect(appDlToolRuns).toBe(0);
      expect(appDlSibRuns).toBe(1);
    } finally {
      appDlServer.stop();
    }

    // 3. Durable model-invoked result hold whose answer changes throws effect_prefix_required at round#1 (not at hold#result)
    const durMrhStorage = createInMemoryStorage();
    let durMrhBodyRuns = 0;
    let durMrhServerCalls = 0;
    const durMrhTool = tool({
      name: 'dur_ask',
      description: 'Durable result hold tool',
      durable: true,
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        durMrhBodyRuns += 1;
        return hold({
          request: {
            q: 'A or B?',
          },
        });
      },
    });
    const durMrhServer = startFakeOpenRouter((inputItems) => {
      durMrhServerCalls += 1;
      const hasOut = inputItems.some(
        (it) =>
          typeof it === 'object' &&
          it !== null &&
          'type' in it &&
          it.type === 'function_call_output',
      );
      if (hasOut) {
        return [
          {
            type: 'message',
            id: `msg-dmrh-${durMrhServerCalls}`,
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'dmrh-done',
                annotations: [],
              },
            ],
          },
        ];
      }
      return [
        {
          id: 'fc-dmrh',
          type: 'function_call',
          call_id: 'call-dmrh-1',
          name: 'dur_ask',
          arguments: '{}',
          status: 'completed',
        },
      ];
    });
    try {
      // Cold record with answer 'A'
      const h1 = new AgentHarness({
        name: 'dur-mrh',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: durMrhServer.baseUrl,
        },
        agentGraph: callModel<ContextData, string, string>({
          id: 'dur-mrh-step',
          model: 'mock/model',
          tools: [
            durMrhTool,
          ],
        }),
        environment: {
          storage: {
            adapter: durMrhStorage,
          },
        },
        cassette: true,
      });
      await h1.execute('go', {
        threadId: 'dmrh',
      });
      for (let i = 0; i < 40; i++) {
        const pending = await h1.pending({
          threadId: 'dmrh',
        });
        if (pending.length > 0) {
          await h1.execute(
            {
              type: 'noetic:decision',
              callId: pending[0]!.callId,
              output: 'A',
            },
            {
              threadId: 'dmrh',
            },
          );
          break;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(
        (
          await h1.getAgentResponse({
            threadId: 'dmrh',
          })
        ).text,
      ).toBe('dmrh-done');
      expect(durMrhBodyRuns).toBe(1);
      expect(durMrhServerCalls).toBe(2);
      await h1.close();

      // Non-strict replay with answer 'B': mismatch taints at hold#result, then round#1 throws effect_prefix_required
      const h2 = new AgentHarness({
        name: 'dur-mrh',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: durMrhServer.baseUrl,
        },
        agentGraph: callModel<ContextData, string, string>({
          id: 'dur-mrh-step',
          model: 'mock/model',
          tools: [
            durMrhTool,
          ],
        }),
        environment: {
          storage: {
            adapter: durMrhStorage,
          },
        },
        cassette: true,
      });
      await h2.execute('go', {
        threadId: 'dmrh',
      });
      for (let i = 0; i < 40; i++) {
        const pending = await h2.pending({
          threadId: 'dmrh',
        });
        if (pending.length > 0) {
          await h2.execute(
            {
              type: 'noetic:decision',
              callId: pending[0]!.callId,
              output: 'B',
            },
            {
              threadId: 'dmrh',
            },
          );
          break;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      let err: unknown;
      try {
        await h2.getAgentResponse({
          threadId: 'dmrh',
        });
      } catch (e) {
        err = e;
      }
      expect(isNoeticError(err) && err.noeticError.kind === 'replay_diverged').toBe(true);
      if (isNoeticError(err) && err.noeticError.kind === 'replay_diverged') {
        expect(err.noeticError.reason).toBe('effect_prefix_required');
        expect(err.noeticError.path).toBe('/dur-mrh-step#0/round#1');
      }
      expect(durMrhBodyRuns).toBe(1);
      expect(durMrhServerCalls).toBe(2);
      await h2.close();
    } finally {
      durMrhServer.stop();
    }
  });

  test('26. mixed slow deadline + fast decision holds replay in recorded settle order, and strict execute()+close() over a deadline hold rethrows divergence', async () => {
    // 1. Mixed slow deadline (+120ms) + fast decision (~5ms) in one round -> strict replay preserves [fast_dec, slow_dl] order
    const mixStorage = createInMemoryStorage();
    let slowRuns = 0;
    let fastRuns = 0;
    const slowDlTool = tool({
      name: 'slow_dl',
      description: 'Slow deadline result hold',
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        slowRuns += 1;
        return hold({
          dueAt: Date.now() + 120,
          request: {
            kind: 'slow-dl',
          },
        });
      },
    });
    const fastDecTool = tool({
      name: 'fast_dec',
      description: 'Fast decision result hold',
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        fastRuns += 1;
        return hold({
          request: {
            kind: 'fast-dec',
          },
        });
      },
    });
    const mixServer = startFakeOpenRouter((inputItems) => {
      const hasOut = inputItems.some(
        (it) =>
          typeof it === 'object' &&
          it !== null &&
          'type' in it &&
          it.type === 'function_call_output',
      );
      if (hasOut) {
        return [
          {
            type: 'message',
            id: `msg-mix-${crypto.randomUUID()}`,
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'mix-done',
                annotations: [],
              },
            ],
          },
        ];
      }
      return [
        {
          id: 'fc-mix-1',
          type: 'function_call',
          call_id: 'call-mix-slow',
          name: 'slow_dl',
          arguments: '{}',
          status: 'completed',
        },
        {
          id: 'fc-mix-2',
          type: 'function_call',
          call_id: 'call-mix-fast',
          name: 'fast_dec',
          arguments: '{}',
          status: 'completed',
        },
      ];
    });
    try {
      for (const strict of [
        false,
        true,
      ]) {
        const h = new AgentHarness({
          name: 'mix-dl-dec',
          params: {},
          callModelDefaults: {
            provider: 'openrouter',
            apiKey: 'sk-test',
            baseUrl: strict ? 'http://127.0.0.1:1' : mixServer.baseUrl,
          },
          agentGraph: callModel<ContextData, string, string>({
            id: 'mix-step',
            model: 'mock/model',
            tools: [
              slowDlTool,
              fastDecTool,
            ],
          }),
          environment: {
            storage: {
              adapter: mixStorage,
            },
          },
          cassette: strict
            ? {
                strict: true,
              }
            : true,
        });
        await h.execute('go', {
          threadId: 'mix',
        });
        for (let i = 0; i < 40; i++) {
          const pending = await h.pending({
            threadId: 'mix',
          });
          const fast = pending.find((p) => p.name === 'fast_dec');
          if (fast) {
            await h.execute(
              {
                type: 'noetic:decision',
                callId: fast.callId,
                output: 'fast-answer',
              },
              {
                threadId: 'mix',
              },
            );
            break;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        expect(
          (
            await h.getAgentResponse({
              threadId: 'mix',
            })
          ).text,
        ).toBe('mix-done');
        await h.close();
      }
      expect(slowRuns).toBe(1);
      expect(fastRuns).toBe(1);
    } finally {
      mixServer.stop();
    }

    // 2. Strict execute() + close() (no getAgentResponse) over a deadline-hold cassette with tampered round#1 rethrows replay_diverged
    const closeStorage = createInMemoryStorage();
    const closeDlTool = tool({
      name: 'close_dl',
      description: 'Short deadline result hold',
      input: z.object({}),
      output: z.string(),
      execute: async () =>
        hold({
          dueAt: Date.now() + 30,
          request: {
            q: 'timeout',
          },
        }),
    });
    const closeSibTool = tool({
      name: 'close_sib',
      description: 'Plain sibling',
      input: z.object({}),
      output: z.string(),
      execute: async () => 'ok',
    });
    const closeServer = startFakeOpenRouter((inputItems) => {
      const hasOut = inputItems.some(
        (it) =>
          typeof it === 'object' &&
          it !== null &&
          'type' in it &&
          it.type === 'function_call_output',
      );
      if (hasOut) {
        return [
          {
            type: 'message',
            id: `msg-cdl-${crypto.randomUUID()}`,
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'cdl-done',
                annotations: [],
              },
            ],
          },
        ];
      }
      return [
        {
          id: 'fc-cdl-1',
          type: 'function_call',
          call_id: 'call-cdl-1',
          name: 'close_dl',
          arguments: '{}',
          status: 'completed',
        },
        {
          id: 'fc-cdl-2',
          type: 'function_call',
          call_id: 'call-cdl-2',
          name: 'close_sib',
          arguments: '{}',
          status: 'completed',
        },
      ];
    });
    try {
      const h1 = new AgentHarness({
        name: 'dl-close-strict',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: closeServer.baseUrl,
        },
        agentGraph: callModel<ContextData, string, string>({
          id: 'cdl-step',
          model: 'mock/model',
          tools: [
            closeDlTool,
            closeSibTool,
          ],
        }),
        environment: {
          storage: {
            adapter: closeStorage,
          },
        },
        cassette: true,
      });
      await h1.execute('go', {
        threadId: 'cdl',
      });
      expect(
        (
          await h1.getAgentResponse({
            threadId: 'cdl',
          })
        ).text,
      ).toBe('cdl-done');
      await h1.close();

      // Tamper recorded round#1 requestHash so strict replay diverges after the deadline hold settles
      const turnKeys = await closeStorage.list('cassette:cdl:turn:');
      expect(turnKeys.length).toBe(1);
      const turnDoc = frameworkCast<{
        entries: Record<
          string,
          {
            requestHash: string;
          }
        >;
      }>(await closeStorage.get(turnKeys[0]!));
      turnDoc.entries['/cdl-step#0/round#1']!.requestHash = 'tampered-hash';
      await closeStorage.set(turnKeys[0]!, turnDoc);

      const h2 = new AgentHarness({
        name: 'dl-close-strict',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: 'http://127.0.0.1:1',
        },
        agentGraph: callModel<ContextData, string, string>({
          id: 'cdl-step',
          model: 'mock/model',
          tools: [
            closeDlTool,
            closeSibTool,
          ],
        }),
        environment: {
          storage: {
            adapter: closeStorage,
          },
        },
        cassette: {
          strict: true,
        },
      });
      await h2.execute('go', {
        threadId: 'cdl',
      });
      let closeErr: unknown;
      try {
        await h2.close();
      } catch (e) {
        closeErr = e;
      }
      expect(isNoeticError(closeErr) && closeErr.noeticError.kind === 'replay_diverged').toBe(true);
      if (isNoeticError(closeErr) && closeErr.noeticError.kind === 'replay_diverged') {
        expect(closeErr.noeticError.reason).toBe('request_changed');
        expect(closeErr.noeticError.path).toBe('/cdl-step#0/round#1');
      }
    } finally {
      closeServer.stop();
    }

    // 3. onDue: 'keep' hold past its dueAt does NOT hang close()
    const keepStorage = createInMemoryStorage();
    let keepDueAt = 0;
    const keepTool = tool({
      name: 'keep_hold',
      description: 'Holds with onDue: keep',
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        keepDueAt = Date.now() + 200;
        return hold({
          dueAt: keepDueAt,
          onDue: 'keep',
          request: {
            q: 'keep-me',
          },
        });
      },
    });
    const keepServer = startFakeOpenRouter(() => [
      {
        id: 'fc-keep-1',
        type: 'function_call',
        call_id: 'call-keep-1',
        name: 'keep_hold',
        arguments: '{}',
        status: 'completed',
      },
    ]);
    try {
      const hKeep = new AgentHarness({
        name: 'keep-close',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: keepServer.baseUrl,
        },
        agentGraph: callModel<ContextData, string, string>({
          id: 'keep-step',
          model: 'mock/model',
          tools: [
            keepTool,
          ],
        }),
        environment: {
          storage: {
            adapter: keepStorage,
          },
        },
        cassette: true,
      });
      await hKeep.execute('go', {
        threadId: 'keep',
      });
      const countOpen = async (): Promise<number> =>
        (
          await hKeep.pending({
            threadId: 'keep',
          })
        ).length;
      // However slow the machine is, the hold opens, and is still open once it is past its dueAt.
      const giveUpAt = Date.now() + 3e3;
      while (Date.now() < giveUpAt && (await countOpen()) === 0) {
        await new Promise((r) => setTimeout(r, 2));
      }
      expect(keepDueAt).toBeGreaterThan(0);
      expect(await countOpen()).toBe(1);
      while (Date.now() <= keepDueAt) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(await countOpen()).toBe(1);
      await hKeep.close();
    } finally {
      keepServer.stop();
    }

    // 4. [dec (idx 0), dl (idx 1, 25ms)] recorded as [1, 0] (late answer) still settles [1, 0] when replay answers immediately
    const flipStorage = createInMemoryStorage();
    const flipDecTool = tool({
      name: 'flip_dec',
      description: 'Decision hold at index 0',
      input: z.object({}),
      output: z.string(),
      execute: async () =>
        hold({
          request: {
            q: 'dec',
          },
        }),
    });
    const flipDlTool = tool({
      name: 'flip_dl',
      description: 'Deadline hold at index 1',
      input: z.object({}),
      output: z.string(),
      execute: async () =>
        hold({
          dueAt: Date.now() + 25,
          request: {
            q: 'dl',
          },
        }),
    });
    const flipServer = startFakeOpenRouter((inputItems) => {
      const hasOut = inputItems.some(
        (it) =>
          typeof it === 'object' &&
          it !== null &&
          'type' in it &&
          it.type === 'function_call_output',
      );
      if (hasOut) {
        return [
          {
            type: 'message',
            id: `msg-flip-${crypto.randomUUID()}`,
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'flip-done',
                annotations: [],
              },
            ],
          },
        ];
      }
      return [
        {
          id: 'fc-flip-0',
          type: 'function_call',
          call_id: 'call-flip-dec',
          name: 'flip_dec',
          arguments: '{}',
          status: 'completed',
        },
        {
          id: 'fc-flip-1',
          type: 'function_call',
          call_id: 'call-flip-dl',
          name: 'flip_dl',
          arguments: '{}',
          status: 'completed',
        },
      ];
    });
    try {
      for (const strict of [
        false,
        true,
      ]) {
        const h = new AgentHarness({
          name: 'flip-dl-dec',
          params: {},
          callModelDefaults: {
            provider: 'openrouter',
            apiKey: 'sk-test',
            baseUrl: strict ? 'http://127.0.0.1:1' : flipServer.baseUrl,
          },
          agentGraph: callModel<ContextData, string, string>({
            id: 'flip-step',
            model: 'mock/model',
            tools: [
              flipDecTool,
              flipDlTool,
            ],
          }),
          environment: {
            storage: {
              adapter: flipStorage,
            },
          },
          cassette: strict
            ? {
                strict: true,
              }
            : true,
        });
        await h.execute('go', {
          threadId: 'flip',
        });
        // Cold record answers AFTER the 25ms deadline so settleOrder is [1, 0];
        // strict replay answers in a tight microtask poll (no setTimeout) so the answer
        // lands before the first settle pass and exercises recorded-order sorting.
        if (!strict) {
          await new Promise((r) => setTimeout(r, 70));
        }
        for (let i = 0; i < 200; i++) {
          const pending = await h.pending({
            threadId: 'flip',
          });
          const dec = pending.find((p) => p.name === 'flip_dec');
          if (dec) {
            await h.execute(
              {
                type: 'noetic:decision',
                callId: dec.callId,
                output: 'dec-answer',
              },
              {
                threadId: 'flip',
              },
            );
            break;
          }
          if (!strict) {
            await new Promise((r) => setTimeout(r, 5));
          }
        }
        expect(
          (
            await h.getAgentResponse({
              threadId: 'flip',
            })
          ).text,
        ).toBe('flip-done');
        await h.close();
      }
    } finally {
      flipServer.stop();
    }

    // 5. close() over a not-yet-due deny deadline hold abandons the turn so it does not commit later
    const abandStorage = createInMemoryStorage();
    const abandTool = tool({
      name: 'aband_dl',
      description: 'Future deadline hold abandoned at close()',
      input: z.object({}),
      output: z.string(),
      execute: async () =>
        hold({
          dueAt: Date.now() + 150,
          request: {
            q: 'abandoned',
          },
        }),
    });
    const abandServer = startFakeOpenRouter((inputItems) => {
      const hasOut = inputItems.some(
        (it) =>
          typeof it === 'object' &&
          it !== null &&
          'type' in it &&
          it.type === 'function_call_output',
      );
      if (hasOut) {
        return [
          {
            type: 'message',
            id: `msg-aband-${crypto.randomUUID()}`,
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'late-done',
                annotations: [],
              },
            ],
          },
        ];
      }
      return [
        {
          id: 'fc-aband-1',
          type: 'function_call',
          call_id: 'call-aband-1',
          name: 'aband_dl',
          arguments: '{}',
          status: 'completed',
        },
      ];
    });
    try {
      const hAband = new AgentHarness({
        name: 'aband-close',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: abandServer.baseUrl,
        },
        agentGraph: [
          callModel<ContextData, string, string>({
            id: 'aband-step',
            model: 'mock/model',
            tools: [
              abandTool,
            ],
          }),
          runCode<ContextData, string, string>({
            id: 'aband-embed',
            execute: async (text, ctx) => {
              await ctx.memoizeEmbed?.(
                [
                  'late-embed-text',
                ],
                async () => [
                  [
                    0.1,
                    0.2,
                  ],
                ],
              );
              return text;
            },
          }),
        ],
        environment: {
          storage: {
            adapter: abandStorage,
          },
        },
        cassette: true,
      });
      await hAband.execute('go', {
        threadId: 'aband',
      });
      for (let i = 0; i < 40; i++) {
        if (
          (
            await hAband.pending({
              threadId: 'aband',
            })
          ).length > 0
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      await hAband.close();
      expect((await abandStorage.list('cassette:')).length).toBe(0);
      // Wait well past the 150ms deadline and verify neither turn doc nor embeds leaked into storage
      await new Promise((r) => setTimeout(r, 220));
      expect((await abandStorage.list('cassette:')).length).toBe(0);
    } finally {
      abandServer.stop();
    }

    // 6. Strict close() over a held turn still rethrows a latched strict error swallowed earlier in the turn
    const latchStorage = createInMemoryStorage();
    let embedQuery = 'text-A';
    const latchHoldTool = tool({
      name: 'latch_hold',
      description: 'Decision hold after a runCode step',
      input: z.object({}),
      output: z.string(),
      execute: async () =>
        hold({
          request: {
            q: 'wait',
          },
        }),
    });
    const latchServer = startFakeOpenRouter((inputItems) => {
      const hasOut = inputItems.some(
        (it) =>
          typeof it === 'object' &&
          it !== null &&
          'type' in it &&
          it.type === 'function_call_output',
      );
      if (hasOut) {
        return [
          {
            type: 'message',
            id: `msg-latch-${crypto.randomUUID()}`,
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'latch-done',
                annotations: [],
              },
            ],
          },
        ];
      }
      return [
        {
          id: 'fc-latch-1',
          type: 'function_call',
          call_id: 'call-latch-1',
          name: 'latch_hold',
          arguments: '{}',
          status: 'completed',
        },
      ];
    });
    const makeLatchGraph = () => [
      runCode<ContextData, string, string>({
        id: 'swallow-embed',
        execute: async (input, ctx) => {
          try {
            await ctx.memoizeEmbed?.(
              [
                embedQuery,
              ],
              async () => [
                [
                  0.5,
                  0.5,
                ],
              ],
            );
          } catch {
            // Intentionally swallowed; strict latch must still surface at close()
          }
          return input;
        },
      }),
      callModel<ContextData, string, string>({
        id: 'latch-step',
        model: 'mock/model',
        tools: [
          latchHoldTool,
        ],
      }),
    ];
    try {
      const hl1 = new AgentHarness({
        name: 'latch-held-close',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: latchServer.baseUrl,
        },
        agentGraph: makeLatchGraph(),
        environment: {
          storage: {
            adapter: latchStorage,
          },
        },
        cassette: true,
      });
      await hl1.execute('go', {
        threadId: 'lhc',
      });
      for (let i = 0; i < 40; i++) {
        const pending = await hl1.pending({
          threadId: 'lhc',
        });
        if (pending.length > 0) {
          await hl1.execute(
            {
              type: 'noetic:decision',
              callId: pending[0]!.callId,
              output: 'ok',
            },
            {
              threadId: 'lhc',
            },
          );
          break;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(
        (
          await hl1.getAgentResponse({
            threadId: 'lhc',
          })
        ).text,
      ).toBe('latch-done');
      await hl1.close();

      embedQuery = 'text-B';
      const hl2 = new AgentHarness({
        name: 'latch-held-close',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'sk-test',
          baseUrl: 'http://127.0.0.1:1',
        },
        agentGraph: makeLatchGraph(),
        environment: {
          storage: {
            adapter: latchStorage,
          },
        },
        cassette: {
          strict: true,
        },
      });
      await hl2.execute('go', {
        threadId: 'lhc',
      });
      for (let i = 0; i < 40; i++) {
        if (
          (
            await hl2.pending({
              threadId: 'lhc',
            })
          ).length > 0
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(
        (
          await hl2.pending({
            threadId: 'lhc',
          })
        ).length,
      ).toBe(1);
      let latchErr: unknown;
      try {
        await hl2.close();
      } catch (e) {
        latchErr = e;
      }
      expect(isNoeticError(latchErr) && latchErr.noeticError.kind === 'replay_diverged').toBe(true);
      if (isNoeticError(latchErr) && latchErr.noeticError.kind === 'replay_diverged') {
        expect(latchErr.noeticError.reason).toBe('live_call_blocked');
      }
    } finally {
      latchServer.stop();
    }
  });

  test('27. close() over a held harness.run() root does not hang and still rethrows latched strict errors', async () => {
    const holdTool = tool({
      name: 'root_hold_tool',
      description: 'Returns a decision hold',
      input: z.object({}),
      output: z.string(),
      execute: async () =>
        hold({
          request: {
            q: 'root-hold',
          },
        }),
    });

    // 1. Non-strict held harness.run() root: close() resolves promptly without hanging and leaves 0 cassette keys
    const plainStorage = createInMemoryStorage();
    const hPlain = new AgentHarness({
      name: 'root-hold-plain',
      params: {},
      environment: {
        storage: {
          adapter: plainStorage,
        },
      },
      cassette: true,
    });
    const cPlain = hPlain.createContext({
      threadId: 'rhp',
    });
    const runPlain = hPlain.run(
      invokeTool({
        id: 'do-root-hold',
        tool: holdTool,
        args: () => ({}),
      }),
      {},
      cPlain,
    );
    void runPlain.catch(() => {});
    for (let i = 0; i < 40; i++) {
      if (
        (
          await hPlain.pending({
            executionId: cPlain.id,
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (
        await hPlain.pending({
          executionId: cPlain.id,
        })
      ).length,
    ).toBe(1);
    await hPlain.close();
    expect((await plainStorage.list('cassette:')).length).toBe(0);

    // 2. Strict held harness.run() root with a swallowed strict error: close() does not hang and rethrows live_call_blocked
    const strictStorage = createInMemoryStorage();
    let query = 'root-text-A';
    const makeGraph = () => [
      runCode<ContextData, string, string>({
        id: 'root-swallow-embed',
        execute: async (input, ctx) => {
          try {
            await ctx.memoizeEmbed?.(
              [
                query,
              ],
              async () => [
                [
                  0.3,
                  0.7,
                ],
              ],
            );
          } catch {
            // Intentionally swallowed; strict latch must still surface from close()
          }
          return input;
        },
      }),
      invokeTool({
        id: 'root-hold-step',
        tool: holdTool,
        args: () => ({}),
      }),
    ];

    const hs1 = new AgentHarness({
      name: 'root-hold-strict',
      params: {},
      environment: {
        storage: {
          adapter: strictStorage,
        },
      },
      cassette: true,
    });
    const cs1 = hs1.createContext({
      threadId: 'rhs',
    });
    const p1 = hs1.run(makeGraph(), '', cs1);
    for (let i = 0; i < 40; i++) {
      const pending = await hs1.pending({
        executionId: cs1.id,
      });
      if (pending.length > 0) {
        await hs1.execute({
          type: 'noetic:decision',
          callId: pending[0]!.callId,
          executionId: cs1.id,
          output: 'answered',
        });
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(await p1).toBe('answered');
    await hs1.close();

    query = 'root-text-B';
    const hs2 = new AgentHarness({
      name: 'root-hold-strict',
      params: {},
      environment: {
        storage: {
          adapter: strictStorage,
        },
      },
      cassette: {
        strict: true,
      },
    });
    const cs2 = hs2.createContext({
      threadId: 'rhs',
    });
    const p2 = hs2.run(makeGraph(), '', cs2);
    void p2.catch(() => {});
    for (let i = 0; i < 40; i++) {
      if (
        (
          await hs2.pending({
            executionId: cs2.id,
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (
        await hs2.pending({
          executionId: cs2.id,
        })
      ).length,
    ).toBe(1);
    let closeErr: unknown;
    try {
      await hs2.close();
    } catch (e) {
      closeErr = e;
    }
    expect(isNoeticError(closeErr) && closeErr.noeticError.kind === 'replay_diverged').toBe(true);
    if (isNoeticError(closeErr) && closeErr.noeticError.kind === 'replay_diverged') {
      expect(closeErr.noeticError.reason).toBe('live_call_blocked');
    }

    // 3. Microtask-offset sweep (including k=0 before hold opens) for both root run() and session execute():
    //    close() must never miss a hold-open wakeup regardless of interleaving.
    for (let k = 0; k <= 50; k++) {
      const hRoot = new AgentHarness({
        name: 'root-race',
        params: {},
        environment: {
          storage: {
            adapter: createInMemoryStorage(),
          },
        },
        cassette: true,
      });
      const cRoot = hRoot.createContext({
        threadId: `rr-${k}`,
      });
      const pRoot = hRoot.run(
        invokeTool({
          id: 'do-hold',
          tool: holdTool,
          args: () => ({}),
        }),
        {},
        cRoot,
      );
      void pRoot.catch(() => {});
      for (let m = 0; m < k; m++) {
        await Promise.resolve();
      }
      await hRoot.close();
    }

    const sessionHoldTool = tool({
      name: 'sess_hold_tool',
      description: 'Returns a decision hold',
      input: z.string(),
      output: z.string(),
      execute: async () =>
        hold({
          request: {
            q: 'sess-hold',
          },
        }),
    });
    for (let k = 0; k <= 50; k++) {
      const hSess = new AgentHarness({
        name: 'sess-race',
        params: {},
        agentGraph: invokeTool({
          id: 'do-hold',
          tool: sessionHoldTool,
          args: (input) => input,
        }),
        environment: {
          storage: {
            adapter: createInMemoryStorage(),
          },
        },
        cassette: true,
      });
      await hSess.execute('go', {
        threadId: `sr-${k}`,
      });
      for (let m = 0; m < k; m++) {
        await Promise.resolve();
      }
      await hSess.close();
    }

    // 4. Nested toolCtx.harness.run() holding under an inner context does NOT hang close()
    //    (both under a root run() and under a session execute())
    let nestedInnerId = '';
    const nestedHoldTool = tool({
      name: 'nested_runner',
      description: 'Runs a nested invokeTool(holdTool) under a child context',
      input: z.string(),
      output: z.string(),
      execute: async (_input, toolCtx) => {
        const innerCtx = toolCtx.harness.createContext({
          threadId: 'nested-inner',
        });
        nestedInnerId = innerCtx.id;
        return toolCtx.harness.run(
          invokeTool({
            id: 'inner-hold',
            tool: holdTool,
            args: () => ({}),
          }),
          {},
          innerCtx,
        );
      },
    });
    const hNestedRoot = new AgentHarness({
      name: 'nested-root-close',
      params: {},
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
      cassette: true,
    });
    const cNestedRoot = hNestedRoot.createContext({
      threadId: 'nested-outer',
    });
    const pNestedRoot = hNestedRoot.run(
      invokeTool({
        id: 'outer-call',
        tool: nestedHoldTool,
        args: () => 'go',
      }),
      'go',
      cNestedRoot,
    );
    void pNestedRoot.catch(() => {});
    for (let i = 0; i < 40; i++) {
      if (
        nestedInnerId &&
        (
          await hNestedRoot.pending({
            executionId: nestedInnerId,
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (
        await hNestedRoot.pending({
          executionId: nestedInnerId,
        })
      ).length,
    ).toBe(1);
    await hNestedRoot.close();

    nestedInnerId = '';
    const hNestedSess = new AgentHarness({
      name: 'nested-sess-close',
      params: {},
      agentGraph: invokeTool({
        id: 'outer-sess-call',
        tool: nestedHoldTool,
        args: (input) => input,
      }),
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
      cassette: true,
    });
    await hNestedSess.execute('go', {
      threadId: 'nested-sess-outer',
    });
    for (let i = 0; i < 40; i++) {
      if (
        nestedInnerId &&
        (
          await hNestedSess.pending({
            executionId: nestedInnerId,
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (
        await hNestedSess.pending({
          executionId: nestedInnerId,
        })
      ).length,
    ).toBe(1);
    await hNestedSess.close();

    // 5. Cross-thread wait: root run() awaiting execute()+getAgentResponse() on another thread that holds
    const hCross = new AgentHarness({
      name: 'cross-thread-close',
      params: {},
      agentGraph: invokeTool({
        id: 'other-hold',
        tool: sessionHoldTool,
        args: (input) => input,
      }),
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
      cassette: true,
    });
    const cCross = hCross.createContext({
      threadId: 'cross-outer',
    });
    const pCross = hCross.run(
      runCode({
        id: 'await-other-thread',
        execute: async (_input, ctx) => {
          await ctx.harness.execute('go', {
            threadId: 'cross-other',
          });
          const res = await ctx.harness.getAgentResponse({
            threadId: 'cross-other',
          });
          return res.text;
        },
      }),
      'go',
      cCross,
    );
    void pCross.catch(() => {});
    for (let i = 0; i < 40; i++) {
      if (
        (
          await hCross.pending({
            threadId: 'cross-other',
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (
        await hCross.pending({
          threadId: 'cross-other',
        })
      ).length,
    ).toBe(1);
    await hCross.close();

    // 6. Unrelated in-flight turn B commits at close() even while thread A is held (and strict mode still enforces unconsumed_turns on B)
    const multiStorage = createInMemoryStorage();
    const slowTool = tool({
      name: 'slow_commit',
      description: 'Completes after 40ms',
      input: z.object({}),
      output: z.string(),
      execute: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return 'b-committed';
      },
    });
    const hMulti = new AgentHarness({
      name: 'held-beside-inflight',
      params: {},
      agentGraph: invokeTool({
        id: 'hold-a',
        tool: sessionHoldTool,
        args: (input) => input,
      }),
      environment: {
        storage: {
          adapter: multiStorage,
        },
      },
      cassette: true,
    });
    await hMulti.execute('go', {
      threadId: 'thread-A',
    });
    for (let i = 0; i < 40; i++) {
      if (
        (
          await hMulti.pending({
            threadId: 'thread-A',
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const cB = hMulti.createContext({
      threadId: 'thread-B',
    });
    const pB = hMulti.run(
      invokeTool({
        id: 'slow-b',
        tool: slowTool,
        args: () => ({}),
      }),
      {},
      cB,
    );
    await hMulti.close();
    // Assert B was ALREADY committed by close() BEFORE awaiting pB
    expect((await multiStorage.list('cassette:thread-B:turn:')).length).toBe(1);
    expect((await multiStorage.list('cassette:thread-A:')).length).toBe(0);
    expect(await pB).toBe('b-committed');

    // Record thread-A's hold AND two turns on thread-B so strict replay re-raises A's hold
    // while B replays 1 of 2 turns and MUST throw unconsumed_turns at close()
    const hMultiRec2 = new AgentHarness({
      name: 'held-beside-inflight',
      params: {},
      agentGraph: invokeTool({
        id: 'hold-a',
        tool: sessionHoldTool,
        args: (input) => input,
      }),
      environment: {
        storage: {
          adapter: multiStorage,
        },
      },
      cassette: true,
    });
    await hMultiRec2.execute('go', {
      threadId: 'thread-A',
    });
    for (let i = 0; i < 40; i++) {
      const pending = await hMultiRec2.pending({
        threadId: 'thread-A',
      });
      if (pending.length > 0) {
        await hMultiRec2.execute(
          {
            type: 'noetic:decision',
            callId: pending[0]!.callId,
            output: 'a-answered',
          },
          {
            threadId: 'thread-A',
          },
        );
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (
        await hMultiRec2.getAgentResponse({
          threadId: 'thread-A',
        })
      ).text,
    ).toBe('a-answered');
    const cB1 = hMultiRec2.createContext({
      threadId: 'thread-B',
    });
    expect(
      await hMultiRec2.run(
        invokeTool({
          id: 'slow-b',
          tool: slowTool,
          args: () => ({}),
        }),
        {},
        cB1,
      ),
    ).toBe('b-committed');
    const cB2 = hMultiRec2.createContext({
      threadId: 'thread-B',
    });
    expect(
      await hMultiRec2.run(
        invokeTool({
          id: 'slow-b',
          tool: slowTool,
          args: () => ({}),
        }),
        {},
        cB2,
      ),
    ).toBe('b-committed');
    await hMultiRec2.close();

    const hMultiStrict = new AgentHarness({
      name: 'held-beside-inflight',
      params: {},
      agentGraph: invokeTool({
        id: 'hold-a',
        tool: sessionHoldTool,
        args: (input) => input,
      }),
      environment: {
        storage: {
          adapter: multiStorage,
        },
      },
      cassette: {
        strict: true,
      },
    });
    await hMultiStrict.execute('go', {
      threadId: 'thread-A',
    });
    for (let i = 0; i < 40; i++) {
      if (
        (
          await hMultiStrict.pending({
            threadId: 'thread-A',
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    // Host has a pending getAgentResponse() on held thread-A: must NOT mask strict unconsumed_turns on thread-B
    void hMultiStrict.getAgentResponse({
      threadId: 'thread-A',
    });
    const cBStrict = hMultiStrict.createContext({
      threadId: 'thread-B',
    });
    const pBStrict = hMultiStrict.run(
      invokeTool({
        id: 'slow-b',
        tool: slowTool,
        args: () => ({}),
      }),
      {},
      cBStrict,
    );
    let multiStrictErr: unknown;
    try {
      await hMultiStrict.close();
    } catch (e) {
      multiStrictErr = e;
    }
    expect(await pBStrict).toBe('b-committed');
    expect(
      isNoeticError(multiStrictErr) && multiStrictErr.noeticError.kind === 'replay_diverged',
    ).toBe(true);
    if (isNoeticError(multiStrictErr) && multiStrictErr.noeticError.kind === 'replay_diverged') {
      expect(multiStrictErr.noeticError.reason).toBe('unconsumed_turns');
    }

    // 7. Stale hold record from an aborted root run on T1 does NOT prevent slow run on T2 from committing at close()
    const staleStorage = createInMemoryStorage();
    const hStale = new AgentHarness({
      name: 'stale-hold-close',
      params: {},
      environment: {
        storage: {
          adapter: staleStorage,
        },
      },
      cassette: true,
    });
    const cT1 = hStale.createContext({
      threadId: 'stale-T1',
    });
    const pT1 = hStale.run(
      invokeTool({
        id: 'hold-t1',
        tool: holdTool,
        args: () => ({}),
      }),
      {},
      cT1,
    );
    for (let i = 0; i < 40; i++) {
      if (
        (
          await hStale.pending({
            executionId: cT1.id,
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    cT1.abort();
    await pT1.catch(() => {});
    expect(
      (
        await hStale.pending({
          executionId: cT1.id,
        })
      ).length,
    ).toBe(1);

    const cT2 = hStale.createContext({
      threadId: 'stale-T2',
    });
    const pT2 = hStale.run(
      invokeTool({
        id: 'slow-t2',
        tool: slowTool,
        args: () => ({}),
      }),
      {},
      cT2,
    );
    await hStale.close();
    // Assert T2 was ALREADY committed by close() BEFORE awaiting pT2
    expect((await staleStorage.list('cassette:stale-T2:turn:')).length).toBe(1);
    expect((await staleStorage.list('cassette:stale-T1:')).length).toBe(0);
    expect(await pT2).toBe('b-committed');

    // 8. runCode awaiting another root's hold, nested-inside-nested facade.run() hold, and stale hold from lost inParallel race leg
    const hRunCodeNested = new AgentHarness({
      name: 'runcode-nested-hold',
      params: {},
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
      cassette: true,
    });
    const cRcnOuter = hRunCodeNested.createContext({
      threadId: 'rcn-outer',
    });
    const pRcn = hRunCodeNested.run(
      runCode({
        id: 'call-other-root',
        execute: async (_in, ctx) => {
          const inner = ctx.harness.createContext({
            threadId: 'rcn-inner',
          });
          return ctx.harness.run(
            invokeTool({
              id: 'rcn-inner-hold',
              tool: holdTool,
              args: () => ({}),
            }),
            {},
            inner,
          );
        },
      }),
      'go',
      cRcnOuter,
    );
    void pRcn.catch(() => {});
    await hRunCodeNested.close();

    // Nested-inside-nested: tool -> facade.run(inner1) -> tool -> facade.run(inner2) holds
    const inner2Tool = tool({
      name: 'inner2_runner',
      description: 'Second nesting level',
      input: z.string(),
      output: z.string(),
      execute: async (_in, toolCtx) => {
        const inner2 = toolCtx.harness.createContext({
          threadId: 'nin-2',
        });
        return toolCtx.harness.run(
          invokeTool({
            id: 'nin-2-hold',
            tool: holdTool,
            args: () => ({}),
          }),
          {},
          inner2,
        );
      },
    });
    const inner1Tool = tool({
      name: 'inner1_runner',
      description: 'First nesting level',
      input: z.string(),
      output: z.string(),
      execute: async (_in, toolCtx) => {
        const inner1 = toolCtx.harness.createContext({
          threadId: 'nin-1',
        });
        return toolCtx.harness.run(
          invokeTool({
            id: 'nin-1-call',
            tool: inner2Tool,
            args: () => 'go',
          }),
          'go',
          inner1,
        );
      },
    });
    const hNin = new AgentHarness({
      name: 'nested-in-nested-hold',
      params: {},
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
      cassette: true,
    });
    const cNin = hNin.createContext({
      threadId: 'nin-outer',
    });
    const pNin = hNin.run(
      invokeTool({
        id: 'nin-outer-call',
        tool: inner1Tool,
        args: () => 'go',
      }),
      'go',
      cNin,
    );
    void pNin.catch(() => {});
    await hNin.close();

    // Lost inParallel race leg leaves a stale hold record; next step runs 40ms and MUST still commit at close()
    const raceStaleStorage = createInMemoryStorage();
    const hRaceStale = new AgentHarness({
      name: 'race-stale-hold',
      params: {},
      environment: {
        storage: {
          adapter: raceStaleStorage,
        },
      },
      cassette: true,
    });
    const cRaceStale = hRaceStale.createContext({
      threadId: 'rs-t',
    });
    const pRaceStale = hRaceStale.run(
      [
        inParallel<ContextData, Record<string, never>, string>({
          id: 'race-with-hold',
          mode: 'race',
          paths: () => [
            invokeTool({
              id: 'losing-hold-leg',
              tool: holdTool,
              args: () => ({}),
            }),
            runCode({
              id: 'fast-win-leg',
              execute: async () => {
                await new Promise((r) => setTimeout(r, 15));
                return 'won';
              },
            }),
          ],
        }),
        runCode<ContextData, string, string>({
          id: 'after-race',
          execute: async (w) => {
            await new Promise((r) => setTimeout(r, 40));
            return `${w}-after`;
          },
        }),
      ],
      {},
      cRaceStale,
    );
    // Wait until after the race settles so the next step is running while the stale hold sits in storage
    await new Promise((r) => setTimeout(r, 30));
    await hRaceStale.close();
    expect((await raceStaleStorage.list('cassette:rs-t:turn:')).length).toBe(1);
    expect(await pRaceStale).toBe('won-after');

    // 9. Default-thread (no-scope) getAgentResponse(), waitForIdle(), and getFullStream() over a held thread
    //    do NOT hang close()
    const hDefCross = new AgentHarness({
      name: 'default-thread-cross',
      params: {},
      agentGraph: invokeTool({
        id: 'def-hold',
        tool: sessionHoldTool,
        args: (input) => input,
      }),
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
      cassette: true,
    });
    const cDef1 = hDefCross.createContext({
      threadId: 'def-waiter-resp',
    });
    const pDef1 = hDefCross.run(
      runCode({
        id: 'await-default-resp',
        execute: async (_in, ctx) => {
          await ctx.harness.execute('go');
          return (await ctx.harness.getAgentResponse()).text;
        },
      }),
      'go',
      cDef1,
    );
    void pDef1.catch(() => {});
    const cDef2 = hDefCross.createContext({
      threadId: 'def-waiter-idle',
    });
    const pDef2 = hDefCross.run(
      runCode({
        id: 'await-default-idle',
        execute: async (_in, ctx) => {
          await frameworkCast<AgentHarness>(ctx.harness).waitForIdle();
          return 'idle';
        },
      }),
      'go',
      cDef2,
    );
    void pDef2.catch(() => {});
    const cDef3 = hDefCross.createContext({
      threadId: 'def-waiter-stream',
    });
    const pDef3 = hDefCross.run(
      runCode({
        id: 'await-default-stream',
        execute: async (_in, ctx) => {
          for await (const _ev of ctx.harness.getFullStream()) {
            // drain until stream closes
          }
          return 'streamed';
        },
      }),
      'go',
      cDef3,
    );
    void pDef3.catch(() => {});
    for (let i = 0; i < 40; i++) {
      if ((await hDefCross.pending()).length > 0) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect((await hDefCross.pending()).length).toBe(1);
    await hDefCross.close();

    // 10. Tool-body (invokeTool) waits on a held thread (getAgentResponse, getFullStream, waitForIdle)
    //     do NOT hang close(), and abandoned turns commit nothing
    const toolWaitStorage = createInMemoryStorage();
    const hToolWait = new AgentHarness({
      name: 'tool-body-wait-close',
      params: {},
      agentGraph: invokeTool({
        id: 'tool-wait-hold',
        tool: sessionHoldTool,
        args: (input) => input,
      }),
      environment: {
        storage: {
          adapter: toolWaitStorage,
        },
      },
      cassette: true,
    });
    const waitRespTool = tool({
      name: 'wait_resp_tool',
      description: 'Waits for held thread response from inside tool.execute',
      input: z.object({}),
      output: z.string(),
      execute: async (_args, toolCtx) => {
        await toolCtx.harness.execute('go', {
          threadId: 'tool-held-target',
        });
        return (
          await toolCtx.harness.getAgentResponse({
            threadId: 'tool-held-target',
          })
        ).text;
      },
    });
    const waitStreamTool = tool({
      name: 'wait_stream_tool',
      description: 'Drains full stream of held thread from inside tool.execute',
      input: z.object({}),
      output: z.string(),
      execute: async (_args, toolCtx) => {
        for await (const _ev of toolCtx.harness.getFullStream({
          threadId: 'tool-held-target',
        })) {
          // drain
        }
        return 'streamed';
      },
    });
    const waitIdleTool = tool({
      name: 'wait_idle_tool',
      description: 'Calls waitForIdle from inside tool.execute',
      input: z.object({}),
      output: z.string(),
      execute: async (_args, toolCtx) => {
        await frameworkCast<AgentHarness>(toolCtx.harness).waitForIdle();
        return 'idle';
      },
    });
    const pTool1 = hToolWait.run(
      invokeTool({
        id: 't-wait-resp',
        tool: waitRespTool,
        args: () => ({}),
      }),
      {},
      hToolWait.createContext({
        threadId: 'tool-caller-resp',
      }),
    );
    void pTool1.catch(() => {});
    for (let i = 0; i < 40; i++) {
      if (
        (
          await hToolWait.pending({
            threadId: 'tool-held-target',
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (
        await hToolWait.pending({
          threadId: 'tool-held-target',
        })
      ).length,
    ).toBe(1);
    const pTool2 = hToolWait.run(
      invokeTool({
        id: 't-wait-stream',
        tool: waitStreamTool,
        args: () => ({}),
      }),
      {},
      hToolWait.createContext({
        threadId: 'tool-caller-stream',
      }),
    );
    void pTool2.catch(() => {});
    const pTool3 = hToolWait.run(
      invokeTool({
        id: 't-wait-idle',
        tool: waitIdleTool,
        args: () => ({}),
      }),
      {},
      hToolWait.createContext({
        threadId: 'tool-caller-idle',
      }),
    );
    void pTool3.catch(() => {});
    await new Promise((r) => setTimeout(r, 15));
    await hToolWait.close();
    expect((await toolWaitStorage.list('cassette:')).length).toBe(0);

    // 11. waitForIdle() over a non-default held thread does NOT hang close(), and abandoned turns commit nothing
    const nonDefIdleStorage = createInMemoryStorage();
    const hNonDefIdle = new AgentHarness({
      name: 'non-default-idle-close',
      params: {},
      agentGraph: invokeTool({
        id: 'non-def-hold',
        tool: sessionHoldTool,
        args: (input) => input,
      }),
      environment: {
        storage: {
          adapter: nonDefIdleStorage,
        },
      },
      cassette: true,
    });
    await hNonDefIdle.execute('go', {
      threadId: 'non-default-held',
    });
    for (let i = 0; i < 40; i++) {
      if (
        (
          await hNonDefIdle.pending({
            threadId: 'non-default-held',
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (
        await hNonDefIdle.pending({
          threadId: 'non-default-held',
        })
      ).length,
    ).toBe(1);
    const pNonDefWait = hNonDefIdle.run(
      runCode({
        id: 'await-non-def-idle',
        execute: async (_in, ctx) => {
          await frameworkCast<AgentHarness>(ctx.harness).waitForIdle();
          return 'idle';
        },
      }),
      'go',
      hNonDefIdle.createContext({
        threadId: 'non-def-waiter',
      }),
    );
    void pNonDefWait.catch(() => {});
    await new Promise((r) => setTimeout(r, 15));
    await hNonDefIdle.close();
    expect((await nonDefIdleStorage.list('cassette:')).length).toBe(0);

    // 12. Root run draining getContextStream() with no holds does NOT hang close()
    const ctxStreamStorage = createInMemoryStorage();
    const hCtxStream = new AgentHarness({
      name: 'ctx-stream-close',
      params: {},
      environment: {
        storage: {
          adapter: ctxStreamStorage,
        },
      },
      cassette: true,
    });
    const pCtxStream = hCtxStream.run(
      runCode({
        id: 'drain-ctx-stream',
        execute: async (_in, ctx) => {
          for await (const _ev of ctx.harness.getContextStream()) {
            // drain until context stream closes
          }
          return 'closed';
        },
      }),
      'go',
      hCtxStream.createContext({
        threadId: 'ctx-stream-thread',
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    await hCtxStream.close();
    expect(await pCtxStream).toBe('closed');
    expect((await ctxStreamStorage.list('cassette:ctx-stream-thread:turn:')).length).toBe(1);

    // 13. waitForIdle() waiting on a busy (non-held) session while an unrelated root run() is held
    //     finishes and commits its cassette turn (NOT abandoned)
    const wildStorage = createInMemoryStorage();
    const hWild = new AgentHarness({
      name: 'wait-for-idle-non-held-session',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'busy-session-work',
        execute: async () => {
          await new Promise((r) => setTimeout(r, 80));
          return 'busy-done';
        },
      }),
      environment: {
        storage: {
          adapter: wildStorage,
        },
      },
      cassette: true,
    });
    const cHeldRoot = hWild.createContext({
      threadId: '*',
    });
    const pHeldRoot = hWild.run(
      invokeTool({
        id: 'unrelated-held-root',
        tool: holdTool,
        args: () => ({}),
      }),
      {},
      cHeldRoot,
    );
    void pHeldRoot.catch(() => {});
    for (let i = 0; i < 40; i++) {
      if (
        (
          await hWild.pending({
            executionId: cHeldRoot.id,
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (
        await hWild.pending({
          executionId: cHeldRoot.id,
        })
      ).length,
    ).toBe(1);
    await hWild.execute('go', {
      threadId: 'busy-session',
    });
    const pIdleWaiter = hWild.run(
      runCode({
        id: 'wait-busy-session-idle',
        execute: async (_in, ctx) => {
          await frameworkCast<AgentHarness>(ctx.harness).waitForIdle();
          return 'idle';
        },
      }),
      'go',
      hWild.createContext({
        threadId: 'waiter-thread',
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    await hWild.close();
    expect(await pIdleWaiter).toBe('idle');
    expect((await wildStorage.list('cassette:*:turn:')).length).toBe(0);
    expect((await wildStorage.list('cassette:busy-session:turn:')).length).toBe(1);
    expect((await wildStorage.list('cassette:waiter-thread:turn:')).length).toBe(1);

    // 14. Idle session broadcasters complete at close() so:
    //     - open-ended idle-stream drainer finishes & commits cleanly (no hang)
    //     - slow finite consumer (sleep per event + sleep before break) finishes & commits
    //     - subscribe-then-send root finishes & commits both parent and child
    //     - own-thread stream session turn finishes & commits
    const idleStreamStorage = createInMemoryStorage();
    const hIdleStream = new AgentHarness({
      name: 'idle-stream-close',
      params: {},
      agentGraph: runCode<ContextData, unknown, string>({
        id: 'short-session-turn',
        execute: async (_input, ctx) => {
          if (ctx.threadId === 'self-stream') {
            const it = ctx.harness
              .getFullStream({
                threadId: ctx.threadId,
              })
              [Symbol.asyncIterator]();
            await new Promise((r) => setTimeout(r, 40));
            await it.return?.();
            return 'ok:self';
          }
          if (ctx.threadId === 'busy-x') {
            await new Promise((r) => setTimeout(r, 40));
          }
          return `ok:${ctx.threadId}`;
        },
      }),
      environment: {
        storage: {
          adapter: idleStreamStorage,
        },
      },
      cassette: true,
    });
    await hIdleStream.execute('fast', {
      threadId: 'idle-x',
    });
    expect(
      (
        await hIdleStream.getAgentResponse({
          threadId: 'idle-x',
        })
      ).text,
    ).toBe('ok:idle-x');
    const pIdleDrain = hIdleStream.run(
      runCode({
        id: 'drain-idle-stream',
        execute: async (_in, ctx) => {
          for await (const _ev of ctx.harness.getFullStream({
            threadId: 'idle-x',
          })) {
            // open-ended drain on an idle thread
          }
          return 'done';
        },
      }),
      'go',
      hIdleStream.createContext({
        threadId: 'idle-drainer',
      }),
    );
    await hIdleStream.execute('slow', {
      threadId: 'busy-x',
    });
    const pFiniteDrain = hIdleStream.run(
      runCode({
        id: 'drain-busy-stream-until-end',
        execute: async (_in, ctx) => {
          for await (const ev of ctx.harness.getFullStream({
            threadId: 'busy-x',
          })) {
            await new Promise((r) => setTimeout(r, 5));
            if (ev.type.endsWith(':turn_completed')) {
              await new Promise((r) => setTimeout(r, 20));
              break;
            }
          }
          return 'broke-cleanly';
        },
      }),
      'go',
      hIdleStream.createContext({
        threadId: 'finite-drainer',
      }),
    );
    const pSubThenSend = hIdleStream.run(
      runCode({
        id: 'sub-then-send',
        execute: async (_in, ctx) => {
          let sawCompleted = false;
          const drainChild = async (): Promise<void> => {
            for await (const ev of ctx.harness.getFullStream({
              threadId: 'sub-child',
            })) {
              if (ev.type.endsWith(':turn_completed')) {
                sawCompleted = true;
                break;
              }
            }
          };
          const consumer = drainChild();
          await new Promise((r) => setTimeout(r, 30));
          await ctx.harness.execute('go', {
            threadId: 'sub-child',
          });
          await consumer;
          // close() completed the idle child's stream before execute() ran, so consumer
          // ended cleanly (no hang) and both parent and child finished and committed.
          return sawCompleted ? 'saw-completed' : 'idle-stream-completed-by-close';
        },
      }),
      'go',
      hIdleStream.createContext({
        threadId: 'sub-parent',
      }),
    );
    await hIdleStream.execute('go', {
      threadId: 'self-stream',
    });
    await new Promise((r) => setTimeout(r, 10));
    await hIdleStream.close();
    expect(await pIdleDrain).toBe('done');
    expect(await pFiniteDrain).toBe('broke-cleanly');
    expect(await pSubThenSend).toBe('idle-stream-completed-by-close');
    expect((await idleStreamStorage.list('cassette:idle-drainer:turn:')).length).toBe(1);
    expect((await idleStreamStorage.list('cassette:busy-x:turn:')).length).toBe(1);
    expect((await idleStreamStorage.list('cassette:finite-drainer:turn:')).length).toBe(1);
    expect((await idleStreamStorage.list('cassette:sub-parent:turn:')).length).toBe(1);
    expect((await idleStreamStorage.list('cassette:sub-child:turn:')).length).toBe(1);
    expect((await idleStreamStorage.list('cassette:self-stream:turn:')).length).toBe(1);

    // 15. Interactive root stream is NOT truncated by close() mid-run, AND reading an
    //     already-buffered item from a held session's stream does NOT abandon the reader
    const intStorage = createInMemoryStorage();
    const hInt = new AgentHarness({
      name: 'int-root-close',
      params: {},
      interactive: true,
      agentGraph: runCode<ContextData, unknown, string>({
        id: 'unused',
        execute: async () => 'ok',
      }),
      environment: {
        storage: {
          adapter: intStorage,
        },
      },
      cassette: true,
    });
    const intSeen: string[] = [];
    const readIntStream = async (): Promise<void> => {
      for await (const ev of hInt.getFullStream({
        threadId: 'int-T',
      })) {
        intSeen.push(ev.type);
      }
    };
    const intConsumer = readIntStream();
    const pIntRoot = hInt.run(
      runCode({
        id: 'slow-int-step',
        execute: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return 'int-done';
        },
      }),
      'hi',
      hInt.createContext({
        threadId: 'int-T',
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    await hInt.close();
    expect(await pIntRoot).toBe('int-done');
    await intConsumer;
    expect(intSeen).toContain('int-root-close:step_started');
    expect(intSeen).toContain('int-root-close:step_completed');
    expect((await intStorage.list('cassette:int-T:turn:')).length).toBe(1);

    // Buffered item read from a held session does NOT park and is NOT abandoned by close()
    const bufHeldStorage = createInMemoryStorage();
    const noopSteps = Array.from(
      {
        length: 20,
      },
      (_, k) =>
        runCode<ContextData, string, string>({
          id: `buf-s-${k}`,
          execute: async (x) => x,
        }),
    );
    const hBufHeld = new AgentHarness({
      name: 'buf-held-reader',
      params: {},
      agentGraph: [
        ...noopSteps,
        invokeTool({
          id: 'buf-hold',
          tool: sessionHoldTool,
          args: (input) => input,
        }),
      ],
      environment: {
        storage: {
          adapter: bufHeldStorage,
        },
      },
      cassette: true,
    });
    await hBufHeld.execute('go', {
      threadId: 'buf-B',
    });
    for (let i = 0; i < 60; i++) {
      if (
        (
          await hBufHeld.pending({
            threadId: 'buf-B',
          })
        ).length > 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(
      (
        await hBufHeld.pending({
          threadId: 'buf-B',
        })
      ).length,
    ).toBe(1);
    const pBufReader = hBufHeld.run(
      runCode({
        id: 'buf-reader',
        execute: async (_in, ctx) => {
          let count = 0;
          for await (const _ev of ctx.harness.getFullStream({
            threadId: 'buf-B',
          })) {
            count += 1;
            if (count >= 10) {
              break;
            }
          }
          return count;
        },
      }),
      'go',
      hBufHeld.createContext({
        threadId: 'buf-A',
      }),
    );
    await hBufHeld.close();
    expect(await pBufReader).toBe(10);
    expect((await bufHeldStorage.list('cassette:buf-A:turn:')).length).toBe(1);
    expect((await bufHeldStorage.list('cassette:buf-B:turn:')).length).toBe(0);
  });

  test('28. close() ends the streams no thread can still write to, and no others', async () => {
    const unused = runCode<ContextData, string, string>({
      id: 'unused',
      execute: async () => 'ok',
    });
    const drain = (id: string, threadId?: string) =>
      runCode<ContextData, string, string>({
        id,
        execute: async (_in, ctx) => {
          for await (const _ev of ctx.harness.getFullStream({
            threadId: threadId ?? ctx.threadId,
          })) {
            // Reads until the stream ends.
          }
          return 'drained';
        },
      });

    // 1. A root reading its own thread's stream ends at close() and commits, interactive or not
    for (const interactive of [
      false,
      true,
    ]) {
      const storage = createInMemoryStorage();
      const h = new AgentHarness({
        name: 'self-drain',
        params: {},
        interactive,
        agentGraph: unused,
        environment: {
          storage: {
            adapter: storage,
          },
        },
        cassette: true,
      });
      const pSelf = h.run(
        drain('drain-own'),
        'go',
        h.createContext({
          threadId: 'self-root',
        }),
      );
      await sleep(10);
      await h.close();
      expect(await pSelf).toBe('drained');
      expect((await storage.list('cassette:self-root:turn:')).length).toBe(1);
    }

    // 2. Two roots reading each other's streams both end at close() and commit
    const ringStorage = createInMemoryStorage();
    const hRing = new AgentHarness({
      name: 'ring-drain',
      params: {},
      interactive: true,
      agentGraph: unused,
      environment: {
        storage: {
          adapter: ringStorage,
        },
      },
      cassette: true,
    });
    const pRingA = hRing.run(
      drain('drain-b', 'ring-B'),
      'go',
      hRing.createContext({
        threadId: 'ring-A',
      }),
    );
    const pRingB = hRing.run(
      drain('drain-a', 'ring-A'),
      'go',
      hRing.createContext({
        threadId: 'ring-B',
      }),
    );
    await sleep(10);
    await hRing.close();
    expect(await pRingA).toBe('drained');
    expect(await pRingB).toBe('drained');
    expect((await ringStorage.list('cassette:ring-A:turn:')).length).toBe(1);
    expect((await ringStorage.list('cassette:ring-B:turn:')).length).toBe(1);

    // 3. A root reading the stream of a root still at work is not cut short: it sees that root's last event
    const chainStorage = createInMemoryStorage();
    const hChain = new AgentHarness({
      name: 'chain',
      params: {},
      interactive: true,
      agentGraph: unused,
      environment: {
        storage: {
          adapter: chainStorage,
        },
      },
      cassette: true,
    });
    const chainSeen: string[] = [];
    const pWorker = hChain.run(
      runCode({
        id: 'chain-work',
        execute: async () => {
          await sleep(40);
          return 'worked';
        },
      }),
      'go',
      hChain.createContext({
        threadId: 'chain-W',
      }),
    );
    const pChainReader = hChain.run(
      runCode({
        id: 'chain-read',
        execute: async (_in, ctx) => {
          for await (const ev of ctx.harness.getFullStream({
            threadId: 'chain-W',
          })) {
            chainSeen.push(ev.type);
          }
          return 'read';
        },
      }),
      'go',
      hChain.createContext({
        threadId: 'chain-R',
      }),
    );
    await sleep(10);
    await hChain.close();
    expect(await pWorker).toBe('worked');
    expect(await pChainReader).toBe('read');
    expect(chainSeen).toContain('chain:step_completed');
    expect((await chainStorage.list('cassette:chain-R:turn:')).length).toBe(1);

    // 4. A root a tool runs on another thread keeps that thread's stream open until it is done
    const hNested = new AgentHarness({
      name: 'nested',
      params: {},
      interactive: true,
      agentGraph: unused,
      environment: {
        storage: {
          adapter: createInMemoryStorage(),
        },
      },
      cassette: true,
    });
    const nestedTool = tool({
      name: 'nested_run',
      description: 'Runs a step on another thread',
      input: z.object({}),
      output: z.string(),
      execute: async (_args, toolCtx) =>
        toolCtx.ctx.harness.run(
          runCode({
            id: 'slow-nested',
            execute: async () => {
              await sleep(40);
              return 'nested-done';
            },
          }),
          'x',
          toolCtx.ctx.harness.createContext({
            threadId: 'nest-U',
          }),
        ),
    });
    const pNested = hNested.run(
      invokeTool({
        id: 'call-nested',
        tool: nestedTool,
        args: () => ({}),
      }),
      {},
      hNested.createContext({
        threadId: 'nest-T',
      }),
    );
    await sleep(5);
    const nestedSeen: string[] = [];
    const nestedReader = (async (): Promise<void> => {
      for await (const ev of hNested.getFullStream({
        threadId: 'nest-U',
      })) {
        nestedSeen.push(ev.type);
      }
    })();
    await sleep(5);
    await hNested.close();
    expect(await pNested).toBe('nested-done');
    await nestedReader;
    expect(nestedSeen).toContain('nested:step_completed');

    // 5. A root parked on a held thread's text or item stream is abandoned, whichever stream it reads
    const heldTool = tool({
      name: 'stream_hold_tool',
      description: 'Returns a decision hold',
      input: z.string(),
      output: z.string(),
      execute: async () =>
        hold({
          request: {
            q: 'stream-hold',
          },
        }),
    });
    for (const kind of [
      'getTextStream',
      'getReasoningStream',
      'getItemStream',
    ] as const) {
      const storage = createInMemoryStorage();
      const h = new AgentHarness({
        name: 'stream-held',
        params: {},
        agentGraph: invokeTool({
          id: 'hold',
          tool: heldTool,
          args: (input) => input,
        }),
        environment: {
          storage: {
            adapter: storage,
          },
        },
        cassette: true,
      });
      await h.execute('go', {
        threadId: 'held-B',
      });
      for (let i = 0; i < 60; i++) {
        const open = await h.pending({
          threadId: 'held-B',
        });
        if (open.length > 0) {
          break;
        }
        await sleep(5);
      }
      const pReader = h.run(
        runCode({
          id: 'reader',
          execute: async (_in, ctx) => {
            for await (const _part of ctx.harness[kind]({
              threadId: 'held-B',
            })) {
              // Parks: the held turn writes nothing.
            }
            return 'done';
          },
        }),
        'go',
        h.createContext({
          threadId: 'held-A',
        }),
      );
      void pReader.catch(() => undefined);
      await sleep(10);
      await h.close();
      expect((await storage.list('cassette:held-A:turn:')).length).toBe(0);
      expect((await storage.list('cassette:held-B:turn:')).length).toBe(0);
    }

    // 5b. A root reading a held root's stream is abandoned and stays parked: close() does not
    //     end the held thread's stream, so the reader does no more work
    for (const interactive of [
      false,
      true,
    ]) {
      const storage = createInMemoryStorage();
      const h = new AgentHarness({
        name: 'held-root',
        params: {},
        interactive,
        agentGraph: unused,
        environment: {
          storage: {
            adapter: storage,
          },
        },
        cassette: true,
      });
      const pHeldRoot = h.run(
        invokeTool({
          id: 'hold',
          tool: heldTool,
          args: (input) => input,
        }),
        'x',
        h.createContext({
          threadId: 'hroot-A',
        }),
      );
      void pHeldRoot.catch(() => undefined);
      for (let i = 0; i < 60; i++) {
        const open = await h.pending({
          threadId: 'hroot-A',
        });
        if (open.length > 0) {
          break;
        }
        await sleep(5);
      }
      const woke: string[] = [];
      const pHeldReader = h.run(
        runCode({
          id: 'reader',
          execute: async (_in, ctx) => {
            for await (const _ev of ctx.harness.getFullStream({
              threadId: 'hroot-A',
            })) {
              // Parks once the held root's events are read.
            }
            woke.push('reader');
            return 'done';
          },
        }),
        'go',
        h.createContext({
          threadId: 'hroot-B',
        }),
      );
      void pHeldReader.catch(() => undefined);
      await sleep(10);
      await h.close();
      await sleep(10);
      expect(woke).toEqual([]);
      expect((await storage.list('cassette:hroot-A:turn:')).length).toBe(0);
      expect((await storage.list('cassette:hroot-B:turn:')).length).toBe(0);
    }

    // 6. A turn that reads a ring's stream from outside the ring keeps its own stream: once the
    //    ring breaks it works on, and its reader sees its last event
    const outsideStorage = createInMemoryStorage();
    const hOutside = new AgentHarness({
      name: 'outside',
      params: {},
      interactive: true,
      agentGraph: runCode<ContextData, string, string>({
        id: 'read-then-work',
        execute: async (_in, ctx) => {
          for await (const _ev of ctx.harness.getFullStream({
            threadId: 'ring-self',
          })) {
            // Ends when close() breaks the ring.
          }
          await sleep(40);
          return 'worked';
        },
      }),
      environment: {
        storage: {
          adapter: outsideStorage,
        },
      },
      cassette: true,
    });
    const pRingSelf = hOutside.run(
      drain('drain-own'),
      'go',
      hOutside.createContext({
        threadId: 'ring-self',
      }),
    );
    await hOutside.execute('go', {
      threadId: 'outside-B',
    });
    const outsideSeen: string[] = [];
    const outsideReader = (async (): Promise<void> => {
      for await (const ev of hOutside.getFullStream({
        threadId: 'outside-B',
      })) {
        outsideSeen.push(ev.type);
      }
    })();
    await sleep(10);
    await hOutside.close();
    expect(await pRingSelf).toBe('drained');
    await outsideReader;
    expect(outsideSeen).toContain('outside:turn_completed');
    expect((await outsideStorage.list('cassette:outside-B:turn:')).length).toBe(1);

    // 7. A session turn reading its own stream ends at close() and commits, as does a root
    //    waiting in waitForIdle() on that turn
    const ownTurnStorage = createInMemoryStorage();
    const hOwnTurn = new AgentHarness({
      name: 'own-turn',
      params: {},
      agentGraph: drain('turn-drain-own'),
      environment: {
        storage: {
          adapter: ownTurnStorage,
        },
      },
      cassette: true,
    });
    await hOwnTurn.execute('go', {
      threadId: 'own-S',
    });
    const pIdleRoot = hOwnTurn.run(
      runCode({
        id: 'await-idle',
        execute: async (_in, ctx) => {
          await frameworkCast<AgentHarness>(ctx.harness).waitForIdle();
          return 'idle';
        },
      }),
      'go',
      hOwnTurn.createContext({
        threadId: 'own-R',
      }),
    );
    await sleep(10);
    await hOwnTurn.close();
    expect(await pIdleRoot).toBe('idle');
    expect((await ownTurnStorage.list('cassette:own-S:turn:')).length).toBe(1);
    expect((await ownTurnStorage.list('cassette:own-R:turn:')).length).toBe(1);

    // 8. A ring of two kinds of wait: a root awaits a turn's response while that turn reads the
    //    root's stream. Both end at close() and commit
    const mixedStorage = createInMemoryStorage();
    const hMixed = new AgentHarness({
      name: 'mixed-ring',
      params: {},
      interactive: true,
      agentGraph: drain('turn-drain-root', 'mixed-R'),
      environment: {
        storage: {
          adapter: mixedStorage,
        },
      },
      cassette: true,
    });
    const pMixedRoot = hMixed.run(
      runCode({
        id: 'await-turn',
        execute: async (_in, ctx) => {
          await ctx.harness.execute('go', {
            threadId: 'mixed-S',
          });
          await ctx.harness.getAgentResponse({
            threadId: 'mixed-S',
          });
          return 'answered';
        },
      }),
      'go',
      hMixed.createContext({
        threadId: 'mixed-R',
      }),
    );
    await sleep(10);
    await hMixed.close();
    expect(await pMixedRoot).toBe('answered');
    expect((await mixedStorage.list('cassette:mixed-S:turn:')).length).toBe(1);
    expect((await mixedStorage.list('cassette:mixed-R:turn:')).length).toBe(1);

    // 9. A root a tool runs on another thread, reading the stream of the thread that waits on it
    const nestedRingStorage = createInMemoryStorage();
    const hNestedRing = new AgentHarness({
      name: 'nested-ring',
      params: {},
      interactive: true,
      agentGraph: unused,
      environment: {
        storage: {
          adapter: nestedRingStorage,
        },
      },
      cassette: true,
    });
    const readParentTool = tool({
      name: 'read_parent',
      description: 'Runs a step on another thread that reads the calling thread',
      input: z.object({}),
      output: z.string(),
      execute: async (_args, toolCtx) =>
        toolCtx.ctx.harness.run(
          drain('drain-parent', 'nring-T'),
          'x',
          toolCtx.ctx.harness.createContext({
            threadId: 'nring-U',
          }),
        ),
    });
    const pNestedRing = hNestedRing.run(
      invokeTool({
        id: 'call-read-parent',
        tool: readParentTool,
        args: () => ({}),
      }),
      {},
      hNestedRing.createContext({
        threadId: 'nring-T',
      }),
    );
    await sleep(10);
    await hNestedRing.close();
    expect(await pNestedRing).toBe('drained');
    expect((await nestedRingStorage.list('cassette:nring-T:turn:')).length).toBe(1);
  });

  //#endregion
});
