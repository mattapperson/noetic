import { expect, it } from 'bun:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProcessRow } from '../src/keeper/descendants';
import { allProcessesGone, descendants, stopAgentTree } from '../src/keeper/descendants';
import { keeperProcsTag } from '../src/keeper/protocol';
import type { KeeperHandle } from '../src/stdio';
import { forgetKeeper, openLocalLink, stopKeeper } from '../src/stdio';

const posix = it.skipIf(process.platform === 'win32');
const PS_HOST = fileURLToPath(new URL('./fixtures/keeper-ps-host.ts', import.meta.url));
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
      } else {
        if (mode === 'unlink') {
          unlinkSync(saved.address);
        }
        if (mode === 'freeze') {
          process.kill(keeper, 'SIGSTOP');
        }
        if (mode === 'kill') {
          process.kill(keeper, 'SIGKILL');
          await Bun.sleep(50);
        }
        const start = Date.now();
        expect(await stopKeeper(saved)).toBe('unknown');
        if (mode === 'kill' || mode === 'unlink') {
          expect(Date.now() - start).toBeLessThan(2000);
        }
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
  30000,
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

    // Planting a non-socket file while .done exists must not unlink it on repeat stopKeeper.
    writeFileSync(saved.address, 'not-a-socket');
    expect(await stopKeeper(saved)).toBe('not_running');
    expect(existsSync(saved.address)).toBe(true);

    expect(forgetKeeper(saved)).toBe(true);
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
  'concurrent stopKeeper calls on a SIGKILLed keeper with a live agent both return unknown',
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
        'unknown',
        'unknown',
      ]);
      expect(process.kill(pid, 0)).toBe(true);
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

posix.each([
  'slow',
  'fail-once',
])(
  'confirms shutdown when ps is %s',
  async (mode) => {
    const root = mkdtempSync('/tmp/keeper-');
    const dir = join(root, 'private');
    let saved: KeeperHandle | undefined;
    const host = await openLocalLink({
      keeper: {
        args: [
          PS_HOST,
          mode,
        ],
      },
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
      expect(await stopKeeper(saved)).toBe('not_running');
      expect(forgetKeeper(saved)).toBe(true);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      await host.close();
      rmSync(root, {
        recursive: true,
        force: true,
      });
    }
  },
  25000,
);

posix(
  'confirms an unconfirmed stop later once recorded processes are gone, and refuses while alive or damaged',
  async () => {
    const root = mkdtempSync('/tmp/keeper-');
    const dir = join(root, 'private');
    let saved: KeeperHandle | undefined;
    let childPid: number | undefined;
    const host = await openLocalLink({
      keeper: {
        args: [
          PS_HOST,
          'second-ps-fails',
        ],
      },
      keeperDirectory: dir,
      beforeKeeperStart(handle) {
        saved = handle;
      },
    });
    try {
      // Spawn a detached child that ignores SIGTERM so it outlives the keeper's unconfirmed stop.
      const transport = await host.launch({
        command: process.execPath,
        args: [
          '-e',
          `
const child = require('node:child_process').spawn(
  process.execPath,
  ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
  { detached: true, stdio: 'ignore' },
);
console.log(JSON.stringify({ jsonrpc: '2.0', method: '_test/ready', params: { childPid: child.pid } }));
setInterval(() => {}, 1000);
`,
        ],
      });
      const { value } = await transport.readable.getReader().read();
      childPid = JSON.parse(new TextDecoder().decode(value)).params.childPid;
      assert(saved && childPid);
      await transport.detach?.();

      // The keeper's second ps (in stopRemaining) fails, so it cannot confirm and exits without .done.
      expect(await stopKeeper(saved)).toBe('unknown');
      // Wait briefly for the keeper process itself to finish exiting.
      await Bun.sleep(100);

      const procsPath = saved.address.replace(/\.sock$/, '.log.procs');
      expect(existsSync(procsPath)).toBe(true);
      expect(statSync(procsPath).mode & 0o777).toBe(0o600);
      const rawProcs = readFileSync(procsPath, 'utf8');
      expect(rawProcs.includes(saved.token)).toBe(false);

      // While the detached child is still running, stopKeeper must answer unknown and never signal it.
      expect(await stopKeeper(saved)).toBe('unknown');
      expect(process.kill(childPid, 0)).toBe(true);

      // Corrupting the evidence must keep the answer unknown even after the child exits.
      process.kill(childPid, 'SIGKILL');
      const waitDead = Date.now() + 3000;
      while (Date.now() < waitDead) {
        try {
          process.kill(childPid, 0);
          await Bun.sleep(20);
        } catch {
          break;
        }
      }
      childPid = undefined;

      writeFileSync(procsPath, '{not-json', {
        mode: 0o600,
      });
      expect(await stopKeeper(saved)).toBe('unknown');

      // World-readable evidence must also be rejected.
      writeFileSync(procsPath, rawProcs, {
        mode: 0o600,
      });
      chmodSync(procsPath, 0o644);
      expect(await stopKeeper(saved)).toBe('unknown');

      // Restore valid mode 0600 evidence: concurrent stopKeeper calls now confirm not_running.
      chmodSync(procsPath, 0o600);
      const results = await Promise.all([
        stopKeeper(saved),
        stopKeeper(saved),
      ]);
      expect(results).toEqual([
        'not_running',
        'not_running',
      ]);
      expect(existsSync(procsPath)).toBe(false);

      // forgetKeeper removes any lingering .procs file alongside .done too.
      writeFileSync(procsPath, rawProcs, {
        mode: 0o600,
      });
      expect(forgetKeeper(saved)).toBe(true);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      if (childPid) {
        try {
          process.kill(childPid, 'SIGKILL');
        } catch {}
      }
      await host.close();
      rmSync(root, {
        recursive: true,
        force: true,
      });
    }
  },
  30000,
);

posix(
  'confirms stopAgentTree when the agent exits while process listing is in flight',
  async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        'setTimeout(() => process.exit(0), 60)',
      ],
      {
        detached: true,
        stdio: 'ignore',
      },
    );
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    const childPid = child.pid;
    assert(childPid);
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));

    const result = await stopAgentTree(child, Date.now(), {
      lister: async () => {
        // Snapshot sees our live agent, then the agent exits and is reaped before lister resolves.
        const rows = new Map<number, ProcessRow>([
          [
            process.pid,
            {
              pid: process.pid,
              parent: process.ppid,
              group: process.pid,
              started: 'Thu Dec 31 00:00:00 2026',
            },
          ],
          [
            childPid,
            {
              pid: childPid,
              parent: process.pid,
              group: childPid,
              started: 'Thu Dec 31 00:00:01 2026',
            },
          ],
        ]);
        await exited;
        return {
          rows,
        };
      },
    });
    expect(result.confirmed).toBe(true);
    expect(result.evidence?.agentStarted).toBe('Thu Dec 31 00:00:01 2026');
  },
);

it('evaluates process-identity evidence accurately across PID reuse, POSIX groups, and Windows rows', () => {
  const token = 'test-token-for-evidence-unit-test';
  const tag = keeperProcsTag(token);
  const row = (entry: ProcessRow): ProcessRow => entry;

  // POSIX: reused leader PID proves old group is gone, while an orphaned member keeps it alive.
  const posixEvidence = {
    version: 1 as const,
    tag,
    platform: 'posix' as const,
    keeper: {
      pid: 100,
      started: 'T0',
    },
    group: 200,
    agentStarted: 'T1',
    processes: [
      {
        pid: 200,
        started: 'T1',
      },
      {
        pid: 201,
        started: 'T2',
      },
    ],
  };
  // Keeper still running -> not gone.
  expect(
    allProcessesGone(
      posixEvidence,
      new Map([
        [
          100,
          row({
            pid: 100,
            parent: 1,
            group: 100,
            started: 'T0',
          }),
        ],
      ]),
    ),
  ).toBe(false);
  // Recorded descendant still running -> not gone.
  expect(
    allProcessesGone(
      posixEvidence,
      new Map([
        [
          201,
          row({
            pid: 201,
            parent: 1,
            group: 201,
            started: 'T2',
          }),
        ],
      ]),
    ),
  ).toBe(false);
  // Unrecorded member still in the agent's process group -> not gone.
  expect(
    allProcessesGone(
      posixEvidence,
      new Map([
        [
          202,
          row({
            pid: 202,
            parent: 1,
            group: 200,
            started: 'T3',
          }),
        ],
      ]),
    ),
  ).toBe(false);
  // PID 200 reused by an unrelated process with a different start time -> old group is gone.
  expect(
    allProcessesGone(
      posixEvidence,
      new Map([
        [
          100,
          row({
            pid: 100,
            parent: 1,
            group: 100,
            started: 'T9',
          }),
        ],
        [
          200,
          row({
            pid: 200,
            parent: 1,
            group: 200,
            started: 'T9',
          }),
        ],
        [
          201,
          row({
            pid: 201,
            parent: 1,
            group: 201,
            started: 'T9',
          }),
        ],
      ]),
    ),
  ).toBe(true);

  // Windows: parent PID reuse filters older processes, and evidence checks exact start timestamps.
  const winRows = new Map<number, ProcessRow>([
    [
      10,
      row({
        pid: 10,
        parent: 1,
        group: 0,
        started: '1000',
      }),
    ],
    [
      11,
      row({
        pid: 11,
        parent: 10,
        group: 0,
        started: '900',
      }),
    ],
    [
      12,
      row({
        pid: 12,
        parent: 10,
        group: 0,
        started: '1050',
      }),
    ],
    [
      13,
      row({
        pid: 13,
        parent: 12,
        group: 0,
        started: '1060',
      }),
    ],
  ]);
  expect(
    descendants({
      root: 10,
      rows: winRows,
      launched: 1000,
      isWindows: true,
    }).map((r) => r.pid),
  ).toEqual([
    12,
    13,
  ]);
  const winEvidence = {
    version: 1 as const,
    tag,
    platform: 'win32' as const,
    keeper: {
      pid: 5,
      started: '999',
    },
    group: null,
    agentStarted: '1000',
    processes: [
      {
        pid: 10,
        started: '1000',
      },
      {
        pid: 12,
        started: '1050',
      },
    ],
  };
  expect(
    allProcessesGone(
      winEvidence,
      new Map([
        [
          12,
          row({
            pid: 12,
            parent: 10,
            group: 0,
            started: '1050',
          }),
        ],
      ]),
    ),
  ).toBe(false);
  expect(
    allProcessesGone(
      winEvidence,
      new Map([
        [
          12,
          row({
            pid: 12,
            parent: 1,
            group: 0,
            started: '2000',
          }),
        ],
      ]),
    ),
  ).toBe(true);
});
