import { expect, it } from 'bun:test';
import assert from 'node:assert';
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
import { allProcessesGone, descendants, parseLinuxProcStat } from '../src/keeper/descendants';
import type { KeeperHandle } from '../src/stdio';
import { forgetKeeper, openLocalLink, stopKeeper } from '../src/stdio';

const posix = it.skipIf(process.platform === 'win32');
const PS_HOST = fileURLToPath(new URL('./fixtures/keeper-ps-host.ts', import.meta.url));
const bridge = {
  serverName: 'test',
  url: 'http://localhost:1234/test',
  headers: [],
};

async function waitForFile(path: string, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < until) {
    await Bun.sleep(15);
  }
}

async function waitUntilGone(pid: number, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      process.kill(pid, 0);
      await Bun.sleep(20);
    } catch {
      return;
    }
  }
}

async function launchRecorded(opts: {
  psMode?: string;
  withDetachedChild?: boolean;
  ignoreTerm?: boolean;
  waitProcs?: boolean;
}) {
  const root = mkdtempSync('/tmp/keeper-');
  const dir = join(root, 'private');
  let saved: KeeperHandle | undefined;
  const host = await openLocalLink({
    keeper: opts.psMode
      ? {
          args: [
            PS_HOST,
            opts.psMode,
          ],
        }
      : true,
    keeperDirectory: dir,
    beforeKeeperStart(handle) {
      saved = handle;
    },
  });
  const script = [
    opts.ignoreTerm ? "process.on('SIGTERM', () => {});" : '',
    opts.withDetachedChild
      ? "const child = require('node:child_process').spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore' });"
      : '',
    `console.log(JSON.stringify({ jsonrpc: '2.0', method: '_test/ready', params: [process.ppid, process.pid, ${opts.withDetachedChild ? 'child.pid' : 'null'}] }));`,
    'setInterval(() => {}, 1000);',
  ].join('');
  const transport = await host.launch({
    command: process.execPath,
    args: [
      '-e',
      script,
    ],
  });
  const { value } = await transport.readable.getReader().read();
  const [keeper, pid, childPid] = JSON.parse(new TextDecoder().decode(value)).params;
  assert(
    saved &&
      typeof keeper === 'number' &&
      typeof pid === 'number' &&
      (typeof childPid === 'number' || childPid === null),
  );
  const procsPath = saved.address.replace(/\.sock$/, '.log.procs');
  if (opts.waitProcs) {
    await waitForFile(procsPath);
  }
  await transport.detach?.();
  return {
    root,
    dir,
    host,
    saved,
    keeper,
    pid,
    childPid: childPid ?? undefined,
    procsPath,
  };
}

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
    const run = await launchRecorded({
      waitProcs: mode === 'kill',
    });
    let livePid: number | undefined = run.pid;
    try {
      expect(run.saved.address.startsWith(`${run.dir}/`)).toBe(true);
      expect(statSync(run.dir).mode & 0o777).toBe(0o700);
      if (mode === 'stop') {
        const other = await openLocalLink();
        try {
          const attached = await other.attach?.(run.saved);
          assert(attached);
          await attached.detach?.();
          expect(await stopKeeper(run.saved)).toBe('stopped');
          expect(await stopKeeper(run.saved)).toBe('not_running');
          expect(existsSync(run.saved.address)).toBe(false);
        } finally {
          await other.close();
        }
      } else if (mode === 'kill') {
        expect(statSync(run.procsPath).mode & 0o777).toBe(0o600);
        expect(readFileSync(run.procsPath, 'utf8').includes(run.saved.token)).toBe(false);
        process.kill(run.keeper, 'SIGKILL');
        await waitUntilGone(run.keeper);
        // Agent is still running: stopKeeper must answer unknown and never signal it.
        expect(await stopKeeper(run.saved)).toBe('unknown');
        expect(process.kill(run.pid, 0)).toBe(true);
        // Once the agent exits, stopKeeper proves absence from the launch record.
        process.kill(run.pid, 'SIGKILL');
        await waitUntilGone(run.pid);
        livePid = undefined;
        expect(await stopKeeper(run.saved)).toBe('not_running');
        expect(existsSync(run.saved.address)).toBe(false);
        expect(forgetKeeper(run.saved)).toBe(true);
        expect(readdirSync(run.dir)).toEqual([]);
      } else {
        if (mode === 'unlink') {
          unlinkSync(run.saved.address);
        }
        if (mode === 'freeze') {
          process.kill(run.keeper, 'SIGSTOP');
        }
        const start = Date.now();
        expect(await stopKeeper(run.saved)).toBe('unknown');
        expect(Date.now() - start).toBeLessThan(7500);
        expect(process.kill(run.pid, 0)).toBe(true);
      }
    } finally {
      if (mode === 'freeze') {
        process.kill(run.keeper, 'SIGCONT');
      }
      if (livePid && mode !== 'stop') {
        try {
          process.kill(livePid, 'SIGKILL');
        } catch {}
      }
      await run.host.close();
      await stopKeeper(run.saved);
      rmSync(run.root, {
        recursive: true,
        force: true,
      });
    }
  },
  18000,
);

posix(
  'refuses to unlink a non-socket file at a recorded keeper address',
  async () => {
    const run = await launchRecorded({});
    try {
      expect(await stopKeeper(run.saved)).toBe('stopped');
      writeFileSync(run.saved.address, 'not-a-socket');
      expect(await stopKeeper(run.saved)).toBe('not_running');
      expect(existsSync(run.saved.address)).toBe(true);
      expect(forgetKeeper(run.saved)).toBe(true);
      expect(await stopKeeper(run.saved)).toBe('unknown');
      expect(existsSync(run.saved.address)).toBe(true);
    } finally {
      await run.host.close();
      rmSync(run.root, {
        recursive: true,
        force: true,
      });
    }
  },
  15000,
);

posix.each([
  'slow',
  'fail-once',
  'exit-during-ps',
])(
  'confirms shutdown within 5s when ps is %s',
  async (mode) => {
    const run = await launchRecorded({
      psMode: mode,
      waitProcs: true,
    });
    try {
      expect(await stopKeeper(run.saved)).toBe('stopped');
      expect(await stopKeeper(run.saved)).toBe('not_running');
      expect(forgetKeeper(run.saved)).toBe(true);
      expect(readdirSync(run.dir)).toEqual([]);
    } finally {
      await run.host.close();
      rmSync(run.root, {
        recursive: true,
        force: true,
      });
    }
  },
  15000,
);

posix(
  'drops launch evidence when shutdown listings fail with a detached child, and recovers after a 5s timeout',
  async () => {
    // Part 1: every shutdown ps fails while a detached child runs -> drop launch .procs, stay unknown.
    const failed = await launchRecorded({
      psMode: 'shutdown-ps-fails',
      withDetachedChild: true,
      waitProcs: true,
    });
    try {
      assert(failed.childPid);
      expect(await stopKeeper(failed.saved)).toBe('unknown');
      await waitUntilGone(failed.keeper);
      await waitUntilGone(failed.pid);
      expect(existsSync(failed.procsPath)).toBe(false);
      expect(await stopKeeper(failed.saved)).toBe('unknown');
      expect(process.kill(failed.childPid, 0)).toBe(true);
    } finally {
      if (failed.childPid) {
        try {
          process.kill(failed.childPid, 'SIGKILL');
        } catch {}
      }
      await failed.host.close();
      rmSync(failed.root, {
        recursive: true,
        force: true,
      });
    }

    // Part 2: keeper shutdown outlasts the 5s client wait, finishes, and next call confirms.
    const slow = await launchRecorded({
      psMode: 'slow-shutdown',
      withDetachedChild: true,
      ignoreTerm: true,
      waitProcs: true,
    });
    let slowChild = slow.childPid;
    try {
      assert(slowChild);
      expect(await stopKeeper(slow.saved)).toBe('unknown');
      await waitUntilGone(slow.keeper, 8000);
      expect(await stopKeeper(slow.saved)).toBe('not_running');
      const pidToCheck = slowChild;
      slowChild = undefined;
      expect(() => process.kill(pidToCheck, 0)).toThrow();
      expect(forgetKeeper(slow.saved)).toBe(true);
      expect(readdirSync(slow.dir)).toEqual([]);
    } finally {
      if (slowChild) {
        try {
          process.kill(slowChild, 'SIGKILL');
        } catch {}
      }
      await slow.host.close();
      rmSync(slow.root, {
        recursive: true,
        force: true,
      });
    }
  },
  25000,
);

posix(
  'confirms an unconfirmed stop later once recorded descendants are gone, and refuses while alive or damaged',
  async () => {
    const run = await launchRecorded({
      psMode: 'second-ps-fails',
      withDetachedChild: true,
      waitProcs: true,
    });
    let liveChild = run.childPid;
    try {
      assert(liveChild);
      expect(await stopKeeper(run.saved)).toBe('unknown');
      await waitUntilGone(run.keeper);

      expect(existsSync(run.procsPath)).toBe(true);
      expect(statSync(run.procsPath).mode & 0o777).toBe(0o600);
      const rawProcs = readFileSync(run.procsPath, 'utf8');
      expect(rawProcs.includes(run.saved.token)).toBe(false);

      // While the detached child is still running, stopKeeper must answer unknown and never signal it.
      expect(await stopKeeper(run.saved)).toBe('unknown');
      expect(process.kill(liveChild, 0)).toBe(true);

      process.kill(liveChild, 'SIGKILL');
      await waitUntilGone(liveChild);
      liveChild = undefined;

      // Damaged JSON or symlinked evidence keeps the answer unknown even after exit.
      writeFileSync(run.procsPath, '{not-json', {
        mode: 0o600,
      });
      expect(await stopKeeper(run.saved)).toBe('unknown');

      const otherFile = join(run.root, 'target.json');
      writeFileSync(otherFile, rawProcs, {
        mode: 0o600,
      });
      unlinkSync(run.procsPath);
      symlinkSync(otherFile, run.procsPath);
      expect(await stopKeeper(run.saved)).toBe('unknown');

      // Restore valid regular file: concurrent stopKeeper calls now confirm not_running.
      unlinkSync(run.procsPath);
      writeFileSync(run.procsPath, rawProcs, {
        mode: 0o600,
      });
      expect(
        await Promise.all([
          stopKeeper(run.saved),
          stopKeeper(run.saved),
        ]),
      ).toEqual([
        'not_running',
        'not_running',
      ]);
      expect(existsSync(run.procsPath)).toBe(false);

      // forgetKeeper removes any lingering .procs file alongside .done too.
      writeFileSync(run.procsPath, rawProcs, {
        mode: 0o600,
      });
      expect(forgetKeeper(run.saved)).toBe(true);
      expect(readdirSync(run.dir)).toEqual([]);
    } finally {
      if (liveChild) {
        try {
          process.kill(liveChild, 'SIGKILL');
        } catch {}
      }
      await run.host.close();
      rmSync(run.root, {
        recursive: true,
        force: true,
      });
    }
  },
  25000,
);

it('evaluates process-identity evidence across PID reuse, Linux /proc stat, and Windows rows', () => {
  const toMap = (entries: ProcessRow[]) =>
    new Map(
      entries.map((entry) => [
        entry.pid,
        entry,
      ]),
    );

  // Linux /proc/<pid>/stat parsing (including spaces and parentheses in comm).
  const statLine =
    '4242 (node (worker) 1) S 100 4242 4242 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 987654 12345 100';
  expect(parseLinuxProcStat(statLine, 'boot-a')).toEqual({
    pid: 4242,
    parent: 100,
    group: 4242,
    started: 'boot-a:987654',
  });

  // POSIX: keeper/descendant/orphaned group member keep it alive; reused leader proves old group gone.
  const posixEvidence = {
    keeper: {
      pid: 100,
      started: 'T0',
    },
    group: 200,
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
  expect(
    allProcessesGone(
      posixEvidence,
      toMap([
        {
          pid: 100,
          parent: 1,
          group: 100,
          started: 'T0',
        },
      ]),
    ),
  ).toBe(false);
  expect(
    allProcessesGone(
      posixEvidence,
      toMap([
        {
          pid: 201,
          parent: 1,
          group: 201,
          started: 'T2',
        },
      ]),
    ),
  ).toBe(false);
  expect(
    allProcessesGone(
      posixEvidence,
      toMap([
        {
          pid: 202,
          parent: 1,
          group: 200,
          started: 'T3',
        },
      ]),
    ),
  ).toBe(false);
  expect(
    allProcessesGone(
      posixEvidence,
      toMap([
        {
          pid: 100,
          parent: 1,
          group: 100,
          started: 'T9',
        },
        {
          pid: 200,
          parent: 1,
          group: 200,
          started: 'T9',
        },
        {
          pid: 201,
          parent: 1,
          group: 201,
          started: 'T9',
        },
      ]),
    ),
  ).toBe(true);

  // Windows: parent PID reuse filters older processes, and evidence checks exact start timestamps.
  const winRows = toMap([
    {
      pid: 10,
      parent: 1,
      group: 0,
      started: '1000',
    },
    {
      pid: 11,
      parent: 10,
      group: 0,
      started: '900',
    },
    {
      pid: 12,
      parent: 10,
      group: 0,
      started: '1050',
    },
    {
      pid: 13,
      parent: 12,
      group: 0,
      started: '1060',
    },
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
    keeper: {
      pid: 5,
      started: '999',
    },
    group: null,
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
      toMap([
        {
          pid: 12,
          parent: 10,
          group: 0,
          started: '1050',
        },
      ]),
    ),
  ).toBe(false);
  expect(
    allProcessesGone(
      winEvidence,
      toMap([
        {
          pid: 12,
          parent: 1,
          group: 0,
          started: '2000',
        },
      ]),
    ),
  ).toBe(true);
});
