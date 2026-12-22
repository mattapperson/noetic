// `inParallel` paths that wait: the turn parks, resumes, and stops when the harness
// closes. See specs/23-durable-execution and specs/23a-step-level-resume.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { ContextData, Step, Steps } from '@noetic-tools/types';
import { NoeticErrorImpl } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { schedule } from '../../src/builders/every';
import { loop } from '../../src/builders/loop-builder';
import { runCode, step } from '../../src/builders/step-builders';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import { defineSource } from '../../src/connections/sources';
import { AgentHarness } from '../../src/harness/agent-harness';
import { contextInvocations, contextThread } from '../../src/runtime/durable/invocations';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { until } from '../../src/until/predicates';
import { sleep } from '../_helpers';
import type { DependentInput, Path } from './_path-fixtures';
import { after, eventually, failing, gate, path, settle, summary } from './_path-fixtures';

/** Long enough for a woken turn to read a reply already in the mailbox before it parks again. */
const PARK_GRACE_MS = 1e2;

describe('parking', () => {
  const THREAD = {
    threadId: 't',
  };
  const DAY = 864e5;

  function inbox(mailbox: string[]) {
    return defineSource({
      events: {
        reply: z.object({
          text: z.string(),
        }),
      },
      async start({ emit, cursor, signal }) {
        let next = cursor === null ? 0 : Number(cursor) + 1;
        while (!signal.aborted) {
          const text = mailbox[next];
          if (text === undefined) {
            await sleep(2);
            continue;
          }
          await emit({
            type: 'reply',
            id: `reply-${next}`,
            cursor: String(next),
            payload: {
              text,
            },
          });
          next += 1;
        }
      },
    });
  }

  function rig(storage: StorageAdapter, mailbox: string[], log: string[]): AgentHarness {
    const waiting = step.wait<ContextData, string>({
      id: 'w',
      connection: 'inbox',
      event: 'reply',
      timeoutMs: DAY,
    });
    const text = z.object({
      event: z.object({
        payload: z.object({
          text: z.string(),
        }),
      }),
    });
    return new AgentHarness({
      name: 'parks',
      params: {},
      // Slower than the park's grace, and awaited as each path ends: the turn must
      // not park between `a` finishing and `slow`, which depends on it, starting.
      traceExporter: {
        export: () => sleep(5),
      },
      agentGraph: inParallel<ContextData, string, string>({
        id: 'tasks',
        mode: 'settle',
        paths: [
          failing('f', log),
          // Finishes once `w` is waiting.
          path('a', log, sleep(20)),
          [
            waiting,
            runCode<ContextData, unknown, string>({
              id: 'read',
              execute: async (output) => text.parse(output).event.payload.text,
            }),
          ],
          after(
            'd',
            [
              'w > read',
              'a',
            ],
            log,
          ),
          after(
            'slow',
            [
              'a',
            ],
            log,
          ),
          after(
            'x',
            [
              'f',
            ],
            log,
          ),
        ],
        merge: (results) => results.map((r) => r.value ?? r.status).join(' '),
      }),
      connections: {
        inbox: inbox(mailbox),
      },
      environment: {
        storage: {
          adapter: storage,
          lease: {
            waitMs: 0,
          },
          park: {
            graceMs: PARK_GRACE_MS,
            autoWake: false,
          },
        },
      },
    });
  }

  it('parks while only waits are left, then resumes in another process with nothing repeated', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const mailbox: string[] = [];
    const log: string[] = [];
    const first = rig(storage, mailbox, log);
    await first.execute('go', THREAD);
    expect((await first.getAgentResponse(THREAD)).parked).toBeDefined();
    await first.close();
    expect(log.sort()).toEqual([
      'a',
      'f',
      'slow',
    ]);

    log.length = 0;
    mailbox.push('hello');
    const second = rig(storage, mailbox, log);
    expect(await second.wake(THREAD)).toEqual([
      't',
    ]);
    const response = await second.getAgentResponse(THREAD);
    expect(response.text).toBe('rejected a-out hello d(hello,a-out) slow(a-out) skipped');
    expect(log).toEqual([
      'd',
    ]);
    await second.close();
  });

  it('does not take a wait cut off by close() for a failed path', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const mailbox: string[] = [];
    const build = (adapter: StorageAdapter, hold?: Promise<void>) =>
      new AgentHarness({
        name: 'closes',
        params: {},
        agentGraph: inParallel<ContextData, string, string>({
          id: 'tasks',
          mode: 'settle',
          paths: [
            [
              step.wait<ContextData, string>({
                id: 'w',
                connection: 'inbox',
                event: 'reply',
                timeoutMs: DAY,
              }),
              runCode<ContextData, unknown, string>({
                id: 'read',
                execute: async () => 'read',
              }),
            ],
            path('busy', [], hold),
          ],
          merge: summary,
        }),
        connections: {
          inbox: inbox(mailbox),
        },
        environment: {
          storage: {
            adapter,
            lease: {
              waitMs: 0,
            },
          },
        },
      });
    const turn = {
      ...THREAD,
      messageId: 'm1',
    };
    // Its process ends with `busy` still running.
    const first = build(storage, new Promise(() => undefined));
    void first.execute('go', turn);
    await eventually(async () =>
      (await storage.list('execution:')).some((key) => key.includes(':pending:')),
    );
    await first.close();
    await sleep(20);

    // What the process left behind, once its lease has run out.
    const left = createInMemoryStorage({
      swap: true,
    });
    for (const key of await storage.list('')) {
      if (!key.startsWith('turn-lease:')) {
        await left.set(key, await storage.get(key));
      }
    }
    mailbox.push('hello');
    const second = build(left);
    await second.execute('go', turn);
    expect((await second.getAgentResponse(THREAD)).text).toBe('w > read:fulfilled busy:fulfilled');
    await second.close();
  });

  it.each([
    [
      'with nothing else running',
      0,
    ],
    [
      'with a path that ends just after',
      50,
    ],
  ])('stops the turn when close() cuts off its wait, %s, and resumes it', async (_name, busyMs) => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const mailbox: string[] = [];
    const log: string[] = [];
    let merges = 0;
    const build = () =>
      new AgentHarness({
        name: 'closes',
        params: {},
        agentGraph: inParallel<ContextData, string, string>({
          id: 'tasks',
          mode: 'settle',
          paths: [
            failing('f', log),
            [
              step.wait<ContextData, string>({
                id: 'w',
                connection: 'inbox',
                event: 'reply',
                timeoutMs: DAY,
              }),
              runCode<ContextData, unknown, string>({
                id: 'read',
                execute: async () => 'read',
              }),
            ],
            path('busy', log, sleep(busyMs)),
            after(
              'd',
              [
                'busy',
                'w > read',
              ],
              log,
            ),
          ],
          merge: (results) => {
            merges += 1;
            return summary(results);
          },
        }),
        connections: {
          inbox: inbox(mailbox),
        },
        environment: {
          storage: {
            adapter: storage,
            lease: {
              waitMs: 0,
            },
          },
        },
      });
    const turn = {
      ...THREAD,
      messageId: 'm1',
    };
    const first = build();
    void first.execute('go', turn);
    await eventually(async () => {
      const keys = await storage.list('execution:');
      return keys.some((key) => key.includes(':pending:')) && log.includes('f');
    });
    const ended = first.getAgentResponse(THREAD).then(
      () => 'completed',
      () => 'stopped',
    );
    await first.close();
    expect(await ended).toBe('stopped');
    expect(merges).toBe(0);

    log.length = 0;
    mailbox.push('hello');
    const second = build();
    await second.execute('go', turn);
    expect((await second.getAgentResponse(THREAD)).text).toBe(
      'f:rejected w > read:fulfilled busy:fulfilled d:fulfilled',
    );
    // `f` had failed on its own before the close, so it is not run again.
    expect(log).not.toContain('f');
    expect(log).toContain('d');
    await second.close();
  });

  describe('when the harness closes', () => {
    const turn = {
      ...THREAD,
      messageId: 'm1',
    };

    interface ClosingOptions {
      connections: ConstructorParameters<typeof AgentHarness>[0]['connections'];
      others: Array<Steps<ContextData, string, string>>;
      storage?: StorageAdapter;
      cassette?: true;
    }

    interface StartOptions {
      isStored?: boolean;
      isInvocation?: boolean;
    }

    /** `others` next to a path that ends at once, in one `settle`. */
    function closing({ connections, others, storage, cassette }: ClosingOptions): AgentHarness {
      return new AgentHarness({
        name: 'closing',
        version: 'r1',
        params: {},
        agentGraph: settle([
          path('b', []),
          ...others,
        ]),
        connections,
        cassette,
        environment: storage && {
          storage: {
            adapter: storage,
          },
        },
      });
    }

    const outcomeOf = (harness: AgentHarness, threadId = THREAD.threadId): Promise<string> =>
      harness
        .getAgentResponse({
          threadId,
        })
        .then(
          ({ text }) => text,
          () => 'stopped',
        );

    /** Starts the harness's flow as a context invocation, and gives its thread. */
    async function invoke(harness: AgentHarness): Promise<string> {
      const threadId = contextThread({
        account: 'account',
        workspace: 'workspace',
        agent: 'agent',
        conversation: 'chat',
        key: 'builder',
        generation: '1',
      });
      const ticket = {
        threadId,
        id: 'm1',
        fence: 1,
      };
      const journal = contextInvocations(harness, async () => true);
      await journal.prepare(ticket, 'r1', []);
      assert((await journal.accept(ticket)).isOk());
      void harness.wake();
      return threadId;
    }

    /** A path that runs `first`, waits for the reply, then gives a string. */
    const replyPath = (first: Path = path('pre', [])): Steps<ContextData, string, string> => [
      first,
      step.wait<ContextData, string>({
        id: 'w',
        connection: 'inbox',
        event: 'reply',
        timeoutMs: DAY,
      }),
      runCode<ContextData, unknown, string>({
        id: 'read',
        execute: async () => 'read',
      }),
    ];

    const callPath = (
      op: string,
      first: Path = path('pre', []),
    ): Steps<ContextData, string, string> => [
      first,
      step.call<ContextData, string>({
        id: 'c',
        connection: 'app',
        op,
        args: {},
      }),
      runCode<ContextData, unknown, string>({
        id: 'keep',
        execute: async () => 'kept',
      }),
    ];

    it.each([
      [
        'leaves a sibling’s long operation running when a later process can resume the turn',
        {
          isStored: true,
        },
        0,
      ],
      [
        'cancels a sibling’s long operation when the run is not stored',
        {},
        1,
      ],
      [
        'cancels a sibling’s long operation when the turn is an invocation, which ends as failed',
        {
          isStored: true,
          isInvocation: true,
        },
        1,
      ],
    ])('%s', async (_name, { isStored, isInvocation }: StartOptions, cancels) => {
      const app = createInMemoryConnection({
        operations: {
          'app.build': {
            effects: true,
            task: [],
          },
        },
      });
      const live = app.connection;
      const { tasks } = live;
      const release = live.release.bind(live);
      let watched = 0;
      let cancelled = 0;
      Object.assign(live, {
        // Still connected when the wait has already lost its own connection.
        release: () => sleep(20).then(release),
        tasks: {
          ...tasks,
          // The operation never ends by itself.
          result: (
            _taskId: string,
            {
              signal,
            }: {
              signal: AbortSignal;
            },
          ) => {
            watched += 1;
            return new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new Error('stopped watching')));
            });
          },
          cancel: (taskId: string) => {
            cancelled += 1;
            return tasks.cancel(taskId);
          },
        },
      });
      const harness = closing({
        storage: isStored
          ? createInMemoryStorage({
              swap: true,
            })
          : undefined,
        connections: {
          inbox: inbox([]),
          app,
        },
        others: [
          replyPath(),
          callPath('app.build'),
        ],
      });
      const threadId = isInvocation ? await invoke(harness) : THREAD.threadId;
      if (!isInvocation) {
        void harness.execute('go', turn);
      }
      await eventually(() => watched > 0);
      const ended = outcomeOf(harness, threadId);
      await harness.close();
      expect(await ended).toBe('stopped');
      expect(cancelled).toBe(cancels);
    });

    it('keeps the failures of a nested settle that it stops along with the turn', async () => {
      const storage = createInMemoryStorage({
        swap: true,
      });
      const log: string[] = [];
      const mailbox: string[] = [];
      const build = (isFirst: boolean) =>
        closing({
          storage,
          connections: {
            inbox: inbox(mailbox),
          },
          others: [
            replyPath(),
            settle([
              failing('f', log),
              runCode<ContextData, string, string>({
                id: 'slow',
                execute: async (_input, execCtx) => {
                  log.push('slow');
                  while (isFirst && !execCtx.aborted) {
                    await sleep(1);
                  }
                  return 'slow';
                },
              }),
            ]),
          ],
        });
      const first = build(true);
      void first.execute('go', turn);
      await eventually(async () => {
        const keys = await storage.list('execution:');
        return keys.some((key) => key.includes(':pending:')) && log.length === 2;
      });
      const ended = outcomeOf(first);
      await first.close();
      expect(await ended).toBe('stopped');

      log.length = 0;
      mailbox.push('hello');
      const second = build(false);
      await second.execute('go', turn);
      expect(await outcomeOf(second)).toBe('b:fulfilled pre > w > read:fulfilled tasks:fulfilled');
      expect(log).not.toContain('f');
      await second.close();
    });

    const inner = (log: string[]): Step<ContextData, string, string> =>
      settle([
        failing('f', log),
        replyPath(),
      ]);

    it.each([
      [
        'a loop',
        (log: string[]): Step<ContextData, string, string> =>
          loop<ContextData, string, string>({
            id: 'again',
            until: until.maxSteps(1),
            maxIterations: 5,
            onError: () => 'retry',
            steps: [
              inner(log),
            ],
          }),
      ],
      [
        'a schedule',
        (log: string[]): Step<ContextData, string, string> =>
          schedule<ContextData, string, string>({
            id: 'again',
            interval: 1,
            step: inner(log),
          }),
      ],
      [
        'a retry policy',
        (log: string[], closing: Promise<void>): Step<ContextData, string, string> =>
          runCode<ContextData, string, string>({
            id: 'again',
            // As a connection handle does when its connection goes away under it.
            execute: async () => {
              log.push('f');
              await closing;
              throw new NoeticErrorImpl({
                kind: 'connection_unavailable',
                connection: 'inbox',
                reason: 'the harness closed',
              });
            },
            retry: {
              maxAttempts: 5,
              backoff: 'fixed',
              initialDelay: 1,
            },
          }),
      ],
    ])('is not something %s retries', async (_name, build) => {
      const log: string[] = [];
      const isClosing = gate();
      const harness = new AgentHarness({
        name: 'closing',
        params: {},
        agentGraph: build(log, isClosing.promise),
        connections: {
          inbox: inbox([]),
        },
      });
      void harness.execute('go', turn);
      await eventually(() => log.length > 0);
      await sleep(10);
      const ended = outcomeOf(harness);
      const closed = harness.close();
      isClosing.open();
      await closed;
      expect(await ended).toBe('stopped');
      expect(log).toEqual([
        'f',
      ]);
    });

    it('stops the turn when it cuts off a call in flight', async () => {
      const app = createInMemoryConnection({
        operations: {
          'app.read': {
            effects: false,
            // As an MCP server does: the request fails once its session is gone.
            run: async () => {
              await eventually(() => app.connection.released);
              throw inMemoryRefusal('unavailable', 'connection closed');
            },
          },
        },
      });
      const harness = closing({
        connections: {
          app,
        },
        others: [
          callPath('app.read'),
        ],
      });
      void harness.execute('go', turn);
      await eventually(() => app.connection.calls.length > 0);
      const ended = outcomeOf(harness);
      await harness.close();
      expect(await ended).toBe('stopped');
    });

    it('stops the turn when a path reaches for a connection of the turn afterwards', async () => {
      const log: string[] = [];
      const pre = gate();
      const harness = closing({
        connections: {},
        others: [
          replyPath(path('pre', log, pre.promise)),
        ],
      });
      void harness.execute('go', {
        ...turn,
        connections: {
          inbox: inbox([]),
        },
      });
      await eventually(() => log.length > 0);
      const ended = outcomeOf(harness);
      await harness.close();
      pre.open();
      expect(await ended).toBe('stopped');
    });

    it('keeps a real outage as the result of its path while a cassette drains', async () => {
      const log: string[] = [];
      const pre = gate();
      const harness = closing({
        storage: createInMemoryStorage({
          swap: true,
        }),
        cassette: true,
        connections: {
          app: createInMemoryConnection({
            failConnect: 'server down',
          }),
        },
        others: [
          callPath('app.read', path('pre', log, pre.promise)),
        ],
      });
      void harness.execute('go', turn);
      await eventually(() => log.length > 0);
      const ended = outcomeOf(harness);
      const closed = harness.close();
      pre.open();
      expect(await ended).toBe('b:fulfilled pre > c > keep:rejected');
      await closed;
    });
  });

  it('resumes one wait after another, each in a new process', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const mailbox: string[] = [];
    const build = () => {
      const wait = <I>(id: string) =>
        step.wait<ContextData, I>({
          id,
          connection: 'inbox',
          event: 'reply',
          timeoutMs: DAY,
          filter: ({ payload }) =>
            z
              .object({
                text: z.string(),
              })
              .parse(payload).text === id,
        });
      return new AgentHarness({
        name: 'chained',
        params: {},
        agentGraph: inParallel<ContextData, string, string>({
          id: 'tasks',
          mode: 'settle',
          paths: [
            [
              wait<string>('w1'),
              runCode<ContextData, unknown, string>({
                id: 'r1',
                execute: async () => 'one',
              }),
            ],
            {
              step: [
                wait<DependentInput>('w2'),
                runCode<ContextData, unknown, string>({
                  id: 'r2',
                  execute: async () => 'two',
                }),
              ],
              dependsOn: [
                'w1 > r1',
              ],
            },
          ],
          merge: (results) => results.map((r) => r.value ?? r.status).join(' '),
        }),
        connections: {
          inbox: inbox(mailbox),
        },
        environment: {
          storage: {
            adapter: storage,
            lease: {
              waitMs: 0,
            },
            park: {
              graceMs: PARK_GRACE_MS,
              autoWake: false,
            },
          },
        },
      });
    };
    const first = build();
    await first.execute('go', THREAD);
    expect((await first.getAgentResponse(THREAD)).parked).toBeDefined();
    await first.close();

    mailbox.push('w1');
    const second = build();
    await second.wake(THREAD);
    expect((await second.getAgentResponse(THREAD)).parked).toBeDefined();
    await second.close();

    mailbox.push('w2');
    const third = build();
    await third.wake(THREAD);
    expect((await third.getAgentResponse(THREAD)).text).toBe('one two');
    await third.close();
  });
});
