import { expect, test } from 'bun:test';
import { z } from 'zod';
import {
  AgentHarness,
  createInMemoryStorage,
  dynamicWorkflow,
  parseAndRunWorkflow,
  step,
  WorkflowDocumentSchema,
  workflow,
} from '../../src/index';

import { executeExtract } from '../../src/interpreter/execute-extract';
import { textOnlyResponse } from '../_helpers';

const invoice = 'Invoice A17. Total $42.00.';
const node = {
  id: 'invoice',
  kind: 'extract',
  fields: {
    total: {
      type: 'number',
      decimals: 2,
    },
    due: {
      type: 'date',
    },
    projected: {
      type: 'estimate',
      min: '2026-12-01',
      max: '2026-12-31',
    },
    sales: {
      type: 'forecast',
      min: 0,
      max: 100,
      horizon: 1,
      interval: 'day',
    },
  },
} as const;
const response = {
  id: 'gen-invoice',
  model: 'cloudflare/clairic-20261029',
  truncated: false,
  answers: {
    total: {
      type: 'number',
      value: 42,
      confidence: 0.98,
      source: 'state',
      provider_detail: 'kept',
      span: [
        19,
        25,
      ],
    },
    projected: {
      type: 'estimate',
      value: '2026-12-09',
      quantiles: [
        '2026-12-08',
        '2026-12-10',
      ],
    },
    sales: {
      type: 'forecast',
      value: [
        12,
      ],
      steps: [
        {
          value: 12,
          quantiles: [
            10,
            14,
          ],
        },
      ],
    },
    due: {
      type: 'date' as const,
      value: null,
      p_null: 0.99,
    },
  },
  usage: {
    input_tokens: 170,
    output_tokens: 0,
    cost: 0.000017,
  },
};

test('extracts typed values and sends only the declared source to Clairic', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      expect(new URL(request.url).pathname).toBe('/api/alpha/extractions');
      expect(request.headers.get('authorization')).toBe('Bearer test-key');
      expect(await request.json()).toEqual({
        model: 'cloudflare/clairic',
        state: invoice + ' See scan.',
        fields: node.fields,
        assets: {
          scan: {
            format: 'png',
            data_base64: 'dGVzdA==',
          },
        },
        reference_date: '2026-12-04',
        provider: {
          options: {
            cloudflare: {
              return_state_text: true,
            },
          },
        },
      });
      return Response.json(response);
    },
  });
  const harness = new AgentHarness({
    name: 'extract-invoice',
    params: {
      source: async (input: string) => input + ' See scan.',
    },
    _testCallModel: async () => {
      throw new Error('Unexpected chat model call');
    },
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'test-key',
      baseUrl: server.url.href,
    },
  });
  try {
    const ctx = harness.createContext();
    const result = await harness.run(
      step.extract({
        id: node.id,
        fields: node.fields,
        state: (input: string) => input + ' See scan.',
        assets: {
          scan: {
            format: 'png',
            dataBase64: 'dGVzdA==',
          },
        },
        referenceDate: '2026-12-04',
        returnStateText: true,
      }),
      invoice,
      ctx,
    );
    const total: number | null = result.answers.total.value;
    expect(total).toBe(42);
    expect(result.answers.total).toMatchObject({
      provider_detail: 'kept',
    });
    expect(result.answers.due).toMatchObject({
      type: 'date',
      value: null,
      pNull: 0.99,
    });
    expect(result.answers.projected.quantiles).toEqual(response.answers.projected.quantiles);
    expect(result.answers.sales.steps?.[0]?.quantiles).toEqual([
      10,
      14,
    ]);
    expect(result.answers.total.span).toEqual([
      19,
      25,
    ]);
    expect(ctx.cost).toBe(response.usage.cost);
    const output = await parseAndRunWorkflow({
      harness,
      ctx: harness.createContext(),
      input: invoice,
      tools: [],
      params: [
        'source',
      ],
      json: {
        version: 1,
        root: {
          ...node,
          fromParams: {
            state: 'source',
          },
          assets: {
            scan: {
              format: 'png',
              dataBase64: 'dGVzdA==',
            },
          },
          referenceDate: '2026-12-04',
          returnStateText: true,
        },
      },
    });
    expect(JSON.parse(output).answers.total.source).toBe('state');
  } finally {
    await harness.close();
    await server.stop(true);
  }
});

test('uses extraction answers in JSON expressions and replays the turn offline', async () => {
  const document = {
    version: 1,
    root: {
      id: 'invoice-flow',
      kind: 'sequence',
      steps: [
        {
          ...node,
          state: {
            from: 'turn',
          },
        },
        {
          id: 'format-total',
          kind: 'compute',
          expr: '$string(answers.total.value)',
        },
      ],
    },
  } as const;
  const graph = workflow({
    id: 'run-invoice',
    document,
  });
  const storage = createInMemoryStorage();
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      expect(new URL(request.url).pathname).toBe('/api/alpha/extractions');
      expect(await request.json()).toEqual({
        model: 'cloudflare/clairic',
        state: invoice,
        fields: node.fields,
      });
      calls += 1;
      return Response.json(response);
    },
  });
  const base = {
    name: 'extract-cassette',
    params: {},
    agentGraph: graph,
    environment: {
      storage: {
        adapter: storage,
      },
    },
  };
  const live = new AgentHarness({
    ...base,
    cassette: true,
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'test-key',
      baseUrl: server.url.href,
    },
  });
  try {
    await live.execute(invoice, {
      threadId: 'invoice',
    });
    expect(
      (
        await live.getAgentResponse({
          threadId: 'invoice',
        })
      ).text,
    ).toBe('42');
    expect(calls).toBe(1);
  } finally {
    await live.close();
    await server.stop(true);
  }
  const replay = new AgentHarness({
    ...base,
    cassette: {
      strict: true,
    },
  });
  try {
    await replay.execute(invoice, {
      threadId: 'invoice',
    });
    const result = await replay.getAgentResponse({
      threadId: 'invoice',
    });
    expect(result.text).toBe('42');
    expect(result.cost).toBe(response.usage.cost);
    expect(result.billedCost ?? 0).toBe(0);
  } finally {
    await replay.close();
  }
});

test('rejects bad provider answers and invalid JSON workflow field specs', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      return Response.json({
        ...response,
        answers: {
          ...response.answers,
          total: {
            type: 'number',
            value: '42',
          },
        },
      });
    },
  });
  const harness = new AgentHarness({
    name: 'extract-invalid',
    params: {},
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'test-key',
      baseUrl: server.url.href,
    },
  });
  try {
    const ctx = harness.createContext();
    await expect(
      parseAndRunWorkflow({
        harness,
        ctx,
        input: invoice,
        tools: [],
        json: {
          version: 1,
          root: node,
        },
      }),
    ).rejects.toMatchObject({
      noeticError: {
        kind: 'model_parse_error',
        stepId: 'invoice',
      },
    });
    expect(ctx.cost).toBe(response.usage.cost);
    const invalid = WorkflowDocumentSchema.safeParse({
      version: 1,
      root: {
        ...node,
        fields: {
          predicted: {
            type: 'forecast',
            min: 10,
            max: 1,
            horizon: 2,
            interval: 'day',
          },
        },
      },
    });
    expect(invalid.success).toBe(false);
  } finally {
    await harness.close();
    await server.stop(true);
  }
});

test('keeps a blank upstream result separate from the current turn text', async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      throw new Error('A blank source must fail before the provider receives a request');
    },
  });
  const harness = new AgentHarness({
    name: 'extract-blank',
    params: {},
    agentGraph: workflow({
      id: 'run-invoice',
      document: {
        version: 1,
        root: {
          kind: 'sequence',
          id: 'sequence',
          steps: [
            {
              kind: 'compute',
              id: 'blank',
              expr: 'null',
            },
            node,
          ],
        },
      },
    }),
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'test-key',
      baseUrl: server.url.href,
    },
  });
  try {
    await harness.execute(invoice);
    await expect(harness.getAgentResponse()).rejects.toThrow('Supply text or at least one image.');
  } finally {
    await harness.close();
    await server.stop(true);
  }
});

test('revises a generated extract node when the harness has no extraction client', async () => {
  let calls = 0;
  const harness = new AgentHarness({
    name: 'plan-without-extract',
    params: {},
    _testCallModel: async ({ instructions }) => {
      calls++;
      expect(instructions).not.toContain('"kind": "extract"');
      if (calls === 1) {
        return textOnlyResponse(
          JSON.stringify({
            version: 1,
            root: node,
          }),
        );
      }
      expect(instructions).toContain('This harness cannot run extract nodes.');
      return textOnlyResponse(
        JSON.stringify({
          version: 1,
          root: {
            kind: 'compute',
            id: 'answer',
            expr: "'planned'",
          },
        }),
      );
    },
  });
  try {
    expect(
      await harness.run(
        dynamicWorkflow({
          tools: [],
        }),
        invoice,
        harness.createContext(),
      ),
    ).toBe('planned');
    expect(calls).toBe(2);
  } finally {
    await harness.close();
  }
});

test('maps provider errors, cancels a call, and rejects an oversized body before sending it', async () => {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      requests++;
      const body = z
        .object({
          state: z.string(),
        })
        .parse(await request.json());
      if (body.state === 'hold') {
        started.resolve();
        await released.promise;
        return Response.json(response);
      }
      return Response.json(
        {
          error: {
            message: 'Provider refused the request',
          },
        },
        {
          status: body.state === 'limit' ? 429 : 500,
        },
      );
    },
  });
  const harness = new AgentHarness({
    name: 'extract-errors',
    params: {},
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'test-key',
      baseUrl: server.url.href,
    },
  });
  const extract = step.extract({
    id: node.id,
    fields: node.fields,
  });
  try {
    for (const [source, kind] of [
      [
        'limit',
        'model_rate_limit',
      ],
      [
        'fail',
        'step_failed',
      ],
    ]) {
      const ctx = harness.createContext();
      await expect(harness.run(extract, source, ctx)).rejects.toMatchObject({
        noeticError: {
          kind,
        },
      });
      expect(ctx.cost).toBe(0);
    }
    const overhead = JSON.stringify({
      model: 'cloudflare/clairic',
      state: '',
      fields: node.fields,
    }).length;
    for (const delta of [
      -1,
      0,
      1,
    ]) {
      const source = 'a'.repeat(16 * 1024 * 1024 - overhead + delta);
      await expect(harness.run(extract, source, harness.createContext())).rejects.toMatchObject({
        noeticError: {
          kind: 'step_failed',
          cause: {
            statusCode: delta > 0 ? 413 : 500,
          },
        },
      });
    }
    expect(requests).toBe(4);

    const ctx = harness.createContext();
    const run = harness.run(extract, 'hold', ctx);
    await Promise.race([
      started.promise,
      run,
    ]);
    ctx.abort('test cancelled');
    released.resolve();
    await expect(run).rejects.toMatchObject({
      noeticError: {
        kind: 'cancelled',
      },
    });
    expect(ctx.cost).toBe(0);
  } finally {
    released.resolve();
    await harness.close();
    await server.stop(true);
  }
});

test('defers charges when a durable extraction returns a generation but no cost', async () => {
  let hasId = true;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      return Response.json({
        ...response,
        id: hasId ? response.id : undefined,
        usage: {
          input_tokens: 170,
          output_tokens: 0,
        },
      });
    },
  });
  const harness = new AgentHarness({
    name: 'extract-pending',
    params: {},
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'test-key',
      baseUrl: server.url.href,
    },
    environment: {
      storage: {
        adapter: createInMemoryStorage(),
      },
    },
  });
  try {
    const ctx = harness.createContext();
    const extract = step.extract({
      id: node.id,
      fields: node.fields,
    });
    expect((await harness.run(extract, invoice, ctx)).usage.inputTokens).toBe(170);
    expect(ctx.tokens.input).toBe(0);
    expect(ctx.cost).toBe(0);
    expect(await harness.pendingSpend(ctx.id)).toMatchObject([
      {
        generationId: response.id,
      },
    ]);
    hasId = false;
    const next = harness.createContext();
    await harness.run(extract, invoice, next);
    expect(next.tokens.input).toBe(170);
    expect(await harness.pendingSpend(next.id)).toEqual([]);
  } finally {
    await harness.close();
    await server.stop(true);
  }
});

test('reports invalid definitions and missing extraction setup', async () => {
  const harness = new AgentHarness({
    name: 'extract-no-client',
    params: {},
  });
  try {
    expect(() =>
      step.extract({
        id: '',
        fields: node.fields,
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'INVALID_EXTRACT_STEP',
      }),
    );
    const extract = step.extract({
      id: node.id,
      fields: node.fields,
    });
    const ctx = harness.createContext();
    await expect(harness.run(extract, invoice, ctx)).rejects.toMatchObject({
      code: 'MISSING_EXTRACT_KEY',
    });
    await expect(
      executeExtract(extract, invoice, {
        ...ctx,
        harness: {
          ...ctx.harness,
        },
      }),
    ).rejects.toMatchObject({
      code: 'EXTRACT_HARNESS_REQUIRED',
    });
    expect(ctx.cost).toBe(0);
  } finally {
    await harness.close();
  }
});

test('revises a first extract with no source and replays the revised plan offline', async () => {
  const storage = createInMemoryStorage();
  let extracts = 0;
  let plans = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      expect(await request.json()).toMatchObject({
        state: invoice,
      });
      extracts++;
      return Response.json(response);
    },
  });
  const options = {
    name: 'plan-extract',
    params: {},
    agentGraph: dynamicWorkflow({
      tools: [],
    }),
    environment: {
      storage: {
        adapter: storage,
      },
    },
  };
  const live = new AgentHarness({
    ...options,
    cassette: true,
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'test-key',
      baseUrl: server.url.href,
    },
    _testCallModel: async ({ instructions }) => {
      expect(instructions).toContain('when reading the user’s message');
      const root =
        plans++ === 0
          ? {
              kind: 'sequence',
              id: 'sequence',
              steps: [
                {
                  kind: 'withContext',
                  id: 'scope',
                  layers: [
                    'fixture',
                  ],
                  child: {
                    kind: 'inParallel',
                    id: 'paths',
                    mode: 'all',
                    paths: [
                      node,
                    ],
                  },
                },
              ],
            }
          : {
              ...node,
              state: {
                from: 'turn',
              },
            };
      if (plans === 2) {
        expect(instructions).toContain('The first extract node has no input.');
      }
      return textOnlyResponse(
        JSON.stringify({
          version: 1,
          root,
        }),
      );
    },
  });
  const scope = {
    threadId: 'invoice',
  };
  let expected: string;
  try {
    await live.execute(invoice, scope);
    expected = (await live.getAgentResponse(scope)).text;
    expect(JSON.parse(expected).answers.total.value).toBe(42);
    expect(plans).toBe(2);
    expect(extracts).toBe(1);
  } finally {
    await live.close();
    await server.stop(true);
  }

  const replay = new AgentHarness({
    ...options,
    _testCallModel: async () => {
      throw new Error('Unexpected live planner call');
    },
    cassette: {
      strict: true,
    },
  });
  try {
    await replay.execute(invoice, scope);
    expect((await replay.getAgentResponse(scope)).text).toBe(expected);
  } finally {
    await replay.close();
  }
});

test('keeps the output of a generated decide workflow as a value', async () => {
  const answers = {
    ready: {
      type: 'boolean' as const,
      value: true,
      probability: 0.9,
    },
  };
  const harness = new AgentHarness({
    name: 'plan-decision',
    params: {},
    _testCallModel: async () =>
      textOnlyResponse(
        JSON.stringify({
          version: 1,
          root: {
            id: 'decision',
            kind: 'decide',
            model: 'typesafe/jev-1.14',
            questions: {
              ready: {
                type: 'boolean',
                instructions: 'Is it ready?',
              },
            },
          },
        }),
      ),
    _testDecide: async () => ({
      answers,
      source: 'native',
      modelId: 'typesafe/jev-1.14',
      usage: {
        inputTokens: 1,
        outputTokens: 0,
      },
    }),
  });
  try {
    const output = await harness.run(
      dynamicWorkflow({
        tools: [],
      }),
      '',
      harness.createContext(),
    );
    expect<unknown>(output).toEqual(answers);
  } finally {
    await harness.close();
  }
});
