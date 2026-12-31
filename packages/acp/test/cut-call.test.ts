/**
 * A host that goes away while its agent waits on a Noetic tool call. The keeper
 * hands the cut call to the next host, which goes on with it when it is certain
 * the tool never ran, and otherwise tells the agent, or asks a person, rather
 * than run it twice. Real keepers and agent processes.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Socket } from 'node:net';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentHarness, HeldCall, StorageAdapter } from '@noetic-tools/core';
import { createInMemoryStorage } from '@noetic-tools/core';
import { createWebSocketSubprocessAdapter } from '../../platform-node/src/runner-subprocess-adapters';
import { listenAcpRunner } from '../src/remote';
import type { CutCallHost, ToolKind } from './fixtures/cut-call-host';
import { cutCallHost, THREAD, TURN } from './fixtures/cut-call-host';

const HOST = fileURLToPath(new URL('./fixtures/cut-call-host.ts', import.meta.url));
const TOKEN = 'cut-call-test-token-0123456789';

//#region Fixtures

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
}

function killIfAlive(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await holds()) {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A directory for one test, and what its agent and tool left there. */
function workspace(): {
  dir: string;
  runs: () => number;
  agents: () => number;
} {
  const dir = mkdtempSync(join(tmpdir(), 'noetic-cut-call-'));
  cleanups.push(() => {
    for (const pid of lines(join(dir, 'pids'))) {
      killIfAlive(Number(pid));
    }
    rmSync(dir, {
      recursive: true,
      force: true,
    });
  });
  return {
    dir,
    runs: () => lines(join(dir, 'runs')).length,
    agents: () => lines(join(dir, 'pids')).length,
  };
}

function hostHere(opts: CutCallHost): AgentHarness {
  const harness = cutCallHost(opts);
  cleanups.push(() => harness.close());
  return harness;
}

function startHost(dir: string, kind: ToolKind): ChildProcess {
  const child = spawn(
    process.execPath,
    [
      HOST,
      dir,
      kind,
    ],
    {
      stdio: 'inherit',
    },
  );
  cleanups.push(() => {
    child.kill('SIGKILL');
  });
  return child;
}

async function heldBy(harness: AgentHarness): Promise<HeldCall> {
  let held: HeldCall | undefined;
  await until('the call to be held', async () => {
    [held] = await harness.pending({
      threadId: THREAD,
    });
    return held !== undefined;
  });
  assert(held);
  return held;
}

function answer(
  harness: AgentHarness,
  decision: Parameters<AgentHarness['execute']>[0],
): Promise<unknown> {
  return harness.execute(decision, {
    threadId: THREAD,
  });
}

/** Take the turn over on `harness` and give what the agent said in the end. */
async function finish(harness: AgentHarness, meanwhile?: () => Promise<void>): Promise<string> {
  await harness.execute('go', TURN);
  await meanwhile?.();
  const answer = await harness.getAgentResponse({
    threadId: THREAD,
  });
  return answer.text;
}

/** Another host takes the thread's lease; the holder learns at its next renewal. */
async function takeLease(storage: StorageAdapter): Promise<void> {
  const [key] = await storage.list('turn-lease:');
  assert(key);
  const lease = await storage.get<Record<string, unknown>>(key);
  assert(lease);
  await storage.set(key, {
    ...lease,
    holder: 'another-host',
    term: Number(lease.term) + 1,
    heldUntil: Date.now() + 1,
  });
}

//#endregion

describe.skipIf(process.platform === 'win32')('a host killed during a tool call', () => {
  it('leaves a call waiting for approval to the next host, which runs it once', async () => {
    const { dir, runs, agents } = workspace();
    const first = startHost(dir, 'asks');
    const second = hostHere({
      dir,
      kind: 'asks',
      ends: true,
    });
    const asked = await heldBy(second);
    first.kill('SIGKILL');

    const text = await finish(second, async () => {
      await Bun.sleep(1e3);
      expect(runs()).toBe(0);
      const held = await heldBy(second);
      // The question the first host asked, not a new one.
      expect(held.callId).toBe(asked.callId);
      await answer(second, {
        type: 'noetic:decision',
        callId: held.callId,
        action: 'allow',
      });
    });
    expect(text).toBe('done: acted');
    expect(runs()).toBe(1);
    expect(agents()).toBe(1);
  }, 40e3);

  it('never runs again a tool that was running, and tells the agent', async () => {
    const { dir, runs, agents } = workspace();
    const first = startHost(dir, 'plain');
    await until('the tool to run', () => runs() === 1);
    first.kill('SIGKILL');

    const text = await finish(
      hostHere({
        dir,
        kind: 'plain',
        ends: true,
      }),
    );
    expect(text).toStartWith('refused: Error: ');
    expect(text).toContain('not run again');
    expect(runs()).toBe(1);
    expect(agents()).toBe(1);
  }, 40e3);

  it('asks a person how a `durable: true` tool that was running ended', async () => {
    const { dir, runs } = workspace();
    const first = startHost(dir, 'effect');
    await until('the tool to run', () => runs() === 1);
    first.kill('SIGKILL');

    const second = hostHere({
      dir,
      kind: 'effect',
      ends: true,
    });
    const text = await finish(second, async () => {
      const held = await heldBy(second);
      expect(held.reason).toBe('outcome');
      await answer(second, {
        type: 'noetic:decision',
        callId: held.callId,
        output: 'it had landed',
      });
    });
    expect(text).toBe('done: it had landed');
    expect(runs()).toBe(1);
  }, 40e3);

  it('runs a `durable: false` tool again, as its author allows', async () => {
    const { dir, runs } = workspace();
    const first = startHost(dir, 'repeatable');
    await until('the tool to run', () => runs() === 1);
    first.kill('SIGKILL');

    const text = await finish(
      hostHere({
        dir,
        kind: 'repeatable',
        ends: true,
      }),
    );
    expect(text).toBe('done: acted');
    expect(runs()).toBe(2);
  }, 40e3);
});

describe.skipIf(process.platform === 'win32').each([
  'on this machine',
  'through a remote runner',
])('a host that loses its lease during a call held for approval, its agent %s', (place) => {
  it('leaves the call to the host that took the turn over', async () => {
    const { dir, runs, agents } = workspace();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const remote = place === 'through a remote runner';
    const listener = remote
      ? await listenAcpRunner({
          token: TOKEN,
        })
      : undefined;
    cleanups.push(() => listener?.close());
    const opts: CutCallHost = {
      dir,
      kind: 'asks',
      ends: true,
      storage,
      subprocess: listener
        ? createWebSocketSubprocessAdapter({
            url: listener.url,
            token: TOKEN,
          })
        : undefined,
    };
    const first = hostHere(opts);
    await first.execute('go', TURN);
    const asked = await heldBy(first);
    await takeLease(storage);
    await first
      .getAgentResponse({
        threadId: THREAD,
      })
      .catch(() => undefined);

    const second = hostHere(opts);
    const text = await finish(second, async () => {
      await Bun.sleep(1e3);
      const held = await heldBy(second);
      expect(held.callId).toBe(asked.callId);
      await answer(second, {
        type: 'noetic:decision',
        callId: held.callId,
        action: 'allow',
      });
    });
    expect(text).toBe('done: acted');
    expect(runs()).toBe(1);
    expect(agents()).toBe(1);
  }, 40e3);
});

describe.skipIf(process.platform === 'win32')(
  'a runner link that drops during a call held for approval',
  () => {
    it('keeps the question, and the agent gets its answer over the next link', async () => {
      const { dir, runs, agents } = workspace();
      const listener = await listenAcpRunner({
        token: TOKEN,
      });
      cleanups.push(() => listener.close());
      const sockets = new Set<Socket>();
      const network = createServer((near) => {
        const far = connect(Number(new URL(listener.url).port), '127.0.0.1');
        for (const [from, to] of [
          [
            near,
            far,
          ],
          [
            far,
            near,
          ],
        ] as const) {
          sockets.add(from);
          from.on('error', () => undefined);
          from.on('close', () => to.destroy());
          from.pipe(to);
        }
      });
      await new Promise<void>((resolve) => network.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => {
        network.close();
      });
      const address = network.address();
      assert(address && typeof address !== 'string');
      const url = new URL(listener.url);
      url.port = String(address.port);
      const harness = hostHere({
        dir,
        kind: 'asks',
        ends: true,
        storage: createInMemoryStorage({
          swap: true,
        }),
        subprocess: createWebSocketSubprocessAdapter({
          url: url.href,
          token: TOKEN,
        }),
      });
      await harness.execute('go', TURN);
      const asked = await heldBy(harness);
      for (const socket of sockets) {
        socket.destroy();
      }
      const text = await finish(harness, async () => {
        await Bun.sleep(1e3);
        const held = await heldBy(harness);
        expect(held.callId).toBe(asked.callId);
        expect(runs()).toBe(0);
        await answer(harness, {
          type: 'noetic:decision',
          callId: held.callId,
          action: 'allow',
        });
      });
      expect(text).toBe('done: acted');
      expect(runs()).toBe(1);
      expect(agents()).toBe(1);
    }, 40e3);
  },
);

describe.skipIf(process.platform === 'win32')(
  'a host that loses its lease while a tool runs',
  () => {
    it('ends its turn without waiting for the tool, and the next host is told', async () => {
      const { dir, runs, agents } = workspace();
      const storage = createInMemoryStorage({
        swap: true,
      });
      const opts = {
        dir,
        kind: 'plain',
        storage,
      } as const;
      const first = hostHere({
        ...opts,
        ends: false,
      });
      await first.execute('go', TURN);
      await until('the tool to run', () => runs() === 1);
      await takeLease(storage);
      const lost = await Promise.race([
        first.getAgentResponse({
          threadId: THREAD,
        }),
        Bun.sleep(5e3),
      ]);
      expect(lost?.cut?.reason).toBe('lease_lost');

      const text = await finish(
        hostHere({
          ...opts,
          ends: true,
        }),
      );
      expect(text).toContain('not run again');
      expect(runs()).toBe(1);
      expect(agents()).toBe(1);
    }, 40e3);
  },
);

describe.skipIf(process.platform === 'win32')('a turn cut because a call was not recorded', () => {
  it('leaves the call unanswered, and the next host says its outcome is unknown', async () => {
    const { dir, runs, agents } = workspace();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const refuseResults = (value: unknown): void => {
      if (JSON.stringify(value)?.includes('"kind":"acp-tool"')) {
        throw new Error('disk');
      }
    };
    const failing: StorageAdapter = {
      ...storage,
      set: async (key, value) => {
        refuseResults(value);
        await storage.set(key, value);
      },
      swap: async (key, expected, next) => {
        refuseResults(next);
        assert(storage.swap);
        return storage.swap(key, expected, next);
      },
    };
    const opts: CutCallHost = {
      dir,
      kind: 'plain',
      ends: true,
    };
    const first = hostHere({
      ...opts,
      storage: failing,
    });
    await first.execute('go', TURN);
    const cut = await first.getAgentResponse({
      threadId: THREAD,
    });
    expect(cut.cut?.reason).toBe('ledger_write_failed');

    const text = await finish(
      hostHere({
        ...opts,
        storage,
      }),
    );
    expect(text).toContain('not run again');
    expect(runs()).toBe(1);
    expect(agents()).toBe(1);
  }, 40e3);
});
