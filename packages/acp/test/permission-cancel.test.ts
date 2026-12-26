/**
 * A cancelled turn's open permission requests are answered `cancelled`, as the
 * protocol asks after `session/cancel` (spec 27 § Permission requests of a cancelled turn).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type * as acp from '@agentclientprotocol/sdk';
import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { AgentHarness, step } from '@noetic-tools/core';
import type {
  AcpBoundPermissionHandler,
  AcpPermissionOutcome,
  ContextData,
} from '@noetic-tools/types';
import { customAcpAgent } from '../src/agents';
import type { AcpTestRig } from './_helpers';
import { createAcpTestRig, scripted, scriptedSubprocess } from './_helpers';

//#region Helpers

const CANCELLED = {
  outcome: 'cancelled',
};

const ALLOWED = {
  outcome: 'selected',
  optionId: 'yes',
};

function ask(conn: AgentSideConnection, sessionId: string, toolCallId = 'call-1') {
  return conn.requestPermission({
    sessionId,
    toolCall: {
      toolCallId,
      title: 'Write the file',
    },
    options: [
      {
        optionId: 'yes',
        name: 'Yes',
        kind: 'allow_once',
      },
      {
        optionId: 'no',
        name: 'No',
        kind: 'reject_once',
      },
    ],
  });
}

/** `parent` says it started a subagent, whose own session is `child`. */
function subagent(parent: string, child: string): acp.SessionNotification {
  return {
    sessionId: parent,
    update: {
      sessionUpdate: 'subagent_update',
      sessionId: child,
      title: 'Explore',
    },
  };
}

/** A person who answers each request when the test does, in the order asked. */
class Approver {
  readonly asked: string[] = [];
  private readonly answers: Array<(outcome: AcpPermissionOutcome) => void> = [];

  readonly handler: AcpBoundPermissionHandler = (request) => {
    this.asked.push(request.toolCall.toolCallId);
    return new Promise((resolve) => {
      this.answers.push(resolve);
    });
  };

  allow(index: number): void {
    this.answers[index]?.({
      decision: 'allow',
    });
  }
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i += 1) {
    await Bun.sleep(5);
  }
  expect(condition()).toBe(true);
}

const rigs: AcpTestRig[] = [];
const harnesses: AgentHarness[] = [];

afterEach(async () => {
  await Promise.all(rigs.splice(0).map((rig) => rig.close()));
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

function prompt(text: string): acp.ContentBlock[] {
  return [
    {
      type: 'text',
      text,
    },
  ];
}

//#endregion

describe('the permission requests of a cancelled turn', () => {
  it('are all answered cancelled, and a late answer changes nothing', async () => {
    const approver = new Approver();
    const outcomes: unknown[] = [];
    const rig = await createAcpTestRig({
      handler: approver.handler,
      script: {
        onPrompt: async (conn, params) => {
          const answers = await Promise.all([
            ask(conn, params.sessionId, 'call-1'),
            ask(conn, params.sessionId, 'call-2'),
          ]);
          outcomes.push(...answers.map((answer) => answer.outcome));
          return 'cancelled';
        },
      },
    });
    rigs.push(rig);
    const session = await rig.connection.newSession({
      cwd: '/workspace',
    });
    const abort = new AbortController();
    const turn = session.prompt({
      content: prompt('go'),
      signal: abort.signal,
    });
    await until(() => approver.asked.length === 2);
    abort.abort();
    expect((await turn).stopReason).toBe('cancelled');
    expect(outcomes).toEqual([
      CANCELLED,
      CANCELLED,
    ]);
    expect(rig.calls.cancel).toHaveLength(1);
    approver.allow(0);
    await Bun.sleep(5);
    expect(outcomes).toHaveLength(2);
  });

  it('leave those of another session, and of the next turn, waiting for their answer', async () => {
    const approver = new Approver();
    const outcomes: unknown[] = [];
    const rig = await createAcpTestRig({
      handler: approver.handler,
      script: {
        onPrompt: async (conn, params) => {
          const { outcome } = await ask(conn, params.sessionId, params.sessionId);
          outcomes.push(outcome);
          return outcome.outcome === 'cancelled' ? 'cancelled' : 'end_turn';
        },
      },
    });
    rigs.push(rig);
    const one = await rig.connection.newSession({
      cwd: '/workspace',
    });
    const two = await rig.connection.newSession({
      cwd: '/workspace',
    });
    const abort = new AbortController();
    const cancelled = one.prompt({
      content: prompt('go'),
      signal: abort.signal,
    });
    const other = two.prompt({
      content: prompt('go'),
    });
    await until(() => approver.asked.length === 2);
    const next = one.prompt({
      content: prompt('next'),
    });
    abort.abort();
    expect((await cancelled).stopReason).toBe('cancelled');
    await until(() => approver.asked.length === 3);
    expect(outcomes).toEqual([
      CANCELLED,
    ]);
    approver.allow(1);
    approver.allow(2);
    expect((await other).stopReason).toBe('end_turn');
    expect((await next).stopReason).toBe('end_turn');
    expect(outcomes).toEqual([
      CANCELLED,
      ALLOWED,
      ALLOWED,
    ]);
  });

  it("include those of its subagents, and not of another session's subagent", async () => {
    const approver = new Approver();
    const outcomes = new Map<string, unknown>();
    const rig = await createAcpTestRig({
      handler: approver.handler,
      script: {
        onPrompt: async (conn, { sessionId }) => {
          const child = `child-of-${sessionId}`;
          const grandchild = `grandchild-of-${sessionId}`;
          await conn.sessionUpdate(subagent(sessionId, child));
          await conn.sessionUpdate(subagent(child, grandchild));
          await Promise.all(
            [
              child,
              grandchild,
            ].map(async (asker) => {
              outcomes.set(asker, (await ask(conn, asker, asker)).outcome);
            }),
          );
          if (cancelled.includes(sessionId)) {
            // One more, sent after the cancel.
            outcomes.set(`late-${child}`, (await ask(conn, child, 'late')).outcome);
            return 'cancelled';
          }
          return 'end_turn';
        },
      },
    });
    rigs.push(rig);
    const one = await rig.connection.newSession({
      cwd: '/workspace',
    });
    const two = await rig.connection.newSession({
      cwd: '/workspace',
    });
    const cancelled = [
      one.sessionId,
    ];
    const abort = new AbortController();
    const stopped = one.prompt({
      content: prompt('go'),
      signal: abort.signal,
    });
    await until(() => approver.asked.length === 2);
    const other = two.prompt({
      content: prompt('go'),
    });
    await until(() => approver.asked.length === 4);
    abort.abort();
    expect((await stopped).stopReason).toBe('cancelled');
    expect(Object.fromEntries(outcomes)).toEqual({
      [`child-of-${one.sessionId}`]: CANCELLED,
      [`grandchild-of-${one.sessionId}`]: CANCELLED,
      [`late-child-of-${one.sessionId}`]: CANCELLED,
    });
    expect(approver.asked).toHaveLength(4);
    approver.allow(2);
    approver.allow(3);
    expect((await other).stopReason).toBe('end_turn');
    expect(outcomes.get(`child-of-${two.sessionId}`)).toEqual(ALLOWED);
    expect(outcomes.get(`grandchild-of-${two.sessionId}`)).toEqual(ALLOWED);
  });

  it('are answered without asking anyone when they come after the cancel', async () => {
    const approver = new Approver();
    const working = Promise.withResolvers<void>();
    const outcomes: unknown[] = [];
    const rig = await createAcpTestRig({
      handler: approver.handler,
      script: {
        onPrompt: async (conn, params) => {
          working.resolve();
          await until(() => rig.calls.cancel.length === 1);
          outcomes.push((await ask(conn, params.sessionId)).outcome);
          return 'cancelled';
        },
      },
    });
    rigs.push(rig);
    const session = await rig.connection.newSession({
      cwd: '/workspace',
    });
    const abort = new AbortController();
    const turn = session.prompt({
      content: prompt('go'),
      signal: abort.signal,
    });
    await working.promise;
    abort.abort();
    expect((await turn).stopReason).toBe('cancelled');
    expect(outcomes).toEqual([
      CANCELLED,
    ]);
    expect(approver.asked).toEqual([]);
  });

  it('are answered for a turn a steer started, which is stopped', async () => {
    const approver = new Approver();
    const outcomes: unknown[] = [];
    const running = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const rig = await createAcpTestRig({
      handler: approver.handler,
      script: {
        initializeMeta: {
          steering: {
            supported: true,
          },
        },
        onPrompt: async () => {
          running.resolve();
          await finished.promise;
        },
        // The turn it was meant for ended: the agent starts one for the message.
        onSteer: async (conn) => {
          void ask(conn, session.sessionId, 'early')
            .then(({ outcome }) => {
              outcomes.push(outcome);
              return ask(conn, session.sessionId, 'late');
            })
            .then(({ outcome }) => outcomes.push(outcome));
          await until(() => approver.asked.length === 1);
          return {
            outcome: 'startedNewTurn',
          };
        },
      },
    });
    rigs.push(rig);
    const session = await rig.connection.newSession({
      cwd: '/workspace',
    });
    const turn = session.prompt({
      content: prompt('go'),
    });
    await running.promise;
    assert(session.steer);
    const steered = await session.steer({
      content: prompt('left'),
    });
    expect(steered.taken).toBe(false);
    expect(outcomes).toEqual([
      CANCELLED,
      CANCELLED,
    ]);
    expect(approver.asked).toEqual([
      'early',
    ]);
    finished.resolve();
    await turn;
  });
});

describe('a harness turn stopped while its agent waits for permission', () => {
  /** An agent that asks once per prompt; with no `approver` the harness holds the request. */
  function harnessAsking(approver?: Approver) {
    const outcomes: unknown[] = [];
    const command = scripted((conn) => ({
      initialize: async ({ protocolVersion }) => ({
        protocolVersion,
        agentCapabilities: {},
      }),
      authenticate: async () => ({}),
      newSession: async () => ({
        sessionId: 'session-1',
      }),
      cancel: async () => undefined,
      prompt: async ({ sessionId }) => {
        const { outcome } = await ask(conn, sessionId);
        outcomes.push(outcome);
        return {
          stopReason: outcome.outcome === 'cancelled' ? 'cancelled' : 'end_turn',
        };
      },
    }));
    const harness = new AgentHarness({
      name: 'asks',
      params: {},
      environment: {
        subprocess: scriptedSubprocess,
      },
      agentGraph: step.acpAgent<ContextData, string, string>({
        id: 'code',
        agent: customAcpAgent({
          agentId: 'fake',
          command,
        }),
        tools: [],
        onPermissionRequest: approver?.handler,
        prompt: () => 'go',
      }),
    });
    harnesses.push(harness);
    return {
      harness,
      outcomes,
    };
  }

  it('answers cancelled on an abort', async () => {
    const approver = new Approver();
    const { harness, outcomes } = harnessAsking(approver);
    await harness.execute('go');
    await until(() => approver.asked.length === 1);
    await harness.abort();
    expect(outcomes).toEqual([
      CANCELLED,
    ]);
  });

  it('answers cancelled on an abort of a request the harness holds', async () => {
    const { harness, outcomes } = harnessAsking();
    await harness.execute('go');
    while ((await harness.pending()).length === 0) {
      await Bun.sleep(1);
    }
    await harness.abort();
    expect(outcomes).toEqual([
      CANCELLED,
    ]);
    expect(await harness.pending()).toEqual([]);
  });

  it('answers cancelled on an interrupt, and the next turn asks afresh', async () => {
    const approver = new Approver();
    const { harness, outcomes } = harnessAsking(approver);
    await harness.execute('go');
    await until(() => approver.asked.length === 1);
    await harness.execute('instead', {
      deliveryMode: 'interrupt',
    });
    await until(() => approver.asked.length === 2);
    approver.allow(0);
    await Bun.sleep(5);
    expect(outcomes).toEqual([
      CANCELLED,
    ]);
    approver.allow(1);
    await harness.waitForIdle();
    expect(outcomes).toEqual([
      CANCELLED,
      ALLOWED,
    ]);
    assert(harness.getStatus().kind === 'idle');
  });
});
