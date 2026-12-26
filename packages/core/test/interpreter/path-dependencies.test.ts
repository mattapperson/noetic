// Dependency-ordered `inParallel` paths: each path starts as soon as its own
// dependencies succeed. See specs/03-control-flow § Path dependencies.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { Context, ContextData, SettleResult, Span, Step } from '@noetic-tools/types';
import { frameworkCast, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { loop } from '../../src/builders/loop-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { connection } from '../../src/connections/handle';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { createStepLedgerStore } from '../../src/runtime/durable/step-ledger';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { until } from '../../src/until/predicates';
import { assistantMessage, runThenCrash, sleep } from '../_helpers';
import type { Dependent, DependentInput, Gate, Path } from './_path-fixtures';
import {
  after,
  bareHarness,
  configCode,
  durableHarness,
  eventually,
  failing,
  gate,
  path,
  settle,
  summary,
} from './_path-fixtures';

describe('scheduling', () => {
  it('starts a path when its own dependencies finish, not when its siblings do', async () => {
    const log: string[] = [];
    const e = gate();
    const harness = bareHarness();
    const running = harness.run(
      settle([
        path('a', log),
        path('c', log),
        path('e', log, e.promise),
        after(
          'd',
          [
            'c',
          ],
          log,
        ),
      ]),
      'go',
      harness.createContext(),
    );
    // `e` is still running, and `d` has already started.
    await eventually(() => log.includes('d'));
    e.open();
    expect(await running).toBe('a:fulfilled c:fulfilled e:fulfilled d:fulfilled');
  });

  it('gives a dependent the inParallel input and its dependencies by id', async () => {
    const harness = bareHarness();
    let seen: DependentInput | undefined;
    const output = await harness.run(
      inParallel<ContextData, string, string>({
        id: 'tasks',
        mode: 'all',
        paths: [
          {
            dependsOn: [
              'a',
              'b',
            ],
            step: runCode<ContextData, DependentInput, string>({
              id: 'd',
              execute: async (input) => {
                seen = input;
                return 'd-out';
              },
            }),
          },
          path('a', []),
          path('b', []),
          path('c', []),
        ],
        merge: (results) => results.join(' '),
      }),
      'go',
      harness.createContext(),
    );
    expect(seen).toEqual({
      input: 'go',
      outputs: {
        a: 'a-out',
        b: 'b-out',
      },
    });
    // Results stay in declaration order, whatever order the paths ran in.
    expect(output).toBe('d-out a-out b-out c-out');
  });

  it('gives an entry with no dependencies the same input shape', async () => {
    const log: string[] = [];
    const harness = bareHarness();
    const output = await harness.run(
      settle([
        after('a', [], log),
      ]),
      'go',
      harness.createContext(),
    );
    expect(output).toBe('a:fulfilled');
    expect(log).toEqual([
      'a',
    ]);
  });

  it.each([
    1,
    2,
    3,
  ])('never runs more than concurrency %d paths at once', async (concurrency) => {
    let active = 0;
    let most = 0;
    const busy = async (): Promise<void> => {
      active += 1;
      most = Math.max(most, active);
      await sleep(2);
      active -= 1;
    };
    const work = (id: string): Path =>
      runCode({
        id,
        execute: async () => {
          await busy();
          return id;
        },
      });
    const dependent = (id: string, dependsOn: string[]): Dependent => ({
      dependsOn,
      step: runCode<ContextData, DependentInput, string>({
        id,
        execute: async () => {
          await busy();
          return id;
        },
      }),
    });
    const harness = bareHarness();
    const output = await harness.run(
      settle(
        [
          work('a'),
          work('b'),
          work('c'),
          dependent('d', [
            'a',
          ]),
          dependent('e', [
            'a',
          ]),
          dependent('f', [
            'd',
            'e',
          ]),
        ],
        concurrency,
      ),
      'go',
      harness.createContext(),
    );
    expect(output.match(/fulfilled/g)).toHaveLength(6);
    expect(most).toBe(concurrency);
  });

  it('takes a static array of paths without dependencies in every mode', async () => {
    const harness = bareHarness();
    const paths = [
      path('a', []),
      path('b', []),
    ];
    const raced = inParallel<ContextData, string, string>({
      id: 'race',
      mode: 'race',
      paths: paths.slice(0, 1),
    });
    const all = inParallel<ContextData, string, string>({
      id: 'all',
      mode: 'all',
      paths,
      merge: (outputs) => outputs.join(' '),
    });
    const run = (flow: Step<ContextData, string, string>): Promise<string> =>
      harness.run(flow, 'go', harness.createContext());
    expect(await run(raced)).toBe('a-out');
    expect(await run(all)).toBe('a-out b-out');
    expect(await run(settle(paths))).toBe('a:fulfilled b:fulfilled');
  });
});

describe('failure', () => {
  it.each([
    [
      'a',
      'b',
    ],
    [
      'b',
      'a',
    ],
  ])('names the first listed of several failed dependencies, when %s fails before %s', async (first) => {
    const harness = bareHarness();
    const fails = (id: string): Path =>
      runCode({
        id,
        execute: async () => {
          await sleep(id === first ? 1 : 15);
          throw new Error(`${id} broke`);
        },
      });
    const output = await harness.run(
      settle([
        fails('b'),
        fails('a'),
        after(
          'd',
          [
            'a',
            'b',
          ],
          [],
        ),
        after(
          'e',
          [
            'd',
            'b',
          ],
          [],
        ),
      ]),
      'go',
      harness.createContext(),
    );
    expect(output).toBe('b:rejected a:rejected d:skipped<a e:skipped<a');
  });

  it('skips only what depends on the failed path, naming it', async () => {
    const log: string[] = [];
    const harness = bareHarness();
    const output = await harness.run(
      settle([
        failing('a', log),
        path('c', log),
        after(
          'b',
          [
            'a',
          ],
          log,
        ),
        after(
          'b2',
          [
            'c',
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
      ]),
      'go',
      harness.createContext(),
    );
    expect(output).toBe('a:rejected c:fulfilled b:skipped<a b2:skipped<a d:fulfilled');
    expect(log.sort()).toEqual([
      'a',
      'c',
      'd',
    ]);
  });

  it("mode 'all' still fails fast, with unstarted dependents reported as cancelled", async () => {
    const log: string[] = [];
    const harness = bareHarness();
    const error = await harness
      .run(
        inParallel<ContextData, string, string>({
          id: 'tasks',
          mode: 'all',
          paths: [
            failing('a', log),
            after(
              'b',
              [
                'a',
              ],
              log,
            ),
          ],
          merge: (r) => r.join(),
        }),
        'go',
        harness.createContext(),
      )
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    assert(isNoeticError(error) && error.noeticError.kind === 'fork_partial');
    expect(error.noeticError.failed.map((f) => `${f.stepId}:${f.error.kind}`)).toEqual([
      'a:step_failed',
      'b:cancelled',
    ]);
    expect(log).toEqual([
      'a',
    ]);
  });
});

describe('validation', () => {
  const log: string[] = [];

  it.each([
    [
      'a cycle',
      [
        after(
          'a',
          [
            'b',
          ],
          log,
        ),
        after(
          'b',
          [
            'a',
          ],
          log,
        ),
      ],
      'a -> b -> a',
    ],
    [
      'a self-edge',
      [
        after(
          'a',
          [
            'a',
          ],
          log,
        ),
      ],
      "'a' depends on itself",
    ],
    [
      'an unknown dependency',
      [
        path('a', log),
        after(
          'b',
          [
            'nope',
          ],
          log,
        ),
      ],
      "'nope'",
    ],
    [
      'a duplicate id',
      [
        path('a', log),
        path('a', log),
        after(
          'b',
          [
            'a',
          ],
          log,
        ),
      ],
      "'a'",
    ],
  ] satisfies [
    string,
    Array<Path | Dependent>,
    string,
  ][])('rejects %s when built', (_name, paths, message) => {
    expect(configCode(() => settle(paths))).toBe('INVALID_PATH_DEPENDENCY');
    expect(() => settle(paths)).toThrow(message);
  });

  it('rejects dependencies in a race', () => {
    const paths = [
      path('a', log),
      after(
        'b',
        [
          'a',
        ],
        log,
      ),
    ];
    expect(
      configCode(() =>
        inParallel<ContextData, string, string>({
          id: 'race',
          mode: 'race',
          // A race's type has no dependent entries: this is what an untyped caller can pass.
          paths: frameworkCast<Path[]>(paths),
        }),
      ),
    ).toBe('INVALID_PATH_DEPENDENCY');
  });

  it('still allows duplicate ids when no path has dependencies', async () => {
    const harness = bareHarness();
    const output = await harness.run(
      settle([
        path('a', log),
        path('a', log),
      ]),
      'go',
      harness.createContext(),
    );
    expect(output).toBe('a:fulfilled a:fulfilled');
  });
});

describe('resume', () => {
  it('replays finished paths by id and runs only the rest, whatever their order', async () => {
    const storage = createInMemoryStorage();
    const log: string[] = [];
    const harness = durableHarness(storage);
    const ctx = harness.createContext();
    const never = gate();
    const d = after(
      'd',
      [
        'c',
      ],
      log,
    );
    const running = runThenCrash(
      harness,
      settle([
        path('a', log),
        path('c', log),
        path('e', log, never.promise),
        d,
      ]),
      'go',
      ctx,
    );
    const store = createStepLedgerStore({
      storage,
    });
    await eventually(async () => (await store.load(ctx.id)).entries.size === 3);
    const paths = [
      ...(await store.load(ctx.id)).entries.keys(),
    ].sort();
    expect(paths.map((p) => p.slice(p.indexOf('[')))).toEqual([
      '[a]/a#0',
      '[c]/c#0',
      '[d]/d#0',
    ]);

    // The process dies here: `e` never finished. The new one lists the paths in another order.
    log.length = 0;
    const next = durableHarness(storage);
    const restored = await next.restore(ctx.id);
    assert(restored);
    const output = await next.run(
      settle([
        d,
        path('e', log),
        path('c', log),
        path('a', log),
      ]),
      'go',
      restored,
    );
    expect(output).toBe('d:fulfilled e:fulfilled c:fulfilled a:fulfilled');
    expect(log).toEqual([
      'e',
    ]);
    never.open();
    await running.catch(() => undefined);
  });

  it('goes on when storage cannot say, without a lease, which paths had started', async () => {
    const storage = createInMemoryStorage();
    const log: string[] = [];
    const never = gate();
    const flow = (hold?: Promise<void>) => ({
      ...settle([
        path('a', log),
        after(
          'b',
          [
            'a',
          ],
          log,
        ),
        path('c', log, hold),
      ]),
      concurrency: 1,
    });
    const harness = durableHarness(storage);
    const ctx = harness.createContext();
    const running = runThenCrash(harness, flow(never.promise), 'go', ctx);
    await eventually(() => log.includes('c'));

    let failures = 0;
    let isLoaded = false;
    const next = durableHarness({
      ...storage,
      list: async (prefix) => {
        // The one before, as the ledger is loaded, says what had begun: no run goes on without that.
        if (isLoaded && failures === 0 && prefix.includes(':pending:')) {
          failures += 1;
          throw new Error('storage failed');
        }
        return storage.list(prefix);
      },
    });
    const restored = await next.restore(ctx.id);
    assert(restored);
    isLoaded = true;
    expect(await next.run(flow(), 'go', restored)).toBe('a:fulfilled b:fulfilled c:fulfilled');
    expect(failures).toBe(1);
    never.open();
    await running.catch(() => undefined);
  });

  it('keeps a failed path failed on resume', async () => {
    const storage = createInMemoryStorage();
    const log: string[] = [];
    const harness = durableHarness(storage);
    const ctx = harness.createContext();
    const never = gate();
    const paths = (hold?: Promise<void>) => [
      failing('a', log),
      after(
        'b',
        [
          'a',
        ],
        log,
      ),
      path('e', log, hold),
    ];
    const running = runThenCrash(harness, settle(paths(never.promise)), 'go', ctx);
    const store = createStepLedgerStore({
      storage,
    });
    await eventually(async () => (await store.load(ctx.id)).entries.size === 1);

    log.length = 0;
    let seen: SettleResult<string> | undefined;
    const next = durableHarness(storage);
    const restored = await next.restore(ctx.id);
    assert(restored);
    await next.run(
      inParallel<ContextData, string, string>({
        id: 'tasks',
        mode: 'settle',
        paths: paths(),
        merge: (results) => {
          seen = results[0];
          return summary(results);
        },
      }),
      'go',
      restored,
    );
    expect(log).toEqual([
      'e',
    ]);
    assert(seen?.error?.kind === 'step_failed');
    expect(seen.error.cause).toBeInstanceOf(Error);
    expect(seen.error.cause.message).toBe('a broke');
    never.open();
    await running.catch(() => undefined);
  });

  describe('when a step around the paths runs them again', () => {
    interface Rounds {
      /** Runs of `build`, which fails the first time only. */
      builds: number;
      /** Where the process dies, if it does: that path never ends. */
      diesIn?: 'first' | 'slow';
      isDead?: boolean;
      /** `boom` has failed, which it does once. */
      hasBoomed?: boolean;
    }

    /** Rounds of a `settle` next to `boom`, whose failure cancels the first round. */
    function rounds(state: Rounds): Step<ContextData, string, string> {
      const die = (): Promise<string> => {
        state.isDead = true;
        return new Promise(() => undefined);
      };
      return loop<ContextData, string, string>({
        id: 'rounds',
        until: until.maxSteps(1),
        onError: () => 'retry',
        steps: [
          inParallel<ContextData, string, string>({
            id: 'round',
            mode: 'all',
            paths: [
              settle(
                [
                  runCode<ContextData, string, string>({
                    id: 'first',
                    // In its second round: the first one has to fail before.
                    execute: async () =>
                      state.diesIn === 'first' && state.hasBoomed ? die() : 'first',
                  }),
                  runCode<ContextData, string, string>({
                    id: 'build',
                    execute: async () => {
                      state.builds += 1;
                      if (state.builds === 1) {
                        throw new Error('build broke');
                      }
                      return 'built';
                    },
                  }),
                  runCode<ContextData, string, string>({
                    id: 'slow',
                    execute: async (_input, execCtx) => {
                      if (state.diesIn === 'slow') {
                        return die();
                      }
                      while (!state.hasBoomed && !execCtx.aborted) {
                        await sleep(1);
                      }
                      return 'slow';
                    },
                  }),
                ],
                1,
              ),
              runCode<ContextData, string, string>({
                id: 'boom',
                execute: async () => {
                  await eventually(() => state.builds > 0);
                  await sleep(10);
                  if (!state.hasBoomed && !state.isDead) {
                    state.hasBoomed = true;
                    throw new Error('first round broke');
                  }
                  return '';
                },
              }),
            ],
            merge: (outputs) => outputs.join(''),
          }),
        ],
      });
    }

    it.each([
      [
        'of the cancelled round before the next one starts',
        'first',
      ],
      [
        'that a resumed round took from the record',
        'slow',
      ],
    ] as const)('forgets a failure %s', async (_name, diesIn) => {
      const storage = createInMemoryStorage();
      const harness = durableHarness(storage);
      const ctx = harness.createContext();
      const state: Rounds = {
        builds: 0,
        diesIn,
      };
      void runThenCrash(harness, rounds(state), 'go', ctx).catch(() => undefined);
      await eventually(() => state.isDead === true);
      const next = durableHarness(storage);
      const restored = await next.restore(ctx.id);
      assert(restored);
      const output = await next.run(
        rounds({
          builds: state.builds,
          hasBoomed: state.hasBoomed,
        }),
        'go',
        restored,
      );
      expect(output).toBe('first:fulfilled build:fulfilled slow:fulfilled');
    });
  });

  it('takes the success of a path over a failure left by a settle that was not stored', async () => {
    const storage = createInMemoryStorage();
    const state = {
      runs: 0,
      isDead: false,
    };
    const flow = (isResumed: boolean) =>
      loop<ContextData, string, string>({
        id: 'rounds',
        until: until.maxSteps(1),
        onError: () => 'retry',
        steps: [
          inParallel<ContextData, string, string>({
            id: 'round',
            mode: 'all',
            paths: [
              [
                {
                  ...settle([
                    runCode<ContextData, string, string>({
                      id: 'f',
                      execute: async () => {
                        state.runs += 1;
                        if (state.runs === 1) {
                          throw new Error('f broke');
                        }
                        return 'f';
                      },
                    }),
                  ]),
                  durable: false,
                },
                runCode<ContextData, string, string>({
                  id: 'after',
                  execute: async (input) => {
                    if (state.runs === 1) {
                      throw new Error('round broke');
                    }
                    if (isResumed) {
                      return input;
                    }
                    state.isDead = true;
                    return new Promise(() => undefined);
                  },
                }),
              ],
            ],
            merge: (outputs) => outputs.join(''),
          }),
        ],
      });
    const harness = durableHarness(storage);
    const ctx = harness.createContext();
    void runThenCrash(harness, flow(false), 'go', ctx).catch(() => undefined);
    await eventually(() => state.isDead);
    const next = durableHarness(storage);
    const restored = await next.restore(ctx.id);
    assert(restored);
    expect(await next.run(flow(true), 'go', restored)).toBe('f:fulfilled');
  });

  /** Runs `flow` until its failure is on record, stops it with `stop`, and counts runs of `f` on resume. */
  async function failuresAfter(
    build: (hold?: Promise<void>) => Step<ContextData, string, string>,
    stop: (harness: AgentHarness, ctx: Context, never: Gate) => Promise<void> | void,
  ): Promise<void> {
    const storage = createInMemoryStorage();
    const harness = durableHarness(storage);
    const ctx = harness.createContext();
    const never = gate();
    const running = runThenCrash(harness, build(never.promise), 'go', ctx);
    const store = createStepLedgerStore({
      storage,
    });
    await eventually(async () => (await store.load(ctx.id)).entries.size >= 1);
    await stop(harness, ctx, never);
    await running.catch(() => undefined);
    const next = durableHarness(storage);
    const restored = await next.restore(ctx.id);
    assert(restored);
    await next.run(build(), 'go', restored);
  }

  it('keeps a failed path failed when the run was cancelled', async () => {
    const log: string[] = [];
    await failuresAfter(
      (hold) =>
        settle([
          failing('f', log),
          path('e', [], hold),
        ]),
      (_harness, ctx, never) => {
        ctx.abort('SIGTERM');
        never.open();
      },
    );
    expect(log).toEqual([
      'f',
    ]);
  });

  it('keeps a failed path failed when a sibling ended the turn', async () => {
    const log: string[] = [];
    await failuresAfter(
      (hold) =>
        settle([
          failing('f', log),
          runCode<ContextData, string, string>({
            id: 'e',
            execute: async () => {
              if (hold) {
                await hold;
                throw new NoeticErrorImpl({
                  kind: 'turn_stuck',
                  executionId: 'x',
                  path: '/p',
                  from: '1',
                  to: '2',
                });
              }
              return 'ok';
            },
          }),
        ]),
      (_harness, _ctx, never) => never.open(),
    );
    expect(log).toEqual([
      'f',
    ]);
  });

  it('keeps a failed path failed when the settle step finished but was not recorded', async () => {
    const log: string[] = [];
    await failuresAfter(
      (hold) => {
        const unrecorded = {
          ...settle([
            failing('f', log),
          ]),
          durable: false,
        };
        return runCode<ContextData, string, string>({
          id: 'both',
          execute: async (input, ctx) => {
            await ctx.harness.run(unrecorded, input, ctx);
            await hold;
            return 'ok';
          },
        });
      },
      async (_harness, ctx, never) => {
        await sleep(20);
        ctx.abort('gone');
        never.open();
      },
    );
    expect(log).toEqual([
      'f',
    ]);
  });

  it('does not record a failure that holds a model_parse_error, at any depth', async () => {
    const storage = createInMemoryStorage();
    const harness = durableHarness(storage);
    const ctx = harness.createContext();
    const never = gate();
    const running = runThenCrash(
      harness,
      settle([
        inParallel<ContextData, string, string>({
          id: 'inner',
          mode: 'all',
          paths: [
            runCode<ContextData, string, string>({
              id: 'parse',
              execute: async () => {
                throw new NoeticErrorImpl({
                  kind: 'model_parse_error',
                  stepId: 'parse',
                  raw: '{',
                  schema: z.object({}),
                  zodError: new z.ZodError([]),
                });
              },
            }),
          ],
          merge: (results) => results.join(),
        }),
        path('e', []),
        path('last', [], never.promise),
      ]),
      'go',
      ctx,
    );
    const store = createStepLedgerStore({
      storage,
    });
    await eventually(async () => (await store.load(ctx.id)).entries.size >= 1);
    await sleep(20);
    const keys = [
      ...(await store.load(ctx.id)).entries.keys(),
    ];
    expect(keys.filter((key) => key.endsWith('!rejected'))).toEqual([]);
    never.open();
    await running.catch(() => undefined);
  });

  it('runs a failed path again when merge threw', async () => {
    const storage = createInMemoryStorage();
    const log: string[] = [];
    const harness = durableHarness(storage);
    const ctx = harness.createContext();
    let broken = true;
    const flow = inParallel<ContextData, string, string>({
      id: 'tasks',
      mode: 'settle',
      paths: [
        runCode<ContextData, string, string>({
          id: 'a',
          execute: async () => {
            log.push('a');
            if (broken) {
              throw new Error('down');
            }
            return 'ok';
          },
        }),
      ],
      merge: (results) => {
        if (results.some((r) => r.status === 'rejected')) {
          throw new Error('a path failed');
        }
        return summary(results);
      },
    });
    await harness.run(flow, 'go', ctx).catch(() => undefined);
    broken = false;
    const next = durableHarness(storage);
    const restored = await next.restore(ctx.id);
    assert(restored);
    expect(await next.run(flow, 'go', restored)).toBe('a:fulfilled');
    expect(log).toEqual([
      'a',
      'a',
    ]);
  });
});

describe('connections', () => {
  it("returns a path's fresh connection before the paths that depend on it start", async () => {
    const provider = createInMemoryConnection({
      operations: {
        'browser.ping': {
          run: () => 'pong',
        },
      },
      provision: () => undefined,
    });
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        browsers: {
          provider,
          // One connection: `b` can only get it once `a` has given it back.
          pool: {
            max: 1,
            waitMs: 20,
          },
        },
      },
    });
    const ping = (id: string) =>
      step.call({
        id,
        connection: connection('browsers', undefined, {
          fresh: 'path',
        }),
        op: 'browser.ping',
      });
    const output = await harness.run(
      inParallel({
        id: 'tasks',
        mode: 'settle',
        paths: [
          ping('a'),
          {
            step: ping('b'),
            dependsOn: [
              'a',
            ],
          },
        ],
        merge: (results: SettleResult<unknown>[]) => results.map((r) => r.status).join(' '),
      }),
      undefined,
      harness.createContext(),
    );
    expect(output).toBe('fulfilled fulfilled');
    await harness.close();
  });
});

describe('replaced connections', () => {
  it('runs a failed path again when the connection it used was replaced', async () => {
    const storage = createInMemoryStorage();
    const rig = (instance: string, run: () => string) =>
      new AgentHarness({
        name: 'agent',
        params: {},
        connections: {
          app: createInMemoryConnection({
            instance,
            determinism: {
              replayPrefix: 'free',
              reset: 'cheap',
              time: 'wall',
              observation: 'exact',
              actions: 'reversible',
            },
            operations: {
              'app.open': {
                effects: false,
                run,
              },
            },
          }),
        },
        environment: {
          storage: {
            adapter: storage,
          },
        },
      });
    const flow = (hold?: Promise<void>) =>
      settle([
        [
          step.call<ContextData, string>({
            id: 'c',
            connection: 'app',
            op: 'app.open',
            args: {},
          }),
          runCode<ContextData, unknown, string>({
            id: 'done',
            execute: async () => 'ok',
          }),
        ],
        path('busy', [], hold),
      ]);
    const never = gate();
    const first = rig('one', () => {
      throw new Error('browser crashed');
    });
    const ctx = first.createContext();
    const running = runThenCrash(first, flow(never.promise), 'go', ctx);
    const store = createStepLedgerStore({
      storage,
    });
    await eventually(async () =>
      [
        ...(await store.load(ctx.id)).entries.keys(),
      ].some((key) => key.endsWith('!rejected')),
    );
    ctx.abort('gone');
    never.open();
    await running.catch(() => undefined);

    const second = rig('two', () => 'opened');
    const restored = await second.restore(ctx.id);
    assert(restored);
    expect(await second.run(flow(), 'go', restored)).toBe('c > done:fulfilled busy:fulfilled');
  });
});

describe('cassette replay', () => {
  function cassetteHarness(storage: StorageAdapter, strict: boolean): AgentHarness {
    return new AgentHarness({
      name: 'cassette',
      params: {},
      environment: {
        storage: {
          adapter: storage,
        },
      },
      cassette: strict
        ? {
            strict: true,
          }
        : true,
      _testCallModel: async () => ({
        items: [
          assistantMessage('ok'),
        ],
        usage: {
          inputTokens: 1,
          outputTokens: 1,
        },
      }),
    });
  }

  it('replays a recorded order whose paths all wait on one that has not started', async () => {
    const storage = createInMemoryStorage();
    // Recorded: x, y, then v and z, with w failing late enough to hold a slot. On
    // replay w fails at once, so v and z take both slots before y can start.
    let recording = true;
    const timed = (id: string, ms: number) => async (): Promise<string> => {
      await sleep(recording ? ms : 0);
      return id;
    };
    const dependent = (id: string, ms: number): Dependent => ({
      dependsOn: [
        'x',
      ],
      step: runCode<ContextData, DependentInput, string>({
        id,
        execute: timed(id, ms),
      }),
    });
    const flow = settle(
      [
        runCode<ContextData, string, string>({
          id: 'w',
          execute: async () => {
            await sleep(recording ? 20 : 0);
            throw new Error('w broke');
          },
        }),
        runCode<ContextData, string, string>({
          id: 'x',
          execute: async () => {
            await sleep(5);
            return 'x';
          },
        }),
        dependent('z', 60),
        dependent('y', 5),
        runCode<ContextData, string, string>({
          id: 'v',
          execute: timed('v', 5),
        }),
      ],
      2,
    );
    const expected = 'w:rejected x:fulfilled z:fulfilled y:fulfilled v:fulfilled';
    const first = cassetteHarness(storage, false);
    expect(
      await first.run(
        flow,
        'go',
        first.createContext({
          threadId: 't',
        }),
      ),
    ).toBe(expected);
    await first.close();

    recording = false;
    const second = cassetteHarness(storage, true);
    expect(
      await second.run(
        flow,
        'go',
        second.createContext({
          threadId: 't',
        }),
      ),
    ).toBe(expected);
    await second.close();
  });

  it('will not run a changed path live after the replayed effect of its dependency', async () => {
    const storage = createInMemoryStorage();
    const charge = tool({
      name: 'charge',
      description: 'Has a lasting effect.',
      durable: true,
      input: z.string(),
      output: z.string(),
      execute: async () => 'charged',
    });
    const flow = (instructions: string) =>
      inParallel<ContextData, string, string>({
        id: 'tasks',
        mode: 'all',
        paths: [
          invokeTool({
            id: 'a',
            tool: charge,
          }),
          {
            dependsOn: [
              'a',
            ],
            step: [
              runCode<ContextData, DependentInput, string>({
                id: 'prompt',
                execute: async ({ outputs }) => outputs.a,
              }),
              callModel<ContextData, string, string>({
                id: 'reply',
                model: 'test/model',
                instructions,
              }),
            ],
          },
        ],
        merge: (results) => results.join(' '),
      });
    const first = cassetteHarness(storage, false);
    expect(
      await first.run(
        flow('v1'),
        'go',
        first.createContext({
          threadId: 't',
        }),
      ),
    ).toBe('charged ok');
    await first.close();

    const second = cassetteHarness(storage, false);
    const error = await second
      .run(
        flow('v2'),
        'go',
        second.createContext({
          threadId: 't',
        }),
      )
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    assert(isNoeticError(error));
    expect(error.noeticError.kind).toBe('replay_diverged');
    await second.close();
  });
});

describe('tracing', () => {
  it("names a path's dependencies and the failure that skipped it on its span", async () => {
    const spans: Array<Record<string, unknown>> = [];
    const harness = bareHarness();
    const createSpan = harness.createSpan.bind(harness);
    harness.createSpan = (name: string, parent?: Span | null) => {
      const span = createSpan(name, parent ?? null);
      const attributes: Record<string, unknown> = {
        name,
      };
      spans.push(attributes);
      const setAttribute = span.setAttribute.bind(span);
      span.setAttribute = (key, value) => {
        attributes[key] = value;
        setAttribute(key, value);
      };
      return span;
    };
    const ctx: Context = harness.createContext();
    await harness.run(
      settle([
        failing('a', []),
        after(
          'b',
          [
            'a',
          ],
          [],
        ),
      ]),
      'go',
      ctx,
    );
    const b = spans.find((s) => s['noetic.node.id'] === 'b' && s.name === 'inParallel.path');
    assert(b);
    expect(b['noetic.parallel.depends_on']).toBe('["a"]');
    expect(b['noetic.parallel.failed_dependency']).toBe('a');
  });
});
