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
import type { AgentHarness } from '@noetic-tools/core';
import {
  createInMemoryConnection,
  createInMemoryStorage,
  createRunnerSubprocessAdapter,
} from '@noetic-tools/core';
import type {
  AcpReattachHandle,
  AcpTransport,
  ConnectionProvider,
  FrameLink,
  StorageAdapter,
  SubprocessAdapter,
  SubprocessOpen,
} from '@noetic-tools/types';
import { AcpConnectError, HostFrameSchema } from '@noetic-tools/types';
import { createLocalSubprocessAdapter } from '../../platform-node/src/local-subprocess-adapter';
import { fileStorage } from './fixtures/file-storage';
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

/** How many agents were sent a prompt, by the records on disk. */
function recordsIn(dir: string): number {
  return readdirSync(dir).filter((name) => decodeURIComponent(name).includes('acp-session')).length;
}

/** Crash a host whose `agents` paths each have their agent at work. */
async function crash(
  dir: string,
  mode: ParallelMode,
  {
    agents,
    prompt = 'slow',
  }: {
    agents: number;
    prompt?: string;
  },
): Promise<void> {
  const host = spawn(
    process.execPath,
    [
      HOST,
      dir,
      mode,
      agents === 2 ? 'runs' : 'waits',
      prompt,
    ],
    {
      stdio: 'inherit',
    },
  );
  await until(() => recordsIn(dir) === agents);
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

  /** The first `free` launches are not held. */
  constructor(free = 0) {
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
            if (this.launches > free) {
              // Comes up only once it is stopped.
              await new Promise((resolve) => options?.signal?.addEventListener('abort', resolve));
            }
            return link.launch(command);
          },
        };
      },
    });
  }
}

/** Links that reach an agent and hear nothing of it. The first of them can be lost. */
interface SilentLinks {
  readonly adapter: SubprocessAdapter;
  /** How many hosts' attaches are waiting. */
  waiting(): number;
  /** How many of the links are up. */
  up(): number;
  loseFirst(): void;
}

function lost(): AcpConnectError {
  return new AcpConnectError({
    agentId: 'left',
    message: 'The connection was lost.',
  });
}

/** This machine's processes, with links from `open`. */
function withLinks(open: SubprocessOpen): SubprocessAdapter {
  return Object.assign(Object.create(createLocalSubprocessAdapter()), {
    open,
  });
}

/** An adapter whose attach never answers and hears no abort. */
function deafLinks(): SilentLinks {
  let waiting = 0;
  const first = Promise.withResolvers<AcpTransport>();
  const refuse = async (): Promise<never> => {
    throw new Error('starts nothing');
  };
  return {
    waiting: () => waiting,
    up: () => 0,
    loseFirst: () => first.reject(lost()),
    adapter: withLinks(async () => ({
      reach: async (bridge) => bridge,
      launch: refuse,
      spawn: refuse,
      attach: (_handle: AcpReattachHandle) => {
        waiting += 1;
        return waiting === 1 ? first.promise : new Promise(() => undefined);
      },
      close: async () => undefined,
    })),
  };
}

/** The remote runner's adapter, over channels that take every frame and answer none. */
function silentRunner(): SilentLinks {
  let waiting = 0;
  const open = new Set<FrameLink>();
  return {
    waiting: () => waiting,
    up: () => open.size,
    loseFirst: () => {
      const [first] = open;
      void first?.close();
    },
    adapter: withLinks(
      createRunnerSubprocessAdapter(async () => {
        let drop: (reason?: Error) => void = () => undefined;
        const link: FrameLink = {
          send: (frame) => {
            const { t } = HostFrameSchema.parse(frame);
            // A host that lets go of an agent never has it stopped.
            expect(t).not.toBe('kill');
            waiting += t === 'attach' ? 1 : 0;
          },
          onFrame: () => undefined,
          onClose: (listener) => {
            drop = listener;
          },
          close: async () => {
            open.delete(link);
            drop(lost());
          },
        };
        open.add(link);
        return link;
      }).open,
    ),
  };
}

const SILENT = [
  [
    'an adapter that hears no abort',
    deafLinks,
  ],
  [
    'the remote runner',
    silentRunner,
  ],
] as const;

/** A connection that takes its time to close. */
function slowConnection(): {
  provider: ConnectionProvider;
  isUp(): boolean;
} {
  const inner = createInMemoryConnection({});
  let isUp = false;
  return {
    isUp: () => isUp,
    provider: {
      async connect(opts) {
        const connections = await inner.connect(opts);
        isUp = true;
        return connections.map((connection) =>
          Object.assign(Object.create(connection), {
            release: () => Bun.sleep(1500),
          }),
        );
      },
    },
  };
}

/** The disk as storage that can swap, so an abort ends the turn on record too. */
async function swapCopyOf(dir: string): Promise<StorageAdapter> {
  const disk = fileStorage(dir);
  const copy = createInMemoryStorage({
    swap: true,
  });
  for (const key of await disk.list('')) {
    await copy.set(key, await disk.get(key));
  }
  return copy;
}

/** Settles once the turn on the thread has ended, however it did. */
function endOf(host: AgentHarness): Promise<unknown> {
  return host
    .getAgentResponse({
      threadId: 't',
    })
    .catch(() => undefined);
}

/** What `outcome` came to, or `pending` after `ms`. */
function within(outcome: Promise<unknown>, ms: number): Promise<unknown> {
  return Promise.race([
    outcome.then(
      () => 'ended',
      () => 'ended',
    ),
    Bun.sleep(ms).then(() => 'pending'),
  ]);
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
        await crash(dir, mode, {
          agents: 2,
        });
        const links = new HeldLinks();
        const closing = parallelHost(dir, mode, {
          subprocess: links.adapter,
        });
        await closing.execute('go', GO);
        const ended = endOf(closing);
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
      await crash(dir, mode, {
        agents: 1,
      });
      const links = new HeldLinks();
      const closing = parallelHost(dir, mode, {
        subprocess: links.adapter,
      });
      await closing.execute('go', GO);
      const ended = endOf(closing);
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

const MODES = [
  'all',
  'settle',
  'race',
] as const;

describe.skipIf(process.platform === 'win32')(
  'an agent that is silent while it is reattached',
  () => {
    const cases = SILENT.flatMap(([where, links]) =>
      MODES.map(
        (mode) =>
          [
            mode,
            where,
            links,
          ] as const,
      ),
    );

    it.each(cases)(
      'does not hold a turn that a sibling path cut (%s, %s)',
      async (mode, _where, linksOf) => {
        await inDirectory(async (dir) => {
          await crash(dir, mode, {
            agents: 2,
          });
          const links = linksOf();
          const host = parallelHost(dir, mode, {
            subprocess: links.adapter,
          });
          await host.execute('go', GO);
          const ended = endOf(host);
          await until(() => links.waiting() === 2);
          links.loseFirst();
          expect(await within(ended, 8e3)).toBe('ended');
          expect(await within(host.close(), 8e3)).toBe('ended');
          expect(links.up()).toBe(0);
          expect(pidsIn(dir).map(isAlive)).toEqual([
            true,
            true,
          ]);
          expect(await answerOfNextHost(dir, mode)).toBe(
            mode === 'race' ? 'one two' : 'one two,one two',
          );
        });
      },
      30e3,
    );

    it.each(cases)(
      'does not hold a harness that closes (%s, %s)',
      async (mode, _where, linksOf) => {
        await inDirectory(async (dir) => {
          await crash(dir, mode, {
            agents: 2,
          });
          const links = linksOf();
          const host = parallelHost(dir, mode, {
            subprocess: links.adapter,
          });
          await host.execute('go', GO);
          const ended = endOf(host);
          await until(() => links.waiting() === 2);
          expect(await within(host.close(), 8e3)).toBe('ended');
          expect(await within(ended, 1e3)).toBe('ended');
          expect(links.up()).toBe(0);
          expect(pidsIn(dir).map(isAlive)).toEqual([
            true,
            true,
          ]);
          expect(await answerOfNextHost(dir, mode)).toBe(
            mode === 'race' ? 'one two' : 'one two,one two',
          );
        });
      },
      30e3,
    );

    it.each(SILENT)(
      'does not hold a turn aborted after the cut (%s)',
      async (_where, linksOf) => {
        await inDirectory(async (dir) => {
          await crash(dir, 'all', {
            agents: 2,
          });
          const links = linksOf();
          const host = parallelHost(dir, 'all', {
            subprocess: links.adapter,
          });
          await host.execute('go', GO);
          const ended = endOf(host);
          await until(() => links.waiting() === 2);
          links.loseFirst();
          await Bun.sleep(50);
          expect(
            await within(
              host.abort({
                threadId: 't',
              }),
              8e3,
            ),
          ).toBe('ended');
          expect(await within(ended, 8e3)).toBe('ended');
          expect(await within(host.close(), 8e3)).toBe('ended');
        });
      },
      30e3,
    );
  },
);

describe.skipIf(process.platform === 'win32')('an agent let go of by a cut turn', () => {
  it('is stopped by the wake that ends the turn, aborted before it was over', async () => {
    await inDirectory(async (dir) => {
      await crash(dir, 'all', {
        agents: 2,
        prompt: 'hold',
      });
      const links = new HeldLinks();
      const host = parallelHost(dir, 'all', {
        subprocess: links.adapter,
        prompt: 'hold',
        storage: await swapCopyOf(dir),
      });
      await host.execute('go', GO);
      const ended = endOf(host);
      await until(() => links.attached === 2);
      links.first.reject(lost());
      await Bun.sleep(50);
      const aborted = host.abort({
        threadId: 't',
      });
      links.rest.resolve();
      await aborted;
      await ended;
      // The turn is cut, and due again after its back-off.
      for (let i = 0; i < 40 && pidsIn(dir).some(isAlive); i += 1) {
        await host.wake();
        await Bun.sleep(100);
      }
      expect(pidsIn(dir).some(isAlive)).toBe(false);
      await host.close();
    });
  }, 30e3);
});

describe.skipIf(process.platform === 'win32')('a reattached agent whose step is over', () => {
  it('is stopped when a sibling path cuts the turn', async () => {
    await inDirectory(async (dir) => {
      await crash(dir, 'all', {
        agents: 2,
      });
      const links = new HeldLinks();
      links.first.resolve();
      const host = parallelHost(dir, 'all', {
        subprocess: links.adapter,
        session: {
          keepAlive: 'run',
        },
      });
      await host.execute('go', GO);
      const ended = endOf(host);
      await until(() => links.attached === 2);
      // The first path collects its agent's answer and is done with it.
      await Bun.sleep(1500);
      expect(pidsIn(dir).filter(isAlive)).toHaveLength(2);
      links.rest.reject(lost());
      await ended;
      await host.close();
      await answerOfNextHost(dir, 'all').catch(() => undefined);
      expect(pidsIn(dir).filter(isAlive)).toEqual([]);
    });
  }, 30e3);
});

describe.skipIf(process.platform === 'win32')(
  'closing while an agent works beside a launch',
  () => {
    const working = [
      'all',
      'settle',
    ] as const;

    it.each(working)('stops one it started and keeps for the harness (%s)', async (mode) => {
      await inDirectory(async (dir) => {
        const links = new HeldLinks(1);
        const app = slowConnection();
        const host = parallelHost(dir, mode, {
          subprocess: links.adapter,
          prompt: 'hold',
          session: {
            keepAlive: 'harness',
          },
          connection: app.provider,
        });
        await host.execute('go', GO);
        const ended = endOf(host);
        await until(() => app.isUp() && links.launches === 2 && recordsIn(dir) === 1);
        await host.close();
        expect(pidsIn(dir).map(isAlive)).not.toContain(true);
        await within(ended, 1e3);
      });
    }, 30e3);

    it.each(working)('stops one it reattached (%s)', async (mode) => {
      await inDirectory(async (dir) => {
        await crash(dir, mode, {
          agents: 1,
          prompt: 'hold',
        });
        const links = new HeldLinks();
        links.first.resolve();
        const app = slowConnection();
        const host = parallelHost(dir, mode, {
          subprocess: links.adapter,
          prompt: 'hold',
          connection: app.provider,
        });
        await host.execute('go', GO);
        const ended = endOf(host);
        await until(() => app.isUp() && links.attached === 1 && links.launches === 1);
        // The step collects what its agent did.
        await Bun.sleep(200);
        await host.close();
        expect(pidsIn(dir).map(isAlive)).not.toContain(true);
        await within(ended, 1e3);
      });
    }, 30e3);
  },
);
