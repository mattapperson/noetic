import { afterEach, describe, expect, it } from 'bun:test';
import { createServer } from 'node:http';
import type { DecideRequest } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { DecisionsClient } from '../../src/harness/decide-call';
import { callDecide } from '../../src/harness/decide-call';
import type { DecisionModelCache } from '../../src/index';
import { AgentHarness } from '../../src/index';

const open: AgentHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((h) => h.close()));
});

const DECIDE_REQUEST: DecideRequest = {
  model: 'typesafe/jev-1.14',
  instructions: 'Classify.',
  state: [
    {
      type: 'text',
      text: 'hello',
    },
  ],
  questions: {
    ok: {
      type: 'boolean',
      instructions: 'Is this ok?',
    },
  },
};

describe('AgentHarness decisionModelCache', () => {
  it('exposes harness.decisionModelCache and shares an injected cache across harnesses', () => {
    const shared: DecisionModelCache = new Map<string, Promise<boolean | undefined>>();
    const first = new AgentHarness({
      name: 'first',
      params: {},
      decisionModelCache: shared,
    });
    const second = new AgentHarness({
      name: 'second',
      params: {},
      decisionModelCache: first.decisionModelCache,
    });
    open.push(first, second);

    expect(first.decisionModelCache).toBe(shared);
    expect(second.decisionModelCache).toBe(shared);
  });

  it('reuses cached decision-model lookups across harnesses without re-querying /models', async () => {
    let modelLookups = 0;
    let decideCalls = 0;
    const server = createServer((req, res) => {
      if (req.url?.includes('/model/typesafe/jev-1.14')) {
        modelLookups += 1;
        res.writeHead(200, {
          'content-type': 'application/json',
        });
        res.end(
          JSON.stringify({
            data: {
              id: 'typesafe/jev-1.14',
              canonical_slug: 'typesafe/jev-1.14',
              name: 'jev-1.14',
              created: 0,
              context_length: 32_000,
              architecture: {
                modality: 'text->decisions',
                input_modalities: [
                  'text',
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
          }),
        );
        return;
      }
      if (req.url?.includes('/alpha/decisions')) {
        decideCalls += 1;
        res.writeHead(200, {
          'content-type': 'application/json',
        });
        res.end(
          JSON.stringify({
            model: 'typesafe/jev-1.14',
            provider: 'TypeSafe',
            answers: {
              ok: {
                type: 'noul',
                noul: 0.9,
                confidence: 0.9,
              },
            },
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cost: 0.001,
            },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('failed to bind test server');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const shared: DecisionModelCache = new Map();
      const first = new AgentHarness({
        name: 'cache-a',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'test-key',
          baseUrl,
        },
        decisionModelCache: shared,
      });
      const second = new AgentHarness({
        name: 'cache-b',
        params: {},
        callModelDefaults: {
          provider: 'openrouter',
          apiKey: 'test-key',
          baseUrl,
        },
        decisionModelCache: shared,
      });
      open.push(first, second);

      const firstRes = await first.decide(DECIDE_REQUEST);
      expect(firstRes.source).toBe('native');
      expect(modelLookups).toBe(1);
      expect(decideCalls).toBe(1);

      // Second harness shares the cache and skips the model metadata lookup.
      const secondRes = await second.decide(DECIDE_REQUEST);
      expect(secondRes.source).toBe('native');
      expect(modelLookups).toBe(1);
      expect(decideCalls).toBe(2);
    } finally {
      server.close();
    }
  });

  it('does not evict a newer cache entry when a stale failed lookup settles', async () => {
    const failedLookup = Promise.withResolvers<never>();
    const cache: DecisionModelCache = new Map();
    const newer = Promise.resolve(true);

    const pending = callDecide(DECIDE_REQUEST, {
      client: frameworkCast<DecisionsClient>({
        models: {
          get: () => failedLookup.promise,
        },
        alpha: {
          decisions: {
            create: async () => {
              throw new Error('unused');
            },
          },
        },
      }),
      callModel: async () => ({
        items: [
          {
            id: 'm1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: JSON.stringify({
                  ok: {
                    yes: 0.9,
                  },
                }),
              },
            ],
          },
        ],
        usage: {
          inputTokens: 1,
          outputTokens: 1,
        },
      }),
      nativeModels: cache,
    });

    // Another caller overwrites the cache entry while the first lookup is still in flight.
    cache.set(DECIDE_REQUEST.model, newer);
    failedLookup.reject(new Error('transient network error'));
    await pending;

    expect(cache.get(DECIDE_REQUEST.model)).toBe(newer);
  });
});
