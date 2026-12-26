import { expect, test } from 'bun:test';
import type { DecisionCompletedEvent } from '@noetic-tools/types';
import {
  AgentHarness,
  createInMemoryStorage,
  decide,
  isDecisionCompletedEvent,
  isNoeticError,
  routeSwitch,
  runCode,
} from '../../src/index';

const MODEL = 'typesafe/jev-1.14';

// Model metadata required by the generated SDK. The output modality selects the native endpoint.
const catalog = {
  data: {
    id: MODEL,
    canonical_slug: MODEL,
    name: 'Jev',
    created: 0,
    context_length: 32_000,
    architecture: {
      modality: 'text+image->decisions',
      input_modalities: [
        'text',
        'image',
      ],
      output_modalities: [
        'decisions',
      ],
    },
    default_parameters: null,
    endpoints: [
      '/api/alpha/decisions',
    ],
    links: {
      details: '/model/typesafe/jev-1.14',
    },
    per_request_limits: null,
    pricing: {
      prompt: '0',
      completion: '0',
    },
    supported_parameters: [],
    supported_voices: null,
    top_provider: {
      context_length: 32_000,
      max_completion_tokens: 0,
      is_moderated: false,
    },
  },
};

// Wire shapes follow OpenRouter's Decisions schema and its worked examples.
const decision = {
  model: 'typesafe/jev-1.14-20261014',
  provider: 'TypeSafe',
  answers: {
    urgent: {
      type: 'noul',
      noul: 0.92,
      confidence: 0.87,
    },
    desk: {
      type: 'choice',
      choice: 'support',
      probabilities: {
        support: 0.98,
      },
    },
    severity: {
      type: 'score',
      score: 1.18,
      probabilities: {
        '0': 0.4,
        '1': 0.02,
        '2': 0.58,
      },
      confidence: 0.33,
    },
    location: {
      type: 'box',
      box: {
        top: 0.42,
        bottom: 0.68,
        left: 0.15,
        right: 0.48,
      },
      confidence: 0.941,
    },
    withheld: {
      type: 'refusal',
    },
  },
  annotations: [
    {
      type: 'url_citation',
      url_citation: {
        url: 'https://example.com/report',
        title: 'Report',
      },
    },
  ],
  usage: {
    input_tokens: 71,
    output_tokens: 0,
    cost: 0.002,
  },
};

test('native SDK decisions route and stream identically on strict offline replay', async () => {
  const { http, requests, baseUrl } = startDecisions(() => Response.json(decision));
  const storage = createInMemoryStorage();
  const threadId = 'native-decision';
  const ask = decide({
    id: 'inspect',
    model: MODEL,
    view: 'full',
    questions: {
      urgent: {
        type: 'boolean',
        instructions: 'Urgent?',
        threshold: 0.95,
      },
      desk: {
        type: 'choice',
        choices: [
          'support',
          'other',
        ],
      },
      severity: {
        type: 'score',
        levels: [
          'low',
          'medium',
          'high',
        ],
      },
      location: {
        type: 'box',
        instructions: 'Locate the dent in the vehicle photo.',
      },
      withheld: {
        type: 'boolean',
        instructions: 'Is information withheld?',
      },
    },
  });
  const branch = (id: string) =>
    runCode({
      id,
      execute: async () => id,
    });
  const flow = routeSwitch({
    id: 'route',
    decide: ask,
    on: 'severity',
    cases: {
      low: branch('low'),
      medium: branch('medium'),
      high: branch('high'),
    },
    uncertain: branch('uncertain'),
  });
  const run = async (strict: boolean) => {
    const harness = new AgentHarness({
      name: 'inspection',
      params: {},
      interactive: true,
      environment: {
        storage: {
          adapter: storage,
        },
      },
      cassette: {
        strict,
      },
      ...(strict
        ? {}
        : {
            callModelDefaults: {
              provider: 'openrouter' as const,
              apiKey: 'fixture-key',
              baseUrl,
            },
          }),
    });
    const ctx = harness.createContext({
      threadId,
      items: [
        {
          id: 'photo',
          type: 'message',
          role: 'user',
          status: 'completed',
          content: [
            {
              type: 'input_image',
              imageUrl: 'data:image/png;base64,AAAA',
            },
            {
              type: 'input_audio',
              inputAudio: {
                data: 'BBBB',
                format: 'wav',
              },
            },
          ],
        },
      ],
    });
    const events: DecisionCompletedEvent[] = [];
    async function listen() {
      for await (const event of harness.getFullStream({
        threadId,
      })) {
        if (isDecisionCompletedEvent(event)) {
          events.push(event);
        }
      }
    }
    const listening = listen();
    try {
      expect(await harness.run(flow, 'Inspect the photo', ctx)).toBe('high');
      return {
        events,
        cost: ctx.cost,
        billedCost: ctx.billedCost,
      };
    } finally {
      await harness.close();
      await listening;
    }
  };

  try {
    const live = await run(false);
    expect(requests.map(({ path }) => path)).toEqual([
      '/v1/model/typesafe/jev-1.14',
      '/v1/api/alpha/decisions',
    ]);
    expect(requests[1]?.body).toMatchObject({
      state: [
        'input: Inspect the photo',
        {
          type: 'image_url',
          image_url: {
            url: 'data:image/png;base64,AAAA',
          },
        },
        {
          type: 'input_audio',
          input_audio: {
            data: 'BBBB',
            format: 'wav',
          },
        },
      ],
      questions: {
        location: {
          type: 'box',
          instructions: 'Locate the dent in the vehicle photo.',
        },
      },
    });
    const replay = await run(true);
    expect(requests).toHaveLength(2);
    expect(live.cost).toBe(0.002);
    expect(replay.cost).toBe(live.cost);
    expect(replay.billedCost).toBe(0);
    expect(live.events).toHaveLength(1);
    expect(replay.events).toHaveLength(1);
    const first = live.events[0]?.data;
    const again = replay.events[0]?.data;
    expect(first).toMatchObject({
      stepId: 'inspect',
      source: 'native',
      modelId: decision.model,
      citations: [
        {
          url: 'https://example.com/report',
          title: 'Report',
        },
      ],
      answers: {
        urgent: {
          type: 'boolean',
          value: false,
          probability: 0.92,
          confidence: 0.87,
        },
        desk: {
          type: 'choice',
          value: 'support',
          probabilities: {
            support: 0.98,
            other: 0,
          },
          missing: {
            confidence: true,
            probabilities: [
              'other',
            ],
          },
        },
        severity: {
          type: 'score',
          value: 1.18,
          level: 'high',
          probabilities: {
            low: 0.4,
            medium: 0.02,
            high: 0.58,
          },
          confidence: 0.33,
        },
        location: decision.answers.location,
        withheld: {
          type: 'refusal',
        },
      },
    });
    expect(again).toMatchObject({
      replayed: true,
      answers: first?.answers,
      modelId: first?.modelId,
      source: first?.source,
    });
    expect(first?.replayed).toBeUndefined();
    expect(again?.invocationId).not.toBe(first?.invocationId);
  } finally {
    http.stop(true);
  }
});

test('a native response with an invalid score keeps usage and fails as a parse error', async () => {
  const { http, baseUrl } = startDecisions(() =>
    Response.json({
      ...decision,
      answers: {
        severity: {
          type: 'score',
          score: '1.6',
        },
      },
    }),
  );
  const harness = new AgentHarness({
    name: 'inspection',
    params: {},
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'fixture-key',
      baseUrl,
    },
  });
  const ctx = harness.createContext();
  try {
    const step = decide({
      id: 'severity',
      model: MODEL,
      questions: {
        severity: {
          type: 'score',
          levels: [
            'low',
            'high',
          ],
        },
      },
    });
    const error = await harness
      .run(step, 'Inspect the ticket', ctx)
      .catch((error: unknown) => error);
    expect(isNoeticError(error) && error.noeticError.kind).toBe('model_parse_error');
    expect(ctx.cost).toBe(0.002);
  } finally {
    await harness.close();
    http.stop(true);
  }
});

function startDecisions(answer: () => Response) {
  const requests: {
    path: string;
    body?: unknown;
  }[] = [];
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push({
        path,
        ...(req.method === 'POST' && {
          body: await req.json(),
        }),
      });
      if (path === '/v1/model/typesafe/jev-1.14') {
        return Response.json(catalog);
      }
      if (path === '/v1/api/alpha/decisions') {
        return answer();
      }
      return Response.json(
        {
          error: {
            message: 'Unexpected path',
            code: 404,
          },
        },
        {
          status: 404,
        },
      );
    },
  });
  return {
    http,
    requests,
    baseUrl: new URL('v1', http.url).href,
  };
}
