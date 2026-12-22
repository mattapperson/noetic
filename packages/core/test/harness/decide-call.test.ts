import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { CallModelRequest, DecideRequest, LLMResponse } from '@noetic-tools/types';
import { DecideOutputError, frameworkCast } from '@noetic-tools/types';
import type { DecisionsClient } from '../../src/harness/decide-call';
import { callDecide, decisionsServerUrl } from '../../src/harness/decide-call';
import type { Spend } from '../../src/harness/spend';
import { makeLLMResponse } from '../_helpers';

//#region Helpers

const REQUEST: DecideRequest = {
  model: 'typesafe/jev-1.14',
  instructions: 'Support triage.',
  state: [
    {
      type: 'text',
      name: 'input',
      text: 'My screen arrived broken.',
    },
    {
      type: 'text',
      text: 'user: refund please',
    },
    {
      type: 'json',
      name: 'plan',
      value: 'pro',
    },
  ],
  questions: {
    damaged: {
      type: 'boolean',
      instructions: 'Is the item damaged?',
      criteria: {
        true: 'Damaged',
        false: 'Intact',
      },
      threshold: 0.7,
    },
    queue: {
      type: 'choice',
      instructions: 'Which team?',
      choices: {
        billing: 'Refunds',
        shipping: 'Delivery',
      },
    },
    urgency: {
      type: 'score',
      levels: [
        {
          label: 'low',
          description: 'Can wait',
        },
        {
          label: 'medium',
        },
        {
          label: 'high',
        },
      ],
    },
  },
};

interface FakeClient {
  client: DecisionsClient;
  sent: unknown[];
  /** The request options each native call was sent with. */
  options: unknown[];
  lookups: string[];
}

function fakeClient(opts: { modality: string; answers: Record<string, unknown> }): FakeClient {
  const sent: unknown[] = [];
  const options: unknown[] = [];
  const lookups: string[] = [];
  const client = frameworkCast<DecisionsClient>({
    models: {
      get: async (req: { author: string; slug: string }) => {
        lookups.push(`${req.author}/${req.slug}`);
        return {
          data: {
            architecture: {
              outputModalities: [
                opts.modality,
              ],
            },
          },
        };
      },
    },
    alpha: {
      decisions: {
        create: async (req: unknown, requestOptions: unknown) => {
          sent.push(req);
          options.push(requestOptions);
          return {
            answers: opts.answers,
            model: 'typesafe/jev-1.14-20261014',
            usage: {
              inputTokens: 397,
              inputTokensDetails: {
                cachedTokens: 256,
              },
              outputTokens: 63,
              cost: 0.000016674,
            },
          };
        },
      },
    },
  });
  return {
    client,
    sent,
    options,
    lookups,
  };
}

const NATIVE_ANSWERS = {
  damaged: {
    type: 'noul',
    noul: 0.99,
  },
  queue: {
    type: 'choice',
    choice: 'billing',
    confidence: 0.2,
    probabilities: {
      billing: 0.6,
      shipping: 0.4,
    },
  },
  urgency: {
    type: 'score',
    score: 1.43,
    confidence: 0.32,
    probabilities: {
      '0': 0.01,
      '1': 0.55,
      '2': 0.44,
    },
  },
};

function noChatModel(): (request: CallModelRequest) => Promise<LLMResponse> {
  return async () => {
    throw new Error('the native path must not call the chat model');
  };
}

function scriptedChat(texts: string[]): {
  callModel: (request: CallModelRequest) => Promise<LLMResponse>;
  requests: CallModelRequest[];
} {
  const requests: CallModelRequest[] = [];
  let i = 0;
  return {
    requests,
    callModel: async (request) => {
      requests.push(request);
      const text = texts[i++];
      assert(text !== undefined, 'chat script exhausted');
      return makeLLMResponse(text);
    },
  };
}

//#endregion

describe('decisionsServerUrl', () => {
  it("is unset for OpenRouter's own base, and for none", () => {
    expect(decisionsServerUrl(undefined)).toBeUndefined();
    expect(decisionsServerUrl('')).toBeUndefined();
    expect(decisionsServerUrl('https://openrouter.ai')).toBeUndefined();
    expect(decisionsServerUrl('https://openrouter.ai/')).toBeUndefined();
    expect(decisionsServerUrl('https://openrouter.ai/api/v1')).toBeUndefined();
    // However the host and its default port are spelled.
    expect(decisionsServerUrl('https://OpenRouter.AI/api/v1')).toBeUndefined();
    expect(decisionsServerUrl('https://openrouter.ai:443/api/v1')).toBeUndefined();
  });

  it('is any other base, without trailing slashes', () => {
    expect(decisionsServerUrl('https://api.example.com/v1')).toBe('https://api.example.com/v1');
    expect(decisionsServerUrl('https://api.example.com/v1//')).toBe('https://api.example.com/v1');
    expect(decisionsServerUrl('http://localhost:8787/')).toBe('http://localhost:8787');
  });

  it('does not take a host that only starts like OpenRouter for it', () => {
    expect(decisionsServerUrl('https://openrouter.ai.example.com/v1')).toBe(
      'https://openrouter.ai.example.com/v1',
    );
    expect(decisionsServerUrl('http://openrouter.ai/api/v1')).toBe('http://openrouter.ai/api/v1');
  });
});

/** How a host turns on TypeSafe's long-context limits: a header Noetic passes through unread. */
const LONG_CONTEXT = {
  'TypeSafe-Danger-Zone-Long-Context': 'true',
};

describe('callDecide — native request options', () => {
  const native = (
    request: DecideRequest,
    serverUrl?: string,
  ): Promise<{
    options: unknown[];
  }> => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: NATIVE_ANSWERS,
    });
    return callDecide(request, {
      client: fake.client,
      serverUrl,
      callModel: noChatModel(),
      nativeModels: new Map(),
    }).then(() => fake);
  };

  it('sends no headers and no server URL by default', async () => {
    const { options } = await native(REQUEST);
    expect(options).toEqual([
      {
        signal: undefined,
      },
    ]);
  });

  it('sends the request’s headers on the native call', async () => {
    const { options } = await native({
      ...REQUEST,
      headers: LONG_CONTEXT,
    });
    expect(options).toEqual([
      {
        signal: undefined,
        headers: LONG_CONTEXT,
      },
    ]);
  });

  it("sends them with the dispatch record's headers, which a request cannot replace", async () => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: NATIVE_ANSWERS,
    });
    const spend = frameworkCast<Spend>({
      open: async () => ({
        headers: {
          'x-noetic-dispatch': 'd-1',
        },
        settle: async () => {},
        end: () => {},
      }),
    });
    await callDecide(
      {
        ...REQUEST,
        headers: {
          ...LONG_CONTEXT,
          'x-noetic-dispatch': 'forged',
          // Header names are not case-sensitive: this one would be joined to the real id.
          'X-Noetic-Dispatch': 'forged too',
        },
      },
      {
        client: fake.client,
        callModel: noChatModel(),
        nativeModels: new Map(),
        spend,
      },
    );
    expect(fake.options[0]).toMatchObject({
      headers: {
        ...LONG_CONTEXT,
        'x-noetic-dispatch': 'd-1',
      },
    });
  });

  it('does not send them on the estimated path', async () => {
    const fake = fakeClient({
      modality: 'text',
      answers: {},
    });
    const chat = scriptedChat([
      JSON.stringify({
        damaged: {
          yes: 0.9,
        },
        queue: {
          billing: 1,
          shipping: 0,
        },
        urgency: {
          low: 1,
          medium: 0,
          high: 0,
        },
      }),
    ]);
    await callDecide(
      {
        ...REQUEST,
        headers: LONG_CONTEXT,
      },
      {
        client: fake.client,
        callModel: chat.callModel,
        nativeModels: new Map(),
      },
    );
    expect(fake.options).toEqual([]);
    expect(JSON.stringify(chat.requests)).not.toContain('TypeSafe-Danger-Zone-Long-Context');
  });

  it("sends the call to the client's own base URL when given one", async () => {
    const { options } = await native(REQUEST, 'https://api.example.com/v1');
    expect(options).toEqual([
      {
        signal: undefined,
        serverURL: 'https://api.example.com/v1',
      },
    ]);
  });
});

describe('callDecide — native path', () => {
  it('reports the input the provider served from its cache', async () => {
    const response = await callDecide(REQUEST, {
      client: fakeClient({
        modality: 'decisions',
        answers: NATIVE_ANSWERS,
      }).client,
      callModel: noChatModel(),
      nativeModels: new Map(),
    });
    expect(response.usage).toEqual({
      inputTokens: 397,
      outputTokens: 63,
      cachedTokens: 256,
    });
  });

  it('translates questions and state into the TypeSafe wire format', async () => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: NATIVE_ANSWERS,
    });
    await callDecide(REQUEST, {
      client: fake.client,
      callModel: noChatModel(),
      nativeModels: new Map(),
    });

    expect(fake.sent[0]).toEqual({
      decisionsRequest: {
        model: 'typesafe/jev-1.14',
        state: {
          instructions: 'Support triage.',
          input: 'My screen arrived broken.',
          plan: 'pro',
          conversation: [
            'user: refund please',
          ],
        },
        questions: {
          damaged: {
            type: 'noul',
            instructions: 'Is the item damaged?',
            criteria: {
              true: 'Damaged',
              false: 'Intact',
            },
          },
          queue: {
            type: 'choice',
            instructions: 'Which team?',
            criteria: {
              billing: 'Refunds',
              shipping: 'Delivery',
            },
          },
          urgency: {
            type: 'score',
            instructions: 'Place the state on this scale.',
            criteria: [
              'low: Can wait',
              'medium',
              'high',
            ],
          },
        },
      },
    });
  });

  it('sends asset references as top-level state entries without inline media', async () => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: NATIVE_ANSWERS,
    });
    const assets = {
      photo: {
        dataBase64: 'AAAA',
        format: 'png' as const,
      },
    };
    await callDecide(
      {
        ...REQUEST,
        assets,
        state: [
          {
            type: 'text',
            text: 'photo',
          },
        ],
      },
      {
        client: fake.client,
        callModel: noChatModel(),
        nativeModels: new Map(),
      },
    );

    expect(fake.sent[0]).toMatchObject({
      decisionsRequest: {
        assets,
        state: [
          'Support triage.',
          'photo',
        ],
      },
    });
  });

  it('maps answers back: noul by threshold, score probabilities from level index to label', async () => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: NATIVE_ANSWERS,
    });
    const response = await callDecide(REQUEST, {
      client: fake.client,
      callModel: noChatModel(),
      nativeModels: new Map(),
    });

    expect(response.source).toBe('native');
    expect(response.modelId).toBe('typesafe/jev-1.14-20261014');
    expect(response.cost).toBeCloseTo(0.000016674);
    expect(response.answers).toEqual({
      damaged: {
        type: 'boolean',
        value: true,
        probability: 0.99,
      },
      queue: {
        type: 'choice',
        value: 'billing',
        confidence: 0.2,
        probabilities: {
          billing: 0.6,
          shipping: 0.4,
        },
      },
      urgency: {
        type: 'score',
        value: 1.43,
        level: 'medium',
        confidence: 0.32,
        probabilities: {
          low: 0.01,
          medium: 0.55,
          high: 0.44,
        },
      },
    });
  });

  it('rejects missing and mistyped answers instead of treating them as refusals', async () => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: {
        damaged: {
          type: 'refusal',
        },
        queue: {
          type: 'score',
          score: 1,
        },
      },
    });
    const error = await callDecide(REQUEST, {
      client: fake.client,
      callModel: noChatModel(),
      nativeModels: new Map(),
    }).catch((error: unknown) => error);
    assert(error instanceof DecideOutputError, String(error));
    expect(error.zodError.issues.map((issue) => issue.path)).toEqual([
      [
        'queue',
      ],
      [
        'urgency',
      ],
    ]);
    expect(error.usage?.inputTokens).toBe(397);
  });

  it('rejects unknown probability keys for choices and scores', async () => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: {
        ...NATIVE_ANSWERS,
        queue: {
          ...NATIVE_ANSWERS.queue,
          probabilities: {
            other: 1,
          },
        },
        urgency: {
          ...NATIVE_ANSWERS.urgency,
          probabilities: {
            '3': 1,
          },
        },
      },
    });
    const error = await callDecide(REQUEST, {
      client: fake.client,
      callModel: noChatModel(),
      nativeModels: new Map(),
    }).catch((error: unknown) => error);
    assert(error instanceof DecideOutputError, String(error));
    expect(error.zodError.issues.map((issue) => issue.path)).toEqual([
      [
        'queue',
      ],
      [
        'urgency',
      ],
    ]);
  });

  it('gives a choice a probability for every option, even when the provider sends none', async () => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: {
        ...NATIVE_ANSWERS,
        queue: {
          type: 'choice',
          choice: 'shipping',
        },
      },
    });
    const response = await callDecide(REQUEST, {
      client: fake.client,
      callModel: noChatModel(),
      nativeModels: new Map(),
    });
    expect(response.answers.queue).toEqual({
      type: 'choice',
      value: 'shipping',
      confidence: 1,
      probabilities: {
        billing: 0,
        shipping: 1,
      },
      missing: {
        confidence: true,
        probabilities: 'all',
      },
    });
  });

  it('picks the score level by rounding when no distribution comes back', async () => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: {
        ...NATIVE_ANSWERS,
        urgency: {
          type: 'score',
          score: 1.6,
        },
      },
    });
    const response = await callDecide(REQUEST, {
      client: fake.client,
      callModel: noChatModel(),
      nativeModels: new Map(),
    });
    const urgency = response.answers.urgency;
    assert(urgency?.type === 'score');
    expect(urgency.level).toBe('high');
    expect(urgency.missing).toEqual({
      confidence: true,
      probabilities: 'all',
    });
  });

  it('folds a one-sided boolean criteria into instructions', async () => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: {
        spam: {
          type: 'refusal',
        },
        late: {
          type: 'refusal',
        },
      },
    });
    await callDecide(
      {
        model: 'typesafe/jev-1.14',
        state: [],
        questions: {
          spam: {
            type: 'boolean',
            criteria: {
              true: 'Unsolicited marketing',
            },
          },
          late: {
            type: 'boolean',
            instructions: 'Is the parcel late?',
            criteria: {
              false: 'Arrived on time.',
            },
          },
        },
      },
      {
        client: fake.client,
        callModel: noChatModel(),
        nativeModels: new Map(),
      },
    );
    expect(fake.sent[0]).toMatchObject({
      decisionsRequest: {
        questions: {
          spam: {
            type: 'noul',
            instructions: 'Yes means: Unsolicited marketing',
          },
          late: {
            type: 'noul',
            instructions: 'Is the parcel late? No means: Arrived on time.',
          },
        },
      },
    });
  });

  it('asks again after a failed model lookup instead of pinning the estimated path', async () => {
    let lookups = 0;
    const fake = fakeClient({
      modality: 'decisions',
      answers: NATIVE_ANSWERS,
    });
    const flaky = frameworkCast<DecisionsClient>({
      ...fake.client,
      models: {
        get: async (req: { author: string; slug: string }) => {
          lookups++;
          if (lookups === 1) {
            throw Object.assign(new Error('gateway timeout'), {
              statusCode: 504,
            });
          }
          return fake.client.models.get(req);
        },
      },
    });
    const chat = scriptedChat([
      JSON.stringify({
        damaged: {
          yes: 0.9,
        },
        queue: {
          billing: 1,
          shipping: 0,
        },
        urgency: {
          low: 1,
          medium: 0,
          high: 0,
        },
      }),
    ]);
    const deps = {
      client: flaky,
      callModel: chat.callModel,
      nativeModels: new Map<string, Promise<boolean | undefined>>(),
    };
    expect((await callDecide(REQUEST, deps)).source).toBe('estimated');
    await Promise.resolve();
    expect((await callDecide(REQUEST, deps)).source).toBe('native');
    expect(lookups).toBe(2);
  });

  it('looks up each model once per harness', async () => {
    const fake = fakeClient({
      modality: 'decisions',
      answers: NATIVE_ANSWERS,
    });
    const deps = {
      client: fake.client,
      callModel: noChatModel(),
      nativeModels: new Map<string, Promise<boolean | undefined>>(),
    };
    await callDecide(REQUEST, deps);
    await callDecide(REQUEST, deps);
    expect(fake.lookups).toEqual([
      'typesafe/jev-1.14',
    ]);
  });
});

describe('callDecide — estimated path', () => {
  it('takes the estimated path for a text model and normalizes choice and score probabilities', async () => {
    const fake = fakeClient({
      modality: 'text',
      answers: {},
    });
    const chat = scriptedChat([
      JSON.stringify({
        damaged: {
          yes: 0.65,
        },
        queue: {
          billing: 0.6,
          shipping: 0.2,
        },
        urgency: {
          low: 0,
          medium: 0,
          high: 0.5,
        },
      }),
    ]);
    const response = await callDecide(
      {
        ...REQUEST,
        model: 'openai/gpt-4o-mini',
      },
      {
        client: fake.client,
        callModel: chat.callModel,
        nativeModels: new Map(),
      },
    );
    expect(fake.sent).toHaveLength(0);
    expect(response.source).toBe('estimated');
    expect(response.answers.damaged).toEqual({
      type: 'boolean',
      value: false,
      probability: 0.65,
    });
    const queue = response.answers.queue;
    assert(queue?.type === 'choice');
    expect(queue.value).toBe('billing');
    expect(queue.confidence).toBeCloseTo(0.75);
    expect(queue.probabilities.billing).toBeCloseTo(0.75);
    expect(queue.probabilities.shipping).toBeCloseTo(0.25);
    expect(response.answers.urgency).toEqual({
      type: 'score',
      value: 2,
      level: 'high',
      confidence: 1,
      probabilities: {
        low: 0,
        medium: 0,
        high: 1,
      },
    });
  });

  it('sends audio to a model that hears it as an audio part', async () => {
    const chat = scriptedChat([
      JSON.stringify({
        damaged: {
          yes: 0.8,
        },
      }),
    ]);
    const response = await callDecide(
      {
        model: 'audio-model',
        questions: {
          damaged: {
            type: 'boolean',
            instructions: 'Does the caller say the item is damaged?',
          },
        },
        state: [
          {
            type: 'audio',
            data: 'AAAA',
            format: 'wav',
          },
        ],
      },
      {
        callModel: chat.callModel,
        nativeModels: new Map(),
      },
    );
    expect(response.source).toBe('estimated');
    expect(chat.requests[0]?.items[0]).toMatchObject({
      content: [
        {
          type: 'input_audio',
          inputAudio: {
            data: 'AAAA',
            format: 'wav',
          },
        },
      ],
    });
  });

  it('keeps a remote document URL in the Responses file URL field', async () => {
    const chat = scriptedChat([
      JSON.stringify({
        damaged: {
          yes: 0.8,
        },
      }),
    ]);
    await callDecide(
      {
        model: 'text-model',
        questions: {
          damaged: {
            type: 'boolean',
            instructions: 'Is the item damaged?',
          },
        },
        state: [
          {
            type: 'file',
            fileUrl: 'https://example.com/report.pdf',
          },
        ],
      },
      {
        callModel: chat.callModel,
        nativeModels: new Map(),
      },
    );
    expect(chat.requests[0]?.items[0]).toMatchObject({
      type: 'message',
      content: [
        {
          type: 'input_file',
          fileUrl: 'https://example.com/report.pdf',
        },
      ],
    });
  });

  it('averages across samples and sums usage', async () => {
    const chat = scriptedChat([
      JSON.stringify({
        q: {
          yes: 0.2,
        },
      }),
      JSON.stringify({
        q: {
          yes: 0.8,
        },
      }),
    ]);
    const response = await callDecide(
      {
        model: 'openai/gpt-4o-mini',
        state: [],
        samples: 2,
        questions: {
          q: {
            type: 'boolean',
            instructions: 'Yes?',
          },
        },
      },
      {
        callModel: chat.callModel,
        nativeModels: new Map(),
      },
    );
    expect(chat.requests).toHaveLength(2);
    expect(response.answers.q).toEqual({
      type: 'boolean',
      value: true,
      probability: 0.5,
    });
    expect(response.usage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
    });
  });

  it('sums the reasoning tokens of the samples that reported them', async () => {
    const reported = [
      4,
      undefined,
    ];
    const response = await callDecide(
      {
        model: 'openai/gpt-4o-mini',
        state: [],
        samples: 2,
        questions: {
          q: {
            type: 'boolean',
            instructions: 'Yes?',
          },
        },
      },
      {
        callModel: async () => ({
          ...makeLLMResponse('{"q":{"yes":0.5}}'),
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            reasoningTokens: reported.shift(),
          },
        }),
        nativeModels: new Map(),
      },
    );
    expect(response.usage).toMatchObject({
      outputTokens: 10,
      reasoningTokens: 4,
    });
  });

  it('averages the samples that parsed when one sample is malformed', async () => {
    const chat = scriptedChat([
      'not json',
      JSON.stringify({
        q: {
          yes: 0.9,
        },
      }),
      JSON.stringify({
        q: {
          yes: 0.7,
        },
      }),
    ]);
    const response = await callDecide(
      {
        model: 'openai/gpt-4o-mini',
        state: [],
        samples: 3,
        questions: {
          q: {
            type: 'boolean',
            instructions: 'Yes?',
          },
        },
      },
      {
        callModel: chat.callModel,
        nativeModels: new Map(),
      },
    );
    const q = response.answers.q;
    assert(q?.type === 'boolean');
    expect(q.probability).toBeCloseTo(0.8);
    expect(response.usage.inputTokens).toBe(30);
  });

  it('throws DecideOutputError when the estimate is not the requested shape', async () => {
    const chat = scriptedChat([
      'no json here',
    ]);
    try {
      await callDecide(
        {
          model: 'openai/gpt-4o-mini',
          state: [],
          questions: {
            q: {
              type: 'boolean',
              instructions: 'Yes?',
            },
          },
        },
        {
          callModel: chat.callModel,
          nativeModels: new Map(),
        },
      );
      expect.unreachable();
    } catch (e) {
      assert(e instanceof DecideOutputError);
      expect(e.raw).toBe('no json here');
      expect(e.usage).toEqual({
        inputTokens: 10,
        outputTokens: 5,
      });
    }
  });
});
