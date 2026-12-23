/**
 * A host that dies with a steer unanswered leaves it to the next one: real
 * connections and agent on either side of the keeper's relay, in one process.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import assert from 'node:assert';
import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import type {
  AcpAgentConnection,
  AcpSession,
  AcpSessionNotification,
  AcpSteerResult,
  AcpTransport,
} from '@noetic-tools/types';
import { isAcpConnectError } from '@noetic-tools/types';
import { openAcpConnection } from '../src/connection';
import { LineSplitter } from '../src/keeper/protocol';
import { AcpRelay } from '../src/keeper/relay';
import { MemoryFs, RecordingShell, textChunk } from './_helpers';

//#region Helpers

/** Every connection a test opened: one left open goes on waiting for its agent. */
const opened: AcpAgentConnection[] = [];

afterEach(async () => {
  await Promise.all(opened.splice(0).map((connection) => connection.close()));
});

/** A stream of the lines pushed into it. */
function lines() {
  const encoder = new TextEncoder();
  let push = (_line: string): void => undefined;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (line) => controller.enqueue(encoder.encode(`${line}\n`));
    },
  });
  return {
    readable,
    push: (line: string) => push(line),
  };
}

/** Hands each line written to it to `take`. */
function lineSink(take: (line: string) => void): WritableStream<Uint8Array> {
  const splitter = new LineSplitter();
  return new WritableStream({
    write(chunk) {
      for (const line of splitter.push(Buffer.from(chunk))) {
        take(line);
      }
    },
  });
}

interface KeptAgentOptions {
  /** The first turn asks for permission before it ends. */
  asksPermission?: boolean;
  /** How long the late steer's turn is silent before it stops. Default 50. */
  stopsAfterMs?: number;
}

function threadStatus(type: 'active' | 'idle'): AcpSessionNotification {
  return {
    sessionId: 's',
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

/**
 * An agent behind the keeper's relay that treats a late steer as codex-acp
 * does: it starts a turn for it, which runs until it is cancelled.
 */
function keptAgent(opts: KeptAgentOptions = {}) {
  /** What reached the agent, in order. */
  const received: string[] = [];
  const answer = Promise.withResolvers<string>();
  const finishFirst = Promise.withResolvers<void>();
  const steered = Promise.withResolvers<void>();
  let stray: Promise<void> | undefined;

  const toAgent = lines();
  let toHost: ((line: string) => void) | undefined;
  const relay = new AcpRelay({
    toAgent: toAgent.push,
    toHost: (line) => toHost?.(line),
  });
  new AgentSideConnection(
    (conn) => ({
      async initialize(params) {
        return {
          protocolVersion: params.protocolVersion,
          agentCapabilities: {},
          _meta: {
            steering: {
              supported: true,
            },
          },
        };
      },
      async newSession() {
        return {
          sessionId: 's',
        };
      },
      async authenticate() {},
      async extMethod() {
        received.push('steer');
        steered.resolve();
        const outcome = await answer.promise;
        if (outcome === 'startedNewTurn') {
          await conn.sessionUpdate(threadStatus('active'));
          await conn.sessionUpdate(textChunk('s', 'STRAY'));
        }
        return {
          outcome,
        };
      },
      async cancel() {
        received.push('cancel');
        stray ??= Bun.sleep(opts.stopsAfterMs ?? 50).then(async () => {
          await conn.sessionUpdate(textChunk('s', 'STRAY'));
          await conn.sessionUpdate(threadStatus('idle'));
        });
        await stray;
      },
      async prompt() {
        received.push('prompt');
        if (received.length === 1) {
          await conn.sessionUpdate(textChunk('s', 'first'));
          await finishFirst.promise;
          if (opts.asksPermission) {
            await conn.requestPermission({
              sessionId: 's',
              toolCall: {
                toolCallId: 'plan',
              },
              options: [
                {
                  optionId: 'yes',
                  name: 'Yes',
                  kind: 'allow_once',
                },
              ],
            });
          }
          await conn.sessionUpdate(threadStatus('idle'));
          return {
            stopReason: 'end_turn',
          };
        }
        await conn.sessionUpdate(textChunk('s', 'answer'));
        return {
          stopReason: 'end_turn',
        };
      },
    }),
    ndJsonStream(
      lineSink((line) => relay.fromAgent(line)),
      toAgent.readable,
    ),
  );

  async function attach(reattached: boolean, latencyMs = 0) {
    const incoming = lines();
    let isLive = true;
    relay.attach();
    toHost = incoming.push;
    const updates: AcpSessionNotification[] = [];
    const transport: AcpTransport = {
      readable: incoming.readable,
      writable: lineSink((line) => {
        const send = () => {
          if (isLive) {
            relay.fromHost(line);
          }
        };
        if (latencyMs === 0) {
          send();
          return;
        }
        setTimeout(send, latencyMs);
      }),
      close: async () => undefined,
    };
    const connection: AcpAgentConnection = await openAcpConnection({
      agentId: 'kept',
      transport,
      reattached,
      host: {
        cwd: '/',
        threadId: 't',
        fs: new MemoryFs(),
        shell: new RecordingShell(),
        permissions: {
          default: 'allow',
        },
        onSessionUpdate: (notification) => {
          updates.push(notification);
        },
      },
    });
    opened.push(connection);
    return {
      connection,
      updates,
      die: () => {
        isLive = false;
        toHost = undefined;
        relay.detach();
      },
    };
  }

  return {
    received,
    attach,
    answer: answer.resolve,
    finishFirst: finishFirst.resolve,
    steered: steered.promise,
  };
}

function outputOf(updates: AcpSessionNotification[]): AcpSessionNotification[] {
  return updates.filter(({ update }) => update.sessionUpdate === 'agent_message_chunk');
}

const CONTENT = {
  content: [
    {
      type: 'text' as const,
      text: 'go',
    },
  ],
};

/** A first host that has prompted and steered; the steer is unanswered. */
async function unansweredSteer(opts?: KeptAgentOptions, steerId?: string) {
  const agent = keptAgent(opts);
  const first = await agent.attach(false);
  const session = await first.connection.newSession({
    cwd: '/',
  });
  void session.prompt(CONTENT).catch(() => undefined);
  await Bun.sleep(5);
  void session
    .steer?.({
      ...CONTENT,
      steerId,
    })
    .catch(() => undefined);
  await agent.steered;
  return {
    agent,
    first,
  };
}

/** That host, dead with the steer unanswered. */
async function abandonedSteer(opts?: KeptAgentOptions, steerId?: string) {
  const { agent, first } = await unansweredSteer(opts, steerId);
  first.die();
  return agent;
}

async function takeOver(agent: ReturnType<typeof keptAgent>, latencyMs?: number) {
  const second = await agent.attach(true, latencyMs);
  assert(second.connection.attachSession);
  const session: AcpSession = await second.connection.attachSession('s');
  return {
    session,
    updates: second.updates,
  };
}

//#endregion

describe('a steer an earlier host left', () => {
  test('answered before the next host came: its turn is stopped and its output dropped', async () => {
    const agent = await abandonedSteer();
    agent.finishFirst();
    agent.answer('startedNewTurn');
    await Bun.sleep(20);
    expect(agent.received).toEqual([
      'prompt',
      'steer',
      'cancel',
    ]);

    const { session, updates } = await takeOver(agent);
    expect((await session.prompt(CONTENT)).text).toBe('answer');
    expect(outputOf(updates)).toEqual([
      textChunk('s', 'answer'),
    ]);
    expect(agent.received.at(-1)).toBe('prompt');
  });

  test('answered after the next host prompted: the prompt waits, and is not cancelled', async () => {
    const agent = await abandonedSteer();
    agent.finishFirst();
    const { session } = await takeOver(agent);
    // The finished turn is collected without waiting for the steer.
    assert(session.resumeTurn);
    expect((await session.resumeTurn({}))?.stopReason).toBe('end_turn');

    const next = session.prompt(CONTENT);
    await Bun.sleep(20);
    expect(agent.received).toEqual([
      'prompt',
      'steer',
    ]);
    agent.answer('startedNewTurn');
    expect(await next).toMatchObject({
      stopReason: 'end_turn',
      text: 'answer',
    });
    expect(agent.received.at(-1)).toBe('prompt');
    expect(agent.received.filter((method) => method === 'prompt')).toHaveLength(2);
  });

  test('whose turn is slow to stop holds the next prompt, though the finished turn was collected', async () => {
    const agent = await abandonedSteer({
      // Longer than the silence that counts as stopped for an agent with no status.
      stopsAfterMs: 900,
    });
    agent.finishFirst();
    agent.answer('startedNewTurn');
    await Bun.sleep(20);
    const { session } = await takeOver(agent);
    await session.resumeTurn?.({});
    expect((await session.prompt(CONTENT)).text).toBe('answer');
  });

  test('answered to a host that then died is still known to be running a turn', async () => {
    const { agent, first } = await unansweredSteer({
      stopsAfterMs: 900,
    });
    agent.finishFirst();
    agent.answer('startedNewTurn');
    // The first host is told the agent is at work, cancels, and dies waiting.
    await Bun.sleep(20);
    expect(agent.received.at(-1)).toBe('cancel');
    first.die();
    const { session } = await takeOver(agent);
    expect((await session.prompt(CONTENT)).text).toBe('answer');
  });

  test('an aborted prompt that waited for it leaves the finished turn whole to collect', async () => {
    const agent = await abandonedSteer();
    agent.finishFirst();
    agent.answer('startedNewTurn');
    await Bun.sleep(20);
    const { session, updates } = await takeOver(agent);
    const abort = new AbortController();
    const next = session.prompt({
      ...CONTENT,
      signal: abort.signal,
    });
    await Bun.sleep(20);
    abort.abort();
    expect((await next).stopReason).toBe('cancelled');
    assert(session.resumeTurn);
    expect((await session.resumeTurn({}))?.text).toBe('first');
    expect(outputOf(updates)).toEqual([
      textChunk('s', 'first'),
    ]);
  });

  test('answered while a slow link carries the request to collect: the turns stay apart', async () => {
    const agent = await abandonedSteer();
    agent.finishFirst();
    await Bun.sleep(20);
    const { session, updates } = await takeOver(agent, 20);
    const abort = new AbortController();
    const next = session.prompt({
      ...CONTENT,
      signal: abort.signal,
    });
    await Bun.sleep(40);
    abort.abort();
    await next;
    assert(session.resumeTurn);
    const turn = session.resumeTurn({});
    agent.answer('startedNewTurn');
    expect((await turn)?.text).toBe('first');
    expect(outputOf(updates).at(-1)).toEqual(textChunk('s', 'first'));
  });

  test('answered after the turn was collected: its turn is stopped with no prompt sent', async () => {
    const agent = await abandonedSteer();
    const { session, updates } = await takeOver(agent);
    assert(session.resumeTurn);
    const turn = session.resumeTurn({});
    agent.finishFirst();
    expect((await turn)?.text).toBe('first');
    agent.answer('startedNewTurn');
    await Bun.sleep(100);
    // It speaks once before the answer and once after: only from the answer on
    // is its output known to be nobody's.
    expect(outputOf(updates)).toEqual([
      textChunk('s', 'first'),
      textChunk('s', 'STRAY'),
    ]);
    expect(agent.received).toContain('cancel');
  });

  test("the next host's own late steer is followed, though the keeper had no turn to hand it", async () => {
    const agent = keptAgent();
    const first = await agent.attach(false);
    const opened = await first.connection.newSession({
      cwd: '/',
    });
    agent.finishFirst();
    await opened.prompt(CONTENT);
    first.die();

    // Slow enough to steer while the request to collect is on its way.
    const { session } = await takeOver(agent, 20);
    assert(session.resumeTurn);
    // A prompt the first host died before sending.
    const turn = session.resumeTurn({
      promptId: 'never-sent',
    });
    await Bun.sleep(5);
    const steered = session.steer?.(CONTENT);
    agent.answer('startedNewTurn');
    expect(await turn).toBeUndefined();
    expect(await steered).toEqual({
      taken: false,
    });
    expect(agent.received).toContain('steer');
    expect((await session.prompt(CONTENT)).text).toBe('answer');
  });

  test('that waits for its turn does not keep that turn from being answered', async () => {
    const agent = await abandonedSteer({
      asksPermission: true,
    });
    agent.finishFirst();
    await Bun.sleep(20);
    const { session } = await takeOver(agent);
    // A prompt would wait for the steer, the steer for the turn, and the turn
    // for the permission request the first host never answered.
    await expect(session.prompt(CONTENT)).rejects.toThrow('resumeTurn()');
    expect(agent.received).toEqual([
      'prompt',
      'steer',
    ]);
    assert(session.resumeTurn);
    expect((await session.resumeTurn({}))?.text).toBe('first');
    agent.answer('startedNewTurn');
    expect((await session.prompt(CONTENT)).text).toBe('answer');
  });

  test('that the turn took leaves nothing to stop', async () => {
    const agent = await abandonedSteer();
    agent.answer('injected');
    agent.finishFirst();
    await Bun.sleep(20);
    const { session } = await takeOver(agent);
    expect((await session.prompt(CONTENT)).text).toBe('answer');
    expect(agent.received).toEqual([
      'prompt',
      'steer',
      'prompt',
    ]);
  });
});

describe('a steer an earlier host left that the agent never answers', () => {
  for (const [when, abortsFirst] of [
    [
      'while it runs',
      true,
    ],
    [
      'once it was answered',
      false,
    ],
  ] as const) {
    test(`ends the connection 5 seconds after the collected turn is aborted ${when}`, async () => {
      const agent = await abandonedSteer();
      const { session } = await takeOver(agent);
      assert(session.resumeTurn);
      const abort = new AbortController();
      const turn = session.resumeTurn({
        signal: abort.signal,
      });
      await Bun.sleep(20);
      if (abortsFirst) {
        abort.abort();
      }
      agent.finishFirst();
      await turn;
      abort.abort();
      const error = await session.prompt(CONTENT).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      assert(isAcpConnectError(error));
      expect(error.unsent).toBe(true);
      expect(agent.received.filter((method) => method === 'prompt')).toHaveLength(1);
    }, 15e3);
  }
});

describe('a steer with an id, sent again by the next host', () => {
  const STEER = {
    ...CONTENT,
    steerId: 'm1',
  };

  test('is not sent twice when the turn took it, though that turn is over', async () => {
    const agent = await abandonedSteer({}, 'm1');
    agent.answer('injected');
    agent.finishFirst();
    await Bun.sleep(20);
    const { session } = await takeOver(agent);
    assert(session.resumeTurn && session.steer);
    expect((await session.resumeTurn({}))?.text).toBe('first');
    expect(await session.steer(STEER)).toEqual({
      taken: true,
    });
    expect(agent.received).toEqual([
      'prompt',
      'steer',
    ]);
  });

  test('waits for the answer the first host never got', async () => {
    const agent = await abandonedSteer({}, 'm1');
    const { session } = await takeOver(agent);
    assert(session.resumeTurn && session.steer);
    // In the same tick: the turn is not claimed from the keeper yet.
    const turn = session.resumeTurn({});
    const steered = session.steer(STEER);
    await Bun.sleep(5);
    agent.answer('injected');
    expect(await steered).toEqual({
      taken: true,
    });
    agent.finishFirst();
    expect((await turn)?.text).toBe('first');
    expect(agent.received).toEqual([
      'prompt',
      'steer',
    ]);
  });

  test('is not taken when it came too late, once the turn it started has stopped', async () => {
    const agent = await abandonedSteer({}, 'm1');
    agent.finishFirst();
    await Bun.sleep(5);
    agent.answer('startedNewTurn');
    const { session } = await takeOver(agent);
    assert(session.resumeTurn && session.steer);
    await session.resumeTurn({});
    expect(await session.steer(STEER)).toEqual({
      taken: false,
    });
    expect((await session.prompt(CONTENT)).text).toBe('answer');
  });

  test('rejects when the agent failed on it, as it did for the first host', async () => {
    const agent = await abandonedSteer({}, 'm1');
    agent.answer('failed');
    agent.finishFirst();
    await Bun.sleep(20);
    const { session } = await takeOver(agent);
    assert(session.resumeTurn && session.steer);
    await session.resumeTurn({});
    await expect(session.steer(STEER)).rejects.toThrow('does not say whether');
  });

  test('that the keeper never saw is not taken once the turn is over', async () => {
    const agent = await abandonedSteer({}, 'other');
    agent.answer('injected');
    agent.finishFirst();
    await Bun.sleep(20);
    const { session } = await takeOver(agent);
    assert(session.resumeTurn && session.steer);
    await session.resumeTurn({});
    expect(await session.steer(STEER)).toEqual({
      taken: false,
    });
  });
});

test('a collected turn that was already over is sent nothing new', async () => {
  const agent = await abandonedSteer({}, 'm1');
  agent.answer('injected');
  agent.finishFirst();
  await Bun.sleep(20);
  const { session } = await takeOver(agent);
  assert(session.resumeTurn);
  const asked: Promise<AcpSteerResult>[] = [];
  await session.resumeTurn({
    onStart: (steer) => {
      for (const steerId of [
        'm1',
        'm2',
      ]) {
        asked.push(
          steer({
            ...CONTENT,
            steerId,
          }),
        );
      }
    },
  });
  expect(await Promise.all(asked)).toEqual([
    {
      taken: true,
    },
    {
      taken: false,
    },
  ]);
  expect(agent.received).toEqual([
    'prompt',
    'steer',
  ]);
});

test('a session with no turn to collect hands out no steer', async () => {
  const agent = keptAgent();
  const first = await agent.attach(false);
  await first.connection.newSession({
    cwd: '/',
  });
  first.die();
  const { session } = await takeOver(agent);
  assert(session.resumeTurn);
  let isStarted = false;
  const result = await session.resumeTurn({
    onStart: () => {
      isStarted = true;
    },
  });
  expect(result).toBeUndefined();
  expect(isStarted).toBe(false);
});
