/**
 * Live, opt-in: real agents call a noetic tool through the real bridge, which
 * speaks MCP 2026-07-28 only. Each must find the tool, call it under the id it
 * announced where it sends one, and close its request when its turn is cancelled.
 *
 * Runs real model turns. Needs the agent CLIs logged in and network access:
 *   ACP_LIVE_AGENT=1 bun test test/live-tools.test.ts
 * `ACP_LIVE_AGENTS=codex` (comma-separated) picks the agents; all by default.
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcpToolCall } from '@noetic-tools/types';
import type { LiveAgentId } from './fixtures/live-agents';
import {
  askToEcho,
  connectLive,
  echoHost,
  isLiveAgentId,
  LIVE_AGENTS,
} from './fixtures/live-agents';

const LIVE = process.env.ACP_LIVE_AGENT === '1' && process.platform !== 'win32';
const AGENTS: LiveAgentId[] = (process.env.ACP_LIVE_AGENTS ?? Object.keys(LIVE_AGENTS).join(','))
  .split(',')
  .map((id) => id.trim())
  .filter(isLiveAgentId);

/** `agy acp` sends no id of its own with a call: it is matched by its announced title. */
const SENDS_CALL_ID: Record<LiveAgentId, boolean> = {
  'claude-code': true,
  codex: true,
  antigravity: false,
};

describe.skipIf(!LIVE)('live: a real agent on the 2026-07-28 tool bridge', () => {
  for (const id of AGENTS) {
    it(`${id} calls a tool, and closes a call it gives up on`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'noetic-live-tools-'));
      const announced: string[] = [];
      const calls: AcpToolCall[] = [];
      const host = echoHost('live', [], cwd);
      const { tools } = host;
      assert(tools);
      const hanging = Promise.withResolvers<AcpToolCall>();
      const connection = await connectLive(id, {
        host: {
          ...host,
          tools: {
            ...tools,
            call: (call) => {
              calls.push(call);
              if (calls.length === 1) {
                return tools.call(call);
              }
              hanging.resolve(call);
              return new Promise(() => undefined);
            },
          },
          onSessionUpdate: ({ update }) => {
            if (update.sessionUpdate === 'tool_call') {
              announced.push(update.toolCallId);
            }
          },
        },
      });
      try {
        const session = await connection.newSession({
          cwd,
        });
        const answered = await session.prompt({
          content: [
            {
              type: 'text',
              text: askToEcho('hello'),
            },
          ],
        });
        expect(answered.text).toContain('echo[live]:hello');
        const [first] = calls;
        assert(first);
        if (SENDS_CALL_ID[id]) {
          assert(first.agentCallId);
          expect(announced).toContain(first.agentCallId);
        }

        const turn = new AbortController();
        const cancelling = session
          .prompt({
            content: [
              {
                type: 'text',
                text: askToEcho('again'),
              },
            ],
            signal: turn.signal,
          })
          .catch(() => undefined);
        const { signal } = await hanging.promise;
        await Bun.sleep(1e3);
        expect(signal.aborted).toBe(false);
        const closed = new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve());
        });
        turn.abort();
        // Well before the connection closes, which would end the call too.
        await closed;
        await cancelling;
      } finally {
        await connection.close();
        rmSync(cwd, {
          recursive: true,
          force: true,
        });
      }
    }, 180e3);
  }
});
