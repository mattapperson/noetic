import { expect, it } from 'bun:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KeeperHandle } from '../src/keeper/client';
import * as stdio from '../src/stdio';

const command = {
  command: process.execPath,
  args: [
    '-e',
    'setInterval(()=>{},1000)',
  ],
};
const log = (h: KeeperHandle) => h.address.replace(/\.sock$/, '.log');

it('awaits persistence before spawn and propagates rejection', async () => {
  let saved: KeeperHandle | undefined;
  const link = await stdio.openLocalLink({
    async beforeKeeperStart(handle) {
      saved = handle;
      await Bun.sleep(100);
      expect(existsSync(handle.address)).toBe(false);
      throw new Error('storage failed');
    },
  });
  try {
    await expect(link.launch(command)).rejects.toThrow('storage failed');
    assert(saved);
    await expect(link.attach?.(saved)).rejects.toMatchObject({
      gone: true,
    });
    await stdio.stopKeeper(saved);
    expect(existsSync(log(saved))).toBe(false);
  } finally {
    await link.close();
  }
});

it.skipIf(process.platform === 'win32').each([
  'recorded',
  'before spawn',
  'spawned',
  'configured',
  'ready',
  'connected',
  'welcomed',
])('recovers after SIGKILL at %s', async (phase) => {
  const dir = mkdtempSync(join(tmpdir(), 'launch-'));
  try {
    const record = join(dir, 'record');
    const host = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'fixtures/keeper-launch-host.ts'),
        record,
        phase,
      ],
      {
        stderr: 'inherit',
      },
    );
    await host.exited;
    expect(host.signalCode).toBe('SIGKILL');
    const handle: KeeperHandle = JSON.parse(readFileSync(record, 'utf8'));
    const result = await stdio.stopKeeper(handle);
    if (phase === 'recorded' || phase === 'before spawn' || phase === 'spawned') {
      expect(result).toBe('not_running');
    }
    if (existsSync(`${record}.pid`)) {
      const pid = Number(readFileSync(`${record}.pid`, 'utf8'));
      // The keeper may still be reading config when stop finds no socket.
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        await Bun.sleep(20);
      }
      expect(() => process.kill(pid, 0)).toThrow();
    }
    expect(existsSync(handle.address)).toBe(false);
    expect(existsSync(log(handle))).toBe(false);
    expect(await stdio.stopKeeper(handle)).toBe('not_running');
  } finally {
    rmSync(dir, {
      recursive: true,
      force: true,
    });
  }
});

it.skipIf(process.platform === 'win32').each([
  true,
  false,
])('detached stderr logging %p', async (enabled) => {
  let saved: KeeperHandle | undefined;
  const link = await stdio.openLocalLink({
    beforeKeeperStart(handle) {
      saved = handle;
    },
    logDetachedStderr: enabled ? undefined : false,
  });
  try {
    const transport = await link.launch({
      ...command,
      args: [
        '-e',
        "setInterval(()=>console.error('private-text'),30)",
      ],
    });
    expect(transport.reattach).toEqual(saved);
    assert(saved);
    await transport.detach?.();
    await Bun.sleep(250);
    expect(readFileSync(log(saved), 'utf8').includes('private-text')).toBe(enabled);
    await stdio.stopKeeper(saved);
    expect(existsSync(saved.address)).toBe(false);
    expect(existsSync(log(saved))).toBe(false);
    await stdio.stopKeeper(saved);
  } finally {
    await link.close();
    if (saved) {
      await stdio.stopKeeper(saved);
    }
  }
});

it.skipIf(process.platform === 'win32')(
  'stops an empty keeper and rejects a mismatched token without touching it',
  async () => {
    let saved: KeeperHandle | undefined;
    const link = await stdio.openLocalLink({
      beforeKeeperStart(handle) {
        saved = handle;
      },
    });
    try {
      await link.reach({
        serverName: 'test',
        headers: [],
        url: 'http://127.0.0.1:12345/test',
      });
      assert(saved);
      await expect(
        stdio.stopKeeper({
          ...saved,
          token: 'wrong',
        }),
      ).resolves.toBe('unknown');
      expect(existsSync(saved.address)).toBe(true);
      await stdio.stopKeeper(saved);
      expect(existsSync(saved.address)).toBe(false);
      expect(existsSync(log(saved))).toBe(false);
    } finally {
      await link.close();
    }
  },
);

it.skipIf(process.platform === 'win32')(
  'cleans a naturally exited keeper without trusting a saved PID',
  async () => {
    let saved: KeeperHandle | undefined;
    const link = await stdio.openLocalLink({
      beforeKeeperStart(handle) {
        saved = handle;
      },
    });
    const unrelated = Bun.spawn([
      process.execPath,
      ...command.args,
    ]);
    try {
      const transport = await link.launch({
        ...command,
        args: [
          '-e',
          'process.exit(0)',
        ],
      });
      await transport.readable.getReader().read();
      assert(saved);
      const result = await stdio.stopKeeper({
        ...saved,
        pid: unrelated.pid,
      });
      expect(result).toBe('not_running');
      expect(existsSync(saved.address)).toBe(false);
      expect(existsSync(log(saved))).toBe(false);
      expect(unrelated.exitCode).toBeNull();
    } finally {
      unrelated.kill();
      await unrelated.exited;
      await link.close();
    }
  },
);
