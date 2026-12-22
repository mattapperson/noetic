/**
 * With real processes: a host dies while agents work on parallel paths, and the next host
 * closes while it reattaches to them. Every agent is let go of, none is stopped, and a
 * third host collects what they did (spec 27 § Session reuse and lifetime).
 */

import { describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SubprocessAdapter } from '@noetic-tools/types';
import { createLocalSubprocessAdapter } from '../../platform-node/src/local-subprocess-adapter';
import type { ParallelMode } from './fixtures/keeper-parallel-host';
import { parallelHost } from './fixtures/keeper-parallel-host';

const HOST = fileURLToPath(new URL('./fixtures/keeper-parallel-host.ts', import.meta.url));
const GO = {
  threadId: 't',
  messageId: 'go',
};

//#region Helpers

function pidsIn(dir: string): number[] {
  return existsSync(`${dir}.pids`)
    ? readFileSync(`${dir}.pids`, 'utf8').trim().split('\n').map(Number)
    : [];
}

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
    await Bun.sleep(10);
  }
  expect(condition()).toBe(true);
}

/** Crash a host whose `agents` paths each have their agent at work. */
async function crash(dir: string, mode: ParallelMode, agents: number): Promise<void> {
  const host = spawn(
    process.execPath,
    [
      HOST,
      dir,
      mode,
      agents === 2 ? 'runs' : 'waits',
    ],
    {
      stdio: 'inherit',
    },
  );
  await until(
    () =>
      readdirSync(dir).filter((name) => decodeURIComponent(name).includes('acp-session')).length ===
      agents,
  );
  // The prompts reach the agents, which take 600 ms over them.
  await Bun.sleep(200);
  const exited = new Promise((resolve) => host.once('exit', resolve));
  host.kill('SIGKILL');
  await exited;
  expect(pidsIn(dir)).toHaveLength(agents);
}

/** This machine's processes, with the links that come up through it held until told otherwise. */
class HeldLinks {
  attached = 0;
  launches = 0;
  /** Lets the first attached agent through. */
  readonly first = Promise.withResolvers<void>();
  /** Lets the others through. */
  readonly rest = Promise.withResolvers<void>();
  readonly adapter: SubprocessAdapter;

  constructor() {
    const local = createLocalSubprocessAdapter();
    const { open } = local;
    if (!open) {
      throw new Error('the local adapter opens links');
    }
    this.adapter = Object.assign(Object.create(local), {
      open: async (options: Parameters<typeof open>[0]): ReturnType<typeof open> => {
        const link = await open.call(local, options);
        return {
          ...link,
          attach: async (handle) => {
            const transport = await link.attach?.(handle);
            if (!transport) {
              throw new Error('a local link attaches');
            }
            this.attached += 1;
            await (this.attached === 1 ? this.first : this.rest).promise;
            return transport;
          },
          launch: async (command) => {
            this.launches += 1;
            // Comes up only once it is stopped.
            await new Promise((resolve) => options?.signal?.addEventListener('abort', resolve));
            return link.launch(command);
          },
        };
      },
    });
  }
}

async function inDirectory(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'noetic-closing-reattach-'));
  try {
    await run(dir);
  } finally {
    for (const pid of pidsIn(dir).filter(isAlive)) {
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
}

/** What a further host answers when the message is delivered to it. */
async function answerOfNextHost(dir: string, mode: ParallelMode): Promise<string> {
  const next = parallelHost(dir, mode);
  await next.execute('go', GO);
  const { text } = await next.getAgentResponse({
    threadId: 't',
  });
  await next.close();
  return text;
}

//#endregion

describe.skipIf(process.platform === 'win32')('closing while agents are reattached', () => {
  it.each([
    [
      'all',
      'one two,one two',
    ],
    [
      'settle',
      'one two,one two',
    ],
    [
      'race',
      'one two',
    ],
  ] as const)(
    'leaves the agent of every path running (%s)',
    async (mode, answer) => {
      await inDirectory(async (dir) => {
        await crash(dir, mode, 2);
        const links = new HeldLinks();
        const closing = parallelHost(dir, mode, {
          subprocess: links.adapter,
        });
        await closing.execute('go', GO);
        const ended = closing
          .getAgentResponse({
            threadId: 't',
          })
          .catch(() => undefined);
        await until(() => links.attached === 2);
        const closed = closing.close();
        links.first.resolve();
        // Long enough for a keeper to stop its agent.
        await Bun.sleep(500);
        links.rest.resolve();
        await closed;
        await ended;
        expect(pidsIn(dir).map(isAlive)).toEqual([
          true,
          true,
        ]);

        expect(await answerOfNextHost(dir, mode)).toBe(answer);
        // Nothing was started again.
        expect(pidsIn(dir)).toHaveLength(2);
      });
    },
    30e3,
  );

  it.each([
    'all',
    'settle',
  ] as const)('leaves it running beside a path that was still launching one (%s)', async (mode) => {
    await inDirectory(async (dir) => {
      await crash(dir, mode, 1);
      const links = new HeldLinks();
      const closing = parallelHost(dir, mode, {
        subprocess: links.adapter,
      });
      await closing.execute('go', GO);
      const ended = closing
        .getAgentResponse({
          threadId: 't',
        })
        .catch(() => undefined);
      await until(() => links.attached === 1 && links.launches === 1);
      const [left] = pidsIn(dir);
      const closed = closing.close();
      await Bun.sleep(500);
      links.first.resolve();
      await closed;
      await ended;
      expect(left !== undefined && isAlive(left)).toBe(true);

      expect(await answerOfNextHost(dir, mode)).toBe('one two,one two');
    });
  }, 30e3);
});
