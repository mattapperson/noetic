// What an open graph keeps while hosts, flows and time go by: a path that ended stays ended.
// See specs/03-control-flow § Open Graphs and specs/23-durable-execution § Parked turns.

import { describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type {
  AgentHarnessContract,
  CallModelRequest,
  ConnectionProvider,
  ContextData,
  DecisionItem,
  LLMResponse,
  Step,
  Steps,
} from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { z } from 'zod';
import { conditional, inParallel } from '../../src/builders/control-flow-builders';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { defineSource } from '../../src/connections/sources';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { StepLedgerRetention } from '../../src/runtime/durable/step-ledger';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { assistantMessage, newRun, sleep, toolCallingAgent } from '../_helpers';
import type { Dependent, Named, Path } from './_path-fixtures';
import { after, eventually, failing, gate, path } from './_path-fixtures';

//#region Fixtures

const THREAD = {
  threadId: 't',
};

type Paths = Array<Steps<ContextData, string, string> | Named | Dependent>;

const swapStorage = (): StorageAdapter =>
  createInMemoryStorage({
    swap: true,
  });

/** Storage that throws the error `refusal` gives for a value, if any. */
function pickyStorage(refusal: (json: string) => string | undefined): StorageAdapter {
  const memory = swapStorage();
  const { swapGuarded, swap, set } = memory;
  const check = (value: unknown): void => {
    const message = refusal(JSON.stringify(value) ?? '');
    if (message !== undefined) {
      throw new Error(message);
    }
  };
  return Object.assign(Object.create(memory), {
    set: async (key: string, value: unknown) => {
      check(value);
      return set.call(memory, key, value);
    },
    swap: async (key: string, prev: unknown, next: unknown) => {
      check(next);
      return swap?.call(memory, key, prev, next);
    },
    swapGuarded: async (params: Parameters<NonNullable<typeof swapGuarded>>[0]) => {
      check(params.next);
      return swapGuarded?.call(memory, params);
    },
  });
}

/** Storage that takes no value longer than `limit`, as many a database does. */
const cappedStorage = (limit: number): StorageAdapter =>
  pickyStorage((json) => (json.length > limit ? 'value too large' : undefined));

/** Storage that fails the first `times` writes of the finished step `stepId`. */
function flakyStorage(stepId: string, times: number): StorageAdapter {
  let failures = 0;
  return pickyStorage((json) => {
    if (!json.includes(`"stepId":"${stepId}"`) || failures === times) {
      return undefined;
    }
    failures += 1;
    return 'storage is away';
  });
}

interface HostOptions {
  readonly callModel?: (request: CallModelRequest) => Promise<LLMResponse>;
  readonly concurrency?: number;
  readonly connections?: Record<string, ConnectionProvider>;
  readonly stepLedgerRetention?: StepLedgerRetention;
  /** What the flow goes on to once the graph is over. */
  readonly next?: Steps<ContextData, string, string>;
}

/** A process coming up on `paths`: a new harness over the same storage. */
function host(storage: StorageAdapter, paths: Paths, opts: HostOptions = {}): AgentHarness {
  const graph = inParallel<ContextData, string, string>({
    id: 'tasks',
    mode: 'settle',
    onFailure: 'hold',
    paths,
    concurrency: opts.concurrency,
    merge: (results) => results.map((r) => `${r.stepId}=${r.status}`).join(' '),
  });
  return new AgentHarness({
    name: 'kept',
    params: {},
    agentGraph: opts.next
      ? conditional<ContextData, string, string>({
          id: 'flow',
          route: async (input, ctx, run) => {
            await run(graph, input, ctx);
            return opts.next ?? null;
          },
        })
      : graph,
    connections: opts.connections,
    _testCallModel: opts.callModel,
    environment: {
      storage: {
        adapter: storage,
        stepLedgerRetention: opts.stepLedgerRetention,
        lease: {
          waitMs: 0,
        },
        park: {
          graceMs: 20,
          autoWake: false,
        },
      },
    },
  });
}

const complete = (callId: string, output: unknown): DecisionItem => ({
  type: 'noetic:decision',
  callId,
  output,
});

async function statuses(harness: AgentHarnessContract & AgentHarness): Promise<string> {
  const paths = (await harness.getStoredThread('t'))?.paths ?? [];
  return paths.map(({ id, status }) => `${id}:${status}`).join(' ');
}

async function parks(harness: AgentHarness): Promise<void> {
  await eventually(async () => (await harness.getStoredThread('t'))?.turn?.parked !== undefined);
}

/** Runs the graph's turn on `paths` until it parks, in a process of its own. */
async function visit(
  storage: StorageAdapter,
  paths: Paths,
  {
    start,
    ...opts
  }: HostOptions & {
    start?: true;
  } = {},
): Promise<string> {
  const harness = host(storage, paths, opts);
  if (start) {
    await harness.execute('go', THREAD);
  } else {
    expect(
      await harness.wake({
        threadId: 't',
      }),
    ).toEqual([
      't',
    ]);
    await sleep(60);
  }
  await parks(harness);
  const seen = await statuses(harness);
  await harness.close();
  return seen;
}

/** A path that waits for a person to approve its payment. */
function approval(id: string) {
  return invokeTool<ContextData, string, string>({
    id,
    tool: tool({
      name: 'pay',
      description: 'Pays.',
      input: z.string(),
      output: z.string(),
      needsApproval: true,
      execute: async () => 'paid',
    }),
  });
}

/** An open graph of one path, to put within another. */
function inner(id: string, only: Steps<ContextData, string, string>) {
  return inParallel<ContextData, string, string>({
    id,
    mode: 'settle',
    onFailure: 'hold',
    paths: [
      only,
    ],
    merge: () => id,
  });
}

function giving(id: string, log: string[], output: () => string): Path {
  return runCode({
    id,
    execute: async () => {
      log.push(id);
      return output();
    },
  });
}

const PERIOD = 400;

/**
 * Ticks at every multiple of `PERIOD`, however late a listener comes. A cursor more than
 * `catchUp` ticks behind counts from now, as `cron()` has it.
 */
function metronome(catchUp = Number.POSITIVE_INFINITY): ConnectionProvider {
  const from = (cursor: string | null, now: number): number =>
    cursor === null || now - Number(cursor) > catchUp * PERIOD ? now : Number(cursor);
  const following = (at: number): number => (Math.floor(at / PERIOD) + 1) * PERIOD;
  return defineSource({
    events: {
      beat: z.object({
        at: z.number(),
      }),
      /** Has not come yet. */
      rare: z.object({}),
    },
    schedule: {
      next: (cursor, now) => following(from(cursor, now)),
      begin: (now) => String(now),
    },
    async start({ emit, cursor, signal }) {
      for (let at = following(from(cursor, Date.now())); !signal.aborted; at += PERIOD) {
        if (at > Date.now()) {
          await sleep(at - Date.now());
        }
        if (signal.aborted) {
          return;
        }
        await emit({
          type: 'beat',
          id: String(at),
          cursor: String(at),
          payload: {
            at,
          },
        });
      }
    },
  });
}

/** Resolves just after a beat, so that a turn started then has parked before the next. */
const justAfterBeat = (): Promise<void> => sleep(PERIOD - (Date.now() % PERIOD) + 5);

type WaitOptions = Parameters<typeof step.wait<ContextData, string, string>>[0];

const waiting = (opts: Partial<WaitOptions> = {}): Paths => [
  [
    step.wait<ContextData, string, string>({
      id: 'w',
      connection: 'clock',
      event: 'beat',
      ...opts,
    }),
    runCode<ContextData, unknown, string>({
      id: 'seen',
      execute: async () => 'seen',
    }),
  ],
];

//#endregion

describe('a host on another version of the flow', () => {
  it('leaves alone a path it does not have, for a host that does', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const older = (): Paths => [
      path('a', log),
      failing('b', log),
    ];
    const newer = (): Paths => [
      ...older(),
      failing('c', log),
      after(
        'd',
        [
          'c',
        ],
        log,
      ),
    ];
    await visit(storage, newer(), {
      start: true,
    });
    const decider = host(storage, newer());
    await decider.execute(complete('c', 'by hand'), THREAD);
    await eventually(async () => (await statuses(decider)) === 'a:done b:held c:done d:done');
    await parks(decider);
    await decider.close();

    log.length = 0;
    expect(await visit(storage, older())).toBe('a:done b:held c:done d:done');
    expect(await visit(storage, newer())).toBe('a:done b:held c:done d:done');
    expect(log).toEqual([]);
  });

  it('keeps a decision on a path it does not have, for a host that does', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const older = (): Paths => [
      failing('a', log),
    ];
    const newer = (): Paths => [
      ...older(),
      failing('c', log),
    ];
    await visit(storage, newer(), {
      start: true,
    });
    expect(await visit(storage, older())).toBe('a:held c:held');
    const decider = host(storage, older());
    await decider.execute(complete('c', 'by hand'), THREAD);
    await parks(decider);
    await decider.close();
    log.length = 0;
    expect(await visit(storage, newer())).toBe('a:held c:done');
    expect(log).toEqual([]);
  });

  it('keeps what a later release wrote in a record and it knows nothing of', async () => {
    const storage = swapStorage();
    const paths = (): Paths => [
      failing('a', []),
      failing('b', []),
    ];
    await visit(storage, paths(), {
      start: true,
    });
    const keys = (await storage.list('execution:')).filter((key) => key.includes(':path:'));
    expect(keys).toHaveLength(2);
    for (const key of keys) {
      await storage.set(key, {
        ...(await storage.get<object>(key)),
        since: 'later',
      });
    }
    const decider = host(storage, paths());
    await decider.execute(complete('a', 'by hand'), THREAD);
    await parks(decider);
    await decider.close();
    expect(await visit(storage, paths())).toBe('a:done b:held');
    for (const key of keys) {
      expect(await storage.get<object>(key)).toMatchObject({
        since: 'later',
      });
    }
  });

  it('shows what an older host left alone, and takes a decision on it at once', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const older = (): Paths => [
      failing('a', log),
    ];
    const newer = (): Paths => [
      ...older(),
      failing('c', log),
      after(
        'd',
        [
          'c',
        ],
        log,
      ),
    ];
    await visit(storage, newer(), {
      start: true,
    });
    await visit(storage, older());
    const harness = host(storage, newer());
    expect((await harness.pending(THREAD)).map(({ name }) => name)).toEqual([
      'a',
      'c',
    ]);
    await harness.execute(complete('c', 'by hand'), THREAD);
    await eventually(async () => (await statuses(harness)) === 'a:held c:done d:done');
    await harness.close();
  });

  it('has the turn tried again soon while a path it does not have could go on', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const older = (): Paths => [
      failing('a', log),
    ];
    const newer = (): Paths => [
      ...older(),
      failing('c', log),
      after(
        'd',
        [
          'c',
        ],
        log,
      ),
    ];
    await visit(storage, newer(), {
      start: true,
    });
    const harness = host(storage, older());
    // Nothing can go on before the decision.
    await harness.wake(THREAD);
    await sleep(60);
    await parks(harness);
    expect(await harness.getNextWakeTime()).toBeUndefined();

    await harness.execute(complete('c', 'by hand'), THREAD);
    await sleep(200);
    await parks(harness);
    expect(await harness.getNextWakeTime()).toBeGreaterThan(Date.now() + 1e3);
    expect(await harness.getNextWakeTime()).toBeLessThanOrEqual(Date.now() + 6e4);
    expect(await statuses(harness)).toBe('a:held c:done d:pending');
    await harness.close();

    const last = host(storage, newer());
    await last.wake(THREAD);
    await eventually(async () => (await statuses(last)) === 'a:held c:done d:done');
    await eventually(async () => (await last.getNextWakeTime()) === undefined);
    await last.close();
  });

  it('sets no time for a graph within a held path, which it does not come to', async () => {
    const storage = swapStorage();
    const bad = gate();
    const nested = (): Paths => [
      inParallel<ContextData, string, string>({
        id: 'both',
        mode: 'all',
        paths: [
          inner('inner', approval('x')),
          runCode<ContextData, string, string>({
            id: 'bad',
            execute: async () => {
              await bad.promise;
              throw new Error('bad broke');
            },
          }),
        ],
        merge: () => 'both',
      }),
    ];
    const harness = host(storage, nested());
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length > 0);
    await harness.execute(complete('x', 'by hand'), THREAD);
    bad.open();
    await eventually(async () => (await statuses(harness)).includes('both:held'));
    await sleep(200);
    await parks(harness);
    expect(await harness.getNextWakeTime()).toBeUndefined();
    await harness.close();
  });

  it('sets no time for a graph within a path that waits for a place', async () => {
    const storage = swapStorage();
    const nested = (): Paths => [
      inner('first', approval('x')),
      inner('second', approval('y')),
    ];
    await visit(storage, nested(), {
      start: true,
    });
    const opts = {
      concurrency: 1,
    };
    await visit(storage, nested(), opts);
    const harness = host(storage, nested(), opts);
    expect(await statuses(harness)).toContain('y:running');
    expect(await harness.getNextWakeTime()).toBeUndefined();
    await harness.close();
  });

  it('drops the calls and waits held in a path it does not have, once its graph is over', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const older = (): Paths => [
      failing('b', log),
    ];
    const opts = {
      connections: {
        clock: metronome(),
      },
      next: inParallel<ContextData, string, string>({
        id: 'later',
        mode: 'settle',
        onFailure: 'hold',
        paths: [
          failing('z', log),
        ],
        merge: () => 'later',
      }),
    };
    await visit(
      storage,
      [
        ...older(),
        approval('c'),
        ...waiting({
          filter: () => false,
        }),
      ],
      {
        ...opts,
        start: true,
      },
    );
    const listening = async () => {
      const keys = (await storage.list('execution:')).filter((key) => key.includes(':pending:'));
      const entries = await Promise.all(keys.map((key) => storage.get<object>(key)));
      return entries.filter((entry) => entry && 'cursor' in entry).length;
    };
    expect(await listening()).toBe(1);
    const harness = host(storage, older(), opts);
    expect((await harness.pending(THREAD)).map(({ name }) => name)).toEqual([
      'pay',
      'b',
    ]);
    await harness.execute(complete('b', 'by hand'), THREAD);
    await eventually(async () => (await statuses(harness)) === 'z:held');
    await parks(harness);
    expect((await harness.pending(THREAD)).map(({ name }) => name)).toEqual([
      'z',
    ]);
    expect(await listening()).toBe(0);
    await harness.close();
  });

  it('forgets a graph within a path it does not have, once its own graph is over', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const older = (): Paths => [
      failing('b', log),
    ];
    const opts = {
      next: inParallel<ContextData, string, string>({
        id: 'later',
        mode: 'settle',
        onFailure: 'hold',
        paths: [
          failing('z', log),
        ],
        merge: () => 'later',
      }),
    };
    const inner = inParallel<ContextData, string, string>({
      id: 'inner',
      mode: 'settle',
      onFailure: 'hold',
      paths: [
        failing('x', log),
      ],
      merge: () => 'inner',
    });
    await visit(
      storage,
      [
        ...older(),
        inner,
      ],
      {
        ...opts,
        start: true,
      },
    );
    const harness = host(storage, older(), opts);
    await harness.execute(complete('b', 'by hand'), THREAD);
    await eventually(async () => (await statuses(harness)) === 'z:held');
    expect((await harness.pending(THREAD)).map(({ name }) => name)).toEqual([
      'z',
    ]);
    await harness.close();
  });
});

describe('a path that completed', () => {
  it('does not run again when the first `dependsOn` is added to the graph', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    await visit(
      storage,
      [
        path('a', log),
        failing('b', log),
      ],
      {
        start: true,
      },
    );
    log.length = 0;
    await visit(storage, [
      path('a', log),
      failing('b', log),
      after(
        'c',
        [
          'a',
        ],
        log,
      ),
    ]);
    expect(log).toEqual([
      'c',
    ]);
  });

  it('does not run again when another is put before it', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    await visit(
      storage,
      [
        path('a', log),
        failing('b', log),
      ],
      {
        start: true,
      },
    );
    log.length = 0;
    expect(
      await visit(storage, [
        path('first', log),
        path('a', log),
        failing('b', log),
      ]),
    ).toBe('first:done a:done b:held');
    expect(log).toEqual([
      'first',
    ]);
  });

  it('is told from another with its id, by their order', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    let count = 0;
    const twin = () => giving('twin', log, () => `${++count}`);
    const paths = (): Paths => [
      twin(),
      twin(),
      failing('b', log),
    ];
    expect(
      await visit(storage, paths(), {
        start: true,
      }),
    ).toBe('twin:done twin:done b:held');
    log.length = 0;
    await visit(storage, paths());
    expect(log).toEqual([]);
  });

  it('does not run again though its output is over the ledger’s entry cap', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const paths = (): Paths => [
      giving('big', log, () => 'x'.repeat(200 * 1024)),
      failing('b', log),
    ];
    await visit(storage, paths(), {
      start: true,
    });
    log.length = 0;
    expect(await visit(storage, paths())).toBe('big:done b:held');
    expect(log).toEqual([]);
  });

  it('does not run again in a graph with more paths than the ledger’s entry cap', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const paths = (): Paths => [
      failing('b', log),
      ...Array.from(
        {
          length: 1100,
        },
        (_, index) => path(`p${index}`, log),
      ),
    ];
    const opts = {
      concurrency: 10,
    };
    await visit(storage, paths(), {
      ...opts,
      start: true,
    });
    log.length = 0;
    await visit(storage, paths(), opts);
    expect(log).toEqual([]);
  }, 60e3);

  it('is held when storage cannot take its result, and takes one by hand', async () => {
    const storage = cappedStorage(150 * 1024);
    const log: string[] = [];
    const paths = (): Paths => [
      giving('big', log, () => 'x'.repeat(200 * 1024)),
      after(
        'next',
        [
          'big',
        ],
        log,
      ),
      failing('b', log),
    ];
    expect(
      await visit(storage, paths(), {
        start: true,
      }),
    ).toBe('big:held next:blocked b:held');
    log.length = 0;
    const harness = host(storage, paths());
    const held = (await harness.getStoredThread('t'))?.paths?.find(({ id }) => id === 'big');
    expect(held?.error?.message).toContain('could not be stored');
    await harness.execute(complete('big', 'small'), THREAD);
    await eventually(async () => (await statuses(harness)) === 'big:done next:done b:held');
    expect(log).toEqual([
      'next',
    ]);
    await harness.close();
  });

  it.each([
    [
      'the cap is off',
      200 * 1024,
      {
        maxEntryBytes: Number.POSITIVE_INFINITY,
      },
    ],
    [
      'the result is just under the cap',
      128 * 1024 - 12,
      undefined,
    ],
  ])('is held, not run for ever, when storage refuses its result and %s', async (_name, size, stepLedgerRetention) => {
    const log: string[] = [];
    const big = () => giving('big', log, () => 'x'.repeat(size));
    const opts = {
      stepLedgerRetention,
    };
    for (const first of [
      big,
      () => ({
        id: 'big',
        step: big(),
      }),
    ]) {
      const storage = cappedStorage(128 * 1024);
      const paths = (): Paths => [
        first(),
        failing('b', log),
      ];
      log.length = 0;
      expect(
        await visit(storage, paths(), {
          ...opts,
          start: true,
        }),
      ).toBe('big:held b:held');
      expect(await visit(storage, paths(), opts)).toBe('big:held b:held');
      expect(log.filter((id) => id === 'big')).toHaveLength(1);
    }
  });

  it('is held when JSON cannot carry its result', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const paths: Paths = [
      runCode<ContextData, string, string>({
        id: 'odd',
        execute: async () => {
          log.push('odd');
          return Object(1n);
        },
      }),
    ];
    expect(
      await visit(storage, paths, {
        start: true,
      }),
    ).toBe('odd:held');
    expect(log).toEqual([
      'odd',
    ]);
  });
});

describe('a path in which storage refuses what a step gave', () => {
  /** `ask` answers differently each time, and `pay` is only right for one answer. */
  function purchase(ask: Step<ContextData, string, string>, log: string[]): Paths {
    return [
      {
        id: 'purchase',
        step: [
          ask,
          runCode<ContextData, string, string>({
            id: 'pay',
            execute: async (quote) => {
              log.push(`pay ${quote}`);
              return 'paid';
            },
          }),
        ],
      },
      failing('b', []),
    ];
  }

  function asking(log: string[], pad = 0) {
    let asked = 0;
    return giving('ask', log, () => `${++asked}`.padEnd(pad, ' '));
  }

  /** The same through a model, in a context of its own. */
  function namedAsking(log: string[], pad = 0) {
    let asked = 0;
    return {
      ask: callModel<ContextData, string, string>({
        id: 'ask',
        model: 'test/model',
        context: 'buyer',
      }),
      callModel: async (): Promise<LLMResponse> => {
        log.push('ask');
        return {
          items: [
            assistantMessage(`${++asked}`.padEnd(pad, ' ')),
          ],
          usage: {
            inputTokens: 1,
            outputTokens: 1,
          },
        };
      },
    };
  }

  const UNCAPPED = {
    stepLedgerRetention: {
      maxEntryBytes: Number.POSITIVE_INFINITY,
    },
  };

  it('is held there, and what comes next does not run', async () => {
    const storage = cappedStorage(128 * 1024);
    const log: string[] = [];
    const paths = purchase(asking(log, 200 * 1024), log);
    expect(
      await visit(storage, paths, {
        ...UNCAPPED,
        start: true,
      }),
    ).toBe('purchase:held b:held');
    expect(await visit(storage, paths, UNCAPPED)).toBe('purchase:held b:held');
    expect(log).toEqual([
      'ask',
    ]);
    const held = (await host(storage, paths).getStoredThread('t'))?.paths?.[0];
    expect(held?.error?.message).toContain("Step 'ask' of the path ran, but its result could not");
  });

  it("is held when it is an agent's tool call, and the rest of the graph goes on", async () => {
    const storage = cappedStorage(128 * 1024);
    let runs = 0;
    const paths: Paths = [
      step.acpAgent<ContextData, string, string>({
        id: 'code',
        agent: toolCallingAgent(
          [
            {
              name: 'look',
              args: {},
              agentCallId: 'c1',
            },
          ],
          newRun(),
        ),
        prompt: 'go',
        tools: [
          tool({
            name: 'look',
            description: 'Look.',
            input: z.object({}),
            output: z.string(),
            execute: async () => {
              runs += 1;
              return 'x'.repeat(200 * 1024);
            },
          }),
        ],
      }),
      failing('b', []),
    ];
    expect(
      await visit(storage, paths, {
        ...UNCAPPED,
        start: true,
      }),
    ).toBe('code:held b:held');
    const held = (await host(storage, paths).getStoredThread('t'))?.paths?.[0];
    expect(held?.error?.message).toContain('could not');
    expect(runs).toBe(1);
  });

  it('goes on when the second try gets past', async () => {
    const storage = flakyStorage('ask', 1);
    const log: string[] = [];
    expect(
      await visit(storage, purchase(asking(log), log), {
        start: true,
      }),
    ).toBe('purchase:done b:held');
    expect(log).toEqual([
      'ask',
      'pay 1',
    ]);
  });

  it('runs the step again once allowed, and pays once', async () => {
    const storage = flakyStorage('ask', 2);
    const log: string[] = [];
    const paths = purchase(asking(log), log);
    expect(
      await visit(storage, paths, {
        start: true,
      }),
    ).toBe('purchase:held b:held');
    const decider = host(storage, paths);
    await decider.execute(
      {
        type: 'noetic:decision',
        callId: 'purchase',
        action: 'allow',
      },
      THREAD,
    );
    await eventually(async () => (await statuses(decider)) === 'purchase:done b:held');
    await decider.close();
    expect(log).toEqual([
      'ask',
      'ask',
      'pay 2',
    ]);
  });

  it('is held for a step with a context of its own as well', async () => {
    const storage = cappedStorage(128 * 1024);
    const log: string[] = [];
    const { ask, ...model } = namedAsking(log, 200 * 1024);
    const opts = {
      ...model,
      ...UNCAPPED,
    };
    const paths = purchase(ask, log);
    expect(
      await visit(storage, paths, {
        ...opts,
        start: true,
      }),
    ).toBe('purchase:held b:held');
    expect(await visit(storage, paths, opts)).toBe('purchase:held b:held');
    expect(log).toEqual([
      'ask',
    ]);
  });

  it('completes when what was refused is of a step that lost a race in it', async () => {
    const storage = cappedStorage(128 * 1024);
    const over = gate();
    const refused = gate();
    const paths: Paths = [
      runCode<ContextData, string, string>({
        id: 'fastest',
        // Records no result of its own that would settle what is known of the path.
        durable: false,
        execute: async (input, ctx) => {
          const output = await ctx.harness.run(
            inParallel<ContextData, string, string>({
              id: 'race',
              mode: 'race',
              paths: [
                path('quick', []),
                runCode({
                  id: 'slow',
                  execute: async () => {
                    await over.promise;
                    setTimeout(refused.open, 20);
                    return 'x'.repeat(200 * 1024);
                  },
                }),
              ],
            }),
            input,
            ctx,
          );
          over.open();
          await refused.promise;
          return String(output);
        },
      }),
      failing('b', []),
    ];
    expect(
      await visit(storage, paths, {
        ...UNCAPPED,
        start: true,
      }),
    ).toBe('fastest:done b:held');
  });

  it('leaves no path held in a graph beside the step', async () => {
    const storage = cappedStorage(128 * 1024);
    const isHeld = gate();
    const paths: Paths = [
      {
        id: 'both',
        step: inParallel<ContextData, string, string>({
          id: 'parts',
          mode: 'all',
          paths: [
            inner('graph', failing('within', [])),
            runCode<ContextData, string, string>({
              id: 'big',
              execute: async () => {
                await isHeld.promise;
                return 'x'.repeat(200 * 1024);
              },
            }),
          ],
          merge: (parts) => parts.join(' '),
        }),
      },
    ];
    const harness = host(storage, paths, UNCAPPED);
    await harness.execute('go', THREAD);
    await eventually(async () => (await statuses(harness)).includes('within:held'));
    isHeld.open();
    await eventually(async () => (await statuses(harness)).includes('both:held'));
    expect(await statuses(harness)).toBe('both:held');
    await harness.close();
  });

  it('keeps what a step with a context of its own gave, though it is over the cap', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const { ask, ...model } = namedAsking(log, 200 * 1024);
    const paths = purchase(ask, log);
    expect(
      await visit(storage, paths, {
        ...model,
        start: true,
      }),
    ).toBe('purchase:done b:held');
    expect(await visit(storage, paths, model)).toBe('purchase:done b:held');
    expect(log).toHaveLength(2);
  });
});

describe('a wait on a scheduled source', () => {
  const opts = (catchUp?: number) => ({
    connections: {
      clock: metronome(catchUp),
    },
  });

  it('parks until its next event, and a routine wake then picks it up', async () => {
    const storage = swapStorage();
    await justAfterBeat();
    const before = Date.now();
    await visit(storage, waiting(), {
      ...opts(),
      start: true,
    });
    const next = host(storage, waiting(), opts());
    const due = await next.getNextWakeTime();
    assert(due !== undefined);
    expect(due).toBeGreaterThan(before);
    expect(due).toBeLessThanOrEqual(before + 3 * PERIOD);
    await sleep(Math.max(0, due - Date.now()) + PERIOD * 2);
    expect(await next.wake()).toEqual([
      't',
    ]);
    await eventually(async () => (await next.getStoredThread('t'))?.turn === undefined);
    await next.close();
  });

  it('goes on from the events of another type', async () => {
    const storage = swapStorage();
    const rare = () =>
      waiting({
        event: 'rare',
      });
    await visit(storage, rare(), {
      ...opts(),
      start: true,
    });
    const harness = host(storage, rare(), opts());
    const due = await harness.getNextWakeTime();
    assert(due !== undefined);
    await sleep(Math.max(0, due - Date.now()) + 5);
    expect(await harness.wake()).toEqual([
      't',
    ]);
    await eventually(async () => {
      const at = (await harness.getStoredThread('t'))?.turn?.parked?.until;
      return at !== undefined && at > due;
    });
    await harness.close();
  });

  it('goes on from the events its filter turned down', async () => {
    const storage = swapStorage();
    const heard: string[] = [];
    const deaf = () =>
      waiting({
        filter: ({ id }) => {
          heard.push(id);
          return false;
        },
      });
    await visit(storage, deaf(), {
      ...opts(),
      start: true,
    });
    for (let i = 0; i < 3; i += 1) {
      const harness = host(storage, deaf(), opts());
      const due = await harness.getNextWakeTime();
      assert(due !== undefined);
      expect(due).toBeGreaterThan(Date.now() - PERIOD);
      await sleep(Math.max(0, due - Date.now()) + 5);
      expect(await harness.wake()).toEqual([
        't',
      ]);
      const count = heard.length;
      await eventually(() => heard.length > count);
      await eventually(async () => {
        const at = (await harness.getStoredThread('t'))?.turn?.parked?.until;
        return at !== undefined && at > due;
      });
      await harness.close();
    }
    // Each was heard once, whichever process heard it.
    expect(new Set(heard).size).toBe(heard.length);
  });

  it('still hears an event after more were missed than the source catches up on', async () => {
    const storage = swapStorage();
    await justAfterBeat();
    await visit(storage, waiting(), {
      ...opts(2),
      start: true,
    });
    await sleep(4 * PERIOD);
    // A host that is there only when the turn is due, and always a little late.
    for (let i = 0; i < 3; i += 1) {
      const harness = host(storage, waiting(), opts(2));
      await sleep(Math.max(0, ((await harness.getNextWakeTime()) ?? 0) - Date.now()) + 5);
      await harness.wake();
      await sleep(60);
      const { turn } = (await harness.getStoredThread('t')) ?? {};
      await harness.close();
      if (!turn) {
        return;
      }
    }
    expect.unreachable('the turn never heard an event');
  });

  it('that ran out of time while no host was up hears what it missed once it is allowed more', async () => {
    const storage = swapStorage();
    let wanted: number | undefined;
    const late = () =>
      waiting({
        timeoutMs: PERIOD * 1.5,
        filter: ({ id }) => id === String(wanted),
      });
    await justAfterBeat();
    await visit(storage, late(), {
      ...opts(),
      start: true,
    });
    const harness = host(storage, late(), opts());
    wanted = await harness.getNextWakeTime();
    await sleep(PERIOD * 3);
    await harness.wake();
    await eventually(async () => (await statuses(harness)) === 'w > seen:held');
    await harness.execute(
      {
        type: 'noetic:decision',
        callId: 'w > seen',
        action: 'allow',
      },
      THREAD,
    );
    // The graph is over once the wait has heard it.
    await eventually(async () => (await harness.getStoredThread('t'))?.turn === undefined);
    await harness.close();
  });

  it('leaves no timer behind when its `around` ends while its cursor is being stored', async () => {
    const memory = swapStorage();
    const slow: StorageAdapter = Object.assign(Object.create(memory), {
      swap: async (key: string, prev: unknown, next: unknown) => {
        await sleep(key.includes(':pending:') ? 15 : 0);
        return memory.swap?.(key, prev, next);
      },
    });
    const around = () =>
      waiting({
        filter: () => false,
        around: runCode<ContextData, string, string>({
          id: 'sent',
          execute: async () => 'sent',
        }),
      });
    await visit(memory, around(), {
      ...opts(),
      start: true,
    });
    await sleep(4 * PERIOD);
    const { setTimeout: start, clearTimeout: stop } = globalThis;
    const hearing = new Set<unknown>();
    const started = spyOn(globalThis, 'setTimeout').mockImplementation(
      Object.assign((run: () => void, ms?: number) => {
        const timer = start(run, ms);
        if (ms === 3e4) {
          hearing.add(timer);
        }
        return timer;
      }, start),
    );
    const stopped = spyOn(globalThis, 'clearTimeout').mockImplementation((timer?: unknown) => {
      hearing.delete(timer);
      stop(frameworkCast<Timer>(timer));
    });
    try {
      const harness = host(slow, around(), opts());
      await harness.wake();
      await sleep(100);
      await parks(harness);
      expect(hearing.size).toBe(0);
      await harness.close();
    } finally {
      started.mockRestore();
      stopped.mockRestore();
    }
  });
});
