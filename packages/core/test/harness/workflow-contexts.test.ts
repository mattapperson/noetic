import { expect, it } from 'bun:test';
import { frameworkCast } from '@noetic-tools/types';
import { flowSourceOf } from '../../src/builders/flow-source';
import { flowVersionOf } from '../../src/harness/flow-version';
import type {
  Context,
  Item,
  StorageAdapter,
  WorkflowContexts,
  WorkflowDocument,
} from '../../src/index';
import {
  AgentHarness,
  contextInvocations,
  contextThread,
  createInMemoryConnection,
  createInMemoryStorage,
  createMessage,
  instructions,
  runCode,
  workflow,
} from '../../src/index';

const scope = {
  account: 'account',
  workspace: 'workspace',
  agent: 'agent',
  conversation: 'conversation',
};
const caller = {
  threadId: 'conversation',
};
const reviewer = contextThread({
  ...scope,
  key: 'reviewer',
  generation: '1',
});
const peer = {
  threadId: reviewer,
};

function peerCall(timeout?: number): WorkflowDocument {
  return {
    version: 1,
    root: {
      id: 'review',
      kind: 'spawn',
      context: 'reviewer',
      timeout,
      child: {
        id: 'finish',
        kind: 'runCode',
        fromParams: {
          execute: 'finish',
        },
      },
    },
  };
}

const oldDocument: WorkflowDocument = {
  version: 1,
  root: {
    id: 'root',
    kind: 'sequence',
    steps: [
      {
        id: 'prepare',
        kind: 'compute',
        expr: '"visible input"',
      },
      {
        id: 'review',
        kind: 'spawn',
        context: 'reviewer',
        child: {
          id: 'answer',
          kind: 'compute',
          expr: '$ & " reviewed"',
        },
      },
    ],
  },
};

function worker({
  storage,
  document = oldDocument,
  generation = '1',
  ensureWake = async () => true,
  owner = scope,
  holder,
  now,
  params = {},
  entries,
  park = true,
  turnOptions,
  workflows,
}: {
  storage: StorageAdapter;
  document?: WorkflowDocument;
  generation?: string;
  ensureWake?: WorkflowContexts['ensureWake'];
  owner?: WorkflowContexts['scope'];
  holder?: string;
  now?: () => number;
  params?: Record<string, unknown>;
  entries?: WorkflowContexts['entries'];
  park?: boolean;
  turnOptions?: ConstructorParameters<typeof AgentHarness>[0]['turnOptions'];
  workflows?: ReadonlyMap<string, WorkflowDocument>;
}): AgentHarness {
  return new AgentHarness({
    name: 'peer',
    params,
    now,
    turnOptions,
    environment: {
      storage: {
        adapter: storage,
        lease: {
          holder,
          now,
          waitMs: 0,
        },
        park: park && {
          graceMs: 0,
          autoWake: false,
        },
      },
    },
    agentGraph: workflow({
      id: 'workflow',
      contexts: {
        scope: owner,
        entries:
          entries ??
          new Map([
            [
              'reviewer',
              {
                generation,
                layers: [],
              },
            ],
          ]),
        ensureWake,
      },
      workflows,
      document,
    }),
  });
}

it('routes a JSON spawn to a peer with its own durable input and history', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const wakes: string[] = [];
  const contexts: WorkflowContexts = {
    scope,
    entries: new Map([
      [
        'reviewer',
        {
          generation: '1',
          layers: [],
        },
      ],
    ]),
    ensureWake: async (threadId) => {
      wakes.push(threadId);
      return true;
    },
  };
  const harness = new AgentHarness({
    name: 'peer',
    params: {},
    environment: {
      storage: {
        adapter: storage,
      },
    },
    agentGraph: workflow({
      id: 'workflow',
      contexts,
      document: {
        version: 1,
        root: {
          id: 'root',
          kind: 'sequence',
          steps: [
            {
              id: 'prepare',
              kind: 'compute',
              expr: '"visible input"',
            },
            {
              id: 'review',
              kind: 'spawn',
              context: 'reviewer',
              child: {
                id: 'answer',
                kind: 'compute',
                expr: '$ & " reviewed"',
              },
            },
          ],
        },
      },
    }),
  });
  async function completedPhase() {
    for await (const event of harness.getFullStream(caller)) {
      if (
        event.source === 'framework' &&
        event.type === 'peer:invocation_progress' &&
        event.data?.phase === 'completed'
      ) {
        return event.data;
      }
    }
  }
  const progress = completedPhase();
  await harness.execute('private input', caller);
  expect((await harness.getAgentResponse(caller)).text).toBe('visible input reviewed');
  const threadId = contextThread({
    ...scope,
    key: 'reviewer',
    generation: '1',
  });
  const stored = await storage.get(`session:${threadId}`);
  expect(JSON.stringify(stored)).toContain('visible input');
  expect(JSON.stringify(stored)).not.toContain('private input');
  expect(wakes).toEqual([
    caller.threadId,
    threadId,
  ]);
  const phase = await progress;
  expect(typeof phase?.invocationId).toBe('string');
  expect(typeof phase?.executionId).toBe('string');
  expect(phase?.id).toBe(
    JSON.stringify([
      phase?.invocationId,
      'completed',
    ]),
  );
  await harness.close();
});

it.each([
  'registered',
  'late',
])('uses only subflows %s in the stored source', async (mode) => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const workflows = new Map<string, WorkflowDocument>();
  if (mode === 'registered') {
    workflows.set('entry', oldDocument);
  }
  const harness = worker({
    storage,
    park: false,
    workflows,
    document: {
      version: 1,
      root: {
        id: 'ref',
        kind: 'subflow',
        ref: 'entry',
      },
    },
  });
  workflows.set('entry', {
    version: 1,
    root: {
      id: 'later',
      kind: 'compute',
      expr: '"later document"',
    },
  });
  await harness.execute('input', caller);
  if (mode === 'registered') {
    expect((await harness.getAgentResponse(caller)).text).toBe('visible input reviewed');
  } else {
    await expect(harness.getAgentResponse(caller)).rejects.toThrow('not in the stored workflow');
    expect(await storage.list('session:noetic:context:')).toEqual([]);
  }
  await harness.close();
});

it('rejects a named spawn cycle across parallel branches before admitting work', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const side = (from: string, to: string) => ({
    id: from,
    kind: 'spawn' as const,
    context: from,
    child: {
      id: `to-${to}`,
      kind: 'spawn' as const,
      context: to,
      child: {
        id: `do-${to}`,
        kind: 'compute' as const,
        expr: '"done"',
      },
    },
  });
  const harness = new AgentHarness({
    name: 'peer',
    params: {},
    environment: {
      storage: {
        adapter: storage,
      },
    },
    agentGraph: workflow({
      id: 'workflow',
      contexts: {
        scope,
        entries: new Map(
          [
            'a',
            'b',
          ].map((key) => [
            key,
            {
              generation: '1',
              layers: [],
            },
          ]),
        ),
        ensureWake: async () => true,
      },
      document: {
        version: 1,
        root: {
          id: 'root',
          kind: 'inParallel',
          mode: 'all',
          paths: [
            side('a', 'b'),
            side('b', 'a'),
          ],
        },
      },
    }),
  });
  await harness.execute('input', caller);
  await expect(harness.getAgentResponse(caller)).rejects.toThrow('form a cycle');
  expect(await storage.list('session:noetic:context:')).toEqual([]);
  await harness.close();
});

it('uses the peer layers and scopes withContext layers inside that peer turn', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const seen: string[][] = [];
  const layer = (id: string) =>
    instructions({
      id,
      load: async () => id,
    });
  const harness = new AgentHarness({
    name: 'peer',
    contextLayers: [
      layer('caller'),
    ],
    params: {
      inspect: async (_input: string, ctx: Context) => {
        seen.push((ctx.layers ?? []).map((value) => value.id).sort());
        return 'seen';
      },
    },
    environment: {
      storage: {
        adapter: storage,
      },
    },
    agentGraph: workflow({
      id: 'workflow',
      contexts: {
        scope,
        entries: new Map([
          [
            'reviewer',
            {
              generation: '1',
              layers: [
                'peer',
              ],
            },
          ],
        ]),
        ensureWake: async () => true,
      },
      layers: new Map([
        [
          'peer',
          layer('peer'),
        ],
        [
          'extra',
          layer('extra'),
        ],
      ]),
      document: {
        version: 1,
        root: {
          id: 'review',
          kind: 'spawn',
          context: 'reviewer',
          child: {
            id: 'inspect',
            kind: 'sequence',
            steps: [
              {
                id: 'scope',
                kind: 'withContext',
                layers: [
                  'extra',
                ],
                child: {
                  id: 'inside',
                  kind: 'runCode',
                  fromParams: {
                    execute: 'inspect',
                  },
                },
              },
              {
                id: 'outside',
                kind: 'runCode',
                fromParams: {
                  execute: 'inspect',
                },
              },
            ],
          },
        },
      },
    }),
  });
  await harness.execute('input', caller);
  expect((await harness.getAgentResponse(caller)).text).toBe('seen');
  expect(seen).toEqual([
    [
      'extra',
      'peer',
    ],
    [
      'peer',
    ],
  ]);
  await harness.close();
});

it.each([
  'same',
  'new',
])('recovers a queued entry after restart with the %s context generation', async (which) => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const first = worker({
    storage: {
      ...storage,
      async swap(key, prev, next) {
        if (key === `session:${reviewer}` && JSON.stringify(next).includes('"running"')) {
          throw new Error('worker stopped before starting the accepted child');
        }
        return storage.swap?.(key, prev, next) ?? false;
      },
    },
  });
  await first.execute('input', caller);
  expect((await first.getAgentResponse(caller)).parked).toBeDefined();
  await first.close();

  const foreign = new AgentHarness({
    name: 'unrelated',
    params: {},
    environment: {
      storage: {
        adapter: storage,
      },
    },
    agentGraph: workflow({
      id: 'foreign',
      document: {
        version: 1,
        root: {
          id: 'pass',
          kind: 'compute',
          expr: '"foreign"',
        },
      },
    }),
  });
  expect(await foreign.wake(peer)).toEqual([]);
  expect(await foreign.wake(caller)).toEqual([]);
  expect(await foreign.wake()).toEqual([]);
  expect(await foreign.getNextWakeTime()).toBeUndefined();
  expect(await contextInvocations(foreign, async () => true).next(reviewer)).toMatchObject({
    status: 'queued',
  });
  await foreign.close();

  const withoutGuard = worker({
    storage: {
      ...storage,
      swapGuarded: undefined,
    },
  });
  expect(await withoutGuard.wake(peer)).toEqual([]);
  expect(await withoutGuard.getNextWakeTime()).toBeUndefined();
  await withoutGuard.close();

  const next = worker({
    storage,
    generation: which === 'same' ? '1' : '2',
    document: {
      version: 1,
      root: {
        id: 'new',
        kind: 'compute',
        expr: '"new workflow"',
      },
    },
  });
  expect(
    await next.wake({
      threadId: reviewer,
    }),
  ).toEqual([
    reviewer,
  ]);
  if (which === 'new') {
    await expect(
      next.getAgentResponse({
        threadId: reviewer,
      }),
    ).rejects.toThrow('matching context generation');
    expect(
      await storage.get(
        `session:${contextThread({
          ...scope,
          key: 'reviewer',
          generation: '2',
        })}`,
      ),
    ).toBeNull();
    await next.wake(caller);
    await expect(next.getAgentResponse(caller)).rejects.toThrow('pinned to this turn');
  } else {
    expect(
      (
        await next.getAgentResponse({
          threadId: reviewer,
        })
      ).text,
    ).toBe('visible input reviewed');
    await next.wake(caller);
    expect((await next.getAgentResponse(caller)).text).toBe('visible input reviewed');
  }
  await next.close();
});

it('carries the registered connection manifest into a named spawn in a subflow', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const team = createInMemoryConnection({
    name: 'team',
    profiles: {
      chat: '1.0.0',
    },
    operations: {
      'chat.post': {
        run: () => 'sent',
      },
    },
  });
  const subflow: WorkflowDocument = {
    version: 1,
    root: {
      id: 'review',
      kind: 'spawn',
      context: 'reviewer',
      child: {
        id: 'send',
        kind: 'call',
        op: 'chat.post',
        connection: 'team',
      },
    },
  };
  const harness = new AgentHarness({
    name: 'peer',
    params: {},
    connections: {
      team,
    },
    environment: {
      storage: {
        adapter: storage,
      },
    },
    agentGraph: workflow({
      id: 'workflow',
      contexts: {
        scope,
        entries: new Map([
          [
            'reviewer',
            {
              generation: '1',
              layers: [],
            },
          ],
        ]),
        ensureWake: async () => true,
      },
      workflows: new Map([
        [
          'entry',
          subflow,
        ],
      ]),
      document: {
        version: 1,
        connections: {
          team: {
            profile: 'chat@^1',
          },
        },
        root: {
          id: 'sub',
          kind: 'subflow',
          ref: 'entry',
        },
      },
    }),
  });
  await harness.execute('begin', caller);
  expect((await harness.getAgentResponse(caller)).text).toContain('sent');
  await harness.close();
});

it.each([
  'new worker',
  'live registry',
])('keeps the accepted destination scope after changing the %s', async (change) => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  let effects = 0;
  const finish = Promise.withResolvers<void>();
  const params = {
    finish: async () => {
      effects += 1;
      await finish.promise;
      return 'old reply';
    },
  };
  const owner = {
    ...scope,
  };
  const first = worker({
    storage,
    document: peerCall(),
    params,
    owner,
  });
  await first.execute('input', caller);
  expect((await first.getAgentResponse(caller)).parked).toBeDefined();
  finish.resolve();
  expect((await first.getAgentResponse(peer)).text).toBe('old reply');
  if (change === 'live registry') {
    owner.agent = 'next';
    expect(await first.wake(caller)).toEqual([]);
    expect(effects).toBe(1);
    await first.close();
    return;
  }
  await first.close();

  const next = worker({
    storage,
    document: peerCall(),
    params,
    owner: {
      ...scope,
      agent: 'next',
    },
  });
  expect(await next.wake(caller)).toEqual([]);
  expect(effects).toBe(1);
  await next.close();
});

it.each([
  'scope',
  'generation',
] as const)('keeps an accepted peer recoverable when setup changes the %s', async (change) => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const first = worker({
    storage: {
      ...storage,
      async swap(key, prev, next) {
        if (key === `session:${reviewer}`) {
          throw new Error('worker stopped before picking up the peer');
        }
        return storage.swap?.(key, prev, next) ?? false;
      },
    },
  });
  await first.execute('input', caller);
  expect((await first.getAgentResponse(caller)).parked).toBeDefined();
  await first.close();

  const owner = {
    ...scope,
  };
  const entry = {
    generation: '1',
    layers: [],
  };
  const connection = createInMemoryConnection({
    name: 'setup',
  });
  const next = worker({
    storage,
    owner,
    entries: new Map([
      [
        'reviewer',
        entry,
      ],
    ]),
    turnOptions: async () => {
      if (change === 'scope') {
        await Promise.resolve();
        owner.agent = 'foreign';
        return {};
      }
      return {
        connections: {
          setup: {
            async connect(opts) {
              entry.generation = '2';
              return connection.connect(opts);
            },
          },
        },
      };
    },
  });
  if (change === 'scope') {
    expect(await next.wake(peer)).toEqual([]);
  } else {
    expect(await next.wake(peer)).toEqual([
      reviewer,
    ]);
    await expect(next.getAgentResponse(peer)).rejects.toThrow('generation is no longer registered');
  }
  expect(await contextInvocations(next, async () => true).next(reviewer)).toMatchObject({
    status: 'running',
  });
  await next.close();

  const original = worker({
    storage,
  });
  expect(await original.wake(peer)).toEqual([
    reviewer,
  ]);
  expect((await original.getAgentResponse(peer)).text).toBe('visible input reviewed');
  await original.close();
});

it.each([
  'saved schema',
  'missing schema',
] as const)('recovers an accepted attachment with a %s', async (schema) => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const attachment = 'test:attachment';
  const entries = new Map([
    [
      'reviewer',
      {
        generation: '1',
        layers: [],
        items: () => [
          frameworkCast<Item>({
            id: 'attached',
            type: attachment,
            text: 'saved attachment',
          }),
        ],
      },
    ],
  ]);
  const params = {
    finish: (_argument: string, ctx: Context) => {
      const saved = ctx.itemLog.items.find((item) => item.type === attachment);
      return saved && 'text' in saved && typeof saved.text === 'string'
        ? saved.text
        : 'missing attachment';
    },
  };
  const first = worker({
    storage: {
      ...disk,
      async swap(key, before, after) {
        if (key === `session:${reviewer}` && JSON.stringify(after).includes('"running"')) {
          throw new Error('worker stopped before picking up the peer');
        }
        return disk.swap?.(key, before, after) ?? false;
      },
    },
    params,
    entries,
    document:
      schema === 'missing schema'
        ? peerCall()
        : {
            ...peerCall(),
            customItems: {
              attachment: {
                type: attachment,
                output: {
                  type: 'object',
                  properties: {
                    text: {
                      type: 'string',
                    },
                  },
                  required: [
                    'text',
                  ],
                },
              },
            },
          },
  });
  await first.execute('input', caller);
  expect((await first.getAgentResponse(caller)).parked).toBeDefined();
  await first.close();

  entries.set('reviewer', {
    generation: '1',
    layers: [],
    items: () => {
      throw new Error('the input was already accepted');
    },
  });
  const next = worker({
    storage: disk,
    params,
    entries,
  });
  expect(await next.wake(peer)).toEqual([
    reviewer,
  ]);
  if (schema === 'missing schema') {
    await expect(next.getAgentResponse(peer)).rejects.toThrow('did not match');
    expect(await next.wake(peer)).toEqual([]);
  } else {
    expect((await next.getAgentResponse(peer)).text).toBe('saved attachment');
  }
  expect(await next.wake(caller)).toEqual([
    caller.threadId,
  ]);
  if (schema === 'missing schema') {
    await expect(next.getAgentResponse(caller)).rejects.toThrow('context turn failed');
  } else {
    expect((await next.getAgentResponse(caller)).text).toBe('saved attachment');
  }
  await next.close();
});

it('keeps existing ordinary thread IDs usable when they match the context address format', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const harness = new AgentHarness({
    name: 'ordinary',
    params: {},
    version: 'r1',
    environment: {
      storage: {
        adapter: storage,
      },
    },
    agentGraph: runCode({
      id: 'count',
      execute: async (input: string, ctx: Context) => String(ctx.itemLog.items.length) + input,
    }),
  });
  harness.seedSessionHistory(reviewer, [
    createMessage('existing', 'user'),
  ]);
  await harness.execute('input', peer);
  expect((await harness.getAgentResponse(peer)).items).toHaveLength(2);
  const intake = contextInvocations(harness, async () => true);
  const ticket = {
    threadId: reviewer,
    id: 'peer',
    fence: 1,
  };
  expect((await intake.prepare(ticket, 'r1', [])).isErr()).toBe(true);
  await harness.forget(peer);
  await harness.execute('back', peer);
  expect((await harness.getAgentResponse(peer)).items).toHaveLength(1);
  await harness.close();
});

it('preserves a pinned caller when reading its source changes the scope', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const flow = workflow({
    id: 'workflow',
    document: {
      version: 1,
      root: {
        id: 'old',
        kind: 'runCode',
        fromParams: {
          execute: 'finish',
        },
      },
    },
    contexts: {
      scope,
      entries: new Map(),
      ensureWake: async () => true,
    },
  });
  const version = flowVersionOf(frameworkCast(flow));
  const key = 'execution:old:flow';
  await storage.set(key, {
    source: flowSourceOf(flow)?.source,
    version,
    hash: version,
  });
  await storage.set(`session:${caller.threadId}`, {
    items: [],
    turn: {
      executionId: 'old',
      messageIds: [
        'old-message',
      ],
      inputItems: [],
      version,
      flow: version,
      pinned: scope,
      parked: {},
    },
  });

  const owner = {
    ...scope,
  };
  let calls = 0;
  const params = {
    finish: () => {
      calls += 1;
      return 'original';
    },
  };
  const next = worker({
    storage: {
      ...storage,
      async get<T>(id: string) {
        if (id === key) {
          owner.agent = 'foreign';
        }
        return storage.get<T>(id);
      },
    },
    owner,
    params,
  });
  expect(await next.wake(caller)).toEqual([
    caller.threadId,
  ]);
  await expect(next.getAgentResponse(caller)).rejects.toThrow('another workflow context scope');
  expect(calls).toBe(0);
  await next.close();

  const original = worker({
    storage,
    params,
  });
  expect(await original.wake(caller)).toEqual([
    caller.threadId,
  ]);
  expect((await original.getAgentResponse(caller)).text).toBe('original');
  expect(calls).toBe(1);
  await original.close();
});

it('resumes an older saved workflow on an opted-in worker with ordinary storage', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const old = workflow({
    id: 'workflow',
    document: {
      version: 1,
      root: {
        id: 'old',
        kind: 'compute',
        expr: '"old flow"',
      },
    },
  });
  const version = flowVersionOf(frameworkCast(old));
  await storage.set('execution:old:flow', {
    source: flowSourceOf(old)?.source,
    version,
    hash: version,
  });
  await storage.set(`session:${caller.threadId}`, {
    items: [],
    turn: {
      executionId: 'old',
      messageIds: [
        'old-message',
      ],
      inputItems: [],
      version,
      flow: version,
      parked: {},
    },
  });
  const next = worker({
    storage: {
      ...storage,
      swapGuarded: undefined,
    },
  });
  expect(await next.wake(caller)).toEqual([
    caller.threadId,
  ]);
  expect((await next.getAgentResponse(caller)).text).toBe('old flow');
  await next.close();
});

it('rejects a completion recorded after the saved spawn deadline', async () => {
  const disk = createInMemoryStorage({
    swap: true,
  });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let now = Date.now();
  let delayed = false;
  const harness = worker({
    storage: {
      ...disk,
      async swapGuarded(write) {
        if (
          !delayed &&
          write.key === `session:${reviewer}` &&
          JSON.stringify(write.next).includes('"completedAt"')
        ) {
          delayed = true;
          now += 4000;
        }
        return disk.swapGuarded?.(write) ?? false;
      },
    },
    document: peerCall(3000),
    now: () => now,
    params: {
      finish: async () => {
        started.resolve();
        await finish.promise;
        return 'late reply';
      },
    },
  });
  await harness.execute('input', caller);
  expect((await harness.getAgentResponse(caller)).parked).toBeDefined();
  await started.promise;
  finish.resolve();
  expect((await harness.getAgentResponse(peer)).text).toBe('late reply');
  expect(delayed).toBe(true);
  await harness.wake(caller);
  await expect(harness.getAgentResponse(caller)).rejects.toThrow('deadline');
  await harness.close();
});

it.each([
  'parked',
  'running',
])('checks the live generation before replying to a %s caller', async (state) => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const old = {
    generation: '1',
    layers: [],
  };
  const entries = new Map([
    [
      'reviewer',
      old,
    ],
  ]);
  const harness = worker({
    storage,
    document: peerCall(),
    park: state === 'parked',
    entries,
    params: {
      finish: async () => {
        started.resolve();
        await finish.promise;
        return 'private reply';
      },
    },
  });
  await harness.execute('input', caller);
  await started.promise;
  if (state === 'parked') {
    expect((await harness.getAgentResponse(caller)).parked).toBeDefined();
    old.generation = '2';
  } else {
    entries.set('reviewer', {
      generation: '2',
      layers: [],
    });
  }
  finish.resolve();
  expect((await harness.getAgentResponse(peer)).text).toBe('private reply');
  if (state === 'parked') {
    await harness.wake(caller);
  }
  await expect(harness.getAgentResponse(caller)).rejects.toThrow('no longer registered');
  await harness.close();
});

it('refuses a stale peer completion while a successor holds the writer lease', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const writing = Promise.withResolvers<void>();
  const write = Promise.withResolvers<void>();
  const took = Promise.withResolvers<void>();
  const start = Promise.withResolvers<void>();
  let now = Date.now();
  const params = {
    finish: async () => 'one reply',
  };
  const first = worker({
    document: peerCall(),
    now: () => now,
    params,
    storage: {
      ...storage,
      async swapGuarded(args) {
        if (
          args.key === `session:${reviewer}` &&
          JSON.stringify(args.next).includes('"completedAt"')
        ) {
          writing.resolve();
          await write.promise;
        }
        return storage.swapGuarded?.(args) ?? false;
      },
    },
  });
  const successor = worker({
    document: peerCall(),
    now: () => now,
    holder: 'successor',
    params,
    storage: {
      ...storage,
      async swap(key, prev, next) {
        const saved = (await storage.swap?.(key, prev, next)) ?? false;
        if (saved && key === `turn-lease:${reviewer}`) {
          took.resolve();
          await start.promise;
        }
        return saved;
      },
    },
  });
  await first.execute('input', caller);
  await writing.promise;
  now += 60_000;
  await successor.wake(peer);
  await took.promise;
  write.resolve();
  expect((await first.getAgentResponse(peer)).text).toBe('');
  const intake = contextInvocations(first, async () => true);
  expect(await intake.next(reviewer)).toMatchObject({
    status: 'running',
  });
  start.resolve();
  expect((await successor.getAgentResponse(peer)).text).toBe('one reply');
  await Promise.all([
    first.close(),
    successor.close(),
  ]);
});
