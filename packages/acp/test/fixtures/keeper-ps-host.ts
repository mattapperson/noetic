/**
 * Keeper entry fixture that intercepts `/bin/ps` (both sync and async calls)
 * to simulate slow or failing process listings on a busy host.
 */

import { mock } from 'bun:test';
import childProcess from 'node:child_process';

const [mode] = process.argv.slice(2);
const realExecFileSync = childProcess.execFileSync;
const realExecFile = childProcess.execFile;
let calls = 0;

function isPs(file: string): boolean {
  return file === '/bin/ps' || file.endsWith('/ps');
}

function makeError(code: string, message: string): Error {
  return Object.assign(new Error(message), {
    code,
  });
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

mock.module('node:child_process', () => ({
  ...childProcess,
  execFileSync(
    file: string,
    args?: readonly string[],
    options?: Parameters<typeof realExecFileSync>[2],
  ) {
    if (!isPs(file)) {
      return realExecFileSync(file, args, options);
    }
    calls += 1;
    const timeout =
      typeof options === 'object' && options !== null && 'timeout' in options
        ? Number(options.timeout)
        : undefined;
    if (mode === 'slow' && calls === 1) {
      if (timeout !== undefined && timeout < 1300) {
        sleepSync(timeout);
        throw makeError('ETIMEDOUT', 'ps timed out');
      }
      sleepSync(1300);
    } else if (mode === 'fail-once' && calls === 1) {
      throw makeError('EAGAIN', 'ps failed transiently');
    } else if (mode === 'second-ps-fails' && calls >= 2) {
      throw makeError('EAGAIN', 'second ps failed');
    }
    return realExecFileSync(file, args, options);
  },
  execFile(
    file: string,
    args?: readonly string[] | ExecFileCallback,
    options?: Record<string, unknown> | ExecFileCallback,
    callback?: ExecFileCallback,
  ) {
    if (!isPs(file)) {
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
    const argList = Array.isArray(args) ? args : [];
    const rawTimeout = opts ? Reflect.get(opts, 'timeout') : undefined;
    const timeout = typeof rawTimeout === 'number' ? rawTimeout : undefined;
    calls += 1;
    const call = calls;
    if (mode === 'fail-once' && call === 1) {
      queueMicrotask(() => cb?.(makeError('EAGAIN', 'ps failed transiently'), '', ''));
      return {
        pid: undefined,
      };
    }
    if (mode === 'second-ps-fails' && call >= 2) {
      queueMicrotask(() => cb?.(makeError('EAGAIN', 'second ps failed'), '', ''));
      return {
        pid: undefined,
      };
    }
    if (mode === 'slow' && call === 1) {
      if (timeout !== undefined && timeout < 1300) {
        setTimeout(() => cb?.(makeError('ETIMEDOUT', 'ps timed out'), '', ''), timeout);
        return {
          pid: undefined,
        };
      }
      setTimeout(() => {
        Reflect.apply(realExecFile, childProcess, [
          file,
          argList,
          opts,
          cb,
        ]);
      }, 1300);
      return {
        pid: undefined,
      };
    }
    return Reflect.apply(realExecFile, childProcess, [
      file,
      argList,
      opts,
      cb,
    ]);
  },
}));

await import('../../src/keeper/main');
