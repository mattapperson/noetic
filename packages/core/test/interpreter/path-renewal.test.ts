// A held path that `allow` runs again: the step that failed acts again, though it had left
// a note that it had acted. See specs/03-control-flow § Open Graphs.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type {
  AcpAgent,
  AcpSession,
  AcpTurnResult,
  ContextData,
  SettleResult,
  Steps,
  SubprocessAdapter,
  SubprocessHandle,
} from '@noetic-tools/types';
import { NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';
import { createInMemorySubprocessAdapter } from '../../src/adapters/in-memory-subprocess-adapter';
import { inParallel } from '../../src/builders/control-flow-builders';
import { runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { workflow } from '../../src/builders/workflow-step';
import { createInMemoryConnection } from '../../src/connections/in-memory-connection';
import { defineSource } from '../../src/connections/sources';
import { AgentHarness } from '../../src/harness/agent-harness';
import { NoeticAttr } from '../../src/observability/genai-attributes';
import { InMemoryExporter } from '../../src/observability/trace-exporter';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { makeMessage, sleep } from '../_helpers';
import { eventually, failing, gate, path } from './_path-fixtures';

//#region Fixtures

type HarnessOptions = ConstructorParameters<typeof AgentHarness>[0];

const THREAD = {
  threadId: 't',
};

const swapStorage = (): StorageAdapter =>
  createInMemoryStorage({
    swap: true,
  });

/** A process coming up: a new harness over the same storage. */
function rig(
  storage: StorageAdapter,
  opts: Partial<Pick<HarnessOptions, 'agentGraph' | 'connections' | 'traceExporter'>>,
): AgentHarness {
  return new AgentHarness({
    name: 'renewed',
    params: {},
    ...opts,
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
}

const graph = (...paths: Array<Steps<ContextData, string, string>>) =>
  inParallel<ContextData, string, string>({
    id: 'tasks',
    mode: 'settle',
    onFailure: 'hold',
    paths,
    merge: (results: SettleResult<string>[]) =>
      results.map((r) => (r.status === 'fulfilled' ? r.value : r.status)).join(),
  });

/** Runs until the path is held, and says what it failed with. */
async function heldWith(harness: AgentHarness): Promise<string | undefined> {
  const { parked } = await harness.getAgentResponse(THREAD);
  expect(parked).toEqual({});
  const [path] = (await harness.getStoredThread('t'))?.paths ?? [];
  expect(path?.status).toBe('held');
  return path?.error?.kind;
}

async function allow(harness: AgentHarness, callId: string): Promise<void> {
  const held = await harness.pending(THREAD);
  await harness.execute(
    {
      type: 'noetic:decision',
      callId,
      questionId: held.find(({ name, callId: id }) => name === callId || id === callId)?.questionId,
      action: 'allow',
    },
    THREAD,
  );
}

/** A sandbox whose first command ends with `exitCode`, or is lost as it starts, and whose next prints. */
function sandbox(exitCode: number | null | 'lost'): {
  adapter: SubprocessAdapter;
  spawned: () => number;
} {
  let spawned = 0;
  const handle: SubprocessHandle = {
    id: 'command',
    status: 'running',
    startedAt: 'now',
  };
  return {
    spawned: () => spawned,
    adapter: {
      ...createInMemorySubprocessAdapter(),
      async spawn(request) {
        assert(request.kind === 'process');
        spawned += 1;
        if (spawned === 1 && exitCode === 'lost') {
          throw new Error('the link broke');
        }
        return {
          handle,
          settled: Promise.resolve({
            ...handle,
            ...(spawned === 1
              ? {
                  status: 'failed',
                  metadata: {
                    exitCode,
                    error: {
                      message: 'make failed',
                    },
                  },
                }
              : {
                  status: 'completed',
                  metadata: {
                    result: 'built',
                  },
                }),
          }),
        };
      },
    },
  };
}

const refusal: AcpTurnResult = {
  stopReason: 'refusal',
  items: [],
  text: 'no',
};

const answer = (text: string): AcpTurnResult => ({
  stopReason: 'end_turn',
  items: [
    makeMessage('assistant', text),
  ],
  text,
});

/** An agent that gives each of `answers` in turn, calling its tool first. */
function coder(
  answers: Array<AcpTurnResult | Error>,
  log: {
    sessions: number;
    prompts: number;
  },
): AcpAgent {
  return {
    specificationVersion: 'acp-v1',
    agentId: 'coder',
    async connect({ host }) {
      const session: AcpSession = {
        sessionId: 's',
        availableCommands: [],
        async prompt() {
          const next = answers[log.prompts];
          log.prompts += 1;
          assert(host.tools);
          await host.tools.call({
            name: 'look',
            args: {},
            // As agents do that number their calls from one in each session.
            agentCallId: 'call-1',
            signal: new AbortController().signal,
          });
          if (next instanceof Error) {
            throw next;
          }
          return next;
        },
        async cancel() {},
        async setMode() {},
        async setModel() {},
      };
      return {
        agentCapabilities: {},
        authMethods: [],
        protocolVersion: 1,
        fingerprintFor: (): string => 'coder',
        async authenticate() {},
        async newSession() {
          log.sessions += 1;
          return session;
        },
        async loadSession() {
          return session;
        },
        async close() {},
      };
    },
  };
}

//#endregion

describe('a path run again', () => {
  it.each([
    [
      'failed',
      1,
      'step_failed',
    ],
    [
      'left nobody sure whether it ran',
      'lost',
      'subprocess_outcome_unknown',
    ],
    [
      'was killed',
      null,
      'step_failed',
    ],
  ] as const)('sends a command of a document again that %s', async (_name, exitCode, kind) => {
    const storage = swapStorage();
    const { adapter, spawned } = sandbox(exitCode);
    const build = (): AgentHarness =>
      rig(storage, {
        agentGraph: workflow({
          id: 'flow',
          document: {
            version: 1,
            root: {
              kind: 'inParallel',
              id: 'tasks',
              mode: 'settle',
              merge: 'concat',
              onFailure: 'hold',
              paths: [
                {
                  kind: 'runCode',
                  id: 'build',
                  execute: 'make',
                  subprocess: 'sandbox',
                },
              ],
            },
          },
          resolveSubprocess: () => adapter,
        }),
      });
    const first = build();
    await first.execute('go', THREAD);
    expect(await heldWith(first)).toBe(kind);
    await first.close();

    const second = build();
    await allow(second, 'build');
    expect((await second.getAgentResponse(THREAD)).text).toContain('built');
    expect(spawned()).toBe(2);
    await second.close();
  });

  it.each([
    [
      'refused',
      refusal,
      'model_refused',
    ],
    [
      'gave an answer that does not parse',
      answer('not json'),
      'model_parse_error',
    ],
    [
      'broke off',
      new Error('the agent crashed'),
      'acp_outcome_unknown',
    ],
  ])('prompts an agent anew that %s', async (_name, outcome, kind) => {
    const storage = swapStorage();
    const log = {
      sessions: 0,
      prompts: 0,
    };
    let looks = 0;
    const agent = coder(
      [
        outcome,
        answer('{"done":true}'),
      ],
      log,
    );
    const build = (): AgentHarness =>
      rig(storage, {
        agentGraph: graph([
          step.acpAgent<ContextData, string, string>({
            id: 'code',
            agent,
            prompt: 'go',
            tools: [
              tool({
                name: 'look',
                description: 'Look',
                input: z.object({}),
                output: z.string(),
                execute: async () => {
                  looks += 1;
                  return `look ${looks}`;
                },
              }),
            ],
            output: z
              .object({
                done: z.boolean(),
              })
              .transform((value) => `done: ${value.done}`),
          }),
        ]),
      });
    const first = build();
    await first.execute('go', THREAD);
    expect(await heldWith(first)).toBe(kind);
    await first.close();

    const second = build();
    await allow(second, 'code');
    expect((await second.getAgentResponse(THREAD)).text).toBe('done: true');
    // A new session's call is its own, though it has the number of an earlier one.
    expect({
      ...log,
      looks,
    }).toEqual({
      sessions: 2,
      prompts: 2,
      looks: 2,
    });
    await second.close();
  });

  it('starts a long operation again that the provider no longer knows', async () => {
    let started = 0;
    const app = createInMemoryConnection({
      operations: {
        'app.build': {
          effects: true,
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
                  code: 'not_found',
                  message: 'no such task',
                },
              }
            : {
                status: 'ok',
                output: 'built',
              },
      },
    });
    const harness = rig(swapStorage(), {
      connections: {
        app,
      },
      agentGraph: graph([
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
      ]),
    });
    await harness.execute('go', THREAD);
    expect(await heldWith(harness)).toBe('connection_outcome_unknown');
    await allow(harness, 'ci > log');
    expect((await harness.getAgentResponse(THREAD)).text).toBe('built');
    expect(started).toBe(2);
    await harness.close();
  });

  it('repeats only the effect the person was asked about', async () => {
    const sent: string[] = [];
    let isDown = true;
    const app = createInMemoryConnection({
      operations: {
        'app.refund': {
          effects: true,
          run: async () => {
            sent.push('refund');
            await sleep(5);
            if (isDown) {
              throw new Error('socket hang up');
            }
            return 'refunded';
          },
        },
        'app.pay': {
          effects: true,
          run: async (_args, { signal }) => {
            sent.push('pay');
            while (isDown && !signal.aborted) {
              await sleep(1);
            }
            signal.throwIfAborted();
            return 'paid';
          },
        },
      },
    });
    const call = (op: string) =>
      step.call<ContextData, string>({
        id: op,
        connection: 'app',
        op: `app.${op}`,
        args: {},
      });
    const harness = rig(swapStorage(), {
      connections: {
        app,
      },
      agentGraph: graph(
        inParallel<ContextData, string, string>({
          id: 'both',
          mode: 'all',
          paths: [
            'refund',
            'pay',
          ].map((op) => [
            call(op),
            runCode<ContextData, unknown, string>({
              id: 'log',
              execute: async (output) => String(output),
            }),
          ]),
          merge: (results) => results.join(' and '),
        }),
      ),
    });
    await harness.execute('go', THREAD);
    expect(await heldWith(harness)).toBe('connection_outcome_unknown');
    isDown = false;
    await allow(harness, 'both');
    expect(await heldWith(harness)).toBe('connection_outcome_unknown');
    // Nothing ran yet: each effect in doubt is asked about first.
    expect(sent).toEqual([
      'refund',
      'pay',
    ]);
    await allow(harness, 'both');
    expect((await harness.getAgentResponse(THREAD)).text).toBe('refunded and paid');
    expect(sent).toHaveLength(4);
    await harness.close();
  });

  it('asks about steps with one id one at a time', async () => {
    const sent: string[] = [];
    let isDown = true;
    const adapter: SubprocessAdapter = {
      ...createInMemorySubprocessAdapter(),
      async spawn() {
        sent.push('deploy');
        if (isDown) {
          throw new Error('the link broke');
        }
        const handle: SubprocessHandle = {
          id: 'deploy',
          status: 'completed',
          startedAt: 'now',
          metadata: {
            result: 'deployed',
          },
        };
        return {
          handle,
          settled: Promise.resolve(handle),
        };
      },
    };
    const deploy = (place: string): Steps<ContextData, string, string> => [
      runCode<ContextData, string, string>({
        id: 'deploy',
        subprocess: adapter,
        execute: async () => 'never here',
      }),
      runCode<ContextData, string, string>({
        id: place,
        execute: async (output) => output,
      }),
    ];
    const harness = rig(swapStorage(), {
      agentGraph: graph(
        inParallel<ContextData, string, string>({
          id: 'all',
          mode: 'all',
          paths: [
            deploy('eu'),
            deploy('us'),
          ],
          merge: (results) => results.join(' and '),
        }),
      ),
    });
    await harness.execute('go', THREAD);
    await heldWith(harness);
    isDown = false;
    await allow(harness, 'all');
    expect(await heldWith(harness)).toBe('subprocess_outcome_unknown');
    expect(sent).toHaveLength(2);
    await allow(harness, 'all');
    expect((await harness.getAgentResponse(THREAD)).text).toBe('deployed and deployed');
    expect(sent).toHaveLength(4);
    await harness.close();
  });

  it('finds the call of a step that a newer flow moved, by its replayKey', async () => {
    const storage = swapStorage();
    let sent = 0;
    const build = (last: string): AgentHarness =>
      rig(storage, {
        connections: {
          app: createInMemoryConnection({
            operations: {
              'app.pay': {
                effects: true,
                run: () => {
                  sent += 1;
                  if (sent === 1) {
                    throw new Error('socket hang up');
                  }
                  return 'paid';
                },
              },
            },
          }),
        },
        agentGraph: graph([
          step.call<ContextData, string>({
            id: 'pay',
            connection: 'app',
            op: 'app.pay',
            args: {},
            replayKey: () => 'pay-1',
          }),
          runCode<ContextData, unknown, string>({
            id: last,
            execute: async (output) => String(output),
          }),
        ]),
      });
    const first = build('log');
    await first.execute('go', THREAD);
    await heldWith(first);
    await first.close();

    const second = build('note');
    // The path has another place, so it is a new one, which finds what the old one had left.
    await second.wake({
      threadId: 't',
    });
    expect(await heldWith(second)).toBe('connection_outcome_unknown');
    expect(sent).toBe(1);
    await allow(second, 'pay > note');
    expect((await second.getAgentResponse(THREAD)).text).toBe('paid');
    expect(sent).toBe(2);
    await second.close();
  });

  it.each([
    undefined,
    () => 'the race',
  ])('asks nothing about the loser of a race that is over, with replayKey %p', async (replayKey) => {
    const storage = swapStorage();
    let isBroken = true;
    const build = (): AgentHarness =>
      rig(storage, {
        connections: {
          app: createInMemoryConnection({
            surface: 'app',
            instance: 'same',
            operations: {
              'app.slow': {
                effects: true,
                run: async (_args, { signal }) => {
                  while (!signal.aborted) {
                    await sleep(1);
                  }
                  return signal.throwIfAborted();
                },
              },
            },
          }),
        },
        agentGraph: graph([
          inParallel<ContextData, string, unknown>({
            id: 'race',
            mode: 'race',
            replayKey,
            paths: [
              step.call<ContextData, string>({
                id: 'slow',
                connection: 'app',
                op: 'app.slow',
                args: {},
              }),
              runCode<ContextData, string, unknown>({
                id: 'fast',
                execute: async () => {
                  await sleep(20);
                  return 'fast';
                },
              }),
            ],
          }),
          runCode<ContextData, unknown, string>({
            id: 'next',
            execute: async (output) => {
              if (isBroken) {
                throw new Error('next broke');
              }
              return `${output} next`;
            },
          }),
        ]),
      });
    const first = build();
    await first.execute('go', THREAD);
    expect(await heldWith(first)).toBe('step_failed');
    await first.close();
    // A later process knows where the race sits from what was stored.
    const harness = build();
    isBroken = false;
    await allow(harness, 'race > next');
    expect((await harness.getAgentResponse(THREAD)).text).toBe('fast next');
    await harness.close();
  });

  it('replays a step whose replayKey another path shares', async () => {
    const log: string[] = [];
    let isBroken = true;
    const slow = gate();
    const fetchThen = (id: string, body: () => Promise<string>) =>
      inParallel<ContextData, string, string>({
        id,
        mode: 'all',
        paths: [
          runCode<ContextData, string, string>({
            id: 'fetch',
            replayKey: () => 'shared',
            execute: async () => {
              log.push('fetch');
              await sleep(id === 'one' ? 1 : 10);
              return 'fetched';
            },
          }),
          runCode<ContextData, string, string>({
            id: 'use',
            execute: body,
          }),
        ],
        merge: (results: string[]) => results.join(),
      });
    const harness = rig(swapStorage(), {
      agentGraph: graph(
        fetchThen('one', async () => {
          await sleep(30);
          if (isBroken) {
            throw new Error('use broke');
          }
          return 'used';
        }),
        fetchThen('two', async () => {
          await sleep(20);
          return 'fine';
        }),
        // Keeps the turn running, so that what replays is what this run recorded.
        path('open', [], slow.promise),
      ),
    });
    await harness.execute('go', THREAD);
    await eventually(async () => (await harness.pending(THREAD)).length === 1);
    isBroken = false;
    await allow(harness, 'one');
    await eventually(
      async () => (await harness.getStoredThread('t'))?.paths?.[0]?.status === 'done',
    );
    slow.open();
    expect((await harness.getAgentResponse(THREAD)).text).toBe(
      'fetched,used,fetched,fine,open-out',
    );
    expect(log).toHaveLength(2);
    await harness.close();
  });

  it('makes a call without effects again on another instance of its connection', async () => {
    const storage = swapStorage();
    let calls = 0;
    const build = (instance: string): AgentHarness =>
      rig(storage, {
        connections: {
          app: createInMemoryConnection({
            surface: 'app',
            instance,
            operations: {
              'app.read': {
                effects: false,
                run: () => {
                  calls += 1;
                  if (calls === 1) {
                    throw new Error('flaky');
                  }
                  return 'read';
                },
              },
            },
          }),
        },
        agentGraph: graph([
          step.call<ContextData, string>({
            id: 'read',
            connection: 'app',
            op: 'app.read',
            args: {},
          }),
          runCode<ContextData, unknown, string>({
            id: 'log',
            execute: async (output) => String(output),
          }),
        ]),
      });
    const first = build('one');
    await first.execute('go', THREAD);
    await heldWith(first);
    await first.close();
    const second = build('two');
    await allow(second, 'read > log');
    expect((await second.getAgentResponse(THREAD)).text).toBe('read');
    await second.close();
  });

  it('starts a wait as new whose `around` a newer flow changed', async () => {
    const storage = swapStorage();
    let isDone = false;
    const sent: string[] = [];
    const build = (around: string): AgentHarness =>
      rig(storage, {
        connections: {
          app: defineSource({
            events: {
              done: z.object({}),
            },
            async start({ emit, signal }) {
              while (!isDone && !signal.aborted) {
                await sleep(1);
              }
              await emit({
                type: 'done',
                id: 'done-0',
                cursor: '0',
                payload: {},
              });
            },
          }),
        },
        agentGraph: graph([
          step.wait<ContextData, string>({
            id: 'done',
            connection: 'app',
            event: 'done',
            around: runCode<ContextData, string, string>({
              id: around,
              execute: async () => {
                sent.push(around);
                return around;
              },
            }),
          }),
          runCode<ContextData, unknown, string>({
            id: 'log',
            execute: async () => 'seen',
          }),
        ]),
      });
    const first = build('ask');
    await first.execute('go', THREAD);
    expect((await first.getAgentResponse(THREAD)).parked).toBeDefined();
    await first.close();

    const second = build('ask-anew');
    await second.wake(THREAD);
    expect(await heldWith(second)).toBe('connection_outcome_unknown');
    await allow(second, 'done > log');
    await eventually(() => sent.length === 2);
    isDone = true;
    expect((await second.getAgentResponse(THREAD)).text).toBe('seen');
    expect(sent).toEqual([
      'ask',
      'ask-anew',
    ]);
    await second.close();
  });

  it('does not start once a sibling has ended the turn', async () => {
    const storage = swapStorage();
    const ends = gate();
    const log: string[] = [];
    let isFirst = true;
    let hasEnded = false;
    const b = runCode<ContextData, string, string>({
      id: 'b',
      execute: async () => {
        if (isFirst) {
          isFirst = false;
          throw new Error('b broke');
        }
        log.push('b');
        await ends.promise;
        throw new NoeticErrorImpl({
          kind: 'turn_stuck',
          executionId: 'x',
          path: '/b',
          from: '1',
          to: '2',
        });
      },
    });
    /** Ends the turn while the span of the attempt that is replaced goes out. */
    class SlowExporter extends InMemoryExporter {
      override async export(...args: Parameters<InMemoryExporter['export']>): Promise<void> {
        if (log.includes('b') && !hasEnded) {
          hasEnded = true;
          ends.open();
          await sleep(30);
        }
        await super.export(...args);
      }
    }
    const build = (traceExporter?: InMemoryExporter): AgentHarness =>
      rig(storage, {
        agentGraph: graph(failing('a', log), b),
        traceExporter,
      });
    const first = build();
    await first.execute('go', THREAD);
    await heldWith(first);
    await first.close();
    log.length = 0;

    const second = build(new SlowExporter());
    await allow(second, 'b');
    await eventually(() => log.includes('b'));
    await allow(second, 'a');
    await expect(second.getAgentResponse(THREAD)).rejects.toMatchObject({
      noeticError: {
        kind: 'turn_stuck',
      },
    });
    expect(log).toEqual([
      'b',
    ]);
    await second.close();
  });

  it('ends the span of the attempt it replaces, also when that never started', async () => {
    const storage = swapStorage();
    const slow = gate();
    let attempts = 0;
    const b = runCode<ContextData, string, string>({
      id: 'b',
      execute: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('b broke');
        }
        await slow.promise;
        return 'b-out';
      },
    });
    const exporter = new InMemoryExporter();
    const build = (traceExporter?: InMemoryExporter): AgentHarness =>
      rig(storage, {
        agentGraph: graph(failing('a', []), b),
        traceExporter,
      });
    const first = build();
    await first.execute('go', THREAD);
    await heldWith(first);
    await first.close();

    // `b` brings the turn back while `a` is held as it was.
    const second = build(exporter);
    await allow(second, 'b');
    await eventually(() => attempts === 2);
    await allow(second, 'a');
    const kinds = (): unknown[] =>
      exporter
        .getSpansByName('inParallel.path')
        .filter((span) => span.attributes.get(NoeticAttr.NODE_ID) === 'a')
        .map((span) => span.attributes.get(NoeticAttr.ERROR_KIND));
    await eventually(() => kinds().includes('step_failed'));
    expect(kinds()).toEqual([
      'cancelled',
      'step_failed',
    ]);
    slow.open();
    await heldWith(second);
    await second.close();
  });
});
