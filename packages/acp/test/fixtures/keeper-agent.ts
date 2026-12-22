/**
 * Child-process fixture: an ACP agent for the keeper tests. On a prompt it
 * says "one ", then — by the prompt's text — asks permission (`ask`) or
 * waits a moment (`slow`), and says "two" before it ends the turn. On
 * `steer` it waits to be steered, says what it was steered with, and with
 * `confirm` then asks permission. On `hold` it works until it is cancelled.
 */

import { appendFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { frameworkCast } from '@noetic-tools/types';

// Tests that must tell one agent process from another list every pid here.
if (process.env.KEEPER_AGENT_PIDS) {
  appendFileSync(process.env.KEEPER_AGENT_PIDS, `${process.pid}\n`);
}

function say(conn: AgentSideConnection, sessionId: string, text: string): Promise<void> {
  return conn.sessionUpdate({
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text,
      },
    },
  });
}

/** Ends what the prompt waits on, when its turn is cancelled. */
let stop = (): void => undefined;

/** Asks permission, and says "two" once allowed. False when the turn was cancelled first. */
async function ask(conn: AgentSideConnection, sessionId: string): Promise<boolean> {
  const cancelled = Promise.withResolvers<undefined>();
  stop = () => cancelled.resolve(undefined);
  const asking = conn.requestPermission({
    sessionId,
    toolCall: {
      toolCallId: 'call-1',
      title: 'Write the file',
      kind: 'edit',
    },
    options: [
      {
        optionId: 'allow',
        name: 'Allow',
        kind: 'allow_once',
      },
      {
        optionId: 'deny',
        name: 'Deny',
        kind: 'reject_once',
      },
    ],
  });
  const answer = await Promise.race([
    asking,
    cancelled.promise,
  ]);
  if (!answer) {
    return false;
  }
  const allowed = answer.outcome.outcome === 'selected' && answer.outcome.optionId === 'allow';
  await say(conn, sessionId, allowed ? 'two' : 'denied');
  return true;
}

/** Tests that must know what reached the agent list it here. */
function log(line: string): void {
  if (process.env.KEEPER_AGENT_LOG) {
    appendFileSync(process.env.KEEPER_AGENT_LOG, `${line}\n`);
  }
}

/** Set while a turn waits to be steered: takes the text it is steered with. */
let steered: ((text: string) => void) | undefined;

function textOf(prompt: unknown): string {
  const blocks = Array.isArray(prompt) ? prompt : [];
  return blocks.map((block) => (block.type === 'text' ? block.text : '')).join('');
}

new AgentSideConnection(
  (conn) => ({
    async initialize() {
      return {
        protocolVersion: 1,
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
        sessionId: 'kept-session',
        modes: {
          currentModeId: 'auto',
          availableModes: [
            {
              id: 'auto',
              name: 'Auto',
            },
            {
              id: 'read-only',
              name: 'Read only',
            },
          ],
        },
      };
    },
    async authenticate() {},
    async cancel() {
      if (process.env.KEEPER_AGENT_PIDS) {
        appendFileSync(`${process.env.KEEPER_AGENT_PIDS}.cancelled`, `${process.pid}\n`);
      }
      stop();
    },
    async setSessionMode() {
      return {};
    },
    async extMethod(_method, params) {
      log(`steer ${textOf(params.prompt)}`);
      const take = steered;
      if (!take) {
        return {
          outcome: 'promptRequired',
          reason: 'noRunningTurn',
        };
      }
      steered = undefined;
      take(textOf(params.prompt));
      return {
        outcome: 'injected',
      };
    },
    async prompt(params) {
      const text = textOf(params.prompt);
      log('prompt');
      await say(conn, params.sessionId, 'one ');
      if (text.includes('hold')) {
        await new Promise<void>((resolve) => {
          stop = resolve;
        });
        return {
          stopReason: 'cancelled',
        };
      }
      if (text.includes('ask')) {
        if (!(await ask(conn, params.sessionId))) {
          return {
            stopReason: 'cancelled',
          };
        }
      }
      if (text.includes('slow')) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        await say(conn, params.sessionId, 'two');
      }
      if (text.includes('steer')) {
        const taken = await new Promise<string>((resolve) => {
          steered = resolve;
        });
        await say(conn, params.sessionId, taken);
        if (text.includes('confirm') && !(await ask(conn, params.sessionId))) {
          return {
            stopReason: 'cancelled',
          };
        }
      }
      return {
        stopReason: 'end_turn',
      };
    },
  }),
  ndJsonStream(
    frameworkCast<WritableStream<Uint8Array>>(Writable.toWeb(process.stdout)),
    frameworkCast<ReadableStream<Uint8Array>>(Readable.toWeb(process.stdin)),
  ),
);
