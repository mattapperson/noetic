/**
 * With real processes: a host dies while its agent works on a message, and the next
 * host is sent a different one, which abandons that turn. The agent the dead host left
 * in its keeper is stopped (spec 27 § A local agent outlives its host).
 */

import { describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionHost } from './fixtures/keeper-session-host';

const POSIX = process.platform !== 'win32';
const HOST = fileURLToPath(new URL('./fixtures/keeper-session-host.ts', import.meta.url));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i += 1) {
    await Bun.sleep(25);
  }
  expect(condition()).toBe(true);
}

/** The keeper socket and pid of the agent the run in `dir` has on record, once stored. */
function agentOnRecord(dir: string):
  | {
      address: string;
      pid: number;
    }
  | undefined {
  const name = readdirSync(dir).find((file) => decodeURIComponent(file).includes('acp-session'));
  const address = name && /"address":\s*"([^"]+)"/.exec(readFileSync(join(dir, name), 'utf8'))?.[1];
  if (!address || !existsSync(`${dir}.pids`)) {
    return undefined;
  }
  return {
    address,
    pid: Number(readFileSync(`${dir}.pids`, 'utf8').trim()),
  };
}

describe.skipIf(!POSIX)('the agent of a crashed turn', () => {
  it('is stopped, keeper and all, when a different message abandons the turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetic-left-agent-'));
    let pid: number | undefined;
    try {
      const first = spawn(
        process.execPath,
        [
          HOST,
          dir,
        ],
        {
          stdio: 'inherit',
        },
      );
      await until(() => agentOnRecord(dir) !== undefined);
      const exited = new Promise((resolve) => first.once('exit', resolve));
      first.kill('SIGKILL');
      await exited;
      const left = agentOnRecord(dir);
      if (!left) {
        return expect.unreachable('the dead host left no agent on record');
      }
      pid = left.pid;
      expect(isAlive(left.pid)).toBe(true);

      const next = sessionHost(dir);
      await next.execute('quick', {
        threadId: 't',
        messageId: 'quick',
      });
      const response = await next.getAgentResponse({
        threadId: 't',
      });
      expect(response.text).toBe('one ');
      await next.close();

      await until(() => !isAlive(left.pid) && !existsSync(left.address));
    } finally {
      if (pid !== undefined && isAlive(pid)) {
        process.kill(pid, 'SIGKILL');
      }
      rmSync(dir, {
        recursive: true,
        force: true,
      });
      rmSync(`${dir}.pids`, {
        force: true,
      });
    }
  }, 30e3);
});
