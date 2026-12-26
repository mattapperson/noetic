// End-to-end wiring (specs 35 and 37): the real AgentHarness, its connection
// registry and in-memory connections, driven by `step.call`, `step.wait` and
// `step.verify` — no fake registry. Checks the pieces each slice left to the
// harness: the registry the steps find, the verifier and artifact store the
// verify step reads, and pool leases returned when a run ends.

import { describe, expect, test } from 'bun:test';
import assert from 'node:assert';
import type {
  ConnectionHandle,
  Context,
  ContextData,
  Step,
  StepWaitOutput,
  StorageAdapter,
} from '@noetic-tools/types';
import {
  frameworkCast,
  isNoeticConfigError,
  isNoeticError,
  SteeringAction,
} from '@noetic-tools/types';
import { inParallel } from '../../src/builders/control-flow-builders';
import { parseAndRunWorkflow } from '../../src/builders/dynamic-workflow';
import { loop } from '../../src/builders/loop-builder';
import { spawn } from '../../src/builders/spawn-builder';
import { runCode, step } from '../../src/builders/step-builders';
import { connection } from '../../src/connections/handle';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import { acpSessionsOf } from '../../src/runtime/acp-session-store';
import { hashStepInput } from '../../src/runtime/durable/step-ledger';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { until } from '../../src/until/predicates';
import { harnessInternal } from '../../src/util/harness-internals';
import { makeLayer } from '../_helpers';

//#region Helpers

function phone(): ReturnType<typeof createInMemoryConnection> {
  return createInMemoryConnection({
    operations: {
      'phone.ping': {
        run: (args) => ({
          pong: frameworkCast<{
            n?: number;
          }>(args).n,
        }),
      },
    },
  });
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

//#endregion

describe('harness ↔ connection steps', () => {
  test('a run() root is negotiated before it executes: a missing operation is CONNECTION_UNSATISFIED', async () => {
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: phone(),
      },
    });
    let ranFirst = false;
    const first = runCode({
      id: 'first',
      execute: async () => {
        ranFirst = true;
        return undefined;
      },
    });
    const missing = step.call({
      id: 'missing',
      connection: connection('phone'),
      op: 'phone.vibrate',
    });
    const e = await rejected(
      harness.run(
        [
          first,
          missing,
        ],
        undefined,
        harness.createContext(),
      ),
    );
    assert(isNoeticConfigError(e));
    expect(e.code).toBe('CONNECTION_UNSATISFIED');
    expect(ranFirst).toBe(false);
    await harness.close();
  });

  test("step.call runs a plain server's tool by its own name, through policy and the approver", async () => {
    const asked: string[] = [];
    const tracker = createInMemoryConnection({
      operations: {
        create_issue: {
          run: (args) => ({
            created: args,
          }),
        },
      },
    });
    let approves = true;
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        tracker: {
          provider: tracker,
          policy: {
            approve: [
              'create_issue',
            ],
          },
        },
      },
      approveToolCall: async ({ toolName }) => {
        asked.push(toolName);
        return {
          action: approves ? SteeringAction.Allow : SteeringAction.Deny,
        };
      },
    });
    const create = step.call({
      id: 'create',
      connection: 'tracker',
      op: 'create_issue',
      args: {
        title: 'Broken',
      },
    });
    expect(await harness.run(create, undefined, harness.createContext())).toEqual({
      created: {
        title: 'Broken',
      },
    });
    approves = false;
    const refused = await rejected(harness.run(create, undefined, harness.createContext()));
    expect(isNoeticError(refused) && refused.noeticError.kind).toBe('steering_denied');
    expect(asked).toEqual([
      'tracker_create_issue',
      'tracker_create_issue',
    ]);
    await harness.close();
  });

  test('a document reaches a plain harness connection with an empty entry', async () => {
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        tracker: createInMemoryConnection({
          operations: {
            create_issue: {
              run: () => 'created',
            },
          },
        }),
      },
    });
    const run = (op: string) =>
      parseAndRunWorkflow({
        json: {
          version: 1,
          connections: {
            tracker: {},
          },
          root: {
            kind: 'call',
            id: 'create',
            op,
          },
        },
        harness,
        ctx: harness.createContext(),
        tools: [],
        connections: {
          tracker: {
            ops: [
              '*_issue',
            ],
          },
        },
      });
    expect(await run('create_issue')).toBe('created');
    const missing = await rejected(run('close_issue'));
    expect(isNoeticConfigError(missing) && missing.code).toBe('CONNECTION_UNSATISFIED');
    await harness.close();
  });

  test.each([
    'constructor',
    'toString',
    '__proto__',
  ])("an operation named '%s' is not found on Object.prototype", async (op) => {
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: phone(),
      },
    });
    const call = (target: string | ConnectionHandle) =>
      rejected(
        harness.run(
          step.call({
            id: 'odd',
            connection: target,
            op,
          }),
          undefined,
          harness.createContext(),
        ),
      );
    for (const target of [
      'phone',
      connection('phone'),
    ]) {
      const refused = await call(target);
      expect(isNoeticConfigError(refused) && refused.code).toBe('CONNECTION_UNSATISFIED');
    }
    await harness.close();
  });

  test('step.call reaches a harness connection by handle and by name', async () => {
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: phone(),
      },
    });
    const byHandle = step.call({
      id: 'by-handle',
      connection: connection('phone'),
      op: 'phone.ping',
      args: {
        n: 1,
      },
    });
    const byName = step.call({
      id: 'by-name',
      connection: 'phone',
      op: 'phone.ping',
      args: (input: number) => ({
        n: input,
      }),
    });
    const ctx = harness.createContext();
    expect(await harness.run(byHandle, undefined, ctx)).toEqual({
      pong: 1,
    });
    expect(await harness.run(byName, 7, harness.createContext())).toEqual({
      pong: 7,
    });
    expect(ctx.lastStepMeta).toBeDefined();
    await harness.close();
  });

  test('harness.run(array) runs the steps in sequence, each output the next input', async () => {
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: phone(),
      },
    });
    const output = await harness.run(
      [
        step.call({
          id: 'first',
          connection: 'phone',
          op: 'phone.ping',
          args: {
            n: 1,
          },
        }),
        step.call({
          id: 'second',
          connection: 'phone',
          op: 'phone.ping',
          args: (input: { pong?: number }) => ({
            n: (input.pong ?? 0) + 1,
          }),
        }),
      ],
      undefined,
      harness.createContext(),
    );
    expect(output).toEqual({
      pong: 2,
    });
    await harness.close();
  });

  test('step.call on a connection the harness lacks is CONNECTION_UNKNOWN', async () => {
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: phone(),
      },
    });
    const e = await rejected(
      harness.run(
        step.call({
          id: 'nope',
          connection: 'fax',
          op: 'phone.ping',
        }),
        undefined,
        harness.createContext(),
      ),
    );
    assert(isNoeticConfigError(e));
    expect(e.code).toBe('CONNECTION_UNKNOWN');
    await harness.close();
  });

  test('step.wait receives an event emitted by the connection during `around`', async () => {
    const source = createInMemoryConnection({
      events: {
        'deploy.failed': {},
      },
    });
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        deploys: source,
      },
    });
    const graph = step.wait({
      id: 'wait',
      connection: 'deploys',
      event: 'deploy.failed',
      timeoutMs: 1e3,
      around: {
        kind: 'runCode',
        id: 'emit',
        execute: async () => {
          source.connection.emit('deploy.failed', {
            service: 'api',
          });
          return undefined;
        },
      } satisfies Step,
    });
    const output = await harness.run(graph, undefined, harness.createContext());
    expect(output.event.type).toBe('deploy.failed');
    expect(output.event.payload).toEqual({
      service: 'api',
    });
    await harness.close();
  });

  test.each([
    'wait',
    'around',
    'match',
    'match-lost',
    'late-filter',
    'changed-filter-durable',
    'changed-filter-live',
    'changed-filter-expired',
    'changed-filter-no-cursor',
    'changed-around-input',
    'changed-around-child',
    'changed-around-key',
    'changed-around-dynamic-child',
    'removed-around',
    'omitted-around-child',
  ])('recovers an interrupted wait (%s)', async (cut) => {
    const backing = createInMemoryStorage({
      swap: true,
    });
    let failed = false;
    const cutAt =
      cut === 'changed-around-dynamic-child' || cut === 'omitted-around-child'
        ? 'build-action'
        : cut === 'around'
          ? 'finish-around'
          : 'wait';
    const storage = {
      ...backing,
      async swap<T>(key: string, prev: T | null, next: T) {
        if ((!failed || cut === 'match-lost') && next && typeof next === 'object') {
          const losesMatch =
            (cut === 'match' || cut === 'match-lost') &&
            key.includes(':pending:') &&
            Reflect.has(next, 'matched');
          const losesCompletion = key.includes(':ledger:') && Reflect.get(next, 'stepId') === cutAt;
          if (losesMatch || losesCompletion) {
            failed = true;
            throw new Error('lost wait record');
          }
        }
        return backing.swap!(key, prev, next);
      },
    };
    const durable = ![
      'around',
      'match',
      'match-lost',
      'late-filter',
      'changed-filter-live',
    ].includes(cut);
    let events = 0;
    const source = createInMemoryConnection({
      instance: 'same-deployments',
      operations: {
        'app.emit': {
          effects: true,
          run: () => {
            events++;
            source.connection.emit('ready', 'confirmed');
            return null;
          },
        },
      },
      events: {
        ready: {
          replay: durable ? 'durable' : 'live',
        },
      },
    });
    if (durable && cut !== 'changed-filter-no-cursor') {
      source.connection.emit('ready', 'before the wait');
    }
    let now = 1_000;
    let wanted = 'confirmed';
    const matched = Promise.withResolvers<void>();
    const filter = Promise.withResolvers<boolean>();
    const action = (id: string) =>
      step.call({
        id,
        connection: 'app',
        op: 'app.emit',
        args: {},
        ...(cut === 'changed-around-key'
          ? {
              execution: {
                replayKey: () => wanted,
              },
            }
          : {}),
      });
    const around = (id: string) =>
      cut === 'changed-around-dynamic-child' || cut === 'omitted-around-child'
        ? runCode({
            id: 'build-action',
            execute: (input, ctx) =>
              id === 'omitted' ? Promise.resolve(null) : ctx.harness.run(action(id), input, ctx),
          })
        : action(id);
    const wait = (emitId: string) =>
      step.wait({
        id: 'wait',
        connection: 'app',
        event: 'ready',
        timeoutMs: cut === 'late-filter' ? 10 : 1_000,
        filter: (event) => {
          matched.resolve();
          return cut === 'late-filter' ? filter.promise : event.payload === wanted;
        },
        around:
          cut === 'removed-around' && emitId === 'removed'
            ? []
            : [
                around(emitId),
                runCode({
                  id: 'finish-around',
                  async execute() {
                    await matched.promise;
                  },
                }),
              ],
      });
    const build = (emitId = 'emit') =>
      new AgentHarness({
        name: 'wait-recovery',
        params: {},
        now: () => now,
        connections: {
          // Both hosts subscribe to the same event log.
          app: {
            connect: async () => [
              source.connection,
            ],
          },
        },
        agentGraph: runCode<ContextData, string, string>({
          id: 'flow',
          execute: async (_input, ctx) => {
            const result = frameworkCast<StepWaitOutput>(
              await ctx.harness.run(
                wait(emitId),
                cut === 'changed-around-input' ? wanted : undefined,
                ctx,
              ),
            );
            return String(result.event.payload);
          },
        }),
        environment: {
          storage: {
            adapter: storage,
            lease: {
              cut: {
                delayMs: 0,
              },
            },
            park: {
              autoWake: false,
            },
          },
        },
      });
    const delivery = {
      threadId: 't',
      messageId: 'wait',
    };
    const first = build();
    const second = build(
      cut === 'omitted-around-child'
        ? 'omitted'
        : cut === 'removed-around'
          ? 'removed'
          : cut.endsWith('-child')
            ? 'emit-renamed'
            : 'emit',
    );
    try {
      await first.execute('start', delivery);
      if (cut === 'late-filter') {
        await expect(first.getAgentResponse(delivery)).rejects.toThrow('saw no matching');
        filter.resolve(true);
        await Bun.sleep(1);
        const keys = (await storage.list('execution:')).filter((key) => key.includes(':pending:'));
        const entries = await Promise.all(
          keys.map((key) => storage.get<Record<string, unknown>>(key)),
        );
        expect(entries.some((entry) => entry?.matched !== undefined)).toBe(false);
        return;
      }
      const initial = await first.getAgentResponse(delivery);
      expect(failed).toBe(true);
      if (cut === 'match') {
        expect(initial.text).toBe('confirmed');
        expect(events).toBe(1);
        return;
      }
      expect(initial.cut?.reason).toBe('ledger_write_failed');
      if (
        cut.startsWith('changed-') ||
        cut === 'removed-around' ||
        cut === 'omitted-around-child'
      ) {
        wanted = 'replacement';
        source.connection.emit('ready', wanted);
      }
      if (!cut.startsWith('changed-') || cut === 'changed-filter-expired') {
        now += 2_000;
      }
      expect(await second.wake()).toEqual([
        't',
      ]);
      if (
        [
          'match-lost',
          'changed-filter-live',
          'changed-filter-no-cursor',
          'changed-around-input',
          'changed-around-child',
          'changed-around-key',
          'changed-around-dynamic-child',
          'removed-around',
          'omitted-around-child',
        ].includes(cut)
      ) {
        await expect(second.getAgentResponse(delivery)).rejects.toMatchObject({
          noeticError: {
            kind: 'connection_outcome_unknown',
          },
        });
      } else if (cut === 'changed-filter-expired') {
        await expect(second.getAgentResponse(delivery)).rejects.toThrow('saw no matching');
      } else {
        expect((await second.getAgentResponse(delivery)).text).toBe(wanted);
      }
      expect(events).toBe(1);
    } finally {
      await Promise.all([
        first.close(),
        second.close(),
      ]);
    }
  });

  test.each([
    {
      later: [
        'two',
      ],
      isRefused: true,
    },
    {
      later: [
        'two',
        'one',
      ],
      isRefused: false,
    },
  ])('a call that was cut off is not made anew with another input: $later', async ({
    later,
    isRefused,
  }) => {
    const backing = createInMemoryStorage({
      swap: true,
    });
    let isCut = false;
    const storage = {
      ...backing,
      async swap<T>(key: string, prev: T | null, next: T) {
        const isResult =
          next && typeof next === 'object' && Reflect.get(next, 'stepId') === 'send-one';
        if (!isCut && isResult && key.includes(':ledger:')) {
          isCut = true;
          throw new Error('lost result');
        }
        return backing.swap!(key, prev, next);
      },
    };
    const sent: unknown[] = [];
    const mail = createInMemoryConnection({
      instance: 'same',
      operations: {
        'mail.send': {
          effects: true,
          once: true,
          run: (args) => {
            sent.push(args);
            return 'sent';
          },
        },
      },
    });
    let inputs = [
      'one',
    ];
    const host = () =>
      new AgentHarness({
        name: 'mailer',
        params: {},
        connections: {
          mail: {
            provider: mail,
          },
        },
        agentGraph: runCode<ContextData, string, string>({
          id: 'flow',
          execute: async (_input, ctx) => {
            const all = await Promise.all(
              inputs.map((to) =>
                ctx.harness.run(
                  runCode<ContextData, string, unknown>({
                    id: 'to',
                    execute: (input, at) =>
                      at.harness.run(
                        step.call({
                          id: `send-${input}`,
                          connection: 'mail',
                          op: 'mail.send',
                          args: {
                            to: input,
                          },
                        }),
                        input,
                        at,
                      ),
                  }),
                  to,
                  ctx,
                ),
              ),
            );
            return all.join();
          },
        }),
        environment: {
          storage: {
            adapter: storage,
            lease: {
              cut: {
                delayMs: 0,
              },
            },
            park: {
              autoWake: false,
            },
          },
        },
      });
    const delivery = {
      threadId: 't',
      messageId: 'm',
    };
    const first = host();
    const second = host();
    try {
      await first.execute('go', delivery);
      expect((await first.getAgentResponse(delivery)).cut?.reason).toBe('ledger_write_failed');
      expect(isCut).toBe(true);
      inputs = [
        ...later,
      ];
      await second.wake();
      if (isRefused) {
        await expect(second.getAgentResponse(delivery)).rejects.toMatchObject({
          noeticError: {
            kind: 'turn_stuck',
          },
        });
        expect(sent).toHaveLength(1);
        return;
      }
      expect((await second.getAgentResponse(delivery)).text).toBe('sent,sent');
      expect(sent).toContainEqual({
        to: 'two',
      });
    } finally {
      await Promise.all([
        first.close(),
        second.close(),
      ]);
    }
  });

  type IsCut = (key: string, next: unknown) => boolean;
  /** As the result of the step at `place` is recorded. */
  const atResultOf =
    (place: string): IsCut =>
    (key, next) =>
      key.includes(':ledger:') && String(Reflect.get(Object(next), 'path')).includes(place);
  /** Before the first call is sent. */
  const beforeCall: IsCut = (key, next) =>
    key.includes(':pending:') && Reflect.get(Object(next), 'op') !== undefined;

  /**
   * What `code` sent in the runs of a turn, each at a host of its own and all but the last cut off
   * where `cuts` say. The hosts run the flow as `versions`, if any.
   */
  async function sentInRuns(
    cuts: ReadonlyArray<IsCut>,
    code: (ctx: Context<ContextData>, run: number) => Promise<unknown>,
    versions: ReadonlyArray<string> = [],
  ): Promise<{
    sent: unknown[];
    end: string;
  }> {
    const backing = createInMemoryStorage({
      swap: true,
    });
    const left = [
      ...cuts,
    ];
    let runs = 0;
    const isToBeCut = (): boolean => cuts.length - left.length < runs;
    const storage: StorageAdapter = {
      ...backing,
      async set(key, value) {
        // What its calls came to is lost as well.
        if (isToBeCut() && key.includes('/done:')) {
          throw new Error('lost result');
        }
        return backing.set(key, value);
      },
      async swap<T>(key: string, prev: T | null, next: T) {
        if (isToBeCut() && left[0]?.(key, next)) {
          left.shift();
          throw new Error('lost result');
        }
        return backing.swap!(key, prev, next);
      },
    };
    const sent: unknown[] = [];
    const mail = createInMemoryConnection({
      instance: 'same',
      operations: {
        'mail.send': {
          effects: true,
          once: true,
          run: (args) => {
            const to = Reflect.get(Object(args), 'to');
            if (to === 'nobody') {
              throw inMemoryRefusal('not_found', 'there is nobody');
            }
            sent.push(to);
            return 'sent';
          },
        },
      },
    });
    const host = (nth: number) =>
      new AgentHarness({
        name: 'mailer',
        params: {},
        ...(versions[nth] && {
          version: versions[nth],
        }),
        connections: {
          mail: {
            provider: mail,
          },
        },
        agentGraph: runCode<ContextData, string, string>({
          id: 'flow',
          execute: async (_input, ctx) => {
            runs += 1;
            return String(await code(ctx, runs));
          },
        }),
        environment: {
          storage: {
            adapter: storage,
            lease: {
              cut: {
                delayMs: 0,
              },
            },
            park: {
              autoWake: false,
            },
          },
        },
      });
    const delivery = {
      threadId: 't',
      messageId: 'm',
    };
    const hosts: AgentHarness[] = [];
    try {
      for (const [nth] of cuts.entries()) {
        const cut = host(nth);
        hosts.push(cut);
        await (nth === 0 ? cut.execute('go', delivery) : cut.wake());
        expect((await cut.getAgentResponse(delivery)).cut?.reason).toBe('ledger_write_failed');
      }
      const last = host(cuts.length);
      hosts.push(last);
      await last.wake();
      const end = await last.getAgentResponse(delivery).then(
        ({ text }) => text,
        (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
      );
      return {
        sent,
        end,
      };
    } finally {
      await Promise.all(hosts.map((each) => each.close()));
    }
  }
  const sends = (to: string, ctx: Context<ContextData>): Promise<unknown> =>
    ctx.harness.run(
      step.call({
        id: 'send',
        connection: 'mail',
        op: 'mail.send',
        args: {
          to,
        },
      }),
      to,
      ctx,
    );
  /** Sends to nobody, which is refused, and gives why. */
  const refused = (ctx: Context<ContextData>): Promise<unknown> =>
    sends('nobody', ctx).catch((error: unknown) =>
      isNoeticError(error) ? error.noeticError.kind : error,
    );
  const sendsWithin = (to: string) =>
    runCode<ContextData, string, unknown>({
      id: 'outer',
      execute: (_input, ctx) => sends(to, ctx),
    });
  const place = (id: string, input: string): string => `/${id}:${hashStepInput(input)}#`;

  test.each([
    {
      where: 'code',
      wrap: sendsWithin,
    },
    {
      where: 'a child',
      wrap: (to: string) =>
        spawn<ContextData, string, unknown>({
          id: 'child',
          child: sendsWithin(to),
        }),
    },
  ])('a call that was cut off is not made anew with another input within $where of the same', async ({
    wrap,
  }) => {
    expect(
      await sentInRuns(
        [
          atResultOf(place('send', 'one')),
        ],
        (ctx, run) => ctx.harness.run(wrap(run === 1 ? 'one' : 'two'), 'same', ctx),
      ),
    ).toEqual({
      sent: [
        'one',
      ],
      end: 'turn_stuck',
    });
  });

  const BESIDE = {
    'one after the other': async (ctx: Context<ContextData>) => [
      await refused(ctx),
      await sends('one', ctx),
    ],
    'side by side, one later': (ctx: Context<ContextData>) =>
      Promise.all([
        refused(ctx),
        ctx.harness
          .run(
            runCode<ContextData, string, string>({
              id: 'warm',
              execute: async () => 'warm',
            }),
            'w',
            ctx,
          )
          .then(() => sends('one', ctx)),
      ]),
  };
  test.each([
    'one after the other',
    'side by side, one later',
  ] as const)('a call that was refused is made again beside one that was cut off, %s', async (how) => {
    // The one that was cut off is sent again with its key, which acts once.
    expect(
      await sentInRuns(
        [
          atResultOf(place('send', 'one')),
        ],
        BESIDE[how],
      ),
    ).toEqual({
      sent: [
        'one',
        'one',
      ],
      end: 'connection_failed,sent',
    });
  });

  test('a step that failed before its call runs again beside one that was cut off', async () => {
    const { sent, end } = await sentInRuns(
      [
        atResultOf(place('send', 'two')),
      ],
      async (ctx, run) => {
        const ends: unknown[] = [];
        for (const order of [
          'one',
          'two',
        ]) {
          const send = runCode<ContextData, string, unknown>({
            id: 'order',
            execute: (_input, at) => {
              assert(order === 'two' || run === 2, 'nothing is known of the order');
              return sends(order, at);
            },
          });
          ends.push(
            await ctx.harness.run(send, order, ctx).catch((error: unknown) => {
              if (isNoeticError(error) && error.noeticError.kind === 'step_failed') {
                return 'failed';
              }
              throw error;
            }),
          );
        }
        return ends;
      },
    );
    expect(sent).toEqual([
      'two',
      'one',
      'two',
    ]);
    expect(end).toBe('sent,sent');
  });

  test('a call is not made when a later run was cut off in one with another input', async () => {
    expect(
      await sentInRuns(
        [
          beforeCall,
          atResultOf(place('send', 'two')),
        ],
        (ctx, run) => sends(run === 2 ? 'two' : 'one', ctx),
      ),
    ).toEqual({
      sent: [
        'two',
      ],
      end: 'turn_stuck',
    });
  });

  test('a call that was refused does not stop a newer version that has the one made after it', async () => {
    expect(
      await sentInRuns(
        [
          atResultOf(place('end', 'x')),
        ],
        async (ctx) => [
          await refused(ctx),
          await sends('one', ctx),
          await ctx.harness.run(
            runCode<ContextData, string, string>({
              id: 'end',
              execute: async () => 'end',
            }),
            'x',
            ctx,
          ),
        ],
        [
          'v1',
          'v2',
        ],
      ),
    ).toEqual({
      sent: [
        'one',
      ],
      end: 'connection_failed,sent,end',
    });
  });

  test('a held path goes on once a person allows it, when its call has another input by then', async () => {
    const sent: unknown[] = [];
    let runs = 0;
    const storage = createInMemoryStorage({
      swap: true,
    });
    const flow = inParallel<ContextData, string, string>({
      id: 'tasks',
      mode: 'settle',
      onFailure: 'hold',
      paths: [
        runCode<ContextData, string, string>({
          id: 'work',
          execute: async (_input, ctx) => {
            runs += 1;
            return String(await sends(runs === 1 ? 'one' : 'two', ctx));
          },
        }),
      ],
      merge: (results) => results.map(({ status }) => status).join(),
    });
    const host = () =>
      new AgentHarness({
        name: 'mailer',
        params: {},
        connections: {
          mail: {
            provider: createInMemoryConnection({
              instance: 'same',
              operations: {
                'mail.send': {
                  effects: true,
                  once: true,
                  run: (args) => {
                    sent.push(Reflect.get(Object(args), 'to'));
                    assert(sent.length > 1, 'socket hang up');
                    return 'sent';
                  },
                },
              },
            }),
          },
        },
        agentGraph: frameworkCast<Step<ContextData, string, string>>(flow),
        environment: {
          storage: {
            adapter: storage,
            lease: {
              cut: {
                delayMs: 0,
              },
            },
            park: {
              graceMs: 0,
              autoWake: false,
            },
          },
        },
      });
    const thread = {
      threadId: 't',
    };
    const first = host();
    const second = host();
    try {
      await first.execute('go', thread);
      expect((await first.getAgentResponse(thread)).cut).toBeDefined();
      await second.wake();
      await second.getAgentResponse(thread);
      expect((await second.getStoredThread('t'))?.paths).toMatchObject([
        {
          status: 'held',
          error: {
            kind: 'connection_outcome_unknown',
          },
        },
      ]);
      expect(sent).toEqual([
        'one',
      ]);
      await second.execute(
        {
          type: 'noetic:decision',
          callId: 'work',
          action: 'allow',
        },
        thread,
      );
      expect((await second.getAgentResponse(thread)).text).toBe('fulfilled');
      expect(sent).toEqual([
        'one',
        'two',
      ]);
    } finally {
      await Promise.all([
        first.close(),
        second.close(),
      ]);
    }
  });

  test('a call is made beside one that was cut off, in steps that keep no record', async () => {
    const wrapped = (to: string, ctx: Context<ContextData>): Promise<unknown> =>
      ctx.harness.run(
        spawn<ContextData, string, unknown>({
          id: 'wrap',
          execution: {
            durable: false,
          },
          child: frameworkCast<Step<ContextData, string, unknown>>(
            step.call({
              id: 'send',
              connection: 'mail',
              op: 'mail.send',
              args: {
                to,
              },
            }),
          ),
        }),
        to,
        ctx,
      );
    const { sent, end } = await sentInRuns(
      [
        atResultOf(place('wrap', 'one')),
      ],
      async (ctx, run) =>
        run === 1
          ? wrapped('one', ctx)
          : Promise.all([
              wrapped('one', ctx),
              wrapped('two', ctx),
            ]),
    );
    expect(sent).toHaveLength(3);
    expect(end).toBe('sent,sent');
  });

  test('a call that failed is not made anew with another input, when its run is retried in place', async () => {
    const sent: unknown[] = [];
    const harness = new AgentHarness({
      name: 'mailer',
      params: {},
      connections: {
        mail: {
          provider: createInMemoryConnection({
            instance: 'same',
            operations: {
              'mail.send': {
                effects: true,
                once: true,
                run: (args) => {
                  sent.push(Reflect.get(Object(args), 'to'));
                  throw new Error('socket hang up');
                },
              },
            },
          }),
        },
      },
      environment: {
        storage: {
          adapter: createInMemoryStorage({
            swap: true,
          }),
        },
      },
    });
    let to = 'one';
    const flow = runCode<ContextData, string, unknown>({
      id: 'flow',
      execute: (_input, ctx) => sends(to, ctx),
    });
    const ctx = harness.createContext();
    for (const next of [
      'one',
      'one',
      'two',
    ]) {
      to = next;
      await expect(harness.run(flow, '', ctx)).rejects.toMatchObject({
        noeticError: {
          kind: 'connection_outcome_unknown',
        },
      });
    }
    expect(sent).toEqual([
      'one',
      'one',
    ]);
    await harness.close();
  });

  test('step.call runs gate 5: the approver is asked for approve-policy ops, and steering layers refuse', async () => {
    const asked: string[] = [];
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: {
          provider: createInMemoryConnection({
            operations: {
              'phone.ping': {
                run: () => 'pong',
              },
              'phone.wipe': {
                run: () => 'wiped',
              },
            },
          }),
          policy: {
            approve: [
              'phone.ping',
            ],
          },
        },
      },
      approveToolCall: async ({ toolName }) => {
        asked.push(toolName);
        return {
          action: 'allow',
        };
      },
      contextLayers: [
        makeLayer('gate', {
          hooks: {
            async beforeToolCall({ toolName }) {
              return {
                decision:
                  toolName === 'phone_phone_wipe'
                    ? {
                        action: 'deny',
                        guidance: 'no wiping',
                      }
                    : {
                        action: 'allow',
                      },
              };
            },
          },
        }),
      ],
    });
    const ping = step.call({
      id: 'ping',
      connection: 'phone',
      op: 'phone.ping',
    });
    expect(await harness.run(ping, undefined, harness.createContext())).toBe('pong');
    expect(asked).toEqual([
      'phone_phone_ping',
    ]);
    const wipe = await rejected(
      harness.run(
        step.call({
          id: 'wipe',
          connection: 'phone',
          op: 'phone.wipe',
        }),
        undefined,
        harness.createContext(),
      ),
    );
    assert(isNoeticError(wipe));
    expect(wipe.noeticError).toEqual({
      kind: 'steering_denied',
      guidance: 'no wiping',
    });
    await harness.close();
  });

  test('step.call reports long-operation progress once, with its step id', async () => {
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: createInMemoryConnection({
          operations: {
            'phone.build': {
              task: [
                {
                  state: 'working',
                },
              ],
              run: () => 'built',
            },
          },
        }),
      },
    });
    const events: Array<{
      type: string;
      data: Record<string, unknown>;
    }> = [];
    const ctx = harness.createContext();
    frameworkCast<{
      _broadcaster: unknown;
    }>(ctx)._broadcaster = {
      emit(event: { type: string; data: Record<string, unknown> }) {
        events.push(event);
      },
    };
    const graph = step.call({
      id: 'build',
      connection: 'phone',
      op: 'phone.build',
    });
    expect(await harness.run(graph, undefined, ctx)).toBe('built');
    const tasks = events.filter((e) => e.type === 'agent:connection_task');
    expect(
      tasks.map(
        (e) =>
          frameworkCast<{
            state: string;
          }>(e.data.status).state,
      ),
    ).toEqual([
      'working',
      'completed',
    ]);
    expect(tasks.every((e) => e.data.stepId === 'build')).toBe(true);
    await harness.close();
  });

  test('step.wait: each received event and gap reaches the run once, from the registry', async () => {
    const source = createInMemoryConnection({
      events: {
        'deploy.failed': {},
      },
    });
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        deploys: source,
      },
    });
    const events: Array<{
      type: string;
      data: Record<string, unknown>;
    }> = [];
    const ctx = harness.createContext();
    frameworkCast<{
      _broadcaster: unknown;
    }>(ctx)._broadcaster = {
      emit(event: { type: string; data: Record<string, unknown> }) {
        events.push(event);
      },
    };
    const graph = step.wait({
      id: 'wait',
      connection: 'deploys',
      event: 'deploy.failed',
      timeoutMs: 1e3,
      around: {
        kind: 'runCode',
        id: 'emit',
        execute: async () => {
          source.connection.gap('server skipped events');
          source.connection.emit('deploy.failed', {
            service: 'api',
          });
          return undefined;
        },
      } satisfies Step,
    });
    await harness.run(graph, undefined, ctx);
    expect(events.filter((e) => e.type === 'agent:connection_event')).toHaveLength(1);
    const gaps = events.filter((e) => e.type === 'agent:stream_changed');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.data.change).toBe('gap');
    await harness.close();
  });

  test("a run's fresh pool lease is returned when the run completes", async () => {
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
          pool: {
            max: 1,
            waitMs: 20,
          },
        },
      },
    });
    const graph = step.call({
      id: 'leased',
      connection: connection('browsers', undefined, {
        fresh: 'run',
      }),
      op: 'browser.ping',
    });
    expect(await harness.run(graph, undefined, harness.createContext())).toBe('pong');
    expect(provider.provisioned).toHaveLength(1);
    expect(provider.provisioned[0]?.released).toBe(true);
    expect(harness.getConnectionStatus('browsers')[0]?.pool?.leased).toBe(0);
    // One slot: the second run gets a connection only because the first returned its lease.
    expect(await harness.run(graph, undefined, harness.createContext())).toBe('pong');
    expect(harness.getConnectionStatus('browsers')[0]?.pool?.leased).toBe(0);
    await harness.close();
  });
});

describe('negotiating run() roots', () => {
  function counted(counter: { ran: number }): Step {
    return runCode({
      id: 'first',
      execute: async () => {
        counter.ran += 1;
        return undefined;
      },
    });
  }

  test('a root needing an operation a warm pool lacks fails before its earlier steps run', async () => {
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
          pool: {
            max: 1,
            warm: 1,
          },
        },
      },
    });
    const counter = {
      ran: 0,
    };
    const root = loop({
      id: 'flow',
      steps: [
        counted(counter),
        step.call({
          id: 'missing',
          connection: connection('browsers', undefined, {
            fresh: 'run',
          }),
          op: 'browser.missing',
        }),
      ],
      until: until.maxSteps(1),
    });
    const e = await rejected(harness.run(root, undefined, harness.createContext()));
    assert(isNoeticConfigError(e));
    expect(e.code).toBe('CONNECTION_UNSATISFIED');
    expect(counter.ran).toBe(0);
    await harness.close();
  });

  test('a pool need that passes a setup is checked on its lease, not against another setup', async () => {
    const basicOps = {
      'basic.op': {
        run: () => 'basic',
      },
    };
    const provider = createInMemoryConnection({
      operations: basicOps,
      provision: (setup) =>
        setup.mode === 'rich'
          ? {
              operations: {
                ...basicOps,
                'rich.op': {
                  run: () => 'rich',
                },
              },
            }
          : {
              operations: basicOps,
            },
    });
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        pool: {
          provider,
          pool: {
            max: 4,
          },
        },
      },
    });
    const callOn = (mode: string, op: string): Step =>
      step.call({
        id: `${mode}-call`,
        connection: connection('pool', undefined, {
          fresh: 'run',
          setup: {
            mode,
          },
        }),
        op,
      });
    expect(await harness.run(callOn('basic', 'basic.op'), undefined, harness.createContext())).toBe(
      'basic',
    );
    expect(await harness.run(callOn('rich', 'rich.op'), undefined, harness.createContext())).toBe(
      'rich',
    );
    await harness.close();
  });

  test('a root negotiated while its connection was down is negotiated again once it is back', async () => {
    const provider = phone();
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: provider,
      },
    });
    await harness.start();
    provider.connection.drop('server crashed');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const counter = {
      ran: 0,
    };
    const root = loop({
      id: 'flow',
      steps: [
        counted(counter),
        step.call({
          id: 'missing',
          connection: connection('phone'),
          op: 'phone.vibrate',
        }),
      ],
      until: until.maxSteps(1),
    });
    // Down at negotiation: nothing to check, so the step itself fails, after `first` ran.
    await rejected(harness.run(root, undefined, harness.createContext()));
    expect(counter.ran).toBe(1);
    expect(harness.getConnectionStatus('phone')[0]?.state).toBe('ready');
    // Back up: the same root is now negotiated before it executes.
    const e = await rejected(harness.run(root, undefined, harness.createContext()));
    assert(isNoeticConfigError(e));
    expect(e.code).toBe('CONNECTION_UNSATISFIED');
    expect(counter.ran).toBe(1);
    await harness.close();
  });
});

describe('closing the harness', () => {
  test('close() still closes ACP sessions when closing connections throws, then rethrows', async () => {
    const provider = phone();
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: provider,
      },
      triggerTurnOn: [],
    });
    await harness.start();
    const registry = harnessInternal<{
      close(): Promise<void>;
    }>(harness, 'connectionRegistry');
    assert(registry);
    const closeRegistry = registry.close.bind(registry);
    registry.close = async () => {
      await closeRegistry();
      throw new Error('registry close failed');
    };
    let acpClosed = false;
    acpSessionsOf(harness).closeAll = async () => {
      acpClosed = true;
    };
    const e = await rejected(harness.close());
    assert(e instanceof Error);
    expect(e.message).toBe('registry close failed');
    expect(acpClosed).toBe(true);
    expect(provider.connection.released).toBe(true);
  });
});

describe('graph requirements', () => {
  test("the agent graph's handle requirements are negotiated at start", async () => {
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: phone(),
      },
      agentGraph: frameworkCast<
        Step<Readonly<Record<string, Record<string, unknown>>>, string, string>
      >(
        step.call({
          id: 'needs-missing',
          connection: connection('phone'),
          op: 'phone.missing',
        }),
      ),
    });
    await harness.start();
    const status = harness.getConnectionStatus('phone')[0];
    expect(status?.state).toBe('unavailable');
    expect(status?.reason).toContain('phone.missing');
    await harness.close();
  });
});

describe('fresh path leases', () => {
  test("an inParallel path's fresh: 'path' lease is returned when the path ends, so a loop never exhausts the pool", async () => {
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
          pool: {
            max: 2,
            waitMs: 20,
          },
        },
      },
    });
    const fanOut = inParallel({
      id: 'fan',
      mode: 'all',
      paths: () =>
        [
          'a',
          'b',
        ].map((id) =>
          step.call({
            id: `ping-${id}`,
            connection: connection('browsers', undefined, {
              fresh: 'path',
            }),
            op: 'browser.ping',
          }),
        ),
      merge: (results: unknown[]) => results,
    });
    const graph = loop({
      id: 'again',
      steps: [
        fanOut,
      ],
      until: until.maxSteps(3),
    });
    await harness.run(graph, undefined, harness.createContext());
    // Three passes of two paths through a pool of two: each pass got its connections back.
    expect(provider.provisioned).toHaveLength(6);
    expect(provider.provisioned.every((c) => c.released)).toBe(true);
    expect(harness.getConnectionStatus('browsers')[0]?.pool?.leased).toBe(0);
    await harness.close();
  });
});

describe('harness ↔ verify step', () => {
  test('without a verifier the harness refuses a verify with VERIFY_NOT_CONFIGURED', async () => {
    const harness = new AgentHarness({
      name: 'agent',
      params: {},
      connections: {
        phone: phone(),
      },
    });
    expect(harnessInternal(harness, 'verifier')).toBeUndefined();
    const e = await rejected(
      harness.run(
        step.verify({
          id: 'check',
          subject: 'phone',
          expect: [
            {
              kind: 'sense',
              sense: 'net',
              match: 'POST /api/orders 201',
            },
          ],
          act: step.call({
            id: 'act',
            connection: 'phone',
            op: 'phone.ping',
          }),
        }),
        undefined,
        harness.createContext(),
      ),
    );
    assert(isNoeticConfigError(e));
    expect(e.code).toBe('VERIFY_NOT_CONFIGURED');
    await harness.close();
  });
});
