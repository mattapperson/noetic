/**
 * With a real agent process: one kept for the harness whose path loses a race answers its
 * cancel after the turn is over, and `close()` still stops it (spec 27 § Session reuse and
 * lifetime).
 */

import { expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHarness, createInMemoryStorage, inParallel, runCode, step } from '@noetic-tools/core';
import type { AcpKeepAlive, ContextData } from '@noetic-tools/types';
import { createLocalSubprocessAdapter } from '../../platform-node/src/local-subprocess-adapter';
import { customAcpAgent } from '../src/agents';

const AGENT = fileURLToPath(new URL('./fixtures/keeper-agent.ts', import.meta.url));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

it.skipIf(process.platform === 'win32').each([
  'harness',
  'run',
  'step',
] satisfies AcpKeepAlive[])(
  "stops the agent of a race's loser when the harness closes (keepAlive: '%s')",
  async (keepAlive) => {
    const dir = mkdtempSync(join(tmpdir(), 'noetic-race-loser-'));
    const pids = join(dir, 'pids');
    const pidOf = (): number => Number(readFileSync(pids, 'utf8'));
    const harness = new AgentHarness({
      name: 'race',
      params: {},
      environment: {
        subprocess: createLocalSubprocessAdapter(),
        storage: {
          adapter: createInMemoryStorage({
            swap: true,
          }),
        },
      },
      agentGraph: inParallel<ContextData, string, string>({
        id: 'race',
        mode: 'race',
        paths: [
          step.acpAgent<ContextData, string, string>({
            id: 'code',
            agent: customAcpAgent({
              agentId: 'loser',
              command: process.execPath,
              args: [
                AGENT,
              ],
              env: {
                KEEPER_AGENT_PIDS: pids,
              },
            }),
            tools: [],
            prompt: 'hold',
            session: {
              keepAlive,
            },
          }),
          runCode<ContextData, string, string>({
            id: 'rival',
            execute: async () => {
              // Long enough for the agent to be at work.
              await Bun.sleep(1e3);
              return 'won';
            },
          }),
        ],
      }),
    });
    try {
      await harness.execute('go', {
        threadId: 't',
      });
      const { text } = await harness.getAgentResponse({
        threadId: 't',
      });
      expect(text).toBe('won');
      await Bun.sleep(300);
      // Kept for the harness, it outlives the turn; otherwise it is gone with it.
      expect(isAlive(pidOf())).toBe(keepAlive === 'harness');
      await harness.close();
      expect(isAlive(pidOf())).toBe(false);
    } finally {
      if (isAlive(pidOf())) {
        process.kill(pidOf(), 'SIGKILL');
      }
      rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  },
  20e3,
);
