/** What a server asks during a request, and how the answer goes back. */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { McpAnswer, McpQuestion } from '../src/questions';
import type { McpSend } from '../src/rounds';
import { currentState } from './_current';
import { said } from './_helpers';
import { cleanup, connectTo, currentTarget, olderTarget } from './_real';

afterEach(cleanup);

const { signal } = new AbortController();

type Asked = Pick<McpQuestion<unknown>, 'route' | 'from' | 'open'>;

/** Answers a form with a name, and keeps what it was told. */
function namer(asked: Asked[]): McpAnswer {
  return {
    form: async ({ route, from, open }) => {
      asked.push({
        route,
        open,
        ...(from === undefined
          ? {}
          : {
              from,
            }),
      });
      return {
        action: 'accept',
        content: {
          name: 'Ada',
        },
      };
    },
  };
}

function options(idempotencyKey = 'k') {
  return {
    signal,
    idempotencyKey,
  };
}

describe('a 2026-07-28 server', () => {
  it.each([
    'memory',
    'stdio',
    'http',
  ] as const)('takes the answer in a new call, over %s', async (transport) => {
    const asked: Asked[] = [];
    const sends: McpSend[] = [];
    const state = currentState();
    const connection = await connectTo(currentTarget(transport, state), {
      answer: namer(asked),
    });
    const result = await connection.call(
      'ask',
      {},
      {
        ...options(),
        toolCallId: 'call-1',
        beforeSend: async (send) => {
          sends.push(send);
        },
      },
    );
    expect(result).toMatchObject(said('Hello Ada (run 2, state-1)'));
    expect(asked).toEqual([
      {
        route: 'new-request',
        from: {
          kind: 'tool',
          name: 'ask',
          round: 0,
          idempotencyKey: 'k',
          toolCallId: 'call-1',
        },
        open: [],
      },
    ]);
    expect(sends).toEqual([
      {
        method: 'tools/call',
        round: 0,
        idempotencyKey: 'k',
        params: {
          name: 'ask',
          arguments: {},
        },
      },
      {
        method: 'tools/call',
        round: 1,
        idempotencyKey: 'k',
        params: {
          name: 'ask',
          arguments: {},
          inputResponses: {
            who: {
              action: 'accept',
              content: {
                name: 'Ada',
              },
            },
          },
          requestState: 'state-1',
        },
      },
    ]);
  });

  it('sends nothing after beforeSend throws', async () => {
    const state = currentState();
    const connection = await connectTo(currentTarget('memory', state), {
      answer: namer([]),
    });
    const refusal = new Error('the record was not saved');
    await expect(
      connection.call(
        'ask',
        {},
        {
          ...options(),
          beforeSend: ({ round }) => {
            if (round === 1) {
              throw refusal;
            }
          },
        },
      ),
    ).rejects.toBe(refusal);
    expect(state.runs.ask).toBe(1);
  });

  it('hands the questions back when asked to, and goes on from them later', async () => {
    const state = currentState();
    const answer = namer([]);
    const target = currentTarget('memory', state);
    const first = await connectTo(target, {
      answer,
    });
    const paused = await first.call(
      'ask',
      {},
      {
        ...options(),
        returnInputRequired: true,
      },
    );
    assert(paused.status === 'input_required');
    expect(paused).toMatchObject({
      round: 1,
      requestState: 'state-1',
      inputRequests: {
        who: {
          method: 'elicitation/create',
          params: {
            message: 'Who are you?',
          },
        },
      },
    });
    const later = await connectTo(target, {
      answer,
    });
    expect(
      await later.call(
        'ask',
        {},
        {
          ...options(),
          resume: {
            round: paused.round,
            requestState: paused.requestState,
            inputResponses: {
              who: {
                action: 'accept',
                content: {
                  name: 'Grace',
                },
              },
            },
          },
        },
      ),
    ).toMatchObject(said('Hello Grace (run 2, state-1)'));
  });

  it('fails the call when a hook throws', async () => {
    const connection = await connectTo(currentTarget('memory', currentState()), {
      answer: {
        form: async () => {
          throw new Error('nobody is here');
        },
      },
    });
    expect(await connection.call('ask', {}, options())).toMatchObject({
      status: 'error',
      error: {
        code: 'cancelled',
        message: expect.stringContaining('nobody is here'),
      },
    });
  });

  it('is told of no kind that has no hook, and its question then fails the call', async () => {
    const connection = await connectTo(currentTarget('memory', currentState()));
    const result = await connection.call('ask', {}, options());
    assert(result.status === 'error');
    expect(result.error.code).toBe('unsupported');
  });

  it('answers a waiting task by a task update', async () => {
    const asked: Asked[] = [];
    const connection = await connectTo(currentTarget('memory', currentState()), {
      answer: namer(asked),
    });
    const started = await connection.call('report', {}, options());
    assert(started.status === 'task');
    const outcome = await connection.tasks.result(started.taskId, {
      signal,
    });
    expect(outcome).toMatchObject(
      said(
        JSON.stringify({
          action: 'accept',
          content: {
            name: 'Ada',
          },
        }),
      ),
    );
    expect(asked).toEqual([
      {
        route: 'task-update',
        open: [],
        from: {
          kind: 'tool',
          name: 'report',
          round: 0,
          idempotencyKey: 'k',
          taskId: started.taskId,
        },
      },
    ]);
  });
});

describe('an older server', () => {
  it.each([
    [
      '2025-11-25',
      'stdio',
    ],
    [
      '2025-11-25',
      'http',
    ],
    [
      '2025-06-18',
      'stdio',
    ],
    [
      '2025-06-18',
      'http',
    ],
  ] as const)('%s over %s takes the answer on the open call', async (version, transport) => {
    const asked: Asked[] = [];
    const rounds: number[] = [];
    const connection = await connectTo(await olderTarget(version, transport), {
      answer: namer(asked),
    });
    const result = await connection.call(
      'ask',
      {},
      {
        ...options(),
        beforeSend: ({ round }) => {
          rounds.push(round);
        },
      },
    );
    // The tool ran once: the answer was no new call.
    expect(result).toMatchObject(said('accept Ada (run 1)'));
    expect(rounds).toEqual([
      0,
    ]);
    // It named no call, so none is guessed; the open ones are listed.
    expect(asked).toEqual([
      {
        route: 'open-request',
        open: [
          {
            kind: 'tool',
            name: 'ask',
            round: 0,
            idempotencyKey: 'k',
          },
        ],
      },
    ]);
  });

  it('asks for a link to be opened', async () => {
    const urls: string[] = [];
    const connection = await connectTo(await olderTarget('2025-11-25', 'stdio'), {
      answer: {
        url: async ({ params }) => {
          urls.push(params.url);
          return {
            action: 'decline',
          };
        },
      },
    });
    expect(await connection.call('visit', {}, options())).toMatchObject(said('decline'));
    expect(urls).toEqual([
      'https://example.com/sign-in',
    ]);
  });

  it('holds the request timeout while its question is open', async () => {
    const connection = await connectTo(await olderTarget('2025-11-25', 'stdio'), {
      requestTimeoutMs: 300,
      answer: {
        form: async () => {
          await Bun.sleep(700);
          return {
            action: 'decline',
          };
        },
      },
    });
    expect(await connection.call('ask', {}, options())).toMatchObject(
      said('decline undefined (run 1)'),
    );
  });
});

describe('sampling with tools', () => {
  const picked = {
    type: 'tool_use' as const,
    id: 'use-1',
    name: 'weather',
    input: {},
  };

  it.each([
    [
      'new',
      () => Promise.resolve(currentTarget('memory', currentState())),
    ],
    [
      'older',
      () => olderTarget('2025-11-25', 'stdio'),
    ],
  ] as const)('gives the hook the tools, and the %s server the pick', async (_, target) => {
    const tools: unknown[] = [];
    const connection = await connectTo(await target(), {
      answer: {
        samplingWithTools: async ({ params }) => {
          tools.push(params.tools?.map(({ name }) => name));
          return {
            model: 'test',
            role: 'assistant',
            stopReason: 'toolUse',
            content: [
              picked,
            ],
          };
        },
      },
    });
    const result = await connection.call('plan', {}, options());
    assert(result.status === 'ok');
    expect(JSON.stringify(result.output)).toContain('use-1');
    expect(tools).toEqual([
      [
        'weather',
      ],
    ]);
  });

  it('is not put to a hook that takes no tools', async () => {
    let asked = 0;
    const connection = await connectTo(currentTarget('memory', currentState()), {
      answer: {
        sampling: async () => {
          asked += 1;
          throw new Error('unexpected');
        },
      },
    });
    expect(await connection.call('plan', {}, options())).toMatchObject({
      status: 'error',
      error: {
        code: 'unsupported',
      },
    });
    expect(asked).toBe(0);
  });
});

describe('pauseTimeouts', () => {
  it('holds every request until it is let go', async () => {
    const connection = await connectTo(await olderTarget('2025-11-25', 'stdio'), {
      requestTimeoutMs: 200,
    });
    const resume = connection.pauseTimeouts();
    let settled = false;
    const call = connection.call('hang', {}, options()).finally(() => {
      settled = true;
    });
    await Bun.sleep(500);
    expect(settled).toBe(false);
    resume();
    const result = await call;
    assert(result.status === 'error');
    expect(result.error).toMatchObject({
      code: 'unavailable',
      details: {
        delivery: 'unknown',
      },
    });
  });
});
