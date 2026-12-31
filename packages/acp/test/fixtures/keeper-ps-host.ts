/**
 * Keeper entry fixture that intercepts `/bin/ps` (`execFile`) to simulate
 * slow or failing process listings on a busy host.
 */

import { mock } from 'bun:test';
import childProcess from 'node:child_process';

const [mode] = process.argv.slice(2);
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

type ExecFileCallback = (error: Error | null, stdout: string, stderr: string) => void;

mock.module('node:child_process', () => ({
  ...childProcess,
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

    // Call 1 is the background launch snapshot; calls 2+ occur during shutdown.
    if (mode === 'fail-once' && call === 2) {
      queueMicrotask(() => cb?.(makeError('EAGAIN', 'ps failed transiently'), '', ''));
      return {};
    }
    if (mode === 'shutdown-ps-fails' && call >= 2) {
      queueMicrotask(() => cb?.(makeError('EAGAIN', 'shutdown ps failed'), '', ''));
      return {};
    }
    if (mode === 'second-ps-fails' && call >= 3) {
      queueMicrotask(() => cb?.(makeError('EAGAIN', 'second ps failed'), '', ''));
      return {};
    }
    const delayMs =
      mode === 'slow' && call === 2
        ? 1300
        : mode === 'slow-shutdown' && (call === 2 || call === 3)
          ? 2000
          : 0;
    if (delayMs > 0) {
      if (timeout !== undefined && timeout < delayMs) {
        setTimeout(() => cb?.(makeError('ETIMEDOUT', 'ps timed out'), '', ''), timeout);
        return {};
      }
      setTimeout(() => {
        Reflect.apply(realExecFile, childProcess, [
          file,
          argList,
          opts,
          cb,
        ]);
      }, delayMs);
      return {};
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
