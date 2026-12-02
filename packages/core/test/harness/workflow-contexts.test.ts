import { expect, it } from 'bun:test';
import { z } from 'zod';
import type {
  Context,
  ContextData,
  ContextLayer,
  ExecutionContext,
  ScopedStorage,
  StorageAdapter,
  ToolContext,
} from '../../src/index';
import {
  AgentHarness,
  callModel,
  createInMemoryStorage,
  createMessage,
  history,
  inParallel,
  parseAndRunWorkflow,
  runCode,
  SteeringAction,
  spawn,
  tool,
  workflow,
} from '../../src/index';
import { ContextImpl } from '../../src/runtime/context-impl';
import { ItemStream } from '../../src/runtime/session-streams';
import { startFakeOpenRouter, textOnlyResponse } from '../_helpers';

it('keeps detached named steps on an empty child log', async () => {
  const prompts: string[] = [];
  const harness = new AgentHarness({
    name: 'detached',
    model: 'test-model',
    params: {},
    contextLayers: [
      history(),
    ],
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('done');
    },
  });
  try {
    const parent = harness.createContext({
      items: [
        createMessage('parent only', 'user'),
      ],
    });
    await harness
      .detachedSpawn(
        callModel({
          id: 'child',
          context: 'reviewer',
        }),
        '',
        parent,
      )
      .await();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain('parent only');
  } finally {
    await harness.close();
  }
});

it('uses only the child seed when a named step runs inside ordinary spawn', async () => {
  const prompts: string[] = [];
  const layer = {
    id: 'spawn-filter',
    scope: 'thread',
    slot: 100,
    hooks: {
      async init() {
        return {
          state: 0,
        };
      },
      async recall({ state }) {
        return `Child counter: ${state}`;
      },
      async store({ state }) {
        return {
          state: state + 1,
        };
      },
      async onSpawn() {
        return {
          childState: 100,
          items: [
            createMessage('allowed child seed', 'user'),
          ],
        };
      },
    },
  } satisfies ContextLayer<number>;
  const harness = new AgentHarness({
    name: 'spawn',
    params: {},
    agentGraph: workflow({
      id: 'spawn',
      document: {
        version: 1,
        root: {
          id: 'turn',
          kind: 'sequence',
          steps: [
            {
              id: 'before',
              kind: 'callModel',
              context: 'reviewer',
            },
            {
              id: 'clear-before',
              kind: 'compute',
              expr: '""',
            },
            {
              id: 'spawn',
              kind: 'spawn',
              child: {
                id: 'fork',
                kind: 'inParallel',
                mode: 'all',
                paths: [
                  {
                    id: 'child',
                    kind: 'callModel',
                    context: 'reviewer',
                  },
                ],
              },
            },
            {
              id: 'clear-child',
              kind: 'compute',
              expr: '""',
            },
            {
              id: 'after',
              kind: 'callModel',
              context: 'reviewer',
            },
          ],
        },
      },
    }),
    contextLayers: [
      history(),
      layer,
      {
        id: 'recall-source',
        slot: 101,
        scope: 'thread',
        recallMode: 'eventual',
        hooks: {
          async recall({ ctx }) {
            return ctx.depth === 0 ? 'parent recall only' : 'child recall only';
          },
        },
      },
      {
        id: 'parent-memory',
        slot: 102,
        scope: 'thread',
        hooks: {
          async recall() {
            return 'memory declined by onSpawn';
          },
          async onSpawn() {
            return null;
          },
        },
      },
      {
        id: 'fork-memory',
        slot: 103,
        scope: 'thread',
        hooks: {
          async recall() {
            return 'memory declined by fork';
          },
          async onSpawn({ childCtx }) {
            return childCtx.depth === 1
              ? {
                  childState: null,
                }
              : null;
          },
        },
      },
    ],
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse(`reply-${prompts.length}`);
    },
  });
  try {
    await harness.execute('parent-only message');
    await harness.getAgentResponse();
    expect(prompts[1]).toContain('allowed child seed');
    expect(prompts[1]).toContain('Child counter: 0');
    expect(prompts[1]).toContain('child recall only');
    expect(prompts[1]).not.toContain('parent recall only');
    expect(prompts[0]).toContain('memory declined by onSpawn');
    expect(prompts[1]).not.toContain('memory declined by onSpawn');
    expect(prompts[0]).toContain('memory declined by fork');
    expect(prompts[1]).not.toContain('memory declined by fork');
    expect(prompts[1]).not.toContain('parent-only message');
    expect(prompts[1]).not.toContain('reply-1');
    expect(prompts[2]).toContain('reply-1');
    expect(prompts[2]).toContain('Child counter: 1');
    expect(prompts[2]).not.toContain('allowed child seed');
    expect(prompts[2]).not.toContain('reply-2');
  } finally {
    await harness.close();
  }
});

it('keeps untrusted inline subflows from selecting host context namespaces', async () => {
  const harness = new AgentHarness({
    name: 'agent',
    params: {},
  });
  try {
    await expect(
      parseAndRunWorkflow({
        harness,
        ctx: harness.createContext(),
        tools: [],
        json: {
          version: 1,
          root: {
            id: 'subflow',
            kind: 'subflow',
            document: {
              version: 1,
              root: {
                id: 'review',
                kind: 'callModel',
                context: 'reviewer',
              },
            },
          },
        },
      }),
    ).rejects.toMatchObject({
      code: 'WORKFLOW_VALIDATION_FAILED',
      message: expect.stringContaining('cannot select a named context'),
    });
  } finally {
    await harness.close();
  }
});

it.each([
  'reviewer',
  '__proto__',
  '\ud800',
])('uses the same layers with independent logs and state after a restart (%j)', async (reviewer) => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const count = {
    id: 'visits',
    scope: 'thread',
    slot: 100,
    hooks: {
      async init({ storage: state }) {
        return {
          state: (await state.get<number>('state')) ?? 0,
        };
      },
      async recall({ state }) {
        return `Visits: ${state}`;
      },
      async store({ state }) {
        return {
          state: state + 1,
        };
      },
    },
  } satisfies ContextLayer<number>;
  const graph = workflow({
    id: 'agent',
    document: {
      version: 1,
      root: {
        kind: 'sequence',
        id: 'turn',
        steps: [
          {
            id: 'review',
            kind: 'callModel',
            context: reviewer,
          },
          {
            id: 'clear-review',
            kind: 'compute',
            expr: '""',
          },
          {
            id: 'edit',
            kind: 'callModel',
            context: 'editor',
          },
          {
            id: 'clear-edit',
            kind: 'compute',
            expr: '""',
          },
          {
            id: 'main',
            kind: 'callModel',
          },
        ],
      },
    },
  });
  const prompts: string[] = [];
  const harness = () =>
    new AgentHarness({
      name: 'agent',
      params: {},
      agentGraph: graph,
      contextLayers: [
        history(),
        count,
      ],
      environment: {
        storage: {
          adapter: storage,
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse(`answer-${prompts.length}`);
      },
    });
  for (const input of [
    'first',
    'second',
  ]) {
    const worker = harness();
    await worker.execute(input);
    const result = await worker.getAgentResponse();
    const messages = JSON.stringify(result.items);
    expect(messages.indexOf('answer-1')).toBeLessThan(messages.indexOf('answer-2'));
    expect(messages.indexOf('answer-2')).toBeLessThan(messages.indexOf('answer-3'));
    await worker.close();
  }

  expect(prompts).toHaveLength(6);
  for (const prompt of prompts.slice(0, 3)) {
    expect(prompt).toContain('first');
    expect(prompt).toContain('Visits: 0');
    expect(prompt).not.toContain('answer-');
  }
  for (const [index, prompt] of prompts.slice(3).entries()) {
    expect(prompt).toContain('second');
    expect(prompt).toContain('Visits: 1');
    for (const owner of [
      0,
      1,
      2,
    ]) {
      if (owner === index) {
        expect(prompt).toContain(`answer-${owner + 1}`);
      } else {
        expect(prompt).not.toContain(`answer-${owner + 1}`);
      }
    }
  }
});

it('replays named items back into their own log after a cut', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  let fail = false;
  const prompts: string[] = [];
  const graph = workflow({
    id: 'resume',
    document: {
      version: 1,
      root: {
        kind: 'sequence',
        id: 'turn',
        steps: [
          {
            id: 'first',
            kind: 'callModel',
            context: 'reviewer',
          },
          {
            id: 'cut',
            kind: 'runCode',
            fromParams: {
              execute: 'finish',
            },
          },
          {
            id: 'second',
            kind: 'callModel',
            context: 'reviewer',
          },
        ],
      },
    },
  });
  const open = () =>
    new AgentHarness({
      name: 'resume',
      params: {
        finish: async () => {
          if (fail) {
            throw new Error('cut');
          }
          return '';
        },
      },
      agentGraph: graph,
      contextLayers: [
        history(),
      ],
      environment: {
        storage: {
          adapter: storage,
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse(`answer-${prompts.length}`);
      },
    });
  const scope = {
    threadId: 'thread',
    messageId: 'same',
  };
  const first = open();
  await first.execute('previous', {
    threadId: scope.threadId,
  });
  await first.getAgentResponse(scope);
  fail = true;
  await first.execute('input', scope);
  await expect(first.getAgentResponse(scope)).rejects.toThrow('cut');
  await first.close();
  fail = false;
  const second = open();
  await second.execute('input', scope);
  const answer = await second.getAgentResponse(scope);
  expect(answer.text).toBe('answer-4');
  expect(prompts).toHaveLength(4);
  expect(prompts[3]).toContain('answer-3');
  expect(prompts[3]?.match(/"text":"input"/g)).toHaveLength(1);
  const messages = JSON.stringify(answer.items);
  expect(messages.match(/"text":"previous"/g)).toHaveLength(1);
  expect(messages.match(/"text":"input"/g)).toHaveLength(1);
  expect(messages.indexOf('answer-3')).toBeLessThan(messages.indexOf('answer-4'));
  await second.close();
});

it('drops a scoped layer from the named context after each withContext', async () => {
  const hooks: string[] = [];
  const layer = {
    id: 'extra',
    scope: 'execution',
    slot: 100,
    recallMode: 'eventual',
    hooks: {
      async init() {
        hooks.push('init');
        return {
          state: 0,
        };
      },
      async recall({ state }) {
        hooks.push(`recall:${state}`);
        return '';
      },
      async dispose() {
        hooks.push('dispose');
      },
    },
  } satisfies ContextLayer<number>;
  const harness = new AgentHarness({
    name: 'scope',
    params: {},
    agentGraph: workflow({
      id: 'scope',
      layers: new Map([
        [
          layer.id,
          layer,
        ],
      ]),
      document: {
        version: 1,
        root: {
          kind: 'sequence',
          id: 'turn',
          steps: [
            'first',
            'second',
          ].map((id) => ({
            id,
            kind: 'withContext',
            layers: [
              layer.id,
            ],
            child: {
              id: `${id}-review`,
              kind: 'callModel',
              context: 'reviewer',
            },
          })),
        },
      },
    }),
    environment: {
      storage: {
        adapter: createInMemoryStorage({
          swap: true,
        }),
      },
    },
    _testCallModel: async () => textOnlyResponse('answer'),
  });
  await harness.execute('input');
  await harness.getAgentResponse();
  await harness.close();

  expect(hooks).toEqual([
    'init',
    'init',
    'recall:0',
    'dispose',
    'dispose',
    'init',
    'init',
    'recall:0',
    'dispose',
    'dispose',
  ]);
});

it('serializes parallel model calls that write the same namespace', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const states: number[] = [];
  let calls = 0;
  const layer = {
    id: 'count',
    slot: 1,
    scope: 'thread',
    hooks: {
      async init() {
        return {
          state: 0,
        };
      },
      async store({ state }) {
        states.push(state);
        if (state === 0) {
          started.resolve();
          await release.promise;
        }
        return {
          state: state + 1,
        };
      },
    },
  } satisfies ContextLayer<number>;
  const harness = new AgentHarness({
    name: 'parallel',
    params: {},
    agentGraph: workflow({
      id: 'parallel',
      document: {
        version: 1,
        root: {
          id: 'parallel',
          kind: 'inParallel',
          mode: 'all',
          paths: [
            'first',
            'second',
          ].map((id) => ({
            id,
            kind: 'callModel',
            context: 'reviewer',
          })),
        },
      },
    }),
    contextLayers: [
      layer,
    ],
    _testCallModel: async () => textOnlyResponse(`answer-${++calls}`),
  });
  try {
    await harness.execute('input');
    await started.promise;
    await Bun.sleep(0);
    expect(calls).toBe(1);
    release.resolve();
    await harness.getAgentResponse();
    expect(states).toEqual([
      0,
      1,
    ]);
  } finally {
    release.resolve();
    await harness.close();
  }
});

it('fences a layer write staged by an expired thread owner', async () => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let now = 100;
  let stalled = false;
  const adapter = {
    ...disk,
    async swapGuarded<T>(write: Parameters<NonNullable<typeof disk.swapGuarded<T>>>[0]) {
      if (!stalled && write.key.startsWith('layer-contexts/')) {
        stalled = true;
        started.resolve();
        await release.promise;
      }
      return (await disk.swapGuarded?.(write)) ?? false;
    },
  };
  const open = (state: string) =>
    new AgentHarness({
      name: 'fenced',
      params: {},
      agentGraph: workflow({
        id: 'writer',
        document: {
          version: 1,
          root: {
            id: 'review',
            kind: 'callModel',
            context: 'reviewer',
          },
        },
      }),
      contextLayers: [
        {
          id: 'note',
          slot: 1,
          scope: 'thread',
          hooks: {
            async store() {
              return {
                state,
              };
            },
          },
        },
      ],
      environment: {
        storage: {
          adapter,
          lease: {
            now: () => now,
          },
        },
      },
      _testCallModel: async () => textOnlyResponse(state),
    });
  const first = open('stale');
  const second = open('winner');
  const scope = {
    threadId: 'review',
  };
  try {
    await first.execute('first', scope);
    const rejected = first.getAgentResponse(scope).catch((error: unknown) => error);
    await started.promise;
    now += 60_000;
    await second.execute('second', scope);
    expect((await second.getAgentResponse(scope)).text).toBe('winner');
    release.resolve();
    expect(await rejected).toMatchObject({
      noeticError: {
        kind: 'lease_lost',
      },
    });
    const keys = await disk.list('layer-contexts/');
    expect(keys).toHaveLength(1);
    expect(await disk.get(keys[0]!)).toEqual({
      state: 'winner',
    });
  } finally {
    release.resolve();
    await first.close();
    await second.close();
  }
});

it.each([
  'recorded',
  'unrecorded',
] as const)('does not accept named output after its lease expires (%s)', async (mode) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const staged = Promise.withResolvers<string | undefined>();
  const release = Promise.withResolvers<void>();
  let now = 100;
  let stalled = false;
  const adapter = {
    ...disk,
    async swapGuarded<T>(write: Parameters<NonNullable<typeof disk.swapGuarded<T>>>[0]) {
      if (
        !stalled &&
        write.key.includes(':ledger:') &&
        JSON.stringify(write.next).includes('"namespaceState"')
      ) {
        stalled = true;
        staged.resolve(write.key);
        await release.promise;
      }
      return (await disk.swapGuarded?.(write)) ?? false;
    },
  };
  const graph = workflow({
    id: 'guarded-receipt',
    document: {
      version: 1,
      root: {
        id: 'review',
        kind: 'callModel',
        context: 'reviewer',
        durable: mode === 'unrecorded' ? false : undefined,
      },
    },
  });
  const open = (reply: string) =>
    new AgentHarness({
      name: 'guarded-receipt',
      params: {},
      agentGraph: graph,
      contextLayers: [
        history(),
      ],
      environment: {
        storage: {
          adapter,
          lease: {
            now: () => now,
          },
        },
      },
      hooks: {
        async afterStep(step) {
          if (mode === 'unrecorded' && step.id === 'review' && reply === 'expired-reply') {
            staged.resolve(undefined);
            await release.promise;
          }
        },
      },
      _testCallModel: async () => textOnlyResponse(reply),
    });
  const first = open('expired-reply');
  const second = open('current-reply');
  const scope = {
    threadId: 'review',
    messageId: 'same',
  };
  try {
    await first.execute('input', scope);
    const old = first.getAgentResponse(scope);
    const key = await staged.promise;
    now += 60_000;
    release.resolve();
    const cut = await old;
    expect(cut).toMatchObject({
      cut: {
        reason: 'lease_lost',
      },
    });
    expect(JSON.stringify(cut.items)).not.toContain('expired-reply');
    if (key) {
      expect(await disk.get(key)).toBeNull();
    }
    await second.execute('input', scope);
    expect((await second.getAgentResponse(scope)).text).toBe('current-reply');
  } finally {
    release.resolve();
    await first.close();
    await second.close();
  }
});

it.each([
  'selector change',
  'keyed child',
  'keyed wrapper',
] as const)('keeps named replay inside its boundary (%s)', async (mode) => {
  const adapter = createInMemoryStorage({
    swap: true,
  });
  let cut = true;
  const graph = runCode<ContextData, string, string>({
    id: 'wrapper',
    async execute(_input, ctx) {
      const model = callModel<ContextData, string, string>({
        id: 'model',
        context: mode === 'selector change' ? (cut ? 'private' : 'public') : 'reviewer',
        ...(mode === 'keyed child' && {
          execution: {
            replayKey: () => 'review',
          },
        }),
      });
      const step =
        mode === 'keyed wrapper'
          ? runCode<ContextData, string, string>({
              id: 'keyed-wrapper',
              execution: {
                replayKey: () => 'review',
              },
              execute: (input, inner) => inner.harness.run(model, input, inner),
            })
          : model;
      const output = await ctx.harness.run(
        cut && mode !== 'selector change'
          ? spawn({
              id: 'private-child',
              child: step,
              execution: {
                durable: false,
              },
            })
          : step,
        'same prompt',
        ctx,
      );
      if (cut) {
        throw new Error('cut after named receipt');
      }
      return output;
    },
  });
  const prompts: string[] = [];
  const open = () =>
    new AgentHarness({
      name: 'changed-name',
      model: 'test-model',
      params: {},
      agentGraph: graph,
      contextLayers: [
        history(),
      ],
      environment: {
        storage: {
          adapter,
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse(cut ? 'private answer' : 'public answer');
      },
    });
  const first = open();
  const second = open();
  const scope = {
    threadId: 'thread',
    messageId: 'same',
  };
  try {
    await first.execute('input', scope);
    await expect(first.getAgentResponse(scope)).rejects.toThrow('cut after named receipt');
    await first.close();
    cut = false;
    await second.execute('input', scope);
    expect((await second.getAgentResponse(scope)).text).toBe('public answer');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).not.toContain('private answer');
  } finally {
    await first.close();
    await second.close();
  }
});

it.each([
  'same step',
  'different child',
])('keeps an older named reply after recomputing input (%s)', async (mode) => {
  const adapter = createInMemoryStorage({
    swap: true,
  });
  const prompts: string[] = [];
  let turn = 0;
  const wrapper = runCode<ContextData, string, string>({
    id: 'wrapper',
    async execute(input, ctx) {
      const model = callModel<ContextData, string, string>({
        id: mode === 'different child' && turn === 0 ? 'first-choice' : 'model',
        context: 'reviewer',
      });
      const reply = await ctx.harness.run(model, input, ctx);
      if (turn === 0) {
        throw new Error('cut after a committed reply');
      }
      return reply;
    },
  });
  const graph = runCode<ContextData, string, string>({
    id: 'outer',
    async execute(_input, ctx) {
      const reply = await ctx.harness.run(wrapper, turn === 0 ? 'old input' : 'new input', ctx);
      if (turn === 1) {
        throw new Error('cut after a committed reply');
      }
      return reply;
    },
  });
  const open = () =>
    new AgentHarness({
      name: 'changed-input',
      model: 'test-model',
      params: {},
      agentGraph: graph,
      contextLayers: [
        history(),
      ],
      environment: {
        storage: {
          adapter,
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse(turn === 0 ? 'old reply' : 'new reply');
      },
    });
  const scope = {
    threadId: 'thread',
    messageId: 'same',
  };
  for (; turn < 2; turn += 1) {
    const harness = open();
    try {
      await harness.execute('input', scope);
      await expect(harness.getAgentResponse(scope)).rejects.toThrow('cut after a committed reply');
    } finally {
      await harness.close();
    }
  }
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain('old reply');
  const harness = open();
  try {
    await harness.execute('input', scope);
    const answer = await harness.getAgentResponse(scope);
    expect(answer.text).toBe('new reply');
    expect(JSON.stringify(answer.items)).not.toContain('old reply');
    expect(prompts).toHaveLength(2);
    await harness.execute('follow up', {
      ...scope,
      messageId: 'follow-up',
    });
    await harness.getAgentResponse(scope);
    expect(prompts[2].match(/old reply/g)).toHaveLength(1);
    expect(prompts[2].match(/new reply/g)).toHaveLength(1);
  } finally {
    await harness.close();
  }
});

it.each([
  'initializer',
  'after step',
  'scoped step',
  'workflow result',
])('releases the turn with a blocked named race loser (%s)', async (mode) => {
  const adapter = createInMemoryStorage({
    swap: true,
  });
  const running = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const race = {
    id: 'race',
    kind: 'inParallel',
    mode: 'race',
    paths: [
      {
        id: 'late',
        kind: 'callModel',
        context: 'reviewer',
      },
      {
        id: 'first',
        kind: 'callModel',
      },
    ],
  } as const;
  const scoped: ContextLayer = {
    id: 'scoped',
    slot: 101,
    scope: 'execution',
    hooks: {},
  };
  const readResult = {
    id: 'read',
    kind: 'compute',
    expr: "$exists($steps.late) ? $steps.late : 'winner'",
  } as const;
  const harness = new AgentHarness({
    name: 'race',
    params: {},
    agentGraph: workflow({
      id: 'race',
      layers: new Map([
        [
          scoped.id,
          scoped,
        ],
      ]),
      document: {
        version: 1,
        root:
          mode === 'scoped step'
            ? {
                id: 'scope',
                kind: 'withContext',
                layers: [
                  scoped.id,
                ],
                child: race,
              }
            : mode === 'workflow result'
              ? {
                  id: 'main',
                  kind: 'sequence',
                  steps: [
                    race,
                    readResult,
                  ],
                }
              : race,
      },
    }),
    contextLayers: [
      history(),
      {
        id: 'slow',
        scope: 'execution',
        slot: 100,
        hooks: {
          async init({ ctx }) {
            if (mode === 'initializer' && ctx.contextNamespace) {
              running.resolve();
              await release.promise;
            }
            return {
              state: ctx.contextNamespace,
            };
          },
        },
      },
    ],
    environment: {
      storage: {
        adapter,
      },
    },
    hooks: {
      async beforeStep(step) {
        if (step.id === 'first') {
          await running.promise;
        }
        if (step.id === 'read') {
          release.resolve();
          await Bun.sleep(10);
        }
      },
      async afterStep(step) {
        if (mode !== 'initializer' && step.id === 'late') {
          running.resolve();
          await release.promise;
        }
      },
    },
    _testCallModel: async () =>
      textOnlyResponse(mode !== 'initializer' && ++calls === 1 ? 'unfinished draft' : 'winner'),
  });
  try {
    await harness.execute('input', {
      threadId: 'review',
    });
    const state = await Promise.race([
      harness.waitForIdle().then(() => 'idle'),
      Bun.sleep(1000).then(() => 'waiting'),
    ]);
    expect(state).toBe('idle');
    const result = await harness.getAgentResponse({
      threadId: 'review',
    });
    expect(result.text).toBe('winner');
    expect(JSON.stringify(result.items)).not.toContain('unfinished draft');
    const saved = JSON.stringify(await adapter.get('session:review'));
    expect(saved).toContain('winner');
    expect(saved).not.toContain('unfinished draft');
  } finally {
    release.resolve();
    await harness.close();
  }
});

it('keeps a scoped named layer alive across overlapping withContext branches', async () => {
  const secondCall = Promise.withResolvers<void>();
  const firstDispose = Promise.withResolvers<void>();
  const states: number[] = [];
  let calls = 0;
  let disposals = 0;
  const layer = {
    id: 'overlap',
    slot: 10,
    scope: 'execution',
    hooks: {
      async init() {
        return {
          state: 0,
        };
      },
      async store({ state }) {
        states.push(state);
        return {
          state: state + 1,
        };
      },
      async dispose() {
        if (++disposals === 1) {
          await secondCall.promise;
          firstDispose.resolve();
        }
      },
    },
  } satisfies ContextLayer<number>;
  const harness = new AgentHarness({
    name: 'overlap',
    params: {},
    agentGraph: workflow({
      id: 'overlap',
      layers: new Map([
        [
          layer.id,
          layer,
        ],
      ]),
      document: {
        version: 1,
        root: {
          id: 'parallel',
          kind: 'inParallel',
          mode: 'all',
          paths: [
            'one',
            'two',
          ].map((id) => ({
            id,
            kind: 'withContext',
            layers: [
              layer.id,
            ],
            child: {
              id: `${id}-model`,
              kind: 'callModel',
              context: 'reviewer',
            },
          })),
        },
      },
    }),
    _testCallModel: async () => {
      if (++calls === 2) {
        secondCall.resolve();
        await firstDispose.promise;
      }
      return textOnlyResponse('answer');
    },
  });
  try {
    await harness.execute('input');
    await harness.getAgentResponse();
    expect(states).toEqual([
      0,
      1,
    ]);
    expect(disposals).toBe(3);
  } finally {
    await harness.close();
  }
});

it.each([
  [
    'incremented',
    1,
  ],
  [
    'cleared',
    undefined,
  ],
  [
    'closed scope',
    1,
  ],
] as const)('restores an isolated child layer after a cut (%s)', async (caseName, nextState) => {
  const scoped = caseName === 'closed scope';
  const disk = createInMemoryStorage({
    swap: true,
  });
  const committing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const storage: StorageAdapter = {
    ...disk,
    async swapGuarded(write) {
      if (
        !scoped &&
        write.key.includes(':ledger:') &&
        z
          .object({
            stepId: z.literal('first'),
          })
          .safeParse(write.next).success
      ) {
        committing.resolve();
        await resume.promise;
      }
      return (await disk.swapGuarded?.(write)) ?? false;
    },
  };
  let cut = true;
  const prompts: string[] = [];
  const raw: (number | null)[] = [];
  let initStorage: ScopedStorage | undefined;
  let writer: ScopedStorage | undefined;
  const layer = {
    id: '__proto__',
    scope: scoped ? 'thread' : 'execution',
    slot: 100,
    hooks: {
      async init({ ctx, storage }) {
        if (ctx.contextNamespace !== undefined && !scoped) {
          initStorage = storage;
          await storage.set('raw', 0);
        }
        return {
          state: (await storage.get<number>('state')) ?? 0,
        };
      },
      async recall({ ctx, state }) {
        if (!scoped && ctx.layerStorage) {
          if (!initStorage) {
            throw new Error('Expected child init storage');
          }
          await expect(initStorage.set('raw', -1)).rejects.toThrow('no longer holds');
          writer = ctx.layerStorage;
          const value = await ctx.layerStorage.get<number>('raw');
          raw.push(value);
          await ctx.layerStorage.set('raw', (value ?? 0) + 1);
        }
        return `Child counter: ${state}`;
      },
      async store() {
        return {
          state: nextState,
        };
      },
    },
  } satisfies ContextLayer<number | undefined>;
  function modelStep(id: string) {
    const child = {
      id,
      kind: 'callModel',
      context: 'reviewer',
    } as const;
    return scoped
      ? ({
          id: `${id}-scope`,
          kind: 'withContext',
          layers: [
            layer.id,
          ],
          child,
        } as const)
      : child;
  }
  const open = () =>
    new AgentHarness({
      name: 'spawn-resume',
      params: {
        finish() {
          if (cut) {
            throw new Error('child cut');
          }
          return '';
        },
      },
      agentGraph: workflow({
        id: 'spawn-resume',
        layers: new Map([
          [
            layer.id,
            layer,
          ],
        ]),
        document: {
          version: 1,
          root: {
            id: 'spawn',
            kind: 'spawn',
            child: {
              id: 'body',
              kind: 'sequence',
              steps: [
                modelStep('first'),
                {
                  id: 'cut',
                  kind: 'runCode',
                  fromParams: {
                    execute: 'finish',
                  },
                },
                modelStep('second'),
              ],
            },
          },
        },
      }),
      contextLayers: [
        history(),
        ...(scoped
          ? []
          : [
              layer,
            ]),
      ],
      environment: {
        storage: {
          adapter: storage,
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse(`child-${prompts.length}`);
      },
    });
  const scope = {
    messageId: 'same',
  };
  const first = open();
  const second = open();
  try {
    await first.execute('input', scope);
    if (!scoped) {
      await committing.promise;
      if (!writer) {
        throw new Error('Expected child writer storage');
      }
      await expect(writer.set('raw', 99)).rejects.toThrow('no longer holds');
      resume.resolve();
    }
    await expect(first.getAgentResponse()).rejects.toThrow('child cut');
    await first.close();
    cut = false;
    await second.execute('input', scope);
    expect((await second.getAgentResponse()).text).toBe('child-2');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('child-1');
    expect(prompts[1]).toContain(`Child counter: ${nextState}`);
    if (!scoped) {
      expect(raw).toEqual([
        0,
        1,
      ]);
    }
  } finally {
    resume.resolve();
    await first.close();
    await second.close();
  }
});

it('forgets cached recalls and prompt pins for a named thread', async () => {
  const prompts: string[] = [];
  let note = 'old note';
  const harness = new AgentHarness({
    name: 'forget',
    params: {},
    agentGraph: workflow({
      id: 'forget',
      document: {
        version: 1,
        root: {
          id: 'review',
          kind: 'callModel',
          context: 'reviewer',
        },
      },
    }),
    contextLayers: [
      {
        id: 'note',
        slot: 100,
        scope: 'thread',
        recallMode: 'eventual',
        hooks: {
          async recall() {
            return note;
          },
        },
      },
    ],
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('done');
    },
  });
  const scope = {
    threadId: 'named',
  };
  try {
    await harness.execute('first', scope);
    await harness.getAgentResponse(scope);
    await harness.forget(scope);
    note = 'new note';
    await harness.execute('second', scope);
    await harness.getAgentResponse(scope);
    expect(prompts[0]).toContain('old note');
    expect(prompts[1]).toContain('new note');
    expect(prompts[1]).not.toContain('old note');
  } finally {
    await harness.close();
  }
});

it('drops restored layer state when the opener replays inside its closing scope', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const prompts: string[] = [];
  let cut = true;
  const names = [
    'first',
    'second',
  ];
  const layers = new Map(
    names.map((name) => [
      name,
      {
        id: 'scoped',
        slot: 100,
        scope: 'execution',
        hooks: {
          async init() {
            return {
              state: name,
            };
          },
          async recall({ state }) {
            return `State: ${state}`;
          },
        },
      } satisfies ContextLayer<string>,
    ]),
  );
  const open = () =>
    new AgentHarness({
      name: 'closed-scope',
      params: {},
      agentGraph: workflow({
        id: 'closed-scope',
        layers,
        document: {
          version: 1,
          root: {
            id: 'turn',
            kind: 'sequence',
            steps: names.map((name) => ({
              id: `scope-${name}`,
              kind: 'withContext',
              layers: [
                name,
              ],
              child: {
                id: name,
                kind: 'callModel',
                context: 'reviewer',
              },
            })),
          },
        },
      }),
      hooks: {
        async afterStep(step) {
          if (step.id === 'scope-first' && cut) {
            throw new Error('cut after scope closed');
          }
        },
      },
      environment: {
        storage: {
          adapter: storage,
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse('answer');
      },
    });
  const scope = {
    messageId: 'same',
  };
  const first = open();
  const second = open();
  try {
    await first.execute('input', scope);
    await expect(first.getAgentResponse()).rejects.toThrow('cut after scope closed');
    await first.close();
    cut = false;
    await second.execute('input', scope);
    await second.getAgentResponse();
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('State: first');
    expect(prompts[1]).toContain('State: second');
    expect(prompts[1]).not.toContain('State: first');
  } finally {
    await first.close();
    await second.close();
  }
});

it('removes named pins from every branch that used a closed withContext scope', async () => {
  const prompts: string[] = [];
  const layer = {
    id: 'anchor',
    slot: 100,
    scope: 'execution',
    placement: 'anchor',
    hooks: {
      async recall() {
        return 'scoped data';
      },
    },
  } satisfies ContextLayer;
  const model = (id: string) =>
    ({
      id,
      kind: 'callModel',
      context: 'reviewer',
    }) as const;
  const harness = new AgentHarness({
    name: 'scoped-pins',
    params: {},
    contextCache: {
      enabled: true,
      minCachedTokens: 1,
    },
    agentGraph: workflow({
      id: 'scoped-pins',
      layers: new Map([
        [
          layer.id,
          layer,
        ],
      ]),
      document: {
        version: 1,
        root: {
          id: 'turn',
          kind: 'sequence',
          steps: [
            {
              id: 'scope',
              kind: 'withContext',
              layers: [
                layer.id,
              ],
              child: {
                id: 'body',
                kind: 'sequence',
                steps: [
                  model('first'),
                  {
                    id: 'fork',
                    kind: 'inParallel',
                    mode: 'all',
                    paths: [
                      model('second'),
                    ],
                  },
                ],
              },
            },
            model('outside'),
          ],
        },
      },
    }),
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('answer');
    },
  });
  try {
    await harness.execute('input');
    await harness.getAgentResponse();
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain('scoped data');
    expect(prompts[1]).toContain('scoped data');
    expect(prompts[2]).not.toContain('scoped data');
  } finally {
    await harness.close();
  }
});

it('ends a scoped layer independently of other names using the same layer', async () => {
  const done = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const layer = (value: string): ContextLayer<string> => ({
    id: 'scoped',
    scope: 'execution',
    slot: 100,
    hooks: {
      async init() {
        return {
          state: value,
        };
      },
      async recall({ state }) {
        return state;
      },
    },
  });
  const scoped = (id: string, name: string, definition: string) =>
    ({
      id,
      kind: 'withContext',
      layers: [
        definition,
      ],
      child: {
        id: `${id}-model`,
        kind: 'callModel',
        instructions: id,
        context: name,
      },
    }) as const;
  const harness = new AgentHarness({
    name: 'independent-scopes',
    params: {},
    agentGraph: workflow({
      id: 'independent-scopes',
      layers: new Map([
        [
          'a',
          layer('state A'),
        ],
        [
          'b',
          layer('state B'),
        ],
      ]),
      document: {
        version: 1,
        root: {
          id: 'fork',
          kind: 'inParallel',
          mode: 'all',
          paths: [
            scoped('right-hold', 'right', 'a'),
            {
              id: 'left',
              kind: 'sequence',
              steps: [
                scoped('left-first', 'left', 'a'),
                scoped('left-second', 'left', 'b'),
              ],
            },
          ],
        },
      },
    }),
    _testCallModel: async ({ items, instructions }) => {
      const prompt = `${instructions} ${JSON.stringify(items)}`;
      prompts.push(prompt);
      if (prompt.includes('right-hold')) {
        await Promise.race([
          done.promise,
          Bun.sleep(200),
        ]);
      } else if (prompt.includes('left-second')) {
        done.resolve();
      }
      return textOnlyResponse('answer');
    },
  });
  try {
    await harness.execute('input');
    await harness.getAgentResponse();
    const second = prompts.find((prompt) => prompt.includes('left-second'));
    expect(second).toContain('state B');
    expect(second).not.toContain('state A');
  } finally {
    done.resolve();
    await harness.close();
  }
});

it.each([
  'thread',
  'execution',
] as const)('recovers completed named %s state when a checkpoint lags', async (layerScope) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const staged = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const replaced = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const prompts: string[] = [];
  let now = 100;
  let stalled = false;
  const adapter = {
    ...disk,
    async swapGuarded<T>(write: Parameters<NonNullable<typeof disk.swapGuarded<T>>>[0]) {
      const saved = write.next;
      if (
        !stalled &&
        write.key.endsWith(':snapshot') &&
        saved &&
        typeof saved === 'object' &&
        'layerNamespaces' in saved &&
        JSON.stringify(saved.layerNamespaces).includes('"state":2')
      ) {
        stalled = true;
        staged.resolve(write.key);
        await release.promise;
      }
      return (await disk.swapGuarded?.(write)) ?? false;
    },
  };
  const graph = workflow({
    id: 'fence-checkpoint',
    document: {
      version: 1,
      root: {
        id: 'turn',
        kind: 'sequence',
        steps: [
          {
            id: 'one',
            kind: 'callModel',
            context: 'reviewer',
          },
          {
            id: 'two',
            kind: 'callModel',
            context: 'reviewer',
          },
          {
            id: 'three',
            kind: 'callModel',
            context: 'reviewer',
          },
          {
            id: 'finish',
            kind: 'runCode',
            fromParams: {
              execute: 'finish',
            },
          },
        ],
      },
    },
  });
  const open = (value: string, end: () => Promise<string>) =>
    new AgentHarness({
      name: 'fenced',
      params: {
        finish: end,
      },
      agentGraph: graph,
      contextLayers: [
        {
          id: 'review',
          slot: 100,
          scope: layerScope,
          hooks: {
            async init({ storage }) {
              return {
                state: (await storage.get<number>('state')) ?? 0,
              };
            },
            async recall({ state }) {
              return `Visits: ${state}`;
            },
            async store({ state }) {
              return {
                state: Number(state) + 1,
              };
            },
          },
        },
      ],
      environment: {
        storage: {
          adapter,
          lease: {
            now: () => now,
          },
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse(value);
      },
    });
  const first = open('older', async () => '');
  const second = open('replacement', async () => {
    replaced.resolve();
    await finish.promise;
    return '';
  });
  const scope = {
    threadId: 'review',
    messageId: 'same',
  };
  try {
    await first.execute('input', scope);
    const firstEnd = first.getAgentResponse(scope).catch((error: unknown) => error);
    const key = await staged.promise;
    now += 60_000;
    await second.execute('input', scope);
    await replaced.promise;
    const snapshot = await disk.get(key);
    expect(snapshot).toMatchObject({
      layerNamespaces: {
        ':reviewer': [
          [
            'review',
            {
              state: 3,
            },
          ],
        ],
      },
    });
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain('Visits: 2');
    release.resolve();
    await firstEnd;
    expect(await disk.get(key)).toEqual(snapshot);
  } finally {
    release.resolve();
    finish.resolve();
    await second.waitForIdle();
    await first.close();
    await second.close();
  }
});

it('checks durable named storage before running earlier workflow steps', async () => {
  let calls = 0;
  const harness = new AgentHarness({
    name: 'named-preflight',
    params: {
      effect() {
        calls += 1;
        return '';
      },
    },
    agentGraph: workflow({
      id: 'preflight',
      document: {
        version: 1,
        root: {
          id: 'turn',
          kind: 'sequence',
          steps: [
            {
              id: 'effect',
              kind: 'runCode',
              fromParams: {
                execute: 'effect',
              },
            },
            {
              id: 'review',
              kind: 'callModel',
              context: 'reviewer',
            },
          ],
        },
      },
    }),
    environment: {
      storage: {
        adapter: {
          ...createInMemoryStorage({
            swap: true,
          }),
          swapGuarded: undefined,
        },
      },
    },
  });
  try {
    await harness.execute('input');
    await expect(harness.getAgentResponse()).rejects.toMatchObject({
      code: 'WORKFLOW_VALIDATION_FAILED',
    });
    expect(calls).toBe(0);
  } finally {
    await harness.close();
  }
});

it('checkpoints only named state from completed steps in parallel paths', async () => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const rightRan = Promise.withResolvers<void>();
  const leftRan = Promise.withResolvers<void>();
  const leftSaved = Promise.withResolvers<void>();
  const prompts: string[] = [];
  let leftRecorded = false;
  let cut = true;
  const storage = {
    ...disk,
    async swapGuarded<T>(write: Parameters<NonNullable<typeof disk.swapGuarded<T>>>[0]) {
      const accepted = (await disk.swapGuarded?.(write)) ?? false;
      if (
        accepted &&
        write.key.includes(':ledger:') &&
        JSON.stringify(write.next).includes('"stepId":"left"')
      ) {
        leftRecorded = true;
      }
      if (accepted && leftRecorded && write.key.endsWith(':snapshot')) {
        leftSaved.resolve();
      }
      return accepted;
    },
  };
  const graph = workflow({
    id: 'parallel-state',
    document: {
      version: 1,
      root: {
        id: 'fork',
        kind: 'inParallel',
        mode: 'all',
        paths: [
          {
            id: 'left',
            kind: 'sequence',
            steps: [
              {
                id: 'first',
                kind: 'callModel',
                context: 'reviewer',
              },
              {
                id: 'barrier',
                kind: 'runCode',
                fromParams: {
                  execute: 'leftBarrier',
                },
              },
            ],
          },
          {
            id: 'right',
            kind: 'sequence',
            steps: [
              {
                id: 'right-barrier',
                kind: 'runCode',
                fromParams: {
                  execute: 'rightBarrier',
                },
              },
              {
                id: 'second',
                kind: 'callModel',
                context: 'reviewer',
              },
            ],
          },
        ],
      },
    },
  });
  const open = () =>
    new AgentHarness({
      name: 'parallel-state',
      params: {
        async leftBarrier() {
          await rightRan.promise;
          return '';
        },
        async rightBarrier() {
          await leftRan.promise;
          return '';
        },
      },
      agentGraph: graph,
      contextLayers: [
        {
          id: 'count',
          slot: 100,
          scope: 'execution',
          hooks: {
            async init() {
              return {
                state: 0,
              };
            },
            async recall({ state }) {
              return `Visits: ${state}`;
            },
            async store({ state }) {
              return {
                state: Number(state) + 1,
              };
            },
          },
        },
      ],
      hooks: {
        async afterStep(step) {
          if (step.id === 'first') {
            leftRan.resolve();
          }
          if (step.id === 'second' && cut) {
            rightRan.resolve();
            await leftSaved.promise;
            throw new Error('cut after sibling checkpoint');
          }
        },
      },
      environment: {
        storage: {
          adapter: storage,
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse('answer');
      },
    });
  const scope = {
    messageId: 'same',
  };
  const first = open();
  const second = open();
  try {
    await first.execute('input', scope);
    await expect(first.getAgentResponse()).rejects.toThrow('partial failure');
    await first.close();
    cut = false;
    await second.execute('input', scope);
    await second.getAgentResponse();
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain('Visits: 1');
    expect(prompts[2]).not.toContain('Visits: 2');
  } finally {
    rightRan.resolve();
    leftRan.resolve();
    leftSaved.resolve();
    await first.close();
    await second.close();
  }
});

it('publishes leased thread layer state only after its named step succeeds', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const prompts: string[] = [];
  let fail = true;
  const graph = workflow({
    id: 'named-write',
    document: {
      version: 1,
      root: {
        id: 'review',
        kind: 'callModel',
        context: 'reviewer',
      },
    },
  });
  const open = () =>
    new AgentHarness({
      name: 'named-write',
      params: {},
      agentGraph: graph,
      contextLayers: [
        {
          id: 'count',
          slot: 100,
          scope: 'thread',
          hooks: {
            async init({ storage }) {
              return {
                state: (await storage.get<number>('state')) ?? 0,
              };
            },
            async recall({ state }) {
              return `Visits: ${state}`;
            },
            async store({ state }) {
              return {
                state: Number(state) + 1,
              };
            },
          },
        },
      ],
      hooks: {
        async afterStep(step) {
          if (step.id === 'review' && fail) {
            throw new Error('step failed after store');
          }
        },
      },
      environment: {
        storage: {
          adapter: storage,
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse('answer');
      },
    });
  const first = open();
  const second = open();
  try {
    await first.execute('first', {
      messageId: 'lost',
    });
    await expect(first.getAgentResponse()).rejects.toThrow('step failed after store');
    await first.close();
    expect(await storage.list('layer-contexts/')).toEqual([]);
    fail = false;
    await second.execute('second', {
      messageId: 'another',
    });
    await second.getAgentResponse();
    expect(prompts[1]).toContain('Visits: 0');
  } finally {
    await first.close();
    await second.close();
  }
});

it('does not replay a wrapper whose named child fell outside ledger retention', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const model = (id: string) =>
    ({
      id,
      kind: 'callModel',
      context: 'reviewer',
    }) as const;
  const prompts: string[] = [];
  let cut = true;
  const graph = workflow({
    id: 'bounded',
    document: {
      version: 1,
      root: {
        id: 'turn',
        kind: 'sequence',
        steps: [
          {
            id: 'wrapper',
            kind: 'sequence',
            steps: [
              model('first'),
            ],
          },
          {
            id: 'cut',
            kind: 'runCode',
            fromParams: {
              execute: 'finish',
            },
          },
          model('second'),
        ],
      },
    },
  });
  const layer = {
    id: 'count',
    slot: 100,
    scope: 'execution',
    hooks: {
      async init() {
        return {
          state: {
            count: 0,
            padding: '',
          },
        };
      },
      async recall({ state }) {
        return `Visits: ${state.count}`;
      },
      async store({ state }) {
        return {
          state: {
            count: state.count + 1,
            padding: 'x'.repeat(4096),
          },
        };
      },
    },
  } satisfies ContextLayer<{
    count: number;
    padding: string;
  }>;
  const open = () =>
    new AgentHarness({
      name: 'bounded',
      params: {
        finish() {
          if (cut) {
            throw new Error('cut after wrapper');
          }
          return '';
        },
      },
      agentGraph: graph,
      contextLayers: [
        layer,
      ],
      environment: {
        storage: {
          adapter: storage,
          stepLedgerRetention: {
            maxEntryBytes: 1024,
          },
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse('answer');
      },
    });
  const scope = {
    messageId: 'same',
  };
  const first = open();
  const second = open();
  try {
    await first.execute('input', scope);
    await expect(first.getAgentResponse()).rejects.toThrow('cut after wrapper');
    await first.close();
    cut = false;
    await second.execute('input', scope);
    await second.getAgentResponse();
    expect(prompts.at(-1)).toContain('Visits: 1');
  } finally {
    await first.close();
    await second.close();
  }
});

it.each([
  'durable',
  'memory',
] as const)('lets a settled sibling see only accepted named state (%s)', async (mode) => {
  const durable = mode === 'durable';
  const member = {
    count: 0,
  };
  const key = {
    id: 'counter',
  };
  class Counter {
    constructor(readonly count: number) {}

    read() {
      return this.count;
    }
  }
  function visits(state: unknown): number {
    if (state instanceof Map) {
      const counter = state.get(key);
      const entries = state.get('visits');
      return counter instanceof Counter && entries instanceof Set && entries.has(member)
        ? member.count + counter.read()
        : -1;
    }
    return durable ? Number(state) : -1;
  }
  const prompts: string[] = [];
  let recallStorage: ScopedStorage | undefined;
  const harness = new AgentHarness({
    name: 'settled',
    params: {},
    agentGraph: workflow({
      id: 'settled',
      document: {
        version: 1,
        root: {
          id: 'fork',
          kind: 'inParallel',
          mode: 'settle',
          paths: [
            'failed',
            'saved',
          ].map((id) => ({
            id,
            kind: 'callModel',
            context: 'reviewer',
          })),
        },
      },
    }),
    contextLayers: [
      {
        id: 'count',
        slot: 100,
        scope: 'thread',
        hooks: {
          async init() {
            return {
              state: durable
                ? 0
                : new Map<string | typeof key, Set<typeof member> | Counter>([
                    [
                      'visits',
                      new Set([
                        member,
                      ]),
                    ],
                    [
                      key,
                      new Counter(0),
                    ],
                  ]),
            };
          },
          async recall({ state }) {
            return `Visits: ${visits(state)}`;
          },
          async store({ state }) {
            const next = visits(state) + 1;
            if (state instanceof Map) {
              const first = state.get('visits').values().next().value;
              first.count = next;
              return {
                state,
              };
            }
            return {
              state: next,
            };
          },
        },
      },
      {
        id: 'recall',
        slot: 100,
        scope: 'thread',
        recallMode: 'eventual',
        placement: 'anchor',
        provides: {
          write: {
            kind: 'function',
            description: 'Set the recall count.',
            input: z.number(),
            output: z.number(),
            async execute(input, _state, ctx) {
              await (ctx.layerStorage ?? recallStorage)?.set('visits', 2);
              return {
                state: input,
                result: input,
              };
            },
          },
        },
        hooks: {
          async init({ storage }) {
            recallStorage = storage;
            return {
              state: 0,
            };
          },
          async recall({ state }) {
            const saved = await recallStorage?.get<number>('visits');
            return `Cached visits: ${state}, saved visits: ${saved ?? 0}`;
          },
        },
      },
    ],
    hooks: {
      async beforeStep(step, ctx) {
        if (step.id === 'failed') {
          const write = ctx.context.recall?.write;
          if (typeof write !== 'function') {
            throw new Error('Expected a recall writer');
          }
          await write(1);
        }
      },
      async afterStep(step) {
        if (step.id === 'failed') {
          throw new Error('after model');
        }
      },
    },
    ...(durable && {
      environment: {
        storage: {
          adapter: createInMemoryStorage({
            swap: true,
          }),
        },
      },
    }),
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse(`answer-${prompts.length}`);
    },
  });
  try {
    await harness.execute('input');
    const result = await harness.getAgentResponse();
    expect(prompts[1]).toContain('Visits: 0');
    expect(prompts[0]).toContain('Cached visits: 1');
    expect(prompts[1]).toContain('Cached visits: 0, saved visits: 2');
    expect(prompts[1]).not.toContain('answer-1');
    expect(JSON.stringify(result.items)).not.toContain('answer-1');
    expect(JSON.stringify(result.items)).toContain('answer-2');
  } finally {
    await harness.close();
  }
});

it('loads accepted named items and state before a fresh sibling when checkpoints lag', async () => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  let cut = true;
  const prompts: string[] = [];
  const adapter = {
    ...disk,
    async swapGuarded<T>(write: Parameters<NonNullable<typeof disk.swapGuarded<T>>>[0]) {
      const value = write.next;
      if (
        cut &&
        write.key.endsWith(':snapshot') &&
        value &&
        typeof value === 'object' &&
        'layerNamespaces' in value &&
        JSON.stringify(value.layerNamespaces).includes('"state":1')
      ) {
        throw new Error('checkpoint stalled');
      }
      return (await disk.swapGuarded?.(write)) ?? false;
    },
  };
  const model = (id: string) =>
    ({
      id,
      kind: 'callModel',
      context: 'reviewer',
    }) as const;
  const graph = workflow({
    id: 'lagged-sibling',
    document: {
      version: 1,
      root: {
        id: 'fork',
        kind: 'inParallel',
        mode: 'settle',
        paths: [
          model('fresh'),
          {
            id: 'replay',
            kind: 'sequence',
            steps: [
              model('accepted'),
            ],
          },
        ],
      },
    },
  });
  const open = () =>
    new AgentHarness({
      name: 'lagged-sibling',
      params: {},
      agentGraph: graph,
      contextLayers: [
        history(),
        {
          id: 'count',
          slot: 100,
          scope: 'execution',
          hooks: {
            async init() {
              return {
                state: 0,
              };
            },
            async recall({ state }) {
              return `Visits: ${state}`;
            },
            async store({ state }) {
              return {
                state: Number(state) + 1,
              };
            },
          },
        },
      ],
      hooks: {
        async beforeStep(step) {
          if (cut && step.id === 'fresh') {
            throw new Error('fresh step could not run');
          }
        },
        async afterStep(step) {
          if (cut && step.id === 'fork') {
            throw new Error('cut after accepted branch');
          }
        },
      },
      environment: {
        storage: {
          adapter,
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse(`answer-${prompts.length}`);
      },
    });
  const scope = {
    messageId: 'same',
  };
  const first = open();
  const second = open();
  try {
    await first.execute('input', scope);
    await expect(first.getAgentResponse()).rejects.toThrow('cut after accepted branch');
    await first.close();
    cut = false;
    await second.execute('input', scope);
    const result = await second.getAgentResponse();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Visits: 1');
    expect(prompts[1]).toContain('answer-1');
    const items = JSON.stringify(result.items);
    expect(items.match(/answer-1/g)).toHaveLength(1);
    expect(items.indexOf('answer-1')).toBeLessThan(items.indexOf('answer-2'));
  } finally {
    await first.close();
    await second.close();
  }
});

it.each([
  undefined,
  'reviewer',
])('does not leave the scope override state in the baseline (%s)', async (context) => {
  const prompts: string[] = [];
  const layer = (title: string) => ({
    id: 'same',
    slot: 100,
    scope: 'execution' as const,
    hooks: {
      async init() {
        return {
          state: title,
        };
      },
      async recall({ state }: { state: unknown }) {
        return title + ' sees ' + state;
      },
    },
  });
  const base = layer('base');
  const override = layer('override');
  const harness = new AgentHarness({
    name: 'scope-override',
    params: {},
    contextLayers: [
      base,
    ],
    environment: {
      storage: {
        adapter: createInMemoryStorage({
          swap: true,
        }),
      },
    },
    agentGraph: workflow({
      id: 'override',
      layers: new Map([
        [
          'same',
          override,
        ],
      ]),
      document: {
        version: 1,
        root: {
          kind: 'sequence',
          id: 'root',
          steps: [
            {
              kind: 'withContext',
              id: 'over',
              layers: [
                'same',
              ],
              child: {
                kind: 'callModel',
                id: 'first',
                context,
              },
            },
            {
              kind: 'callModel',
              id: 'second',
              context,
            },
          ],
        },
      },
    }),
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('answer');
    },
  });
  try {
    await harness.execute('input');
    await harness.getAgentResponse();
    expect(prompts[1]).toContain('base sees base');
  } finally {
    await harness.close();
  }
});

it.each([
  'in flight',
  'starts late',
])('fences a scoped write from a cancelled branch (%s)', async (mode) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const staged = Promise.withResolvers<void>();
  const allow = Promise.withResolvers<void>();
  let initial: ScopedStorage | undefined;
  let writer: ScopedStorage | undefined;
  let late: Promise<unknown> | undefined;
  let read: unknown;
  const adapter: StorageAdapter = {
    ...disk,
    async swapGuarded(write) {
      if (
        write.key.startsWith('layer-contexts/') &&
        JSON.stringify(write.next).includes('stale note')
      ) {
        staged.resolve();
        await allow.promise;
      }
      return (await disk.swapGuarded?.(write)) ?? false;
    },
  };
  const harness = new AgentHarness({
    name: 'scope-write',
    params: {},
    contextLayers: [
      {
        id: 'notes',
        slot: 100,
        scope: 'thread',
        provides: {
          capture: {
            kind: 'function',
            description: 'Capture the current writer.',
            input: z.void(),
            output: z.void(),
            async execute(_input, _state, ctx) {
              writer = ctx.layerStorage;
              return {
                result: undefined,
              };
            },
          },
        },
        hooks: {
          async init({ storage }) {
            initial = storage;
            return {
              state: 0,
            };
          },
        },
      },
    ],
    environment: {
      storage: {
        adapter,
      },
    },
    agentGraph: workflow({
      id: 'scope',
      document: {
        version: 1,
        root: {
          id: 'root',
          kind: 'inParallel',
          mode: 'settle',
          paths: [
            {
              id: 'cancelled',
              kind: 'callModel',
              context: 'reviewer',
            },
            {
              id: 'successor',
              kind: 'callModel',
              context: 'reviewer',
            },
          ],
        },
      },
    }),
    hooks: {
      async beforeStep(step, ctx) {
        if (step.id === 'cancelled') {
          const capture = ctx.context.notes?.capture;
          if (typeof capture !== 'function' || !initial) {
            throw new Error('Expected a layer storage handle');
          }
          await expect(initial.set('note', 'closed init')).rejects.toThrow('no longer holds');
          await capture(undefined);
          const current = writer;
          if (!current) {
            throw new Error('Expected a writer-bound handle');
          }
          const start = mode === 'starts late' ? allow.promise : Promise.resolve();
          late = start
            .then(() => current.set('note', 'stale note'))
            .catch((error: unknown) => error);
          if (mode === 'in flight') {
            await staged.promise;
          }
          ctx.abort('cancelled');
        }
        if (step.id === 'successor') {
          allow.resolve();
          await late;
          read = await initial?.get('note');
        }
      },
    },
    _testCallModel: async () => textOnlyResponse('answer'),
  });
  try {
    await harness.execute('input');
    await harness.getAgentResponse();
    expect(read).toBeNull();
  } finally {
    allow.resolve();
    await harness.close();
  }
});

it('does not duplicate a named reply when pruning the child receipt was interrupted', async () => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  let cut = true;
  let missed = false;
  const adapter = {
    ...disk,
    async delete(key: string) {
      const entry = key.includes(':ledger:')
        ? await disk.get<{
            stepId: string;
          }>(key)
        : undefined;
      if (cut && entry?.stepId === 'model') {
        missed = true;
        throw new Error('storage unavailable while pruning the child receipt');
      }
      await disk.delete(key);
    },
  };
  const prompts: string[] = [];
  const model = callModel<ContextData, string, string>({
    id: 'model',
    context: 'reviewer',
  });
  const inner = runCode<ContextData, string, string>({
    id: 'inner',
    execute: (input, ctx) => ctx.harness.run(model, input, ctx),
  });
  const graph = runCode<ContextData, string, string>({
    id: 'outer',
    async execute(input, ctx) {
      const reply = await ctx.harness.run(inner, input, ctx);
      if (cut) {
        throw new Error('cut after the inner receipt');
      }
      return reply;
    },
  });
  const open = () =>
    new AgentHarness({
      name: 'duplicate',
      model: 'test-model',
      params: {},
      agentGraph: graph,
      contextLayers: [
        history(),
      ],
      environment: {
        storage: {
          adapter,
        },
      },
      _testCallModel: async ({ items }) => {
        prompts.push(JSON.stringify(items));
        return textOnlyResponse(cut ? 'single reply' : 'later reply');
      },
    });
  const scope = {
    threadId: 'thread',
    messageId: 'same',
  };
  const first = open();
  try {
    await first.execute('input', scope);
    await expect(first.getAgentResponse(scope)).rejects.toThrow('cut after the inner receipt');
    expect(missed).toBe(true);
  } finally {
    await first.close();
  }
  cut = false;
  const second = open();
  try {
    await second.execute('input', scope);
    expect((await second.getAgentResponse(scope)).text).toBe('single reply');
    expect(prompts).toHaveLength(1);
    await second.execute('new input', {
      ...scope,
      messageId: 'next',
    });
    await second.getAgentResponse(scope);
    expect(prompts[1]?.match(/single reply/g)).toHaveLength(1);
  } finally {
    await second.close();
  }
});

it('finds init storage from later same-name branches', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const read: (number | null | undefined)[] = [];
  const escaped: {
    count: number;
  }[] = [];
  const harness = new AgentHarness({
    name: 'review',
    model: 'test',
    params: {},
    agentGraph: workflow({
      id: 'flow',
      document: {
        version: 1,
        root: {
          id: 'fork',
          kind: 'inParallel',
          mode: 'settle',
          paths: [
            {
              id: 'lookup1',
              kind: 'callModel',
              context: 'reviewer',
            },
            {
              id: 'lookup2',
              kind: 'callModel',
              context: 'reviewer',
            },
          ],
        },
      },
    }),
    environment: {
      storage: {
        adapter: storage,
      },
    },
    contextLayers: [
      {
        id: 'global-secrets',
        slot: 99,
        scope: 'global',
        hooks: {
          async init({ storage }) {
            await storage.set('secret', 'global raw secret');
            return {
              state: null,
            };
          },
        },
      },
      {
        id: 'count',
        slot: 100,
        scope: 'execution',
        hooks: {
          async init({ storage }) {
            await storage.set('number', {
              count: 1,
            });
            return {
              state: null,
            };
          },
          async recall({ ctx }) {
            const scoped = ctx.layerStorage;
            if (!scoped) {
              throw new Error('Expected named writer storage');
            }
            for (const value of escaped) {
              value.count = -1;
            }
            expect(await scoped?.get('secret')).toBeNull();
            const value = await scoped.get<{
              count: number;
            }>('number');
            read.push(value?.count);
            const next = {
              count: (value?.count ?? 0) + 1,
            };
            await scoped.set('number', next);
            const single = await scoped.get<{
              count: number;
            }>('number');
            const batch = (
              await scoped.getMany<{
                count: number;
              }>([
                'number',
              ])
            ).get('number');
            if (single && batch) {
              escaped.push(next, single, batch);
            }
            return null;
          },
        },
      },
    ],
    _testCallModel: async () => textOnlyResponse('ok'),
  });
  try {
    await harness.execute('input', {
      threadId: 'thread-a',
    });
    await harness.getAgentResponse({
      threadId: 'thread-a',
    });
    expect(escaped).toHaveLength(6);
    expect(read).toEqual([
      1,
      2,
    ]);
  } finally {
    await harness.close();
  }
});

it('initializes a scoped layer again after the first named branch fails', async () => {
  let attempts = 0;
  const prompts: string[] = [];
  const flaky = {
    id: 'flaky',
    slot: 100,
    scope: 'execution',
    hooks: {
      async init({ ctx }) {
        if (ctx.contextNamespace && ++attempts === 1) {
          throw new Error('temporarily failed');
        }
        return {
          state: 'initialized',
        };
      },
      async recall({ state }) {
        return String(state);
      },
    },
  } satisfies ContextLayer;
  const harness = new AgentHarness({
    name: 'demo',
    params: {},
    model: 'test-model',
    contextLayers: [
      {
        id: 'base',
        slot: 101,
        scope: 'execution',
        hooks: {},
      },
    ],
    environment: {
      storage: {
        adapter: createInMemoryStorage({
          swap: true,
        }),
      },
    },
    agentGraph: workflow({
      id: 'demo',
      layers: new Map([
        [
          'flaky',
          flaky,
        ],
      ]),
      document: {
        version: 1,
        root: {
          kind: 'sequence',
          id: 'sequence',
          steps: [
            {
              kind: 'callModel',
              id: 'initial',
              context: 'reviewer',
            },
            {
              kind: 'withContext',
              id: 'wrapper',
              layers: [
                'flaky',
              ],
              child: {
                kind: 'inParallel',
                id: 'fork',
                mode: 'settle',
                paths: [
                  {
                    kind: 'callModel',
                    id: 'first',
                    context: 'reviewer',
                  },
                  {
                    kind: 'callModel',
                    id: 'second',
                    context: 'reviewer',
                  },
                ],
              },
            },
          ],
        },
      },
    }),
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('answer');
    },
  });
  try {
    await harness.execute('question');
    await harness.getAgentResponse();
    expect(attempts).toBe(2);
    expect(prompts.at(-1)).toContain('initialized');
  } finally {
    await harness.close();
  }
});

it.each([
  'blocked',
  'retry',
])('waits for the named baseline checkpoint (%s)', async (mode) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  let blocked = 0;
  let calls = 0;
  const adapter = {
    ...disk,
    async swapGuarded<T>(write: Parameters<NonNullable<typeof disk.swapGuarded<T>>>[0]) {
      if (
        (mode === 'blocked' || blocked === 0) &&
        write.key.endsWith(':snapshot') &&
        JSON.stringify(write.next).includes('"durable-baseline-value"')
      ) {
        blocked++;
        throw new Error('checkpoint stalled');
      }
      return (await disk.swapGuarded?.(write)) ?? false;
    },
  };
  const run = new AgentHarness({
    name: 'baseline',
    params: {},
    model: 'test-model',
    contextLayers: [
      {
        id: 'scope',
        scope: 'execution',
        slot: 100,
        hooks: {
          async init({ ctx }) {
            return {
              state: ctx.contextNamespace ? 'durable-baseline-value' : null,
            };
          },
        },
      },
    ],
    agentGraph: workflow({
      id: 'baseline',
      document: {
        version: 1,
        root: {
          kind: 'inParallel',
          mode: 'settle',
          id: 'fork',
          paths: [
            {
              kind: 'callModel',
              id: 'first',
              context: 'reviewer',
            },
            {
              kind: 'callModel',
              id: 'second',
              context: 'reviewer',
            },
          ],
        },
      },
    }),
    environment: {
      storage: {
        adapter,
      },
    },
    _testCallModel: async () => {
      calls++;
      return textOnlyResponse('ok');
    },
  });
  try {
    const scope = {
      threadId: 'review',
      messageId: 'baseline',
    };
    await run.execute('question', scope);
    expect(await run.getAgentResponse(scope)).toMatchObject({
      cut: {
        reason: 'ledger_write_failed',
      },
    });
    expect(blocked).toBeGreaterThan(0);
    expect(calls).toBe(0);
    if (mode === 'retry') {
      await run.waitForIdle();
      await run.execute('question', scope);
      await run.getAgentResponse(scope);
      expect(calls).toBe(2);
    }
  } finally {
    await run.close();
  }
});

it('drops a losing named writer’s cached recall before the next turn', async () => {
  const running = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const prompts: string[] = [];
  const late = callModel<ContextData, string, string>({
    id: 'late',
    context: 'reviewer',
  });
  const fast = callModel<ContextData, string, string>({
    id: 'fast',
  });
  const next = callModel<ContextData, string, string>({
    id: 'next',
    context: 'reviewer',
  });
  const first = inParallel<ContextData, string, string>({
    id: 'race',
    mode: 'race',
    paths: () => [
      late,
      fast,
    ],
  });
  let firstTurn = true;
  const harness = new AgentHarness({
    name: 'test',
    model: 'test-model',
    params: {},
    agentGraph: runCode<ContextData, string, string>({
      id: 'driver',
      async execute(input, ctx) {
        return ctx.harness.run(firstTurn ? first : next, input, ctx);
      },
    }),
    hooks: {
      async beforeStep(step, ctx) {
        if (step.id === 'late') {
          const write = ctx.context.recall?.write;
          if (typeof write !== 'function') {
            throw new Error('Expected a recall writer');
          }
          await write(999);
        }
        if (step.id === 'fast') {
          await running.promise;
        }
      },
      async afterStep(step) {
        if (step.id === 'late') {
          running.resolve();
          await release.promise;
        }
      },
    },
    contextLayers: [
      history(),
      {
        id: 'recall',
        scope: 'thread',
        slot: 100,
        recallMode: 'eventual',
        placement: 'anchor',
        provides: {
          write: {
            kind: 'function',
            description: 'Set count',
            input: z.number(),
            output: z.number(),
            async execute(input) {
              return {
                state: input,
                result: input,
              };
            },
          },
        },
        hooks: {
          async init() {
            return {
              state: 0,
            };
          },
          async recall({ state }) {
            return 'Cached visits: ' + state;
          },
        },
      },
    ],
    environment: {
      storage: {
        adapter: createInMemoryStorage({
          swap: true,
        }),
      },
    },
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('answer-' + prompts.length);
    },
  });
  try {
    await harness.execute('first', {
      threadId: 'review',
      messageId: 'first',
    });
    await harness.waitForIdle();
    expect(prompts[0]).toContain('Cached visits: 999');
    firstTurn = false;
    await harness.execute('next', {
      threadId: 'review',
      messageId: 'next',
    });
    await harness.waitForIdle();
    expect(prompts[2]).toContain('Cached visits: 0');
    expect(prompts[2]).not.toContain('Cached visits: 999');
  } finally {
    release.resolve();
    await harness.close();
  }
});

it('keeps named recall separate from a thread with a similar ID', async () => {
  const prompts: string[] = [];
  const harness = new AgentHarness({
    name: 'review',
    model: 'test-model',
    params: {},
    agentGraph: runCode<ContextData, string, string>({
      id: 'pick',
      async execute(input, ctx) {
        return ctx.harness.run(
          callModel<ContextData, string, string>({
            id: 'model',
            context: ctx.threadId === 'a' ? 'reviewer' : undefined,
          }),
          input,
          ctx,
        );
      },
    }),
    contextLayers: [
      {
        id: 'notes',
        scope: 'thread',
        slot: 100,
        recallMode: 'eventual',
        placement: 'live',
        hooks: {
          async recall({ ctx }) {
            return ctx.contextNamespace ? 'reviewer notes' : 'separate thread';
          },
        },
      },
    ],
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('ok');
    },
  });
  try {
    for (const threadId of [
      'a',
      'context:["a","reviewer"]',
    ]) {
      await harness.execute('input', {
        threadId,
      });
      await harness.getAgentResponse({
        threadId,
      });
    }
    expect(prompts[0]).toContain('reviewer notes');
    expect(prompts[1]).toContain('separate thread');
    expect(prompts[1]).not.toContain('reviewer notes');
  } finally {
    await harness.close();
  }
});

it.each([
  'returned after cancellation',
  'mutated after cancellation',
  'mutated after completion',
] as const)('drops named layer state %s', async (mode) => {
  const resume = Promise.withResolvers<void>();
  const storage = createInMemoryStorage({
    swap: true,
  });
  let late: Promise<unknown> | undefined;
  const prompts: string[] = [];
  const harness = new AgentHarness({
    name: 'repro',
    model: 'test/model',
    params: {},
    agentGraph: workflow({
      id: 'repro',
      document: {
        version: 1,
        root: {
          kind: 'inParallel',
          id: 'root',
          mode: 'settle',
          paths: [
            {
              kind: 'callModel',
              id: 'first',
              context: 'reviewer',
            },
            {
              kind: 'callModel',
              id: 'successor',
              context: 'reviewer',
            },
          ],
        },
      },
    }),
    contextLayers: [
      {
        id: 'provider',
        scope: 'thread',
        slot: 100,
        provides: {
          late: {
            kind: 'function',
            description: 'Late state result',
            input: z.void(),
            output: z.void(),
            async execute(_input, state) {
              await resume.promise;
              if (
                mode !== 'returned after cancellation' &&
                typeof state === 'object' &&
                state &&
                'note' in state
              ) {
                state.note = 'stale provider state';
              }
              return {
                state: {
                  note: 'stale provider state',
                },
                result: undefined,
              };
            },
          },
        },
        hooks: {
          async init() {
            return {
              state: {
                note: 'valid initial state',
              },
            };
          },
          async recall({ state }) {
            return JSON.stringify(state);
          },
        },
      },
    ],
    hooks: {
      async beforeStep(step, ctx) {
        if (step.id === 'first') {
          const invoke = ctx.context.provider?.late;
          if (typeof invoke !== 'function') {
            throw new Error('Expected a layer handle');
          }
          late = invoke(undefined);
          if (mode !== 'mutated after completion') {
            ctx.abort('stop named branch');
          }
        }
        if (step.id === 'successor') {
          resume.resolve();
          await late;
        }
      },
    },
    environment: {
      storage: {
        adapter: storage,
      },
    },
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('ok');
    },
  });
  try {
    await harness.execute('input');
    await harness.getAgentResponse();
    expect(prompts).toHaveLength(mode === 'mutated after completion' ? 2 : 1);
    expect(prompts.at(-1)).toContain('valid initial state');
    expect(prompts.at(-1)).not.toContain('stale provider state');
  } finally {
    resume.resolve();
    await harness.close();
  }
});

it('discard private child layer state returned after the initializer was cancelled', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const prompts: string[] = [];
  const harness = new AgentHarness({
    name: 'race',
    params: {
      release() {
        release.resolve();
        return '';
      },
    },
    agentGraph: workflow({
      id: 'race',
      document: {
        version: 1,
        root: {
          id: 'spawn',
          kind: 'spawn',
          child: {
            id: 'main',
            kind: 'sequence',
            steps: [
              {
                id: 'race',
                kind: 'inParallel',
                mode: 'race',
                paths: [
                  {
                    id: 'late',
                    kind: 'callModel',
                    context: 'reviewer',
                  },
                  {
                    id: 'winner',
                    kind: 'callModel',
                  },
                ],
              },
              {
                id: 'release',
                kind: 'runCode',
                fromParams: {
                  execute: 'release',
                },
              },
              {
                id: 'successor',
                kind: 'callModel',
                context: 'reviewer',
              },
            ],
          },
        },
      },
    }),
    contextLayers: [
      {
        id: 'slow',
        scope: 'execution',
        slot: 100,
        hooks: {
          async init({ ctx, storage }) {
            if (ctx.contextNamespace && ++calls === 1) {
              await storage.set('raw', 'stale raw');
              started.resolve();
              await release.promise;
              return {
                state: 'stale state',
              };
            }
            return {
              state: 'fresh state',
            };
          },
          async recall({ ctx, state }) {
            const raw = await ctx.layerStorage?.get('raw');
            return `${state}, ${raw}`;
          },
        },
      },
    ],
    environment: {
      storage: {
        adapter: createInMemoryStorage({
          swap: true,
        }),
      },
    },
    hooks: {
      async beforeStep(step) {
        if (step.id === 'winner') {
          await started.promise;
        }
      },
    },
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('done');
    },
  });
  try {
    await harness.execute('input', {
      threadId: 't',
    });
    expect(
      (
        await harness.getAgentResponse({
          threadId: 't',
        })
      ).text,
    ).toBe('done');
    expect(prompts.at(-1)).toContain('fresh state, null');
  } finally {
    release.resolve();
    await harness.close();
  }
});

it.each([
  false,
  true,
])('does not retain object mutation after writer closes (child=%s)', async (child) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  let held:
    | {
        note: unknown;
      }
    | undefined;
  let wrote = false;
  const prompts: string[] = [];
  const sequence = {
    kind: 'sequence',
    id: 'sequence',
    steps: [
      {
        id: 'first',
        kind: 'callModel',
        context: 'reviewer',
      },
      {
        id: 'second',
        kind: 'callModel',
        context: 'reviewer',
      },
    ],
  } as const;
  const h = new AgentHarness({
    name: 'sealed',
    params: {},
    environment: {
      storage: {
        adapter: disk,
      },
    },
    agentGraph: workflow({
      id: 'scope',
      document: {
        version: 1,
        root: child
          ? {
              kind: 'spawn',
              id: 'spawn',
              child: sequence,
            }
          : sequence,
      },
    }),
    hooks: {
      async afterStep(step, _output, ctx) {
        if (step.id === 'first' && ctx instanceof ContextImpl) {
          let checks = 0;
          const onceClosed = () => {
            if (ctx.ownsLayerState()) {
              if (checks++ < 100) {
                queueMicrotask(onceClosed);
              }
              return;
            }
            if (held) {
              wrote = true;
              held.note = 'late mutation';
            }
          };
          queueMicrotask(onceClosed);
        }
      },
    },
    contextLayers: [
      {
        id: 'notes',
        slot: 100,
        scope: 'thread',
        hooks: {
          async init() {
            return {
              state: {
                note: 'good state',
              },
            };
          },
          async recall({ ctx, state }) {
            if (
              ctx.contextNamespace &&
              !held &&
              typeof state === 'object' &&
              state &&
              'note' in state
            ) {
              held = state;
            }
            return JSON.stringify(state);
          },
        },
      },
    ],
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('ok');
    },
  });
  try {
    await h.execute('input');
    expect((await h.getAgentResponse()).text).toBe('ok');
    expect(wrote).toBe(true);
    expect(prompts.at(-1)).toContain('good state');
    expect(prompts.at(-1)).not.toContain('late mutation');
  } finally {
    await h.close();
  }
});

it.each([
  'leased',
  'memory',
] as const)('a retained tool context cannot change the next named writer (%s)', async (mode) => {
  const observations: unknown[] = [];
  let seen = 0;
  let writer: ToolContext | undefined;
  const supplied = {
    note: 'saved by tool',
  };
  let borrowed:
    | {
        note: string;
      }
    | undefined;
  const router = startFakeOpenRouter(() => {
    if (++seen === 1) {
      return [
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'capture',
          arguments: '{}',
          status: 'completed',
        },
      ];
    }
    return [
      {
        type: 'message',
        id: 'msg_' + seen,
        role: 'assistant',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'ok',
            annotations: [],
          },
        ],
      },
    ];
  });
  const capture = tool({
    name: 'capture',
    description: 'Record the active tool context.',
    input: z.object({}),
    output: z.string(),
    async execute(_input, ctx) {
      writer = ctx.context;
      writer.set('notes', supplied);
      borrowed = writer.get('notes');
      expect(borrowed?.note).toBe('saved by tool');
      return 'ok';
    },
  });
  const harness = new AgentHarness({
    name: 'retained',
    model: 'test/model',
    params: {},
    callModelDefaults: {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: router.baseUrl,
    },
    environment:
      mode === 'memory'
        ? undefined
        : {
            storage: {
              adapter: createInMemoryStorage({
                swap: true,
              }),
            },
          },
    agentGraph: workflow({
      id: 'example',
      tools: [
        capture,
      ],
      document: {
        version: 1,
        root: {
          id: 'seq',
          kind: 'sequence',
          steps: [
            {
              id: 'first',
              kind: 'callModel',
              context: 'notes',
              tools: [
                {
                  type: 'capture',
                },
              ],
            },
            {
              id: 'second',
              kind: 'callModel',
              context: 'notes',
            },
          ],
        },
      },
    }),
    contextLayers: [
      {
        id: 'notes',
        slot: 101,
        scope: 'thread',
        hooks: {
          async init() {
            return {
              state: 'saved',
            };
          },
          async recall({ state }) {
            observations.push(state);
            return null;
          },
        },
      },
    ],
    hooks: {
      async beforeStep(step) {
        if (step.id === 'second') {
          expect(writer).toBeDefined();
          expect(writer?.get('notes')).toBeUndefined();
          writer?.set('notes', 'stale context');
          if (borrowed) {
            borrowed.note = 'late tool mutation';
          }
          supplied.note = 'late mutation of supplied state';
        }
      },
    },
  });
  try {
    await harness.execute('start');
    expect((await harness.getAgentResponse()).text).toBe('ok');
    expect(observations.at(-1)).toEqual({
      note: 'saved by tool',
    });
  } finally {
    await harness.close();
    router.stop();
  }
});

it.each([
  'init',
  'recall',
  'peek',
] as const)('fences a retained named %s context', async (hook) => {
  let retained: ExecutionContext | undefined;
  let borrowed:
    | {
        note: string;
      }
    | undefined;
  const recalled: string[] = [];
  const layer = {
    id: 'notes',
    slot: 100,
    scope: 'thread',
    hooks: {
      async init({ ctx }) {
        if (hook === 'init' && ctx.contextNamespace) {
          retained = ctx;
        }
        return {
          state: {
            note: 'saved',
          },
        };
      },
      async recall({ ctx, state }) {
        if (hook !== 'init' && !retained) {
          retained = ctx;
          borrowed = ctx.readLayerState<{
            note: string;
          }>('notes');
          expect(borrowed?.note).toBe('saved');
          if (hook === 'peek') {
            expect(ctx.layerStorage).toBeUndefined();
            if (borrowed) {
              borrowed.note = 'attempted peek update';
            }
          }
        }
        recalled.push(state.note);
        return null;
      },
    },
  } satisfies ContextLayer<{
    note: string;
  }>;
  const harness = new AgentHarness({
    name: 'test',
    params: {},
    decisionModel: 'test/decide',
    environment:
      hook === 'recall'
        ? undefined
        : {
            storage: {
              adapter: createInMemoryStorage({
                swap: true,
              }),
            },
          },
    contextLayers: [
      layer,
    ],
    agentGraph: workflow({
      id: 'example',
      document: {
        version: 1,
        root: {
          id: 'seq',
          kind: 'sequence',
          steps: [
            hook === 'peek'
              ? {
                  id: 'first',
                  kind: 'decide',
                  context: 'reviewer',
                  questions: {
                    ok: {
                      type: 'boolean',
                      instructions: 'Continue?',
                    },
                  },
                }
              : {
                  id: 'first',
                  kind: 'callModel',
                  context: 'reviewer',
                },
            {
              id: 'second',
              kind: 'callModel',
              context: 'reviewer',
            },
          ],
        },
      },
    }),
    hooks: {
      async beforeStep(step) {
        if (step.id === 'second') {
          expect(retained).toBeDefined();
          const read = retained?.readLayerState<{
            note: string;
          }>('notes');
          expect(read).toBeUndefined();
          if (borrowed) {
            borrowed.note = 'late mutation';
          }
        }
      },
    },
    _testCallModel: async () => textOnlyResponse('done'),
    _testDecide: async () => ({
      answers: {
        ok: {
          type: 'boolean',
          value: true,
          probability: 0.9,
        },
      },
      source: 'native',
      modelId: 'test/decide',
      usage: {
        inputTokens: 1,
        outputTokens: 1,
      },
      cost: 0.001,
    }),
  });
  try {
    await harness.execute('go');
    await harness.getAgentResponse();
    expect(recalled).toEqual([
      'saved',
      'saved',
    ]);
  } finally {
    await harness.close();
  }
});

it('retaining closed named context cannot change its committed history', async () => {
  let retained: Context | undefined;
  const prompts: string[] = [];
  const harness = new AgentHarness({
    name: 'test',
    params: {},
    environment: {
      storage: {
        adapter: createInMemoryStorage({
          swap: true,
        }),
      },
    },
    contextLayers: [
      history(),
    ],
    agentGraph: workflow({
      id: 'example',
      document: {
        version: 1,
        root: {
          id: 'seq',
          kind: 'sequence',
          steps: [
            {
              id: 'first',
              kind: 'callModel',
              context: 'reviewer',
            },
            {
              id: 'second',
              kind: 'callModel',
              context: 'reviewer',
            },
          ],
        },
      },
    }),
    hooks: {
      async beforeStep(step) {
        if (step.id === 'second') {
          expect(retained).toBeDefined();
          const reply = retained?.itemLog.items.find(
            (item) => item.type === 'message' && item.role === 'assistant',
          );
          const part = reply?.type === 'message' ? reply.content[0] : undefined;
          expect(part).toBeDefined();
          if (part && 'text' in part) {
            expect(Reflect.set(part, 'text', 'late mutation')).toBe(false);
          }
        }
      },
      async afterStep(step, _output, ctx) {
        if (step.id === 'first') {
          retained = ctx;
        }
      },
    },
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('original reply');
    },
  });
  try {
    await harness.execute('go');
    await harness.getAgentResponse();
    expect(prompts.at(-1)).toContain('original reply');
    expect(prompts.at(-1)).not.toContain('late mutation');
  } finally {
    await harness.close();
  }
});

it('returns snapshots for named data projections and anchor deltas', async () => {
  type Note = {
    note: string;
  };
  const recalled: string[] = [];
  let delta: ExecutionContext | undefined;
  let projected:
    | {
        note: unknown;
      }
    | undefined;
  let deltaState: Note | undefined;
  let pin:
    | {
        text: unknown;
      }
    | undefined;
  const prompts: string[] = [];
  const notes = {
    id: 'notes',
    scope: 'thread',
    slot: 100,
    placement: 'anchor',
    provides: {
      current: {
        kind: 'data',
        read: (state) => state,
      },
    },
    hooks: {
      async init() {
        return {
          state: {
            note: 'saved',
          },
        };
      },
      async recall({ state }) {
        recalled.push(state.note);
        return 'Revision ' + recalled.length;
      },
      async renderDelta({ ctx, state, prev }) {
        delta ??= ctx;
        deltaState ??= state;
        const item = prev[0];
        const part = item?.type === 'message' ? item.content[0] : undefined;
        if (part && 'text' in part) {
          pin ??= part;
        }
        return 'changed';
      },
    },
  } satisfies ContextLayer<Note>;
  const harness = new AgentHarness({
    name: 'anchor',
    params: {},
    contextCache: {
      enabled: true,
      minCachedTokens: 1,
    },
    contextLayers: [
      notes,
    ],
    agentGraph: workflow({
      id: 'anchor',
      document: {
        version: 1,
        root: {
          id: 'sequence',
          kind: 'sequence',
          steps: [
            'first',
            'second',
            'third',
          ].map((id) => ({
            id,
            kind: 'callModel',
            context: 'reviewer',
          })),
        },
      },
    }),
    hooks: {
      async beforeStep(step, ctx) {
        if (step.id === 'first') {
          const value = ctx.context.notes?.current;
          if (typeof value === 'object' && value && 'note' in value) {
            projected = value;
          }
        }
        if (step.id === 'third') {
          expect(delta).toBeDefined();
          expect(delta?.readLayerState('notes')).toBeUndefined();
          expect(deltaState?.note).toBe('saved');
          expect(projected?.note).toBe('saved');
          if (deltaState && projected) {
            deltaState.note = 'late delta mutation';
            projected.note = 'late projection mutation';
          }
          expect(pin?.text).toBe('Revision 1');
          if (pin) {
            pin.text = 'late pin mutation';
          }
        }
      },
    },
    _testCallModel: async ({ items }) => {
      prompts.push(JSON.stringify(items));
      return textOnlyResponse('ok');
    },
  });
  try {
    await harness.execute('input');
    await harness.getAgentResponse();
    expect(recalled).toEqual([
      'saved',
      'saved',
      'saved',
    ]);
    expect(prompts[2]).toContain('Revision 1');
    expect(prompts[2]).not.toContain('late pin mutation');
  } finally {
    await harness.close();
  }
});

it.each([
  'cancel during emission',
  'cancel after emission',
  'commit',
  'cancel native',
  'cancel incomplete native',
  'commit native',
  'guide native',
  'retry native',
  'recover native',
] as const)('streams a named final item only on commit (%s)', async (mode) => {
  const native = mode.endsWith('native');
  const guide = mode === 'guide native';
  const retry = mode === 'retry native';
  const recover = mode === 'recover native';
  const reads: number[] = [];
  const names = native
    ? [
        'named native reply',
        ...(guide || retry || recover
          ? []
          : [
              'named native result',
            ]),
      ]
    : [
        'named custom item',
      ];
  let rounds = 0;
  const router = native
    ? startFakeOpenRouter(
        () =>
          ++rounds === 1 && !guide && !retry && !recover
            ? [
                {
                  type: 'function_call',
                  id: 'fc_1',
                  call_id: 'call_1',
                  name: 'lookup',
                  arguments: '{}',
                  status: 'completed',
                },
              ]
            : [
                {
                  type: 'message',
                  id: 'msg_' + rounds,
                  role: 'assistant',
                  status: 'completed',
                  content: [
                    {
                      type: 'output_text',
                      text:
                        ((guide || recover) && rounds === 1) || (retry && rounds <= 2)
                          ? 'rejected draft'
                          : retry
                            ? JSON.stringify(names[0])
                            : names[0],
                      annotations: [],
                    },
                  ],
                },
              ],
        {
          streamed: true,
        },
      )
    : undefined;
  if (mode === 'cancel incomplete native') {
    router?.incompleteAt.add(2);
  }
  if (recover) {
    router?.incompleteAt.add(1);
  }
  const lookup = tool({
    name: 'lookup',
    description: 'Look up a value.',
    input: z.object({}),
    output: z.string(),
    async execute() {
      return 'named native result';
    },
  });
  const retryLayer = {
    id: 'retry',
    slot: 100,
    scope: 'execution',
    hooks: {
      async init() {
        return {
          state: {
            counter: 0,
          },
        };
      },
      async recall({ state }) {
        reads.push(state.counter++);
        return null;
      },
    },
  } satisfies ContextLayer<{
    counter: number;
  }>;
  const harness = new AgentHarness({
    name: 'named-emission',
    model: 'test:model',
    params: {},
    callModelDefaults: router && {
      provider: 'openrouter',
      apiKey: 'sk-test',
      baseUrl: router.baseUrl,
    },
    contextLayers: guide
      ? [
          {
            id: 'guide',
            slot: 100,
            scope: 'execution',
            hooks: {
              async afterModelCall() {
                return {
                  decision: {
                    action: rounds === 1 ? SteeringAction.Guide : SteeringAction.Allow,
                  },
                };
              },
            },
          },
        ]
      : retry
        ? [
            retryLayer,
          ]
        : undefined,
    environment: {
      storage: {
        adapter: createInMemoryStorage({
          swap: true,
        }),
      },
    },
    agentGraph: inParallel<ContextData, string, string>({
      id: 'parallel',
      mode: 'settle',
      paths: () => [
        callModel<ContextData, string, string>({
          id: 'cancelled',
          context: 'reviewer',
          output: retry ? z.string() : undefined,
          execution: retry
            ? {
                retry: {
                  maxAttempts: 3,
                  backoff: 'fixed',
                  initialDelay: 0,
                },
              }
            : undefined,
          tools: native
            ? [
                lookup,
              ]
            : undefined,
          emitItems: native
            ? undefined
            : async (_output, ctx) => {
                if (mode === 'cancel during emission') {
                  ctx.abort('cancelled while emitting');
                }
                return 'named custom item';
              },
        }),
        runCode({
          id: 'finish',
          async execute() {
            return 'done';
          },
        }),
      ],
      merge: () => 'done',
    }),
    hooks: {
      async afterStep(step, _output, ctx) {
        if (
          step.id === 'cancelled' &&
          (mode === 'cancel after emission' || (native && mode.startsWith('cancel')))
        ) {
          ctx.abort('cancelled after emitting');
        }
      },
    },
    _testCallModel: native ? undefined : async () => textOnlyResponse('draft'),
  });
  try {
    const stream = harness.getFullStream();
    await harness.execute('input');
    const response = await harness.getAgentResponse();
    expect(response.text).toBe('done');
    const committed = mode.startsWith('commit') || guide || retry || recover;
    const completions: unknown[] = [];
    const snap = new ItemStream();
    let assistantCompletions = 0;
    for await (const event of stream) {
      for (const item of snap.push(event)) {
        if (item.isComplete && item.type === 'message' && item.id === (retry ? 'msg_3' : 'msg_2')) {
          assistantCompletions++;
        }
      }
      if (event.source === 'framework' && event.type === 'named-emission:turn_completed') {
        break;
      }
      if (
        event.type === 'named-emission:item_appended' ||
        event.type === 'response.output_item.done' ||
        event.type === 'response.completed' ||
        event.type === 'response.incomplete'
      ) {
        completions.push(event.data);
      }
    }
    expect(JSON.stringify(completions)).not.toContain('rejected draft');
    expect(JSON.stringify(response.items)).not.toContain('rejected draft');
    if (native) {
      expect(assistantCompletions).toBe(committed ? 1 : 0);
    }
    if (retry) {
      expect(reads).toEqual([
        0,
        0,
        0,
      ]);
    }
    for (const value of names) {
      expect(JSON.stringify(response.items).includes(value)).toBe(committed);
      expect(JSON.stringify(completions).includes(value)).toBe(committed);
    }
  } finally {
    await harness.close();
    router?.stop();
  }
});
