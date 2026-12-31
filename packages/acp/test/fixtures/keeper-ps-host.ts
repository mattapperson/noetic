/**
 * Keeper entry fixture that intercepts `/bin/ps` (`execFile`) to simulate
 * slow, failing, or racing process listings on a busy host.
 */

import { mock } from 'bun:test';
import childProcess from 'node:child_process';

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

const [mode] = process.argv.slice(2);
const realExecFile = childProcess.execFile;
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

function killAgentAndDeliver(stdout: string, stderr: string, cb?: ExecFileCallback): void {
  const agentLine = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+/))
    .find((m) => m && Number(m[2]) === process.pid && Number(m[1]) === Number(m[3]));
  const agentPid = agentLine ? Number(agentLine[1]) : undefined;
  if (!agentPid) {
    cb?.(null, stdout, stderr);
    return;
  }
  try {
    process.kill(agentPid, 'SIGKILL');
  } catch {}
  const timer = setInterval(() => {
    try {
      process.kill(agentPid, 0);
    } catch {
      clearInterval(timer);
      cb?.(null, stdout, stderr);
    }
  }, 10);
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

await import('../../src/keeper/main');
