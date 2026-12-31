/**
 * Keeper entry fixture that intercepts the process listing (`/bin/ps`, or
 * `/proc` on Linux) to simulate slow, failing, or racing listings on a busy host.
 */

import { mock } from 'bun:test';
import childProcess from 'node:child_process';
import fs from 'node:fs/promises';

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

const [mode] = process.argv.slice(2);
const realExecFile = childProcess.execFile;
const realReaddir = fs.readdir;
const realReadFile = fs.readFile;
let calls = 0;

function makeError(code: string, message: string): Error {
  return Object.assign(new Error(message), {
    code,
  });
}

function shouldFail(call: number): boolean {
  return (
    (mode === 'fail-once' && call === 2) ||
    (mode === 'shutdown-ps-fails' && call >= 2) ||
    (mode === 'second-ps-fails' && call >= 3)
  );
}

function delayFor(call: number): number {
  if (mode === 'slow' && call === 2) {
    return 1300;
  }
  return mode === 'slow-shutdown' && (call === 2 || call === 3) ? 2000 : 0;
}

async function killAndReap(pid: number): Promise<void> {
  try {
    process.kill(pid, 'SIGKILL');
    while (process.kill(pid, 0)) {
      await Bun.sleep(10);
    }
  } catch {}
}

function killAgentAndDeliver(stdout: string, stderr: string, cb?: ExecFileCallback): void {
  const agentLine = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+/))
    .find((m) => m && Number(m[2]) === process.pid && Number(m[1]) === Number(m[3]));
  const done = agentLine ? killAndReap(Number(agentLine[1])) : Promise.resolve();
  void done.then(() => cb?.(null, stdout, stderr));
}

/** Linux: the agent is this keeper's child that leads its own process group. */
async function killAgentInProc(names: string[]): Promise<void> {
  for (const name of names.filter((entry) => /^\d+$/.test(entry))) {
    const stat = await realReadFile(`/proc/${name}/stat`, 'utf8').catch(() => '');
    const [, parent, group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(parent) === process.pid && group === name) {
      await killAndReap(Number(name));
    }
  }
}

async function interceptProc(): Promise<string[]> {
  calls += 1;
  const call = calls;
  if (shouldFail(call)) {
    throw makeError('EAGAIN', 'proc failed');
  }
  await Bun.sleep(delayFor(call));
  const names = await realReaddir('/proc');
  if (mode === 'exit-during-ps' && call === 2) {
    await killAgentInProc(names);
  }
  return names;
}

function interceptPs(params: {
  file: string;
  args: readonly string[];
  opts: Record<string, unknown> | undefined;
  cb: ExecFileCallback | undefined;
}) {
  const { file, args, opts, cb } = params;
  calls += 1;
  const call = calls;
  if (shouldFail(call)) {
    queueMicrotask(() => cb?.(makeError('EAGAIN', 'ps failed'), '', ''));
    return {};
  }
  if (mode === 'exit-during-ps' && call === 2) {
    return Reflect.apply(realExecFile, childProcess, [
      file,
      args,
      opts,
      (error: Error | null, stdout: string, stderr: string) =>
        error ? cb?.(error, stdout, stderr) : killAgentAndDeliver(stdout, stderr, cb),
    ]);
  }
  const delayMs = delayFor(call);
  if (delayMs > 0) {
    const rawTimeout = opts ? Reflect.get(opts, 'timeout') : undefined;
    const timeout = typeof rawTimeout === 'number' ? rawTimeout : undefined;
    if (timeout !== undefined && timeout < delayMs) {
      setTimeout(() => cb?.(makeError('ETIMEDOUT', 'ps timed out'), '', ''), timeout);
      return {};
    }
    setTimeout(() => {
      Reflect.apply(realExecFile, childProcess, [
        file,
        args,
        opts,
        cb,
      ]);
    }, delayMs);
    return {};
  }
  return Reflect.apply(realExecFile, childProcess, [
    file,
    args,
    opts,
    cb,
  ]);
}

mock.module('node:child_process', () => ({
  ...childProcess,
  execFile(
    file: string,
    args?: readonly string[] | ExecFileCallback,
    options?: Record<string, unknown> | ExecFileCallback,
    callback?: ExecFileCallback,
  ) {
    if (file !== '/bin/ps' && !file.endsWith('/ps')) {
      return Reflect.apply(realExecFile, childProcess, [
        file,
        args,
        options,
        callback,
      ]);
    }
    const cb =
      typeof args === 'function' ? args : typeof options === 'function' ? options : callback;
    const opts = typeof options === 'object' && options !== null ? options : undefined;
    return interceptPs({
      file,
      args: Array.isArray(args) ? args : [],
      opts,
      cb,
    });
  },
}));

mock.module('node:fs/promises', () => ({
  ...fs,
  readdir: (path: string) => (path === '/proc' ? interceptProc() : realReaddir(path)),
}));

await import('../../src/keeper/main');
