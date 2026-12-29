import { expect, it } from 'bun:test';
import assert from 'node:assert';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { KeeperHandle } from '../src/stdio';
import { forgetKeeper, openLocalLink, stopKeeper } from '../src/stdio';

const posix = it.skipIf(process.platform === 'win32');
const bridge = {
  serverName: 'test',
  url: 'http://localhost:1234/test',
  headers: [],
};

posix.each([
  'long',
  'writable',
  'symlink',
])('rejects a %s keeper directory before spawn', async (kind) => {
  const root = mkdtempSync('/tmp/keeper-');
  let recorded = false;
  const dir =
    kind === 'long' ? join(root, 'é'.repeat(50)) : kind === 'symlink' ? join(root, 'link') : root;
  if (kind === 'writable') {
    chmodSync(root, 0o777);
  }
  if (kind === 'symlink') {
    symlinkSync(root, dir);
  }
  const host = await openLocalLink({
    keeperDirectory: dir,
    beforeKeeperStart() {
      recorded = true;
    },
  });
  try {
    await expect(host.reach(bridge)).rejects.toThrow(
      kind === 'long' ? /socket.*bytes/i : /private/i,
    );
    expect(recorded).toBe(false);
  } finally {
    await host.close();
    rmSync(root, {
      recursive: true,
      force: true,
    });
  }
});

posix('stopping a recorded but unstarted launch prevents later spawn', async () => {
  const root = mkdtempSync('/tmp/keeper-');
  let result: unknown;
  const host = await openLocalLink({
    keeperDirectory: root,
    async beforeKeeperStart(handle) {
      result = await stopKeeper(handle);
    },
  });
  try {
    await expect(host.reach(bridge)).rejects.toThrow();
    expect(result).toBe('not_running');
  } finally {
    await host.close();
    rmSync(root, {
      recursive: true,
      force: true,
    });
  }
});

posix.each([
  'stop',
  'unlink',
  'freeze',
  'kill',
])(
  'reports the evidence after %s',
  async (mode) => {
    const root = mkdtempSync('/tmp/keeper-');
    const dir = join(root, 'private');
    let saved: KeeperHandle | undefined;
    const host = await openLocalLink({
      keeperDirectory: dir,
      beforeKeeperStart(handle) {
        saved = handle;
      },
    });
    let keeper: number | undefined;
    let pid: number | undefined;
    try {
      const transport = await host.launch({
        command: process.execPath,
        args: [
          '-e',
          "console.log(JSON.stringify({jsonrpc:'2.0',method:'_test/ready',params:[process.ppid,process.pid]}));setInterval(()=>{},1000)",
        ],
      });
      const { value } = await transport.readable.getReader().read();
      [keeper, pid] = JSON.parse(new TextDecoder().decode(value)).params;
      assert(saved && keeper && pid);
      await transport.detach?.();
      expect(saved.address.startsWith(`${dir}/`)).toBe(true);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      if (mode === 'stop') {
        const other = await openLocalLink();
        try {
          const attached = await other.attach?.(saved);
          assert(attached);
          await attached.detach?.();
          expect(await stopKeeper(saved)).toBe('stopped');
          expect(await stopKeeper(saved)).toBe('not_running');
          expect(existsSync(saved.address)).toBe(false);
        } finally {
          await other.close();
        }
      } else if (mode === 'kill') {
        process.kill(keeper, 'SIGKILL');
        await Bun.sleep(50);
        expect(existsSync(saved.address)).toBe(true);
        const start = Date.now();
        expect(await stopKeeper(saved)).toBe('not_running');
        expect(Date.now() - start).toBeLessThan(2000);
        expect(existsSync(saved.address)).toBe(false);
        expect(await stopKeeper(saved)).toBe('not_running');
        expect(forgetKeeper(saved)).toBe(true);
        expect(readdirSync(dir)).toEqual([]);
      } else {
        if (mode === 'unlink') {
          unlinkSync(saved.address);
        }
        if (mode === 'freeze') {
          process.kill(keeper, 'SIGSTOP');
        }
        const start = Date.now();
        expect(await stopKeeper(saved)).toBe('unknown');
        expect(Date.now() - start).toBeLessThan(7500);
        expect(process.kill(pid, 0)).toBe(true);
      }
    } finally {
      if (keeper && mode === 'freeze') {
        process.kill(keeper, 'SIGCONT');
      }
      if (pid && mode !== 'stop') {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      await host.close();
      if (saved) {
        await stopKeeper(saved);
      }
      rmSync(root, {
        recursive: true,
        force: true,
      });
    }
  },
  18000,
);

posix('refuses to unlink a non-socket file at a recorded keeper address', async () => {
  const root = mkdtempSync('/tmp/keeper-');
  const dir = join(root, 'private');
  let saved: KeeperHandle | undefined;
  const host = await openLocalLink({
    keeperDirectory: dir,
    beforeKeeperStart(handle) {
      saved = handle;
    },
  });
  try {
    const transport = await host.launch({
      command: process.execPath,
      args: [
        '-e',
        'setInterval(()=>{},1000)',
      ],
    });
    assert(saved);
    await transport.detach?.();
    expect(await stopKeeper(saved)).toBe('stopped');
    expect(forgetKeeper(saved)).toBe(true);

    // Plant a plain file at the same socket address — stopKeeper must NOT unlink it.
    writeFileSync(saved.address, 'not-a-socket');
    expect(await stopKeeper(saved)).toBe('unknown');
    expect(existsSync(saved.address)).toBe(true);
  } finally {
    await host.close();
    rmSync(root, {
      recursive: true,
      force: true,
    });
  }
});

posix(
  'concurrent stopKeeper calls on a SIGKILLed keeper both return not_running (never stopped)',
  async () => {
    const root = mkdtempSync('/tmp/keeper-');
    const dir = join(root, 'private');
    let saved: KeeperHandle | undefined;
    let keeper: number | undefined;
    let pid: number | undefined;
    const host = await openLocalLink({
      keeperDirectory: dir,
      beforeKeeperStart(handle) {
        saved = handle;
      },
    });
    try {
      const transport = await host.launch({
        command: process.execPath,
        args: [
          '-e',
          "console.log(JSON.stringify({jsonrpc:'2.0',method:'_test/ready',params:[process.ppid,process.pid]}));setInterval(()=>{},1000)",
        ],
      });
      const { value } = await transport.readable.getReader().read();
      [keeper, pid] = JSON.parse(new TextDecoder().decode(value)).params;
      assert(saved && keeper && pid);
      await transport.detach?.();

      process.kill(keeper, 'SIGKILL');
      await Bun.sleep(50);

      const results = await Promise.all([
        stopKeeper(saved),
        stopKeeper(saved),
      ]);
      expect(results).toEqual([
        'not_running',
        'not_running',
      ]);
      expect(existsSync(saved.address)).toBe(false);
      // Planting a non-socket file while .done still exists must not unlink it on repeat stopKeeper.
      writeFileSync(saved.address, 'not-a-socket');
      expect(await stopKeeper(saved)).toBe('not_running');
      expect(existsSync(saved.address)).toBe(true);
    } finally {
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      await host.close();
      rmSync(root, {
        recursive: true,
        force: true,
      });
    }
  },
);
