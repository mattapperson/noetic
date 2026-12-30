// `inParallel` with `onFailure: 'hold'`: a failed path waits for a decision instead of
// ending its dependents. See specs/03-control-flow § Open Graphs.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type {
  ContextData,
  DecisionItem,
  ParallelPath,
  SettleResult,
  Steps,
} from '@noetic-tools/types';
import { isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { loop } from '../../src/builders/loop-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { defineSource } from '../../src/connections/sources';
import { AgentHarness } from '../../src/harness/agent-harness';
import { heldCallsOf } from '../../src/runtime/held-calls';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { until } from '../../src/until/predicates';
import { sleep, textOnlyResponse } from '../_helpers';
import { holding } from '../harness/_holding-storage';
import type { Dependent, DependentInput, Path } from './_path-fixtures';
import { after, eventually, failing, gate, path } from './_path-fixtures';

//#region Fixtures

const THREAD = {
  threadId: 't',
};

type Paths = Array<Steps<ContextData, string, string> | Dependent>;

const swapStorage = (): StorageAdapter =>
  createInMemoryStorage({
    swap: true,
  });

function outcomes(results: SettleResult<string>[]): string {
  return results
    .map((r) => {
      if (r.status === 'fulfilled') {
        return `${r.stepId}=${r.value}`;
      }
      return r.failedDependency
        ? `${r.stepId}:${r.status}<${r.failedDependency}`
        : `${r.stepId}:${r.status}`;
    })
    .join(' ');
}

const graph = (paths: Paths, concurrency?: number) =>
  inParallel<ContextData, string, string>({
    id: 'tasks',
    mode: 'settle',
    onFailure: 'hold',
    paths,
    concurrency,
    merge: outcomes,
  });

/** A process coming up: a new harness over the same storage. */
function rig(
  storage: StorageAdapter,
  paths: Paths,
  opts: {
    concurrency?: number;
    park?: false;
  } = {},
): AgentHarness {
  return new AgentHarness({
    name: 'open',
    params: {},
    agentGraph: graph(paths, opts.concurrency),
    environment: {
      storage: {
        adapter: storage,
        lease: {
          waitMs: 0,
        },
        ...(opts.park === false
          ? {}
          : {
              park: {
                graceMs: 20,
                autoWake: false,
              },
            }),
      },
    },
  });
}

/** A path that fails until its flag says otherwise. */
function flaky(
  id: string,
  log: string[],
  state: {
    ok: boolean;
  },
): Path {
  return runCode({
    id,
    execute: async () => {
      log.push(id);
      if (!state.ok) {
        throw new Error(`${id} broke`);
      }
      return `${id}-out`;
    },
  });
}

const decide = (
  callId: string,
  answer:
    | {
        action: 'allow' | 'deny' | 'guide';
      }
    | {
        output: unknown;
      },
  argsHash?: string,
): DecisionItem => ({
  type: 'noetic:decision',
  callId,
  ...(argsHash && {
    argsHash,
  }),
  ...answer,
});

async function pathsOf(harness: AgentHarness): Promise<ReadonlyArray<ParallelPath>> {
  return (await harness.getStoredThread('t'))?.paths ?? [];
}

async function statuses(harness: AgentHarness): Promise<string> {
  return (await pathsOf(harness))
    .map((p) => `${p.id}:${p.status}${p.blockedBy ? `<${p.blockedBy}` : ''}`)
    .join(' ');
}

async function refusal(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    assert(isNoeticError(error) && error.noeticError.kind === 'hold_refused');
    return error.noeticError.reason;
  }
  return expect.unreachable();
}

const text = async (harness: AgentHarness): Promise<string> =>
  (await harness.getAgentResponse(THREAD)).text;

async function parks(harness: AgentHarness): Promise<void> {
  const response = await harness.getAgentResponse(THREAD);
  // Nothing says when to wake it: it waits for a person.
  expect(response.parked).toEqual({});
}

//#endregion

describe('a failed path', () => {
  it('that is denied for an error no record can hold says what kind it was', async () => {
    const harness = new AgentHarness({
      name: 'open',
      params: {},
      agentGraph: inParallel<ContextData, string, string>({
        id: 'tasks',
        mode: 'settle',
        onFailure: 'hold',
        paths: [
          callModel<ContextData, string, string>({
            id: 'a',
            model: 'test/model',
            output: z.string(),
          }),
        ],
        merge: ([result]) => {
          assert(result.error?.kind === 'step_failed');
          return `${result.error.cause.name}: ${result.error.cause.message}`;
        },
      }),
      environment: {
        storage: {
          adapter: swapStorage(),
        },
      },
      _testCallModel: async () => textOnlyResponse('not json'),
    });
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    const [held] = await pathsOf(harness);
    expect(held.error?.kind).toBe('model_parse_error');
    await harness.execute(
      decide('a', {
        action: 'deny',
      }),
      THREAD,
    );
    await eventually(async () => (await harness.getStoredThread('t'))?.turn === undefined);
    expect(await text(harness)).toBe(`model_parse_error: ${held.error?.message}`);
    await harness.close();
  });

  it('is held though JSON cannot carry the cause of its failure', async () => {
    const base = swapStorage();
    const log: string[] = [];
    const harness = rig(
      {
        ...base,
        swapGuarded: undefined,
        swap: async (key, previous, next) => {
          assert(base.swap);
          return base.swap(key, previous, JSON.parse(JSON.stringify(next)));
        },
      },
      [
        runCode<ContextData, string, string>({
          id: 'a',
          execute: async () => {
            log.push('a');
            throw new Error('no such row', {
              cause: {
                id: 10n,
              },
            });
          },
        }),
      ],
    );
    await harness.execute('go', THREAD);
    await parks(harness);
    expect((await pathsOf(harness))[0]).toMatchObject({
      status: 'held',
      error: {
        message: expect.stringContaining('no such row'),
      },
    });
    expect(log).toEqual([
      'a',
    ]);
    await harness.close();
  });

  const abc = (
    log: string[],
    state = {
      ok: false,
    },
  ): Paths => [
    flaky('a', log, state),
    path('c', log),
    after(
      'b',
      [
        'a',
      ],
      log,
    ),
    after(
      'd',
      [
        'c',
      ],
      log,
    ),
    after(
      'e',
      [
        'b',
      ],
      log,
    ),
  ];

  it('parks the graph with its dependents blocked, and says which and why', async () => {
    const log: string[] = [];
    const harness = rig(swapStorage(), abc(log));
    await harness.execute('go', THREAD);
    await parks(harness);
    expect(log.sort()).toEqual([
      'a',
      'c',
      'd',
    ]);
    expect(await harness.getNextWakeTime()).toBeUndefined();
    expect(await statuses(harness)).toBe('a:held c:done b:blocked<a d:done e:blocked<a');
    const [a] = await pathsOf(harness);
    assert(a);
    expect(a.error?.message).toContain('a broke');
    const [held, ...others] = await harness.pending(THREAD);
    assert(held);
    expect(others).toEqual([]);
    expect(held).toMatchObject({
      name: 'a',
      reason: 'path',
    });
    await harness.close();
  });

  it('completed by hand from a new process starts its dependents, and nothing else again', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const first = rig(storage, abc(log));
    await first.execute('go', THREAD);
    await parks(first);
    await first.close();

    log.length = 0;
    const second = rig(storage, abc(log));
    await second.execute(
      decide('a', {
        output: 'by hand',
      }),
      THREAD,
    );
    expect(await text(second)).toBe('a=by hand c=c-out b=b(by hand) d=d(c-out) e=e(b(by hand))');
    expect(log).toEqual([
      'b',
      'e',
    ]);
    expect(await pathsOf(second)).toEqual([]);
    expect((await storage.list('execution:')).filter((key) => /:(held|path):/.test(key))).toEqual(
      [],
    );
    await second.close();
  });

  it('is run again on `allow`, and held again when it fails again', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const state = {
      ok: false,
    };
    const first = rig(storage, abc(log, state));
    await first.execute('go', THREAD);
    await parks(first);
    const [held] = await first.pending(THREAD);
    await first.close();

    log.length = 0;
    const second = rig(storage, abc(log, state));
    await second.execute(
      decide(
        'a',
        {
          action: 'allow',
        },
        held?.argsHash,
      ),
      THREAD,
    );
    await parks(second);
    expect(log).toEqual([
      'a',
    ]);
    // The same decision delivered again is for the first failure, not for this one.
    expect(
      await refusal(
        second.execute(
          decide(
            'a',
            {
              action: 'allow',
            },
            held?.argsHash,
          ),
          THREAD,
        ),
      ),
    ).toContain('different arguments');
    expect(log).toEqual([
      'a',
    ]);

    state.ok = true;
    await second.execute(
      decide(
        'a',
        {
          action: 'allow',
        },
        (await second.pending(THREAD))[0]?.argsHash,
      ),
      THREAD,
    );
    expect(await text(second)).toBe('a=a-out c=c-out b=b(a-out) d=d(c-out) e=e(b(a-out))');
    expect(log).toEqual([
      'a',
      'a',
      'b',
      'e',
    ]);
    await second.close();
  });

  it('fails for good on `deny`, as without the option', async () => {
    const harness = rig(swapStorage(), abc([]));
    await harness.execute('go', THREAD);
    await parks(harness);
    await harness.execute(
      decide('a', {
        action: 'deny',
      }),
      THREAD,
    );
    expect(await text(harness)).toBe('a:rejected c=c-out b:skipped<a d=d(c-out) e:skipped<a');
    await harness.close();
  });

  it.each([
    [
      'live',
      false,
    ],
    [
      'from storage',
      true,
    ],
  ])('goes on from the step that failed, when retried %s', async (_name, isParked) => {
    const storage = swapStorage();
    const log: string[] = [];
    const state = {
      ok: false,
    };
    const harness = rig(
      storage,
      [
        [
          path('one', log),
          flaky('two', log, state),
        ],
      ],
      {
        ...(isParked
          ? {}
          : {
              park: false,
            }),
      },
    );
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    if (isParked) {
      await parks(harness);
    }
    state.ok = true;
    await harness.execute(
      decide('one > two', {
        action: 'allow',
      }),
      THREAD,
    );
    expect(await text(harness)).toBe('one > two=two-out');
    expect(log).toEqual([
      'one',
      'two',
      'two',
    ]);
    await harness.close();
  });

  it('gives its place under `concurrency` away while it is held, and queues for one to run again', async () => {
    const log: string[] = [];
    const state = {
      ok: false,
    };
    const slow = gate();
    const harness = rig(
      swapStorage(),
      [
        flaky('a', log, state),
        path('c', log, slow.promise),
        path('g', log),
      ],
      {
        concurrency: 1,
      },
    );
    await harness.execute('go', THREAD);
    await eventually(() => log.includes('c'));
    state.ok = true;
    await harness.execute(
      decide('a', {
        action: 'allow',
      }),
      THREAD,
    );
    await sleep(20);
    expect(log).toEqual([
      'a',
      'c',
    ]);
    slow.open();
    expect(await text(harness)).toBe('a=a-out c=c-out g=g-out');
    expect(log.filter((id) => id === 'a')).toHaveLength(2);
    await harness.close();
  });

  it('works in a harness with no storage, where the turn stays live', async () => {
    const log: string[] = [];
    const harness = new AgentHarness({
      name: 'live',
      params: {},
      agentGraph: graph(abc(log)),
    });
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    await harness.execute(
      decide('a', {
        output: 'x',
      }),
      THREAD,
    );
    expect(await text(harness)).toBe('a=x c=c-out b=b(x) d=d(c-out) e=e(b(x))');
    await harness.close();
  });

  it('is told on the stream, and can be answered by `onHeld`', async () => {
    const log: string[] = [];
    const harness = new AgentHarness({
      name: 'live',
      params: {},
      agentGraph: graph(abc(log)),
      onHeld: (call) =>
        call.reason === 'path'
          ? {
              output: `fixed ${call.name}`,
            }
          : undefined,
    });
    await harness.execute('go', THREAD);
    expect(await text(harness)).toContain('b=b(fixed a)');
    await harness.close();
  });

  it('leaves the turn cancellable', async () => {
    const storage = swapStorage();
    const harness = rig(storage, abc([]), {
      park: false,
    });
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    await harness.abort(THREAD);
    await expect(harness.getAgentResponse(THREAD)).rejects.toThrow();
    expect(await harness.pending(THREAD)).toEqual([]);
    await harness.close();
  });
});

describe('a path that has not started', () => {
  const chain = (log: string[], hold?: Promise<void>): Paths => [
    path('a', log, hold),
    path('c', log),
    after(
      'b',
      [
        'a',
      ],
      log,
    ),
    after(
      'e',
      [
        'b',
      ],
      log,
    ),
    after(
      'd',
      [
        'c',
      ],
      log,
    ),
  ];

  it('withdrawn while its dependency runs never starts, and the rest goes on', async () => {
    const log: string[] = [];
    const running = gate();
    const harness = rig(swapStorage(), chain(log, running.promise));
    await harness.execute('go', THREAD);
    await eventually(async () => (await statuses(harness)).includes('d:done'));
    expect(await statuses(harness)).toBe('a:running c:done b:pending e:pending d:done');
    await harness.execute(
      decide('b', {
        action: 'deny',
      }),
      THREAD,
    );
    // Said twice, it is said once.
    await harness.execute(
      decide('b', {
        action: 'deny',
      }),
      THREAD,
    );
    running.open();
    expect(await text(harness)).toBe('a=a-out c=c-out b:skipped e:skipped<b d=d(c-out)');
    expect(log).not.toContain('b');
    await harness.close();
  });

  it('withdrawn from a new process, behind a failure, stays withdrawn when that is fixed', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const build = () =>
      rig(storage, [
        failing('a', log),
        after(
          'b',
          [
            'a',
          ],
          log,
        ),
        after(
          'd',
          [
            'a',
          ],
          log,
        ),
      ]);
    const first = build();
    await first.execute('go', THREAD);
    await parks(first);
    await first.close();
    const second = build();
    await second.execute(
      decide('b', {
        action: 'deny',
      }),
      THREAD,
    );
    await parks(second);
    expect(await statuses(second)).toBe('a:held b:withdrawn d:blocked<a');
    await second.close();
    const third = build();
    await third.execute(
      decide('a', {
        output: 'x',
      }),
      THREAD,
    );
    expect(await text(third)).toBe('a=x b:skipped d=d(x)');
    expect(log).toEqual([
      'a',
      'd',
    ]);
    await third.close();
  });

  it('can be completed by hand before its turn comes', async () => {
    const log: string[] = [];
    const running = gate();
    const harness = rig(swapStorage(), chain(log, running.promise));
    await harness.execute('go', THREAD);
    await eventually(() => log.includes('d'));
    await harness.execute(
      decide('b', {
        output: 'early',
      }),
      THREAD,
    );
    await eventually(() => log.includes('e'));
    running.open();
    expect(await text(harness)).toBe('a=a-out c=c-out b=early e=e(early) d=d(c-out)');
    expect(log).not.toContain('b');
    await harness.close();
  });
});

describe('decisions', () => {
  it('delivered together, and twice, from several processes, run each dependent once', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const build = () =>
      rig(storage, [
        failing('a', log),
        failing('c', log),
        after(
          'b',
          [
            'a',
          ],
          log,
        ),
        after(
          'd',
          [
            'c',
          ],
          log,
        ),
        after(
          'j',
          [
            'b',
            'd',
          ],
          log,
        ),
      ]);
    const first = build();
    await first.execute('go', THREAD);
    await parks(first);
    await first.close();
    log.length = 0;
    const harnesses = [
      build(),
      build(),
      build(),
    ];
    // What a sender that retries may see once the graph has gone on or ended.
    const sent = await Promise.allSettled(
      harnesses.flatMap((harness) => [
        harness.execute(
          decide('a', {
            output: 'A',
          }),
          THREAD,
        ),
        harness.execute(
          decide('c', {
            output: 'C',
          }),
          THREAD,
        ),
      ]),
    );
    expect(sent.some((s) => s.status === 'fulfilled')).toBe(true);
    await eventually(async () => {
      const turn = (await harnesses[0]?.getStoredThread('t'))?.turn;
      return turn === undefined;
    });
    expect(log.sort()).toEqual([
      'b',
      'd',
      'j',
    ]);
    await Promise.all(harnesses.map((harness) => harness.close()));
  });

  it('that land at any moment of the turn coming to rest are not lost', async () => {
    for (let delay = 0; delay <= 44; delay += 4) {
      const storage = swapStorage();
      const log: string[] = [];
      const build = () =>
        rig(storage, [
          failing('a', log),
          after(
            'b',
            [
              'a',
            ],
            log,
          ),
        ]);
      const owner = build();
      const other = build();
      await owner.execute('go', THREAD);
      await eventually(async () => (await other.pending(THREAD)).length === 1);
      await sleep(delay);
      await other.execute(
        decide('a', {
          output: 'x',
        }),
        THREAD,
      );
      await eventually(async () => (await other.getStoredThread('t'))?.turn === undefined);
      expect(log).toEqual([
        'a',
        'b',
      ]);
      await owner.close();
      await other.close();
    }
  }, 30_000);

  it('that land as the path is held are not lost on storage slower than the grace', async () => {
    const base = swapStorage();
    const log: string[] = [];
    const paths = (): Paths => [
      failing('a', log),
      after(
        'b',
        [
          'a',
        ],
        log,
      ),
    ];
    const other = rig(base, paths());
    let isSlow = false;
    const pace = async <T>(work: Promise<T>): Promise<T> => {
      await sleep(isSlow ? 30 : 0);
      return work;
    };
    const owner = rig(
      {
        ...base,
        swapGuarded: undefined,
        get: (key) => pace(base.get(key)),
        swap: async (key, previous, next) => {
          assert(base.swap);
          const isSwapped = await pace(base.swap(key, previous, next));
          if (!isSlow && JSON.stringify(next).includes('"state":"held"')) {
            isSlow = true;
            await other.execute(
              decide('a', {
                output: 'x',
              }),
              THREAD,
            );
          }
          return isSwapped;
        },
      },
      paths(),
    );
    await owner.execute('go', THREAD);
    expect(await text(owner)).toBe('a=x b=b(x)');
    expect(isSlow).toBe(true);
    expect(log).toEqual([
      'a',
      'b',
    ]);
    await owner.close();
    await other.close();
  });

  it('that land while the graph closes start nothing that the closing then takes for waiting', async () => {
    for (let after0 = 0; after0 <= 6; after0 += 1) {
      const base = swapStorage();
      let isSlow = false;
      const pace = async <T>(work: () => Promise<T>): Promise<T> => {
        await sleep(isSlow ? 4 : 0);
        return work();
      };
      const log: string[] = [];
      const last = gate();
      const behind = [
        'y0',
        'y1',
        'y2',
        'y3',
        'x',
      ].map((id) =>
        after(
          id,
          [
            'a',
          ],
          log,
        ),
      );
      const harness = rig(
        {
          ...base,
          swapGuarded: undefined,
          get: (key) => pace(() => base.get(key)),
          swap: (key, previous, next) =>
            pace(async () => {
              assert(base.swap);
              return base.swap(key, previous, next);
            }),
        },
        [
          failing('a', log),
          path('b', log, last.promise),
          ...behind,
          {
            dependsOn: [
              'x',
            ],
            step: runCode<ContextData, DependentInput, string>({
              id: 'd',
              execute: async () => {
                log.push('d');
                throw new Error('d broke');
              },
            }),
          },
        ],
      );
      await harness.execute('go', THREAD);
      await eventually(async () => (await harness.pending(THREAD)).length === 1);
      await harness.execute(
        decide('a', {
          action: 'deny',
        }),
        THREAD,
      );
      isSlow = true;
      const decided = harness.execute(
        decide('x', {
          output: 'given',
        }),
        THREAD,
      );
      await sleep(4 * after0);
      last.open();
      // Refused when the graph closed first.
      const isAccepted = await decided.then(
        () => true,
        () => false,
      );
      if (isAccepted) {
        await eventually(async () => (await harness.pending(THREAD)).length === 1);
        await harness.execute(
          decide('d', {
            action: 'deny',
          }),
          THREAD,
        );
      }
      isSlow = false;
      await eventually(async () => (await harness.getStoredThread('t'))?.turn === undefined);
      expect(log).toEqual([
        'a',
        'b',
        ...(isAccepted
          ? [
              'd',
            ]
          : []),
      ]);
      await harness.close();
    }
  }, 3e4);

  it('are acted on whichever storage operation fails once', async () => {
    /** Runs the graph with the `at`th operation from the decision on failing. Resolves how many there were. */
    const run = async (at: number): Promise<number> => {
      const base = swapStorage();
      let count = -1;
      const pass = async <T>(work: () => Promise<T>): Promise<T> => {
        count += count < 0 ? 0 : 1;
        if (count === at) {
          throw new Error('storage failed');
        }
        return work();
      };
      const inbox = createInMemoryConnection({
        events: {
          reply: {
            replay: 'durable',
          },
        },
      });
      inbox.connection.emit('reply', 'an earlier one');
      let isBroken = true;
      const harness = new AgentHarness({
        name: 'open',
        params: {},
        agentGraph: graph([
          runCode<ContextData, string, string>({
            id: 'a',
            execute: async () => {
              if (isBroken) {
                throw new Error('a broke');
              }
              return 'x';
            },
          }),
          after(
            'b',
            [
              'a',
            ],
            [],
          ),
          [
            step.wait<ContextData, string>({
              id: 'wait',
              connection: 'inbox',
              event: 'reply',
              execution: {
                replayKey: () => 'the-reply',
              },
              around: runCode<ContextData, string, string>({
                id: 'ask',
                execute: async () => 'asked',
              }),
            }),
            runCode<ContextData, unknown, string>({
              id: 'c',
              execute: async () => 'heard',
            }),
          ],
          invokeTool<ContextData, string, string>({
            id: 'send',
            tool: tool({
              name: 'send',
              description: 'Sends.',
              input: z.string(),
              output: z.string(),
              needsApproval: true,
              execute: async () => 'sent',
            }),
          }),
        ]),
        connections: {
          inbox,
        },
        environment: {
          storage: {
            adapter: {
              ...base,
              swapGuarded: undefined,
              getMany: undefined,
              get: (key) => pass(() => base.get(key)),
              list: (prefix) => pass(() => base.list(prefix)),
              delete: (key) => pass(() => base.delete(key)),
              set: (key, value) => pass(() => base.set(key, value)),
              swap: (key, previous, next) =>
                pass(async () => {
                  assert(base.swap);
                  return base.swap(key, previous, next);
                }),
            },
            lease: {
              waitMs: 0,
              cut: {
                delayMs: 1,
              },
            },
            park: {
              graceMs: 5,
              wakeDebounceMs: 1,
            },
          },
        },
      });
      await harness.execute('go', THREAD);
      await parks(harness);
      isBroken = false;
      count = 0;
      /** Allows whatever waits for a person. */
      const allow = async (): Promise<void> => {
        for (const { callId } of await harness.pending(THREAD)) {
          await harness.execute(
            decide(callId, {
              action: 'allow',
            }),
            THREAD,
          );
        }
      };
      await allow().catch(() => undefined);
      inbox.connection.emit('reply', 'hello');
      let isOver = false;
      await eventually(async () => {
        if (!isOver) {
          // Whoever was not told that a decision was taken sends it again. No path fails for
          // storage.
          const paths = await pathsOf(harness).catch(() => []);
          expect(paths.filter(({ id, error }) => error && id !== 'a')).toEqual([]);
          await allow().catch(() => undefined);
          await harness.wake().catch(() => []);
          const stored = await harness.getStoredThread('t').catch(() => undefined);
          isOver = stored !== undefined && stored.turn === undefined;
        }
        return isOver;
      });
      const outcome = await text(harness).catch((error: unknown) => String(error));
      // The very last read of a turn that is over says so to whoever asked.
      expect([
        'a=x b=b(x) wait > c=heard send=sent',
        'Error: storage failed',
      ]).toContain(outcome);
      await harness.close();
      return count;
    };
    const total = await run(-2);
    for (let at = 1; at <= total; at += 8) {
      await Promise.all(
        Array.from(
          {
            length: 8,
          },
          (_unused, offset) => run(at + offset),
        ),
      );
    }
  }, 6e4);

  it('for a running path are kept in case it fails, when they give its output', async () => {
    const log: string[] = [];
    const fails = gate();
    const succeeds = gate();
    const harness = rig(swapStorage(), [
      runCode<ContextData, string, string>({
        id: 'a',
        execute: async () => {
          log.push('a');
          await fails.promise;
          throw new Error('broke');
        },
      }),
      path('c', log, succeeds.promise),
    ]);
    await harness.execute('go', THREAD);
    await eventually(() => log.length === 2);
    for (const id of [
      'a',
      'c',
    ]) {
      expect(
        await refusal(
          harness.execute(
            decide(id, {
              action: 'deny',
            }),
            THREAD,
          ),
        ),
      ).toContain('running');
      await harness.execute(
        decide(id, {
          output: 'by hand',
        }),
        THREAD,
      );
    }
    fails.open();
    succeeds.open();
    expect(await text(harness)).toBe('a=by hand c=c-out');
    await harness.close();
  });

  it('that do not fit the path are refused', async () => {
    const log: string[] = [];
    const running = gate();
    const harness = rig(swapStorage(), [
      failing('a', log),
      path('c', log),
      path('r', log, running.promise),
      after(
        'b',
        [
          'a',
        ],
        log,
      ),
    ]);
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    await eventually(async () => (await statuses(harness)).includes('c:done'));
    const refused = (item: DecisionItem) => refusal(harness.execute(item, THREAD));
    expect(
      await refused(
        decide('a', {
          action: 'guide',
        }),
      ),
    ).toContain('allow');
    expect(
      await refused(
        decide('b', {
          action: 'allow',
        }),
      ),
    ).toContain('has not failed');
    expect(
      await refused(
        decide('c', {
          output: 'x',
        }),
      ),
    ).toContain('has ended');
    expect(
      await refused(
        decide('nope', {
          output: 'x',
        }),
      ),
    ).toContain('no call');
    running.open();
    await harness.abort(THREAD);
    await harness.close();
  });

  it('name a path by its `callId` when two open graphs use one id', async () => {
    const log: string[] = [];
    const harness = rig(
      swapStorage(),
      [
        graph([
          failing('x', log),
        ]),
        graph([
          failing('x', log),
        ]),
      ].map((g, i) => ({
        ...g,
        id: `g${i}`,
      })),
    );
    await harness.execute('go', THREAD);
    await parks(harness);
    expect(
      await refusal(
        harness.execute(
          decide('x', {
            output: '1',
          }),
          THREAD,
        ),
      ),
    ).toContain('callId');
    for (const call of await harness.pending(THREAD)) {
      await harness.execute(
        decide(call.callId, {
          output: 'ok',
        }),
        THREAD,
      );
    }
    expect(await text(harness)).toBe('g0=x=ok g1=x=ok');
    await harness.close();
  });
});

describe('a path that waits', () => {
  it.each([
    [
      'by where it is',
      undefined,
    ],
    [
      'by a replayKey',
      () => 'k',
    ],
  ] as const)('starts its time over when it is run again after running out, found %s', async (_name, replayKey) => {
    const storage = swapStorage();
    const mailbox: string[] = [];
    let now = 1e6;
    const build = () =>
      new AgentHarness({
        name: 'waits',
        params: {},
        now: () => now,
        connections: {
          inbox: defineSource({
            events: {
              reply: z.object({
                text: z.string(),
              }),
            },
            async start({ emit, cursor, signal }) {
              for (let next = cursor === null ? 0 : Number(cursor) + 1; !signal.aborted; ) {
                const reply = mailbox[next];
                if (reply === undefined) {
                  await sleep(1);
                  continue;
                }
                await emit({
                  type: 'reply',
                  id: `reply-${next}`,
                  cursor: String(next),
                  payload: {
                    text: reply,
                  },
                });
                next += 1;
              }
            },
          }),
        },
        agentGraph: graph([
          [
            step.wait<ContextData, string>({
              id: 'w',
              connection: 'inbox',
              event: 'reply',
              timeoutMs: 1e5,
              replayKey,
            }),
            runCode<ContextData, unknown, string>({
              id: 'read',
              execute: async (output) => JSON.stringify(output),
            }),
          ],
        ]),
        environment: {
          storage: {
            adapter: storage,
            lease: {
              waitMs: 0,
            },
            park: {
              graceMs: 50,
              autoWake: false,
            },
          },
        },
      });
    const first = build();
    await first.execute('go', THREAD);
    expect((await first.getAgentResponse(THREAD)).parked).toEqual({
      wakeAt: 1e6 + 1e5,
    });
    await first.close();

    now += 2e5;
    const second = build();
    await second.wake(THREAD);
    await parks(second);
    await second.execute(
      decide('w > read', {
        action: 'allow',
      }),
      THREAD,
    );
    expect((await second.getAgentResponse(THREAD)).parked).toEqual({
      wakeAt: now + 1e5,
    });
    mailbox.push('late');
    await second.wake(THREAD);
    expect(await text(second)).toContain('late');
    await second.close();
  });

  it('starts its time over whenever in a resume it is set to run again', async () => {
    for (let readAt = 1; readAt <= 3; readAt += 1) {
      const storage = swapStorage();
      const log: string[] = [];
      let now = 1e6;
      const build = (adapter: StorageAdapter) =>
        new AgentHarness({
          name: 'waits',
          params: {},
          now: () => now,
          connections: {
            inbox: defineSource({
              events: {
                reply: z.object({}),
              },
              async start({ signal }) {
                await new Promise((resolve) => signal.addEventListener('abort', resolve));
              },
            }),
          },
          agentGraph: graph([
            [
              step.wait<ContextData, string>({
                id: 'w',
                connection: 'inbox',
                event: 'reply',
                timeoutMs: 1e5,
              }),
              path('read', log),
            ] as const,
            failing('x', log),
          ]),
          environment: {
            storage: {
              adapter,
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
      const first = build(storage);
      await first.execute('go', THREAD);
      await first.getAgentResponse(THREAD);
      now += 2e5;
      await first.wake(THREAD);
      await parks(first);
      expect(await statuses(first)).toBe('w > read:held x:held');
      await first.close();

      // The turn resumes for `x`, and `w` is allowed at the nth time its record is read.
      const decider = build(storage);
      const records = heldCallsOf(decider).paths;
      const executionId = (await decider.getStoredThread('t'))?.turn?.executionId;
      assert(executionId);
      let reads = 0;
      const spied: StorageAdapter = Object.assign(Object.create(storage), {
        get: async (key: string) => {
          const value = await storage.get(key);
          if (key.includes(':path:') && key.endsWith('[w > read]')) {
            reads += 1;
            if (reads === readAt) {
              await records.decide(executionId, 'w > read', {
                decision: {
                  action: 'allow',
                },
              });
            }
          }
          return value;
        },
      });
      const second = build(spied);
      await second.wake(THREAD);
      await second.getAgentResponse(THREAD);
      await eventually(async () => (await statuses(second)) === 'w > read:running x:held');
      await second.close();
      await decider.close();
    }
  });
});

describe('a graph', () => {
  it('replays from a cassette what was decided for it', async () => {
    const cassettes = createInMemoryStorage();
    const log: string[] = [];
    const build = () =>
      new AgentHarness({
        name: 'taped',
        params: {},
        cassette: true,
        environment: {
          storage: {
            adapter: cassettes,
          },
        },
        agentGraph: graph([
          failing('a', log),
          failing('x', log),
          after(
            'b',
            [
              'a',
            ],
            log,
          ),
          after(
            'w',
            [
              'a',
            ],
            log,
          ),
        ]),
      });
    const first = build();
    await first.execute('go', THREAD);
    await eventually(async () => (await first.pending(THREAD)).length === 2);
    await first.execute(
      decide('w', {
        action: 'deny',
      }),
      THREAD,
    );
    await first.execute(
      decide('x', {
        action: 'deny',
      }),
      THREAD,
    );
    await first.execute(
      decide('a', {
        output: 'A',
      }),
      THREAD,
    );
    const recorded = await text(first);
    expect(recorded).toBe('a=A x:rejected b=b(A) w:skipped');
    await first.close();

    const second = build();
    await second.execute('go', THREAD);
    expect(await text(second)).toBe(recorded);
    await second.close();
  });

  it('whose merge fails keeps what was decided when it is retried', async () => {
    const log: string[] = [];
    let merges = 0;
    const harness = new AgentHarness({
      name: 'retried',
      params: {},
      agentGraph: loop<ContextData, string, string>({
        id: 'again',
        until: until.maxSteps(1),
        onError: () => 'retry',
        steps: [
          {
            ...graph([
              failing('a', log),
            ]),
            merge: (results: SettleResult<string>[]) => {
              merges += 1;
              if (merges === 1) {
                throw new NoeticErrorImpl({
                  kind: 'step_failed',
                  stepId: 'tasks',
                  cause: new Error('merge broke'),
                  retriesExhausted: false,
                });
              }
              return outcomes(results);
            },
          },
        ],
      }),
    });
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    await harness.execute(
      decide('a', {
        output: 'x',
      }),
      THREAD,
    );
    expect(await text(harness)).toBe('a=x');
    expect(log).toEqual([
      'a',
    ]);
    await harness.close();
  });

  it('that a sibling cancelled leaves its paths to the host that took the turn over', async () => {
    const storage = swapStorage();
    const broken = gate();
    let isBroken = false;
    const open = (adapter: StorageAdapter, x: () => Promise<string>) =>
      rig(adapter, [
        inParallel<ContextData, string, string>({
          id: 'outer',
          mode: 'all',
          paths: [
            graph([
              failing('a', []),
            ]),
            runCode<ContextData, string, string>({
              id: 'x',
              execute: x,
            }),
          ],
          merge: (results) => results.join(' + '),
        }),
      ]);
    const held = holding(
      storage,
      ({ name, key }) => isBroken && name === 'write' && key.endsWith('[a]'),
    );
    const slow = open(held.adapter, async () => {
      await broken.promise;
      isBroken = true;
      throw new Error('x broke');
    });
    const isAsked = async () => (await slow.pending(THREAD)).some(({ name }) => name === 'a');
    await slow.execute('go', THREAD);
    await eventually(isAsked);
    broken.open();
    await held.reached;
    await storage.delete('turn-lease:t');
    const begun = gate();
    const next = open(storage, () => {
      begun.open();
      return new Promise(() => {});
    });
    void next
      .wake({
        threadId: 't',
      })
      .catch(() => undefined);
    await begun.promise;
    await sleep(40);

    held.release();
    await sleep(40);
    expect(await isAsked()).toBe(true);
    void next.abort(THREAD).catch(() => undefined);
    await next.close();
    await slow.close();
  });

  it('that a sibling cancelled keeps what was decided when what encloses it runs again', async () => {
    const log: string[] = [];
    const broken = gate();
    const state = {
      ok: false,
    };
    const x = runCode<ContextData, string, string>({
      id: 'x',
      execute: async () => {
        await broken.promise;
        if (!state.ok) {
          throw new Error('x broke');
        }
        return 'x-out';
      },
    });
    const inner = graph([
      failing('a', log),
      after(
        'q',
        [
          'a',
        ],
        log,
      ),
      failing('given', log),
    ]);
    const harness = rig(swapStorage(), [
      inParallel<ContextData, string, string>({
        id: 'outer',
        mode: 'all',
        paths: [
          inner,
          x,
        ],
        merge: (results) => results.join(' + '),
      }),
    ]);
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 2);
    const before = (await harness.pending(THREAD)).find(({ name }) => name === 'a');
    assert(before);
    await harness.execute(
      decide('q', {
        action: 'deny',
      }),
      THREAD,
    );
    await harness.execute(
      decide('given', {
        output: 'by hand',
      }),
      THREAD,
    );
    broken.open();
    // The outer path is all that is held: nobody is asked about a graph that is not running.
    await eventually(async () =>
      (await harness.pending(THREAD)).some((held) => held.name === 'outer'),
    );
    expect((await harness.pending(THREAD)).map((held) => held.name)).toEqual([
      'outer',
    ]);
    state.ok = true;
    await harness.execute(
      decide('outer', {
        action: 'allow',
      }),
      THREAD,
    );
    await eventually(async () => (await harness.pending(THREAD)).some((held) => held.name === 'a'));
    // It failed anew, so what was decided about the earlier failure is not about this one.
    expect(
      await refusal(
        harness.execute(
          decide(
            before.callId,
            {
              action: 'deny',
            },
            before.argsHash,
          ),
          THREAD,
        ),
      ),
    ).toContain('different arguments');
    await harness.execute(
      decide('a', {
        output: 'a-out',
      }),
      THREAD,
    );
    expect(await text(harness)).toBe('outer=a=a-out q:skipped given=by hand + x-out');
    expect(log).toEqual([
      'a',
      'given',
      'a',
    ]);
    await harness.close();
  });

  it('that is being cancelled keeps a decision or refuses it', async () => {
    const log: string[] = [];
    const broken = gate();
    let isBreaking = false;
    const inner = swapStorage();
    let late: Promise<boolean> | undefined;
    const storage: StorageAdapter = {
      ...inner,
      // While the graph is given up, somebody completes one of its paths.
      async get<T>(key: string) {
        if (isBreaking && key.includes(':path:') && key.endsWith('[c]')) {
          late ??= harness
            .execute(
              decide('a', {
                output: 'by hand',
              }),
              THREAD,
            )
            .then(
              () => true,
              () => false,
            );
          await late;
        }
        return inner.get<T>(key);
      },
    };
    const harness = rig(storage, [
      inParallel<ContextData, string, string>({
        id: 'outer',
        mode: 'all',
        paths: [
          graph([
            failing('a', log),
            after(
              'c',
              [
                'a',
              ],
              log,
            ),
          ]),
          runCode<ContextData, string, string>({
            id: 'x',
            execute: async () => {
              await broken.promise;
              isBreaking = true;
              throw new Error('x broke');
            },
          }),
        ],
        merge: (results) => results.join(' + '),
      }),
    ]);
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    broken.open();
    await eventually(async () =>
      (await harness.pending(THREAD)).some((held) => held.name === 'outer'),
    );
    assert(late);
    const isKept = (await pathsOf(harness)).some((p) => p.id === 'a' && p.status === 'done');
    expect(isKept).toBe(await late);
    await harness.close();
  });

  it('that a race gave up holds nothing for a person any more', async () => {
    const log: string[] = [];
    const slow = gate();
    const rest = gate();
    const harness = rig(swapStorage(), [
      inParallel<ContextData, string, string>({
        id: 'race',
        mode: 'race',
        paths: [
          graph([
            failing('a', log),
            failing('b', log),
          ]),
          path('winner', log, slow.promise),
        ],
      }),
      path('rest', log, rest.promise),
    ]);
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 2);
    await harness.execute(
      decide('b', {
        output: 'by hand',
      }),
      THREAD,
    );
    slow.open();
    await eventually(async () => (await harness.pending(THREAD)).length === 0);
    // Nor is what was decided kept: nothing runs that graph again.
    await eventually(async () => (await pathsOf(harness)).length === 2);
    rest.open();
    expect(await text(harness)).toBe('race=winner-out rest=rest-out');
    await harness.close();
  });
});

describe('a prerequisite outside the graph', () => {
  it('is a path that checks it, held until the host says it is done', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const done = new Set([
      'old-1',
    ]);
    const outside = (id: string): Path =>
      runCode({
        id,
        execute: async () => {
          if (!done.has(id)) {
            throw new Error(`${id} is not done`);
          }
          return `${id} was done`;
        },
      });
    const build = () =>
      rig(storage, [
        outside('old-1'),
        outside('old-2'),
        after(
          'a',
          [
            'old-1',
          ],
          log,
        ),
        after(
          'b',
          [
            'old-2',
          ],
          log,
        ),
      ]);
    const first = build();
    await first.execute('go', THREAD);
    await parks(first);
    expect(log).toEqual([
      'a',
    ]);
    await first.close();
    done.add('old-2');
    const second = build();
    await second.execute(
      decide('old-2', {
        action: 'allow',
      }),
      THREAD,
    );
    await text(second);
    expect(log).toEqual([
      'a',
      'b',
    ]);
    await second.close();
  });
});

describe('an open graph under a newer flow, a lost write or a lost race', () => {
  /** `storage`, with `spoil` told of each path record that is about to be swapped in. */
  function spoiled(
    storage: StorageAdapter,
    spoil: (record: Record<string, unknown>, swapIn: () => Promise<boolean>) => Promise<boolean>,
  ): StorageAdapter {
    const { swap, swapGuarded } = storage;
    assert(swap);
    return Object.assign(Object.create(storage), {
      swap: (key: string, prev: unknown, next: unknown) => {
        const swapIn = () => swap.call(storage, key, prev, next);
        const isRecord = key.includes(':path:') && typeof next === 'object' && next !== null;
        return isRecord
          ? spoil(
              {
                ...next,
              },
              swapIn,
            )
          : swapIn();
      },
      ...(swapGuarded && {
        swapGuarded: <T>(write: {
          key: string;
          prev: T | null;
          next: T;
          guard: Parameters<NonNullable<StorageAdapter['swapGuarded']>>[0]['guard'];
        }) => {
          const swapIn = () => swapGuarded.call(storage, write);
          const { next } = write;
          return write.key.includes(':path:') && typeof next === 'object' && next !== null
            ? spoil(Object.fromEntries(Object.entries(next)), swapIn)
            : swapIn();
        },
      }),
    });
  }

  function countWakes(harness: AgentHarness): () => number {
    const wake = harness.wake.bind(harness);
    let count = 0;
    harness.wake = (options) => {
      count += 1;
      return wake(options);
    };
    return () => count;
  }

  it('a decision on a path that a newer flow dropped wakes the turn once, and sets no time', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const first = rig(storage, [
      failing('a', log),
      failing('c', log),
    ]);
    await first.execute('go', THREAD);
    await parks(first);
    await first.close();

    const second = rig(storage, [
      failing('a', log),
    ]);
    const wakes = countWakes(second);
    await second.execute(
      decide('c', {
        output: 'x',
      }),
      THREAD,
    );
    await sleep(300);
    expect(wakes()).toBeLessThanOrEqual(2);
    expect(await statuses(second)).toBe('a:held c:done');
    expect(await second.getNextWakeTime()).toBeUndefined();
    await second.close();
  });

  it('a decision on a graph that a newer flow does not reach wakes the turn once', async () => {
    const storage = swapStorage();
    const log: string[] = [];
    const first = rig(storage, [
      failing('a', log),
    ]);
    await first.execute('go', THREAD);
    await parks(first);
    await first.close();

    const second = new AgentHarness({
      name: 'open',
      params: {},
      agentGraph: inParallel<ContextData, string, string>({
        id: 'other',
        mode: 'settle',
        onFailure: 'hold',
        paths: [
          failing('z', log),
        ],
        merge: outcomes,
      }),
      environment: {
        storage: {
          adapter: storage,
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
    const wakes = countWakes(second);
    await second.execute(
      decide('a', {
        output: 'x',
      }),
      THREAD,
    );
    await sleep(300);
    expect(wakes()).toBeLessThanOrEqual(2);
    expect(await second.getNextWakeTime()).toBeUndefined();
    await second.close();
  });

  it('a decision made the moment a path fails is not taken for a new one later', async () => {
    const log: string[] = [];
    const storage = swapStorage();
    const decider = rig(storage, []);
    let isDecided = false;
    const adapter = spoiled(storage, async (record, swapIn) => {
      const isSwapped = await swapIn();
      if (record.id === 'i' && record.state === 'held' && !isDecided) {
        isDecided = true;
        await decider.execute(
          decide('i', {
            action: 'deny',
          }),
          THREAD,
        );
      }
      return isSwapped;
    });
    const harness = rig(adapter, [
      inParallel<ContextData, string, string>({
        id: 'inner',
        mode: 'settle',
        onFailure: 'hold',
        paths: [
          failing('i', log),
        ],
        merge: () => {
          throw new Error('no merge');
        },
      }),
    ]);
    const wakes = countWakes(harness);
    await harness.execute('go', THREAD);
    await harness.getAgentResponse(THREAD);
    await sleep(300);
    expect(isDecided).toBe(true);
    expect(wakes()).toBeLessThanOrEqual(2);
    expect(await statuses(harness)).toContain('inner:held');
    await harness.close();
    await decider.close();
  });

  it('a decision reaches its path though the write that notes so fails after it landed', async () => {
    const log: string[] = [];
    const storage = swapStorage();
    let wasNews = false;
    let isSpoiled = false;
    const adapter = spoiled(storage, async (record, swapIn) => {
      const isSwapped = await swapIn();
      if (record.id === 'a' && wasNews && !record.isNews && !isSpoiled) {
        isSpoiled = true;
        throw new Error('the connection was lost');
      }
      wasNews ||= record.isNews === true;
      return isSwapped;
    });
    const harness = rig(
      adapter,
      [
        failing('a', log),
        after(
          'b',
          [
            'a',
          ],
          log,
        ),
      ],
      {
        park: false,
      },
    );
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    await harness.execute(
      decide('a', {
        output: 'A',
      }),
      THREAD,
    );
    expect(await text(harness)).toBe('a=A b=b(A)');
    expect(isSpoiled).toBe(true);
    await harness.close();
  });

  for (const park of [
    false,
    undefined,
  ] as const) {
    it(`a completed step with a replayKey does not run again on a retry, ${park === false ? 'live' : 'parked'}`, async () => {
      const log: string[] = [];
      const state = {
        ok: false,
      };
      const harness = rig(
        swapStorage(),
        [
          [
            runCode<ContextData, string, string>({
              id: 'one',
              replayKey: () => 'k1',
              execute: async () => {
                log.push('one');
                return '1';
              },
            }),
            flaky('a', log, state),
          ],
        ],
        {
          park,
        },
      );
      await harness.execute('go', THREAD);
      await eventually(async () => (await harness.pending(THREAD)).length === 1);
      if (park === undefined) {
        await parks(harness);
      }
      state.ok = true;
      await harness.execute(
        decide('one > a', {
          action: 'allow',
        }),
        THREAD,
      );
      await text(harness);
      expect(log).toEqual([
        'one',
        'a',
        'a',
      ]);
      await harness.close();
    });
  }

  it('a path a race gave up is told to `onHeld` as cancelled', async () => {
    const log: string[] = [];
    const slow = gate();
    const rest = gate();
    const settled: unknown[] = [];
    const harness = new AgentHarness({
      name: 'race',
      params: {},
      agentGraph: graph([
        inParallel<ContextData, string, string>({
          id: 'race',
          mode: 'race',
          paths: [
            graph([
              failing('a', log),
            ]),
            path('winner', log, slow.promise),
          ],
        }),
        path('rest', log, rest.promise),
      ]),
      onHeld: async (_call, { signal }) => {
        slow.open();
        await new Promise((resolve) => signal.addEventListener('abort', resolve));
        settled.push(signal.reason);
        return undefined;
      },
    });
    await harness.execute('go', THREAD);
    await eventually(() => settled.length === 1);
    expect(settled).toMatchObject([
      {
        name: 'a',
        by: 'cancelled',
      },
    ]);
    rest.open();
    await text(harness);
    await harness.close();
  });
});

describe('a graph that resumes with paths under way', () => {
  const CONCURRENCY = 1;

  const read = runCode<ContextData, unknown, string>({
    id: 'read',
    execute: async () => 'read',
  });

  function mailboxOf(mail: string[]) {
    return defineSource({
      events: {
        reply: z.object({}),
        other: z.object({}),
      },
      async start({ emit, cursor, signal }) {
        for (let next = cursor === null ? 0 : Number(cursor) + 1; !signal.aborted; ) {
          if (next >= mail.length) {
            await sleep(1);
            continue;
          }
          await emit({
            type: 'reply',
            id: `reply-${next}`,
            cursor: String(next),
            payload: {},
          });
          next += 1;
        }
      },
    });
  }

  const parking = (autoWake: boolean) => ({
    storage: {
      adapter: swapStorage(),
      lease: {
        waitMs: 0,
      },
      park: {
        graceMs: 50,
        autoWake,
      },
    },
  });

  it('goes on with them before it starts others', async () => {
    const mail: string[] = [];
    const log: string[] = [];
    const harness = new AgentHarness({
      name: 'resumes',
      params: {},
      connections: {
        inbox: mailboxOf(mail),
      },
      environment: parking(false),
      agentGraph: graph(
        [
          after(
            'a',
            [
              'p',
            ],
            log,
          ),
          [
            step.wait<ContextData, string>({
              id: 'b',
              connection: 'inbox',
              event: 'reply',
            }),
            read,
          ],
          path('p', log),
        ],
        CONCURRENCY,
      ),
    });
    await harness.execute('go', THREAD);
    await parks(harness);
    expect(await statuses(harness)).toBe('a:pending b > read:running p:pending');
    await harness.execute(
      decide('p', {
        output: 'P',
      }),
      THREAD,
    );
    await parks(harness);
    // The place is `b`'s.
    expect(await statuses(harness)).toBe('a:pending b > read:running p:done');
    mail.push('hello');
    await harness.wake(THREAD);
    expect(await text(harness)).toBe('a=a(P) b > read=read p=P');
    expect(log).toEqual([
      'a',
    ]);
    await harness.close();
  });

  it('takes the answer to a call one of them holds', async () => {
    const log: string[] = [];
    const harness = new AgentHarness({
      name: 'resumes',
      params: {},
      environment: parking(true),
      agentGraph: graph(
        [
          after(
            'a',
            [
              'p',
            ],
            log,
          ),
          invokeTool<ContextData, string, string>({
            id: 'b',
            tool: tool({
              name: 'send',
              description: 'Sends.',
              input: z.string(),
              output: z.string(),
              needsApproval: true,
              execute: async () => {
                log.push('sent');
                return 'sent';
              },
            }),
          }),
          failing('p', log),
        ],
        CONCURRENCY,
      ),
    });
    await harness.execute('go', THREAD);
    await parks(harness);
    // `b` waits for its approval in the only place, so `p` has yet to start.
    await harness.execute(
      decide('p', {
        output: 'P',
      }),
      THREAD,
    );
    const [call] = await harness.pending(THREAD);
    assert(call);
    await harness.execute(
      decide(call.callId, {
        action: 'allow',
      }),
      THREAD,
    );
    await eventually(() => log.includes('a'));
    expect(log).toEqual([
      'sent',
      'a',
    ]);
    await harness.close();
  });
});

describe('an answer', () => {
  const approve = <I = string>(id: string, sent: string[]) =>
    invokeTool<ContextData, I, string>({
      id,
      tool: tool({
        name: id,
        description: 'Sends.',
        input: z.custom<I>(),
        output: z.string(),
        needsApproval: true,
        execute: async () => {
          sent.push(id);
          return id;
        },
      }),
    });

  it.each([
    [
      'an approval',
      (sent: string[]) => approve('send', sent),
      {
        action: 'allow',
      },
    ],
    [
      'an output for a held path',
      () =>
        graph([
          failing('a', []),
        ]),
      {
        output: 'by hand',
      },
    ],
  ] as const)('that is %s wakes the turn though the process died as it took it', async (_name, build, answer) => {
    const storage = swapStorage();
    const sent: string[] = [];
    let writes = Number.POSITIVE_INFINITY;
    const guarded = async <T>(write: () => Promise<T>): Promise<T> => {
      writes -= 1;
      if (writes < 0) {
        throw new Error('the process died');
      }
      return write();
    };
    const { swap } = storage;
    assert(swap);
    const dying: StorageAdapter = {
      ...storage,
      set: (key, value) => guarded(() => storage.set(key, value)),
      delete: (key) => guarded(() => storage.delete(key)),
      swap: (key, expected, next) => guarded(() => swap(key, expected, next)),
    };
    const process = (adapter: StorageAdapter): AgentHarness =>
      new AgentHarness({
        name: 'dies',
        params: {},
        agentGraph: build(sent),
        environment: {
          storage: {
            adapter,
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
    const first = process(dying);
    await first.execute('go', THREAD);
    await parks(first);
    const [held] = await first.pending(THREAD);
    assert(held);
    // The answer is the one write that lands.
    writes = 1;
    await first.execute(decide(held.callId, answer), THREAD).catch(() => undefined);

    const second = process(storage);
    expect(await second.pending(THREAD)).toEqual([]);
    expect(await second.getNextWakeTime()).toBeDefined();
    expect(await second.wake()).toEqual([
      't',
    ]);
    expect((await second.getAgentResponse(THREAD)).parked).toBeUndefined();
    await second.close();
  });

  it('taken up while storage fails leaves nothing of the turn attached', async () => {
    const storage = swapStorage();
    const { swap } = storage;
    assert(swap);
    let isFailing = false;
    const flaky: StorageAdapter = {
      ...storage,
      swap: async (key, expected, next) => {
        if (isFailing && key.includes(':path:')) {
          isFailing = false;
          throw new Error('storage blip');
        }
        return swap(key, expected, next);
      },
    };
    const options = () => ({
      connections: {
        app: createInMemoryConnection({
          surface: 'app',
          instance: 'same',
          operations: {
            'app.read': {
              effects: false,
              run: () => 'read',
            },
          },
        }),
      },
    });
    const harness = rig(flaky, [
      failing('a', []),
      after(
        'b',
        [
          'a',
        ],
        [],
      ),
    ]);
    await harness.execute('go', {
      ...THREAD,
      ...options(),
    });
    await parks(harness);
    const executionId = (await harness.getStoredThread('t'))?.turn?.executionId;
    assert(executionId);
    await heldCallsOf(harness).resolve(executionId, {
      callId: 'a',
      resolution: {
        output: 'A',
      },
    });
    isFailing = true;
    await harness.wake({
      ...THREAD,
      options: options(),
    });
    await harness.getAgentResponse(THREAD).catch(() => undefined);
    expect(isFailing).toBe(false);
    await harness.wake({
      ...THREAD,
      options: options(),
    });
    expect(await text(harness)).toBe('a=A b=b(A)');
    await harness.close();
  });

  it('outlives a failed read of what had started: the turn is cut, and goes on', async () => {
    const storage = swapStorage();
    const sent: string[] = [];
    let failures = 0;
    const flaky: StorageAdapter = {
      ...storage,
      list: async (prefix) => {
        if (failures > 0 && prefix.endsWith(':pending:')) {
          failures -= 1;
          throw new Error('storage blip');
        }
        return storage.list(prefix);
      },
    };
    const harness = new AgentHarness({
      name: 'cut',
      params: {},
      agentGraph: inParallel<ContextData, string, string>({
        id: 'tasks',
        mode: 'settle',
        concurrency: 1,
        paths: [
          path('a', []),
          {
            dependsOn: [
              'a',
            ],
            step: approve<DependentInput>('b', sent),
          },
        ],
        merge: outcomes,
      }),
      environment: {
        storage: {
          adapter: flaky,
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
    await harness.execute('go', THREAD);
    await parks(harness);
    const [held] = await harness.pending(THREAD);
    assert(held);
    failures = 1;
    await harness.execute(
      decide(held.callId, {
        action: 'allow',
      }),
      THREAD,
    );
    await harness.getAgentResponse(THREAD).catch(() => undefined);
    expect(failures).toBe(0);
    expect(await harness.getNextWakeTime()).toBeDefined();
    await harness.wake(THREAD);
    expect(await text(harness)).toBe('a=a-out b=b');
    await harness.close();
  });

  it('goes to a path that had started before one that a resume makes ready sooner', async () => {
    const sent: string[] = [];
    const slow = gate();
    const harness = new AgentHarness({
      name: 'places',
      params: {},
      agentGraph: inParallel<ContextData, string, string>({
        id: 'tasks',
        mode: 'settle',
        concurrency: 2,
        paths: [
          path('a', [], slow.promise),
          path('h', []),
          {
            dependsOn: [
              'a',
            ],
            step: approve<DependentInput>('p1', sent),
          },
          {
            dependsOn: [
              'a',
            ],
            step: approve<DependentInput>('p2', sent),
          },
          approve('q', sent),
        ],
        merge: outcomes,
      }),
      environment: {
        storage: {
          adapter: swapStorage(),
          park: {
            graceMs: 20,
          },
        },
      },
    });
    const isHeld = (name: string) =>
      eventually(async () => (await harness.pending(THREAD)).some((call) => call.name === name));
    await harness.execute('go', THREAD);
    await isHeld('q');
    slow.open();
    await isHeld('p1');
    await parks(harness);
    const q = (await harness.pending(THREAD)).find(({ name }) => name === 'q');
    assert(q);
    await harness.execute(
      decide(q.callId, {
        action: 'allow',
      }),
      THREAD,
    );
    await eventually(() => sent.length === 1);
    expect(sent).toEqual([
      'q',
    ]);
    await harness.close();
  });
});

describe('storage that fails without a lease', () => {
  /** Runs the graph with the `at`th write of a path's record, up to where it waits, failing. */
  async function runWithout(at: number): Promise<{
    said: string;
    count: number;
  }> {
    const base = createInMemoryStorage();
    let count = 0;
    let isWaiting = false;
    const harness = new AgentHarness({
      name: 'unleased',
      params: {},
      agentGraph: loop<ContextData, string, string>({
        id: 'rounds',
        until: until.maxSteps(1),
        onError: () => 'retry',
        steps: [
          graph([
            path('a', []),
            after(
              'b',
              [
                'a',
              ],
              [],
            ),
            failing('c', []),
          ]),
        ],
      }),
      environment: {
        storage: {
          adapter: {
            ...base,
            set: async (key, value) => {
              if (key.includes(':path:') && !isWaiting) {
                count += 1;
                if (count === at) {
                  throw new Error('storage failed');
                }
              }
              await base.set(key, value);
            },
          },
        },
      },
    });
    await harness.execute('go', THREAD);
    await eventually(async () => (await statuses(harness)) === 'a:done b:done c:held');
    isWaiting = true;
    await harness.execute(
      decide('c', {
        output: 'C',
      }),
      THREAD,
    );
    const said = await text(harness);
    await harness.close();
    return {
      said,
      count,
    };
  }

  it('fails the step and no path of it, so running it again helps', async () => {
    const expected = 'a=a-out b=b(a-out) c=C';
    const { said, count } = await runWithout(0);
    expect(said).toBe(expected);
    // Each path is opened, started and ended.
    expect(count).toBe(9);
    for (let at = 1; at <= count; at += 1) {
      expect(`${at}: ${(await runWithout(at)).said}`).toBe(`${at}: ${expected}`);
    }
  });
});

describe('a path that is run again', () => {
  for (const isLeased of [
    true,
    false,
  ]) {
    it(`asks again for a call that was refused, ${isLeased ? 'across processes' : 'in memory'}`, async () => {
      const storage = isLeased ? swapStorage() : undefined;
      const sent: string[] = [];
      const start = (): AgentHarness =>
        new AgentHarness({
          name: 'asks-again',
          params: {},
          environment: storage && {
            storage: {
              adapter: storage,
              lease: {
                waitMs: 0,
              },
              park: {
                graceMs: 20,
                autoWake: false,
              },
            },
          },
          agentGraph: graph([
            invokeTool<ContextData, string, string>({
              id: 'send',
              tool: tool({
                name: 'send',
                description: 'Sends the text.',
                input: z.string(),
                output: z.string(),
                needsApproval: true,
                execute: async (text) => {
                  sent.push(text);
                  return 'sent';
                },
              }),
              args: () => 'hello',
            }),
          ]),
        });
      let harness = start();
      /** Answers what is asked now, which is held for `reason`. */
      const answer = async (reason: string, action: 'allow' | 'deny'): Promise<void> => {
        await eventually(
          async () => (await harness.pending(THREAD)).map((held) => held.reason).join() === reason,
        );
        if (isLeased) {
          await harness.getAgentResponse(THREAD);
          await harness.close();
          harness = start();
        }
        const [held] = await harness.pending(THREAD);
        assert(held);
        await harness.execute(
          {
            ...decide(held.callId, {
              action,
            }),
            questionId: held.questionId,
          },
          THREAD,
        );
      };
      await harness.execute('go', THREAD);
      await answer('approval', 'deny');
      await answer('path', 'allow');
      await answer('approval', 'deny');
      await answer('path', 'allow');
      expect(sent).toEqual([]);
      await answer('approval', 'allow');
      expect(await text(harness)).toBe('send=sent');
      expect(sent).toEqual([
        'hello',
      ]);
      await harness.close();
    });
  }

  it('keeps an approval given while its path is held, without waking the turn over and over', async () => {
    const sent: string[] = [];
    let isBroken = true;
    let resumes = 0;
    const harness = new AgentHarness({
      name: 'approves',
      params: {},
      environment: {
        storage: {
          adapter: swapStorage(),
          park: {
            graceMs: 20,
          },
        },
      },
      hooks: {
        beforeStep: async ({ id }) => {
          resumes += id === 'tasks' ? 1 : 0;
        },
      },
      agentGraph: graph([
        inParallel<ContextData, string, string>({
          id: 'work',
          mode: 'all',
          paths: [
            invokeTool<ContextData, string, string>({
              id: 'send',
              tool: tool({
                name: 'send',
                description: 'Sends the text.',
                input: z.string(),
                output: z.string(),
                needsApproval: true,
                execute: async (text) => {
                  sent.push(text);
                  return 'sent';
                },
              }),
              args: () => 'hello',
            }),
            runCode<ContextData, string, string>({
              id: 'bad',
              execute: async () => {
                await sleep(10);
                if (isBroken) {
                  throw new Error('bad broke');
                }
                return 'good';
              },
            }),
          ],
          merge: (results: string[]) => results.join(),
        }),
      ]),
    });
    await harness.execute('go', THREAD);
    await eventually(async () => (await statuses(harness)) === 'work:held');
    const approval = (await harness.pending(THREAD)).find(({ reason }) => reason === 'approval');
    assert(approval);
    await harness.execute(
      decide(approval.callId, {
        action: 'allow',
      }),
      THREAD,
    );
    await sleep(300);
    // The approval wakes the turn once; its call is asked for only when the path runs again.
    expect(resumes).toBeLessThanOrEqual(3);
    expect(sent).toEqual([]);
    isBroken = false;
    await harness.execute(
      decide('work', {
        action: 'allow',
      }),
      THREAD,
    );
    await eventually(async () => (await pathsOf(harness)).length === 0);
    expect(await text(harness)).toBe('work=sent,good');
    expect(sent).toEqual([
      'hello',
    ]);
    await harness.close();
  });

  it('makes a call again whose long operation failed', async () => {
    let started = 0;
    const app = createInMemoryConnection({
      operations: {
        'app.build': {
          effects: false,
        },
      },
    });
    const { tasks } = app.connection;
    assert(tasks);
    Object.assign(app.connection, {
      call: async () => {
        started += 1;
        return {
          status: 'task',
          taskId: `task-${started}`,
        };
      },
      tasks: {
        ...tasks,
        result: async (taskId: string) =>
          taskId === 'task-1'
            ? {
                status: 'error',
                error: {
                  code: 'failed',
                  message: 'the build broke',
                },
              }
            : {
                status: 'ok',
                output: 'built',
              },
      },
    });
    const harness = new AgentHarness({
      name: 'builds',
      params: {},
      connections: {
        app,
      },
      environment: {
        storage: {
          adapter: swapStorage(),
        },
      },
      agentGraph: graph([
        [
          step.call<ContextData, string>({
            id: 'ci',
            connection: 'app',
            op: 'app.build',
            args: {},
          }),
          runCode<ContextData, unknown, string>({
            id: 'log',
            execute: async (output) => String(output),
          }),
        ],
      ]),
    });
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    expect((await pathsOf(harness))[0]?.error?.message).toContain('the build broke');
    await harness.execute(
      decide('ci > log', {
        action: 'allow',
      }),
      THREAD,
    );
    expect(await text(harness)).toBe('ci > log=built');
    expect(started).toBe(2);
    await harness.close();
  });

  it('is held again when it fails again off the recording it left', async () => {
    const cassettes = createInMemoryStorage();
    const log: string[] = [];
    const build = (value: string) =>
      new AgentHarness({
        name: 'taped',
        params: {},
        cassette: true,
        connections: {
          app: createInMemoryConnection({
            operations: {
              'app.read': {
                effects: false,
                run: () => value,
              },
            },
          }),
        },
        environment: {
          storage: {
            adapter: cassettes,
          },
        },
        agentGraph: graph([
          [
            step.call<ContextData, string>({
              id: 'a',
              connection: 'app',
              op: 'app.read',
              args: {
                value,
              },
            }),
            runCode<ContextData, unknown, string>({
              id: 'log',
              execute: async (output) => String(output),
            }),
          ],
          {
            dependsOn: [
              'a > log',
            ],
            step: runCode<ContextData, unknown, string>({
              id: 'b',
              execute: async () => {
                log.push('b');
                throw new Error('b broke');
              },
            }),
          },
        ]),
      });
    const isHeld = (harness: AgentHarness, runs: number) =>
      eventually(async () => log.length === runs && (await harness.pending(THREAD)).length === 1);
    const deny = decide('b', {
      action: 'deny',
    });
    const first = build('1');
    await first.execute('go', THREAD);
    await isHeld(first, 1);
    await first.execute(deny, THREAD);
    await text(first);
    await first.close();

    const second = build('2');
    await second.execute('go', THREAD);
    await isHeld(second, 2);
    await second.execute(
      decide('b', {
        action: 'allow',
      }),
      THREAD,
    );
    await isHeld(second, 3);
    await second.execute(deny, THREAD);
    expect(await text(second)).toBe('a > log=2 b:rejected');
    await second.close();
  });

  it('makes a call again that was cancelled for want of an answer', async () => {
    const answers: string[] = [];
    let isAnswering = false;
    const harness = new AgentHarness({
      name: 'asks',
      params: {},
      connections: {
        app: createInMemoryConnection({
          operations: {
            'app.build': {
              effects: false,
              task: [
                {
                  state: 'input_required',
                  request: {
                    id: 'q',
                    message: 'Which branch?',
                  },
                },
              ],
              run: (_args, { answers: given }) => String(given.get('q')),
            },
          },
        }),
      },
      environment: {
        storage: {
          adapter: swapStorage(),
        },
      },
      onHeld: (call) => {
        if (call.reason !== 'question') {
          return undefined;
        }
        answers.push(call.reason);
        return isAnswering
          ? {
              output: 'main',
            }
          : {
              action: 'deny',
            };
      },
      agentGraph: graph([
        [
          step.call<ContextData, string>({
            id: 'ci',
            connection: 'app',
            op: 'app.build',
            args: {},
          }),
          runCode<ContextData, unknown, string>({
            id: 'log',
            execute: async (output) => String(output),
          }),
        ],
      ]),
    });
    await harness.execute('go', THREAD);
    await eventually(async () => (await statuses(harness)) === 'ci > log:held');
    isAnswering = true;
    await harness.execute(
      decide('ci > log', {
        action: 'allow',
      }),
      THREAD,
    );
    expect(await text(harness)).toBe('ci > log=main');
    expect(answers).toHaveLength(2);
    await harness.close();
  });

  it('is held when nobody knows whether its call acted, and `allow` says to make it again', async () => {
    const log: string[] = [];
    let sent = 0;
    let isDown = true;
    const storage = swapStorage();
    const build = () =>
      new AgentHarness({
        name: 'pays',
        params: {},
        connections: {
          app: createInMemoryConnection({
            operations: {
              'app.pay': {
                effects: true,
                run: () => {
                  sent += 1;
                  if (isDown) {
                    throw new Error('socket hang up');
                  }
                  return 'receipt';
                },
              },
            },
          }),
        },
        environment: {
          storage: {
            adapter: storage,
            lease: {
              waitMs: 0,
            },
            park: {
              graceMs: 20,
              autoWake: false,
            },
          },
        },
        agentGraph: graph([
          [
            step.call<ContextData, string>({
              id: 'pay',
              connection: 'app',
              op: 'app.pay',
              args: {},
            }),
            runCode<ContextData, unknown, string>({
              id: 'log',
              execute: async () => 'paid',
            }),
          ],
          after(
            'z',
            [
              'pay > log',
            ],
            log,
          ),
        ]),
      });
    const first = build();
    await first.execute('go', THREAD);
    await parks(first);
    expect((await pathsOf(first))[0]?.error?.kind).toBe('connection_outcome_unknown');
    await first.close();

    // Coming back is not a word from anyone, so the call is not made again.
    const second = build();
    await second.wake(THREAD).catch(() => undefined);
    expect(sent).toBe(1);

    isDown = false;
    await second.execute(
      decide('pay > log', {
        action: 'allow',
      }),
      THREAD,
    );
    expect(await text(second)).toBe('pay > log=paid z=z(paid)');
    expect(sent).toBe(2);
    await second.close();
  });
});
