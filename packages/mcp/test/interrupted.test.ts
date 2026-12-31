/** What happens when an answer, a request or a listener fails part of the way. */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { ProtocolError, SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  ListToolsRequestSchema,
  SetLevelRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { McpServerTarget } from '../src/config';
import { createMemoryArtifactStore } from '../src/memory-artifacts';
import type { McpAnswer } from '../src/questions';
import { inMemoryServer, inputRequired, McpServer } from '../src/server';
import { McpSession } from '../src/session';
import type { TaskSession } from '../src/tasks';
import { createTasks } from '../src/tasks';
import { McpMethod, McpNotification } from '../src/wire';
import { currentState } from './_current';
import { said, TestServer, waitFor } from './_helpers';
import { cleanup, connectTo, currentTarget, olderTarget, onCleanup } from './_real';

afterEach(cleanup);

type OlderServer = ReturnType<TestServer['build']>;

const { signal } = new AbortController();

const options = {
  signal,
  idempotencyKey: 'k',
};

function text(value: string) {
  return {
    content: [
      {
        type: 'text' as const,
        text: value,
      },
    ],
  };
}

/** A 2025-11-25 server with `tools`, and whatever `script` adds to it. */
function scripted(
  tools: Record<string, (server: OlderServer) => Promise<ReturnType<typeof text>>>,
  script: (server: OlderServer) => void = () => {},
  capabilities: Record<string, unknown> = {},
): McpServerTarget {
  return {
    transport: async () => {
      const [client, serverSide] = InMemoryTransport.createLinkedPair();
      const server: OlderServer = new TestServer({
        capabilities,
        tools: Object.entries(tools).map(([name, run]) => ({
          name,
          handler: () => run(server),
        })),
      }).build();
      script(server);
      await server.connect(serverSide);
      onCleanup(() => server.close());
      return client;
    },
  };
}

describe('an answer to a task', () => {
  type Update = (count: number) => void;

  /** A task that asks one question and is done when `state.done` is set. */
  function asking(update: Update, listed = true) {
    const sent: Record<string, number> = {};
    const state = {
      done: false,
      asked: 0,
      sent,
    };
    const replies: Record<string, () => unknown> = {
      [McpMethod.TasksGet]: () => ({
        taskId: 't',
        status: state.done ? 'completed' : 'input_required',
        pollInterval: 20,
        ...(listed
          ? {
              inputRequests: {
                who: {
                  method: 'roots/list',
                },
              },
            }
          : {}),
        ...(state.done
          ? {
              result: text('done'),
            }
          : {}),
      }),
      [McpMethod.TasksUpdate]: () => {
        update(sent[McpMethod.TasksUpdate] ?? 0);
        return {};
      },
      [McpMethod.TasksCancel]: () => {
        state.done = true;
        return {};
      },
    };
    const session: TaskSession = {
      request: async (method, _params, schema) => {
        sent[method] = (sent[method] ?? 0) + 1;
        const reply = replies[method];
        if (reply === undefined) {
          throw new ProtocolError(-32601, 'Method not found');
        }
        return schema.parse(reply());
      },
      on: () => () => {},
    };
    const tasks = createTasks({
      session,
      artifacts: createMemoryArtifactStore(),
      meta: {},
      pollIntervalMs: 20,
      answer: {
        roots: async () => {
          state.asked += 1;
          return [];
        },
      },
    });
    return {
      state,
      tasks,
    };
  }

  const lost = new SdkError(SdkErrorCode.ConnectionClosed, 'gone');

  it('goes again when it did not arrive, without asking twice', async () => {
    const { state, tasks } = asking((count) => {
      if (count < 3) {
        throw lost;
      }
      state.done = true;
    });
    expect(
      await tasks.result('t', {
        signal,
      }),
    ).toMatchObject(said('done'));
    expect(state.asked).toBe(1);
    expect(state.sent[McpMethod.TasksUpdate]).toBe(3);
    expect(state.sent[McpMethod.TasksCancel]).toBeUndefined();
  });

  it('is not sent again when only the reply was lost', async () => {
    const { state, tasks } = asking(() => {
      state.done = true;
      throw lost;
    });
    expect(
      await tasks.result('t', {
        signal,
      }),
    ).toMatchObject(said('done'));
    expect(state.sent[McpMethod.TasksUpdate]).toBe(1);
    expect(state.sent[McpMethod.TasksCancel]).toBeUndefined();
  });

  it('that the server keeps refusing cancels the task', async () => {
    const { state, tasks } = asking(() => {
      throw new ProtocolError(-32602, 'not that');
    });
    await tasks.result('t', {
      signal,
    });
    expect(state.sent[McpMethod.TasksUpdate]).toBe(3);
    expect(state.sent[McpMethod.TasksCancel]).toBe(1);
  });

  it('is polled for at the usual pace when the server has no tasks/result', async () => {
    const { state, tasks } = asking(() => {}, false);
    const following = tasks.result('t', {
      signal,
    });
    await Bun.sleep(200);
    state.done = true;
    await following;
    expect(state.sent[McpMethod.TasksGet]).toBeLessThan(15);
    expect(state.sent[McpMethod.TasksResult]).toBe(1);
  });
});

describe('following a task', () => {
  it('hears of the end from a 2026-07-28 server long before the next poll', async () => {
    const state = currentState();
    const target = currentTarget('http', state);
    assert('url' in target);
    const listens: unknown[] = [];
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
    const send = (message: object): void => {
      for (const stream of streams) {
        stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(message)}\n\n`));
      }
    };
    let polls = 0;
    const connection = await connectTo({
      ...target,
      fetch: async (url, init) => {
        const message = JSON.parse(String(init?.body ?? '{}'));
        const taskIds = message.params?.notifications?.taskIds;
        if (taskIds !== undefined) {
          listens.push(taskIds);
          // An expired token is renewed once: by the first read, before the stream asks.
          expect(polls).toBe(1);
          const body = new ReadableStream<Uint8Array>({
            start: (controller) => {
              streams.add(controller);
              send({
                jsonrpc: '2.0',
                method: 'notifications/subscriptions/acknowledged',
                params: {
                  notifications: {
                    taskIds,
                  },
                  _meta: {
                    'io.modelcontextprotocol/subscriptionId': message.id,
                  },
                },
              });
            },
          });
          return new Response(body, {
            headers: {
              'content-type': 'text/event-stream',
            },
          });
        }
        if (message.method !== McpMethod.TasksGet) {
          return fetch(url, init);
        }
        polls += 1;
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'complete',
            taskId: 't',
            pollIntervalMs: 6e4,
            ...(polls === 1
              ? {
                  status: 'working',
                }
              : {
                  status: 'completed',
                  result: text('done'),
                }),
          },
        });
      },
    });
    const outcome = connection.tasks.result('t', {
      signal,
    });
    await waitFor(() => streams.size === 1 && polls === 1);
    send({
      jsonrpc: '2.0',
      method: McpNotification.TaskChanged,
      params: {
        taskId: 't',
        status: 'completed',
      },
    });
    expect(await outcome).toMatchObject(said('done'));
    expect(listens).toEqual([
      [
        't',
      ],
    ]);
  });
});

describe('a question nobody waits for any more', () => {
  const never = new Promise<never>(() => {});

  it('is withdrawn when the older call it interrupts is given up', async () => {
    const asked = Promise.withResolvers<AbortSignal>();
    const caller = new AbortController();
    const connection = await connectTo(
      scripted({
        ask: async (server) => {
          await server.listRoots();
          return text('done');
        },
      }),
      {
        answer: {
          roots: (question) => {
            asked.resolve(question.signal);
            return never;
          },
        },
      },
    );
    const call = connection.call(
      'ask',
      {},
      {
        ...options,
        signal: caller.signal,
      },
    );
    const withdrawn = await asked.promise;
    expect(withdrawn.aborted).toBe(false);
    caller.abort(new Error('never mind'));
    await expect(call).rejects.toThrow('never mind');
    await waitFor(() => withdrawn.aborted);
  });

  it('stays open, and holds no later timeout, when the call ends without it', async () => {
    const asked = Promise.withResolvers<AbortSignal>();
    const connection = await connectTo(
      scripted({
        forget: async (server) => {
          server.listRoots().catch(() => {});
          await asked.promise;
          return text('went on');
        },
        hang: () => never,
      }),
      {
        requestTimeoutMs: 200,
        answer: {
          roots: (question) => {
            asked.resolve(question.signal);
            return never;
          },
        },
      },
    );
    expect(await connection.call('forget', {}, options)).toMatchObject(said('went on'));
    expect(await connection.call('hang', {}, options)).toMatchObject({
      status: 'error',
      error: {
        code: 'unavailable',
      },
    });
    expect((await asked.promise).aborted).toBe(false);
  });

  it('does not hold a 2026-07-28 call whose caller gave up', async () => {
    const asked = Promise.withResolvers<void>();
    const caller = new AbortController();
    const connection = await connectTo(currentTarget('memory', currentState()), {
      answer: {
        form: () => {
          asked.resolve();
          return never;
        },
      },
    });
    const call = connection.call(
      'ask',
      {},
      {
        ...options,
        signal: caller.signal,
      },
    );
    await asked.promise;
    caller.abort(new Error('never mind'));
    await expect(call).rejects.toThrow('never mind');
  });

  it("does not tell an older server the hook's own words", async () => {
    const connection = await connectTo(
      scripted({
        ask: async (server) =>
          text(
            await server.listRoots().then(
              () => 'answered',
              (error: unknown) => String(error),
            ),
          ),
      }),
      {
        answer: {
          roots: async () => {
            throw new Error('private detail');
          },
        },
      },
    );
    const result = await connection.call('ask', {}, options);
    assert(result.status === 'ok');
    expect(JSON.stringify(result.output)).toContain('did not answer');
    expect(JSON.stringify(result.output)).not.toContain('private detail');
  });
});

describe('a call that fails after an answer was taken', () => {
  /** Asks again whatever it is told. */
  function insisting(): McpServerTarget {
    const server = inMemoryServer(() => {
      const built = new McpServer({
        name: 'insisting',
        version: '1.0.0',
      });
      built.registerTool('insist', {}, async () =>
        inputRequired({
          inputRequests: {
            folders: inputRequired.listRoots(),
          },
        }),
      );
      return built;
    });
    onCleanup(() => server.close());
    return {
      transport: server.transport,
    };
  }

  function rootsUntil(limit: number): McpAnswer {
    let asked = 0;
    return {
      roots: async () => {
        asked += 1;
        if (asked > limit) {
          throw new Error('nobody is here');
        }
        return [];
      },
    };
  }

  it.each([
    [
      0,
      'cancelled',
      undefined,
    ],
    [
      1,
      'outcome_unknown',
      'cancelled',
    ],
    [
      100,
      'outcome_unknown',
      'unsupported',
    ],
  ] as const)('after %s answers is %s', async (answers, code, originalCode) => {
    let asked = 0;
    const { roots } = rootsUntil(answers);
    assert(roots !== undefined);
    const connection = await connectTo(insisting(), {
      answer: {
        roots: (question) => {
          asked += 1;
          return roots(question);
        },
      },
    });
    let sends = 0;
    const result = await connection.call(
      'insist',
      {},
      {
        ...options,
        beforeSend: () => {
          sends += 1;
        },
      },
    );
    // Every answer given is sent, up to ten; the one that threw is not.
    expect(sends).toBe(Math.min(answers, 10) + 1);
    expect(asked).toBe(Math.min(answers + 1, 10));
    assert(result.status === 'error');
    expect(result.error.code).toBe(code);
    expect(result.error.details?.delivery).toBe('answered');
    expect(result.error.details?.originalCode).toBe(originalCode);
  });
});

describe('a question that cannot be read', () => {
  const readable = {
    method: 'roots/list',
  };

  it.each([
    [
      [
        {},
      ],
      'unavailable',
    ],
    [
      [
        readable,
        {},
      ],
      'outcome_unknown',
    ],
  ] as const)('is no result: %j', async (questions, code) => {
    const target = currentTarget('http', currentState());
    assert('url' in target);
    let calls = 0;
    const server = {
      ...target,
      fetch: async (url: string | URL, init?: RequestInit): Promise<Response> => {
        const message = JSON.parse(String(init?.body ?? '{}'));
        if (message.method !== 'tools/call') {
          return fetch(url, init);
        }
        calls += 1;
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            resultType: 'input_required',
            inputRequests: {
              it: questions[calls - 1],
            },
          },
        });
      },
    };
    const connection = await connectTo(server, {
      answer: {
        roots: async () => [],
      },
    });
    expect(await connection.call('ask', {}, options)).toMatchObject({
      status: 'error',
      error: {
        code,
        details: {
          delivery: 'answered',
        },
      },
    });
    expect(calls).toBe(questions.length);
  });
});

describe('a session the server no longer has', () => {
  /** An older server that forgets every session once `isGone` is set. */
  async function forgetful(version: '2025-11-25' | '2024-11-05') {
    const target = await olderTarget(version, version === '2024-11-05' ? 'sse' : 'http');
    assert('url' in target);
    const state = {
      isGone: false,
      deletes: 0,
    };
    return {
      state,
      target: {
        ...target,
        fetch: async (url: string | URL, init?: RequestInit): Promise<Response> => {
          state.deletes += init?.method === 'DELETE' ? 1 : 0;
          return state.isGone && init?.method === 'POST'
            ? new Response(null, {
                status: 404,
              })
            : fetch(url, init);
        },
      },
    };
  }

  const ended = 'the server ended the session';

  it.each([
    '2025-11-25',
    '2024-11-05',
  ] as const)('ends the connection, so that the harness opens another (%s)', async (version) => {
    const { state, target } = await forgetful(version);
    const connection = await connectTo(target);
    state.isGone = true;
    expect(await connection.call('echo', {}, options)).toMatchObject({
      status: 'error',
      error: {
        details: {
          delivery: 'refused',
        },
      },
    });
    expect((await connection.closed).reason).toBe(ended);
    expect(state.deletes).toBe(0);
  });

  it('ends the connection when only an event stream finds out', async () => {
    const { state, target } = await forgetful('2025-11-25');
    const session = await McpSession.open(target, {}, signal);
    state.isGone = true;
    await expect(
      session.stream(
        'events/stream',
        {},
        {
          signal,
        },
      ).done,
    ).rejects.toThrow();
    expect((await session.closed).reason).toBe(ended);
  });

  it('is not sent a call that waited to go out meanwhile', async () => {
    const { target } = await forgetful('2025-11-25');
    const connection = await connectTo(target);
    expect(
      await connection.call(
        'echo',
        {},
        {
          ...options,
          beforeSend: () => connection.release(),
        },
      ),
    ).toMatchObject({
      status: 'error',
      error: {
        details: {
          delivery: 'not_sent',
        },
      },
    });
  });

  it('is told when the connection is released', async () => {
    const { state, target } = await forgetful('2025-11-25');
    const connection = await connectTo(target);
    await connection.release();
    expect(state.deletes).toBe(1);
  });
});

describe('a server that is slow, or refuses', () => {
  it('may refuse or ignore the log level', async () => {
    const connection = await connectTo(
      scripted(
        {
          ok: async () => text('ok'),
        },
        (server) => server.setRequestHandler(SetLevelRequestSchema, () => new Promise(() => {})),
        {
          logging: {},
        },
      ),
      {
        logLevel: 'info',
        timeoutMs: 2e3,
      },
    );
    expect(await connection.call('ok', {}, options)).toMatchObject(said('ok'));
  });

  it('may ask while its tools are listed, for longer than discovery may take', async () => {
    const connection = await connectTo(
      scripted({}, (server) =>
        server.setRequestHandler(ListToolsRequestSchema, async () => {
          await server.listRoots();
          return {
            tools: [
              {
                name: 'late',
                inputSchema: {
                  type: 'object' as const,
                },
              },
            ],
          };
        }),
      ),
      {
        timeoutMs: 400,
        answer: {
          roots: async () => {
            await Bun.sleep(800);
            return [];
          },
        },
      },
    );
    expect(Object.keys(connection.manifest.operations)).toEqual([
      'late',
    ]);
  });
});

describe('subscribeResource', () => {
  const resources = {
    resources: {
      subscribe: true,
    },
  };

  it('fails for everybody when the server refuses', async () => {
    const connection = await connectTo(scripted({}, undefined, resources));
    const outcomes = await Promise.allSettled(
      [
        1,
        2,
      ].map(() =>
        connection.subscribeResource('note://a', () => {}, {
          signal,
        }),
      ),
    );
    expect(outcomes.map(({ status }) => status)).toEqual([
      'rejected',
      'rejected',
    ]);
  });

  it('subscribes once for all, in order, and one listener that throws stops no other', async () => {
    const seen: string[] = [];
    let server: OlderServer | undefined;
    const connection = await connectTo(
      scripted(
        {},
        (built) => {
          server = built;
          built.setRequestHandler(SubscribeRequestSchema, async () => {
            await Bun.sleep(50);
            seen.push('subscribe');
            return {};
          });
          built.setRequestHandler(UnsubscribeRequestSchema, async () => {
            seen.push('unsubscribe');
            return {};
          });
        },
        resources,
      ),
    );
    let heard = 0;
    const watch = (listener: () => void) =>
      connection.subscribeResource('note://a', listener, {
        signal,
      });
    const [first, second] = await Promise.all([
      watch(() => {
        throw new Error('a fault of its own');
      }),
      watch(() => {
        heard += 1;
      }),
    ]);
    expect(seen).toEqual([
      'subscribe',
    ]);
    await server?.notification({
      method: McpNotification.ResourceUpdated,
      params: {
        uri: 'note://a',
      },
    });
    await waitFor(() => heard === 1);
    await first();
    expect(seen).toHaveLength(1);
    const stopping = second();
    const third = await watch(() => {});
    await stopping;
    await third();
    expect(seen).toEqual([
      'subscribe',
      'unsubscribe',
      'subscribe',
      'unsubscribe',
    ]);
  });
});
