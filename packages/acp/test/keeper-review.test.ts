import { expect, it } from 'bun:test';
import assert from 'node:assert';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KeeperHandle } from '../src/stdio';
import * as stdio from '../src/stdio';

const posix = it.skipIf(process.platform === 'win32');
const idle = {
  command: process.execPath,
  args: [
    '-e',
    'setInterval(()=>{},1000)',
  ],
};
function clean(dir: string): void {
  rmSync(dir, {
    recursive: true,
    force: true,
  });
}

it.each([
  'natural',
  'detached',
])('stops a surviving child on %s exit', async (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'keeper-'));
  const link = await stdio.openLocalLink({
    keeperDirectory: dir,
    beforeKeeperStart() {},
  });
  let pid: number | undefined;
  try {
    const agent = await link.launch({
      command: process.execPath,
      args: [
        '-e',
        `
 const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:${mode === 'detached'},stdio:'ignore'});
 console.log(JSON.stringify({jsonrpc:'2.0',method:'_test/ready',params:{pid:child.pid}}));
 ${mode === 'natural' ? 'setTimeout(()=>process.exit(0),100)' : 'setInterval(()=>{},1000)'}
 `,
      ],
    });
    const reader = agent.readable.getReader();
    pid = JSON.parse(new TextDecoder().decode((await reader.read()).value)).params.pid;
    assert(agent.reattach && pid);
    if (mode === 'natural') {
      await reader.read();
    }
    const result = await stdio.stopKeeper(agent.reattach);
    const childPid = pid;
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(result).toBe(mode === 'natural' ? 'not_running' : 'stopped');
  } finally {
    await link.close();
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    clean(dir);
  }
}, 12000);

posix.each([
  'abort',
  'close',
])('interrupts a blocked save on %s', async (mode) => {
  const dir = mkdtempSync('/tmp/keeper-');
  const abort = new AbortController();
  const started = Promise.withResolvers<KeeperHandle>();
  const save = Promise.withResolvers<void>();
  const link = await stdio.openLocalLink(
    {
      keeperDirectory: dir,
      beforeKeeperStart(handle) {
        started.resolve(handle);
        return save.promise;
      },
    },
    {
      signal: abort.signal,
    },
  );
  const launch = link.launch(idle).then(
    () => false,
    () => true,
  );
  const handle = await started.promise;
  if (mode === 'abort') {
    abort.abort();
  }
  const closing = mode === 'close' ? link.close() : Promise.resolve();
  try {
    expect(
      await Promise.race([
        Promise.all([
          launch,
          closing,
        ]).then(([failed]) => failed),
        Bun.sleep(500).then(() => false),
      ]),
    ).toBe(true);
    expect(await stdio.stopKeeper(handle)).toBe('not_running');
  } finally {
    save.resolve();
    await launch;
    await link.close();
    clean(dir);
  }
});

posix.each([
  'reject',
  'retry',
  'retire',
  'legacy',
  'plant',
  'short',
])(
  'recorded launch %s',
  async (mode) => {
    const dir = mkdtempSync('/tmp/keeper-');
    const handles: KeeperHandle[] = [];
    const link = await stdio.openLocalLink({
      keeperDirectory: dir,
      beforeKeeperStart(handle) {
        handles.push(handle);
        if (
          [
            'reject',
            'retry',
          ].includes(mode) &&
          handles.length === 1
        ) {
          throw new Error('save failed');
        }
      },
    });
    try {
      if (mode === 'reject' || mode === 'retry') {
        await expect(link.launch(idle)).rejects.toThrow('save failed');
        if (mode === 'reject') {
          expect(await stdio.stopKeeper(handles[0])).toBe('not_running');
          return;
        }
      }
      await link.launch(idle);
      const h = handles.at(-1);
      assert(h);
      if (mode === 'retry') {
        expect(handles).toHaveLength(2);
      }
      if (mode === 'legacy') {
        expect(
          await stdio.stopKeeper({
            ...h,
            address: join(dir, '123456789abc.sock'),
          }),
        ).toBe('unknown');
      }
      if (mode === 'short') {
        expect(h.address.length - dir.length).toBe(18);
      }
      if (mode === 'plant') {
        writeFileSync(h.address.replace(/\.sock$/, '.log.done'), '');
        expect(await stdio.stopKeeper(h)).not.toBe('not_running');
      }
      if (mode === 'retire') {
        expect(await stdio.stopKeeper(h)).toBe('stopped');
        expect(stdio.forgetKeeper(h)).toBe(true);
        expect(readdirSync(dir)).toEqual([]);
        expect(await stdio.stopKeeper(h)).toBe('unknown');
      }
    } finally {
      await link.close();
      clean(dir);
    }
  },
  12000,
);
