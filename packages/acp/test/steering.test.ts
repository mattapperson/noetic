/**
 * Steering a running turn (`_session/steering`) over the real JSON-RPC wire:
 * what is sent, when a message counts as taken, and what happens to a turn the
 * agent starts for a message that arrived too late.
 */

import { describe, expect, test } from 'bun:test';
import assert from 'node:assert';
import type * as acp from '@agentclientprotocol/sdk';
import { RequestError } from '@agentclientprotocol/sdk';
import type { AcpSession, AcpSteerResult, AcpTurnSteer } from '@noetic-tools/types';
import { isAcpCapabilityError, isAcpConnectError } from '@noetic-tools/types';
import type { SteeringTimings } from '../src/steering';
import { SessionSteering } from '../src/steering';
import type { AcpTestRig, FakeAgentScript } from './_helpers';
import { createAcpTestRig, textChunk } from './_helpers';

//#region Helpers

const STEERING = {
  steering: {
    supported: true,
  },
};

const TAKEN = {
  taken: true,
};

const NOT_TAKEN = {
  taken: false,
};

function text(value: string): acp.ContentBlock[] {
  return [
    {
      type: 'text',
      text: value,
    },
  ];
}

/** The status codex-acp reports for its thread, on the session's updates. */
function threadStatus(sessionId: string, type: 'active' | 'idle'): acp.SessionNotification {
  return {
    sessionId,
    update: {
      sessionUpdate: 'session_info_update',
      _meta: {
        codex: {
          threadStatus: {
            type,
          },
        },
      },
    },
  };
}

function hostText(rig: AcpTestRig): string {
  return rig.updates
    .map(({ update }) =>
      update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
        ? update.content.text
        : '',
    )
    .join('');
}

function steer(session: AcpSession, value: string): Promise<AcpSteerResult> {
  assert(session.steer);
  return session.steer({
    content: text(value),
  });
}

/** An agent that can be steered; its first turn runs until `finish()`. */
async function steerableRig(script: FakeAgentScript) {
  const started = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const rig = await createAcpTestRig({
    script: {
      initializeMeta: STEERING,
      onPrompt: async () => {
        started.resolve();
        await finished.promise;
      },
      ...script,
    },
  });
  const session = await rig.connection.newSession({
    cwd: '/workspace',
  });
  return {
    rig,
    session,
    started: started.promise,
    finish: finished.resolve,
  };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

//#endregion

describe('whether an agent can be steered', () => {
  test('a new and a loaded session read it from the initialize answer', async () => {
    const rig = await createAcpTestRig({
      script: {
        capabilities: {
          loadSession: true,
        },
        initializeMeta: STEERING,
      },
    });
    const opened = await rig.connection.newSession({
      cwd: '/workspace',
    });
    const loaded = await rig.connection.loadSession({
      sessionId: 'earlier',
      cwd: '/workspace',
    });
    expect(opened.steerable).toBe(true);
    expect(loaded.steerable).toBe(true);
    await rig.close();
  });

  for (const [name, initializeMeta] of [
    [
      'no _meta',
      undefined,
    ],
    [
      'supported: false',
      {
        steering: {
          supported: false,
        },
      },
    ],
    [
      'a malformed value',
      {
        steering: 'yes',
      },
    ],
  ] satisfies [
    string,
    Record<string, unknown> | undefined,
  ][]) {
    test(`${name} is not steerable, and is sent nothing`, async () => {
      const { rig, session, started, finish } = await steerableRig({
        initializeMeta,
        onSteer: async () => ({
          outcome: 'injected',
        }),
      });
      const turn = session.prompt({
        content: text('go'),
      });
      await started;
      expect(session.steerable).toBe(false);
      expect(await steer(session, 'left')).toEqual(NOT_TAKEN);
      expect(rig.calls.steer).toEqual([]);
      finish();
      await turn;
      await rig.close();
    });
  }
});

describe('steering a running turn', () => {
  test('goes ahead of a queued prompt, and the running prompt collects its output', async () => {
    const { rig, session, started, finish } = await steerableRig({
      onSteer: async (conn) => {
        await conn.sessionUpdate(textChunk('session-1', 'turning left'));
        return {
          outcome: 'injected',
        };
      },
    });
    const first = session.prompt({
      content: text('go'),
    });
    const second = session.prompt({
      content: text('next'),
    });
    await started;

    expect(await steer(session, 'left')).toEqual(TAKEN);
    expect(rig.calls.steer).toEqual([
      {
        sessionId: 'session-1',
        prompt: text('left'),
        _meta: {
          steering: {
            idleBehavior: 'promptRequired',
          },
        },
      },
    ]);
    expect(rig.calls.prompt).toHaveLength(1);

    finish();
    expect((await first).text).toBe('turning left');
    expect((await second).text).toBe('');
    expect(rig.calls.prompt).toHaveLength(2);
    expect(rig.calls.cancel).toEqual([]);
    await rig.close();
  });

  test('a loaded session is steered like a new one', async () => {
    const running = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const rig = await createAcpTestRig({
      script: {
        capabilities: {
          loadSession: true,
        },
        initializeMeta: STEERING,
        onPrompt: async () => {
          running.resolve();
          await finished.promise;
        },
        onSteer: async () => ({
          outcome: 'injected',
        }),
      },
    });
    const session = await rig.connection.loadSession({
      sessionId: 'earlier',
      cwd: '/workspace',
    });
    const turn = session.prompt({
      content: text('go'),
    });
    await running.promise;
    expect(await steer(session, 'left')).toEqual(TAKEN);
    expect(rig.calls.steer[0]?.sessionId).toBe('earlier');
    finished.resolve();
    await turn;
    await rig.close();
  });

  test('content the agent does not accept is refused before anything is sent', async () => {
    const { rig, session, started, finish } = await steerableRig({
      onSteer: async () => ({
        outcome: 'injected',
      }),
    });
    const turn = session.prompt({
      content: text('go'),
    });
    await started;
    const error = await rejection(
      session.steer?.({
        content: [
          {
            type: 'image',
            data: 'AAAA',
            mimeType: 'image/png',
          },
        ],
      }) ?? Promise.resolve(),
    );
    expect(isAcpCapabilityError(error)).toBe(true);
    expect(rig.calls.steer).toEqual([]);
    finish();
    await turn;
    await rig.close();
  });
});

describe('a message no turn took', () => {
  test('with no turn in flight, before or after one, nothing is sent', async () => {
    const { rig, session, finish } = await steerableRig({
      onSteer: async () => ({
        outcome: 'injected',
      }),
    });
    expect(await steer(session, 'early')).toEqual(NOT_TAKEN);
    finish();
    await session.prompt({
      content: text('go'),
    });
    expect(await steer(session, 'late')).toEqual(NOT_TAKEN);
    expect(rig.calls.steer).toEqual([]);
    await rig.close();
  });

  test('a turn being cancelled is not steered', async () => {
    const { rig, session, started, finish } = await steerableRig({
      onSteer: async () => ({
        outcome: 'injected',
      }),
    });
    const abort = new AbortController();
    const turn = session.prompt({
      content: text('go'),
      signal: abort.signal,
    });
    await started;
    abort.abort();
    expect(await steer(session, 'left')).toEqual(NOT_TAKEN);
    expect(rig.calls.steer).toEqual([]);
    finish();
    await turn;
    await rig.close();
  });

  test('promptRequired is not taken, and cancels nothing', async () => {
    const { rig, session, started, finish } = await steerableRig({
      onSteer: async () => ({
        outcome: 'promptRequired',
        reason: 'noRunningTurn',
      }),
    });
    const turn = session.prompt({
      content: text('go'),
    });
    await started;
    expect(await steer(session, 'left')).toEqual(NOT_TAKEN);
    expect(rig.calls.cancel).toEqual([]);
    finish();
    await turn;
    await rig.close();
  });
});

describe('a turn the agent starts for a late message', () => {
  test('is cancelled, and its output reaches neither the next turn nor the host', async () => {
    const startedTurn = Promise.withResolvers<void>();
    const finishTurn = Promise.withResolvers<void>();
    const secondPrompt = Promise.withResolvers<void>();
    const strayStopped = Promise.withResolvers<void>();
    let strayIsRunning = false;
    let promptedWhileStrayRan = false;
    const { rig, session } = await steerableRig({
      // As codex-acp does: it waits for the prompt to end, then starts a turn.
      onSteer: async (conn) => {
        await secondPrompt.promise;
        strayIsRunning = true;
        await conn.sessionUpdate(threadStatus('session-1', 'active'));
        return {
          outcome: 'startedNewTurn',
        };
      },
      onCancel: async (conn, params) => {
        await conn.sessionUpdate(textChunk(params.sessionId, 'stray'));
        // Longer than the quiet window: only the reported status ends it.
        await Bun.sleep(700);
        await conn.sessionUpdate(textChunk(params.sessionId, ' output'));
        strayIsRunning = false;
        await conn.sessionUpdate(threadStatus(params.sessionId, 'idle'));
        strayStopped.resolve();
      },
      onPrompt: async (conn, params) => {
        promptedWhileStrayRan ||= strayIsRunning;
        if (rig.calls.prompt.length === 1) {
          startedTurn.resolve();
          await finishTurn.promise;
          return;
        }
        await conn.sessionUpdate(textChunk(params.sessionId, 'second'));
      },
    });
    const first = session.prompt({
      content: text('go'),
    });
    await startedTurn.promise;
    const steered = steer(session, 'left');
    finishTurn.resolve();
    await first;
    const second = session.prompt({
      content: text('left'),
    });
    secondPrompt.resolve();

    expect(await steered).toEqual(NOT_TAKEN);
    await strayStopped.promise;
    expect(rig.calls.cancel).toEqual([
      {
        sessionId: 'session-1',
      },
    ]);
    expect((await second).text).toBe('second');
    expect(promptedWhileStrayRan).toBe(false);
    expect(hostText(rig)).toBe('second');
    await rig.close();
  });

  test('a steer behind the one that started it is not sent into it', async () => {
    const { rig, session, started, finish } = await steerableRig({
      onSteer: async () => {
        finish();
        await Bun.sleep(20);
        return {
          outcome: 'startedNewTurn',
        };
      },
    });
    const turn = session.prompt({
      content: text('go'),
    });
    await started;
    const steers = await Promise.all([
      steer(session, 'one'),
      steer(session, 'two'),
    ]);
    expect(steers).toEqual([
      NOT_TAKEN,
      NOT_TAKEN,
    ]);
    expect(rig.calls.steer).toHaveLength(1);
    await turn;
    await rig.close();
  });

  test('a prompt aborted while the turn stops is never sent', async () => {
    const { rig, session, started, finish } = await steerableRig({
      onSteer: async (conn) => {
        finish();
        await conn.sessionUpdate(threadStatus('session-1', 'active'));
        return {
          outcome: 'startedNewTurn',
        };
      },
    });
    const first = session.prompt({
      content: text('go'),
    });
    await started;
    const steered = rejection(steer(session, 'left'));
    await first;
    const abort = new AbortController();
    const second = session.prompt({
      content: text('left'),
      signal: abort.signal,
    });
    await Bun.sleep(20);
    abort.abort();
    expect((await second).stopReason).toBe('cancelled');
    expect(rig.calls.prompt).toHaveLength(1);
    await rig.close();
    // The agent never said it stopped, and the connection closed.
    expect(isAcpConnectError(await steered)).toBe(true);
  });
});

describe('a steer that fails', () => {
  test("the agent's error rejects", async () => {
    const { rig, session, started, finish } = await steerableRig({
      onSteer: async () => {
        throw RequestError.invalidRequest('The current model does not support image input');
      },
    });
    const turn = session.prompt({
      content: text('go'),
    });
    await started;
    expect(await rejection(steer(session, 'left'))).toMatchObject({
      code: -32600,
    });
    finish();
    expect((await turn).stopReason).toBe('end_turn');
    await rig.close();
  });

  for (const answer of [
    {
      outcome: 'failed',
    },
    {
      outcome: 'somethingNew',
    },
    {},
  ]) {
    test(`the answer ${JSON.stringify(answer)} rejects`, async () => {
      const { rig, session, started, finish } = await steerableRig({
        onSteer: async () => answer,
      });
      const turn = session.prompt({
        content: text('go'),
      });
      await started;
      expect(isAcpConnectError(await rejection(steer(session, 'left')))).toBe(true);
      finish();
      await turn;
      await rig.close();
    });
  }

  test('a steer does not outlive the agent', async () => {
    const { rig, session, started } = await steerableRig({
      onSteer: () => new Promise(() => undefined),
    });
    const turn = rejection(
      session.prompt({
        content: text('go'),
      }),
    );
    await started;
    const steered = rejection(steer(session, 'left'));
    await rig.close();
    expect(isAcpConnectError(await steered)).toBe(true);
    await turn;
  });

  for (const [name, onSteer] of [
    [
      'an unanswered steer',
      () => new Promise(() => undefined),
    ],
    [
      'a turn it started',
      async (conn) => {
        await conn.sessionUpdate(threadStatus('session-1', 'active'));
        return {
          outcome: 'startedNewTurn',
        };
      },
    ],
  ] satisfies [
    string,
    FakeAgentScript['onSteer'],
  ][]) {
    test(`a prompt waiting for ${name} is left unsent when the connection ends`, async () => {
      const { rig, session, started, finish } = await steerableRig({
        onSteer,
      });
      const first = session.prompt({
        content: text('go'),
      });
      await started;
      const steered = rejection(steer(session, 'left'));
      finish();
      await first;
      const waiting = rejection(
        session.prompt({
          content: text('next'),
        }),
      );
      await Bun.sleep(20);
      await rig.close();

      const error = await waiting;
      assert(isAcpConnectError(error));
      expect(error.unsent).toBe(true);
      expect(isAcpConnectError(await steered)).toBe(true);
      expect(rig.calls.prompt).toHaveLength(1);
    });
  }
});

/** Longer than an agent has to answer a steer once its turn was aborted. */
const PAST_LIMIT_MS = 5.5e3;

// Each waits out the real limit, so they wait together.
describe.concurrent('a steer the agent never answers', () => {
  const NEVER = new Promise<never>(() => undefined);

  /** A steered first turn; `end()` has the agent answer its prompt. */
  async function steeredTurn(script: FakeAgentScript = {}) {
    const abort = new AbortController();
    const { rig, session, started, finish } = await steerableRig({
      onSteer: () => NEVER,
      ...script,
    });
    const turn = session.prompt({
      content: text('go'),
      signal: abort.signal,
    });
    await started;
    const steered = session.steer?.({
      content: text('left'),
    });
    assert(steered);
    // Awaited only where the test asks what became of it.
    steered.catch(() => undefined);
    return {
      rig,
      session,
      abort,
      steered,
      end: async () => {
        finish();
        await turn;
      },
    };
  }

  function next(session: AcpSession, signal?: AbortSignal) {
    return session.prompt({
      content: text('next'),
      signal,
    });
  }

  async function expectGivenUp(
    { rig, steered }: Pick<Awaited<ReturnType<typeof steeredTurn>>, 'rig' | 'steered'>,
    waiting: Promise<unknown>,
  ): Promise<void> {
    const error = await rejection(waiting);
    assert(isAcpConnectError(error));
    expect(error.unsent).toBe(true);
    expect(isAcpConnectError(await rejection(steered))).toBe(true);
    expect(rig.connection.closed).toBe(true);
    expect(rig.calls.prompt).toHaveLength(1);
    await rig.close();
  }

  test('ends the connection 5 seconds after its turn was aborted, though the prompt was answered', async () => {
    const steering = await steeredTurn();
    const began = Date.now();
    steering.abort.abort();
    // Counted from the abort, not from the prompt's answer.
    await Bun.sleep(2e3);
    await steering.end();
    const waiting = next(steering.session);
    await expectGivenUp(steering, waiting);
    expect(Date.now() - began).toBeGreaterThanOrEqual(4.9e3);
    expect(Date.now() - began).toBeLessThan(6.5e3);
  }, 15e3);

  test('ends it as well when the turn is aborted once its prompt was answered', async () => {
    const steering = await steeredTurn();
    await steering.end();
    const waiting = next(steering.session);
    steering.abort.abort();
    await expectGivenUp(steering, waiting);
    expect(steering.rig.calls.cancel).toEqual([]);
  }, 15e3);

  test('ends it as well when a prompt that waits for it is aborted', async () => {
    const steering = await steeredTurn();
    await steering.end();
    const abort = new AbortController();
    const aborted = next(steering.session, abort.signal);
    const waiting = next(steering.session);
    await Bun.sleep(20);
    abort.abort();
    expect((await aborted).stopReason).toBe('cancelled');
    await expectGivenUp(steering, waiting);
  }, 15e3);

  test('is waited for without a limit when nothing was aborted', async () => {
    const answer = Promise.withResolvers<Record<string, unknown>>();
    const { rig, session, abort, steered, end } = await steeredTurn({
      onSteer: () => answer.promise,
    });
    await end();
    const waiting = next(session);
    await Bun.sleep(PAST_LIMIT_MS);
    expect(rig.calls.prompt).toHaveLength(1);
    answer.resolve({
      outcome: 'injected',
    });
    expect(await steered).toEqual(TAKEN);
    expect((await waiting).stopReason).toBe('end_turn');
    // Its steer was answered: an abort of that turn now concerns nothing.
    abort.abort();
    expect(rig.connection.closed).toBe(false);
    await rig.close();
  }, 15e3);

  test('leaves the session alone when it is answered in time, whatever runs there later', async () => {
    const answer = Promise.withResolvers<Record<string, unknown>>();
    const rigged = await steeredTurn({
      onSteer: () => (rigged.rig.calls.steer.length === 1 ? answer.promise : NEVER),
    });
    const { rig, session, abort, steered, end } = rigged;
    abort.abort();
    await end();
    const waiting = session.prompt({
      content: text('next'),
      onStart: (own) => {
        void own({
          content: text('late'),
        }).catch(() => undefined);
      },
    });
    await Bun.sleep(50);
    answer.resolve({
      outcome: 'promptRequired',
    });
    expect(await steered).toEqual(NOT_TAKEN);
    expect((await waiting).stopReason).toBe('end_turn');
    // The limit was the first steer's: another one unanswered then ends nothing.
    await Bun.sleep(PAST_LIMIT_MS);
    expect(rig.calls.steer).toHaveLength(2);
    expect(rig.connection.closed).toBe(false);
    expect(rig.calls.prompt).toHaveLength(2);
    await rig.close();
  }, 15e3);

  test('is not limited by a prompt aborted before it came to wait', async () => {
    const { rig, session, end } = await steeredTurn();
    const abort = new AbortController();
    const queued = next(session, abort.signal);
    abort.abort();
    expect((await queued).stopReason).toBe('cancelled');
    await end();
    await Bun.sleep(PAST_LIMIT_MS);
    expect(rig.connection.closed).toBe(false);
    await rig.close();
  }, 15e3);

  for (const when of [
    'before it is answered',
    'while that turn stops',
  ] as const) {
    test(`leaves a turn started for it the longer limit it has, aborted ${when}`, async () => {
      const { rig, session, abort, steered, end } = await steeredTurn({
        onSteer: async (conn) => {
          await conn.sessionUpdate(threadStatus('session-1', 'active'));
          return {
            outcome: 'startedNewTurn',
          };
        },
        onCancel: async (conn, params) => {
          await Bun.sleep(PAST_LIMIT_MS);
          await conn.sessionUpdate(threadStatus(params.sessionId, 'idle'));
        },
      });
      if (when === 'before it is answered') {
        abort.abort();
      }
      await end();
      if (when === 'while that turn stops') {
        await Bun.sleep(100);
        expect(rig.calls.cancel).toHaveLength(1);
        abort.abort();
      }
      expect((await next(session)).stopReason).toBe('end_turn');
      expect(await steered).toEqual(NOT_TAKEN);
      expect(rig.connection.closed).toBe(false);
      await rig.close();
    }, 15e3);
  }
});

describe('a started turn that does not stop', () => {
  const TIMINGS: SteeringTimings = {
    quietMs: 20,
    limitMs: 100,
  };

  function lane() {
    let cancels = 0;
    const steering = new SessionSteering(
      {
        agentId: 'fake',
        sessionId: 's',
        request: async () => ({
          outcome: 'startedNewTurn',
        }),
        cancel: async () => {
          cancels += 1;
        },
        death: new Promise<never>(() => undefined),
        giveUp: () => undefined,
      },
      TIMINGS,
    );
    return {
      steering,
      cancels: () => cancels,
    };
  }

  test('rejects the steer and the next turn, until it has stopped', async () => {
    const { steering, cancels } = lane();
    steering.observe(threadStatus('s', 'active').update);
    const isRunning = () => true;
    expect(
      isAcpConnectError(
        await rejection(
          steering.steer(
            {
              content: text('x'),
            },
            isRunning,
          ),
        ),
      ),
    ).toBe(true);
    expect(steering.isClear).toBe(false);
    expect(isAcpConnectError(await rejection(steering.clear()))).toBe(true);
    expect(cancels()).toBe(2);

    steering.observe(threadStatus('s', 'idle').update);
    await steering.clear();
    expect(steering.isClear).toBe(true);
  });

  test('an agent that reports no status has stopped once it is quiet', async () => {
    const { steering } = lane();
    const speaking = setInterval(() => steering.observe(textChunk('s', '.').update), 5);
    const began = Date.now();
    setTimeout(() => clearInterval(speaking), 50);
    expect(
      await steering.steer(
        {
          content: text('x'),
        },
        () => true,
      ),
    ).toEqual(NOT_TAKEN);
    expect(Date.now() - began).toBeGreaterThanOrEqual(50);
    expect(steering.isClear).toBe(true);
  });
});

test("a turn's own steer never reaches the turn after it", async () => {
  const { rig, session, started, finish } = await steerableRig({
    onSteer: async () => ({
      outcome: 'injected',
    }),
  });
  const own: AcpTurnSteer[] = [];
  const first = session.prompt({
    content: text('go'),
    onStart: (steer) => own.push(steer),
  });
  const next = Promise.withResolvers<AcpTurnSteer>();
  const second = session.prompt({
    content: text('next'),
    onStart: next.resolve,
  });
  await started;
  const [ownSteer] = own;
  assert(ownSteer);
  expect(
    await ownSteer({
      content: text('left'),
    }),
  ).toEqual(TAKEN);

  finish();
  await first;
  const steerNext = await next.promise;
  const late = ownSteer({
    content: text('late'),
  });
  const mine = steerNext({
    content: text('mine'),
  });
  expect(await late).toEqual(NOT_TAKEN);
  await mine;
  await second;
  expect(JSON.stringify(rig.calls.steer)).not.toContain('late');
  await rig.close();
});
