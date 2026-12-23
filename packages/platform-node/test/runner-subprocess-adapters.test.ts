/**
 * The runner adapters against a real runner (`noetic-acp serve`): a `process`
 * request runs there and settles on its exit; one with `stdin`, and a `step`
 * request, are refused.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcpRunnerListener } from '@noetic-tools/acp/remote';
import { listenAcpRunner } from '@noetic-tools/acp/remote';
import type { SubprocessAdapter } from '@noetic-tools/core';
import { isAcpConnectError, isNoeticConfigError } from '@noetic-tools/core';
import {
  createCommandSubprocessAdapter,
  createWebSocketSubprocessAdapter,
} from '../src/runner-subprocess-adapters';

const TOKEN = 'runner-adapters-test-token-0123456789';
const RUNNER_BIN = createRequire(import.meta.url)
  .resolve('@noetic-tools/acp/package.json')
  .replace(/package\.json$/, 'src/bin.ts');

const ECHO_UPPER =
  "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(s.toUpperCase()))";

function overStdio(): SubprocessAdapter {
  return createCommandSubprocessAdapter({
    command: process.execPath,
    args: [
      RUNNER_BIN,
      'serve',
      '--stdio',
    ],
  });
}

describe('a process request through a remote runner', () => {
  let listener: AcpRunnerListener;
  let overWebSocket: SubprocessAdapter;
  beforeAll(async () => {
    listener = await listenAcpRunner({
      token: TOKEN,
    });
    overWebSocket = createWebSocketSubprocessAdapter({
      url: listener.url,
      token: TOKEN,
    });
  });
  afterAll(async () => {
    await listener.close();
  });

  it.each([
    [
      'over WebSocket',
      () => overWebSocket,
    ],
    [
      "over a command's stdio",
      overStdio,
    ],
  ])('%s, runs the command there and settles on its exit', async (_label, adapter) => {
    const { handle, settled } = await adapter().spawn({
      kind: 'process',
      command: 'node',
      args: [
        '-e',
        'process.exit(0)',
      ],
    });
    expect(handle.metadata?.runtime).toBe('runner');
    const done = await settled;
    expect(done.status).toBe('completed');
    expect(done.metadata?.exitCode).toBe(0);
  });

  it('fails the handle on a non-zero exit', async () => {
    const { settled } = await overWebSocket.spawn({
      command: 'node',
      args: [
        '-e',
        'process.exit(3)',
      ],
    });
    const done = await settled;
    expect(done.status).toBe('failed');
    expect(done.metadata?.exitCode).toBe(3);
    expect(done.metadata?.error?.message).toBe('Subprocess exited with code 3');
  });

  it('stop ends the command on the runner', async () => {
    const { handle, settled } = await overWebSocket.spawn({
      command: 'node',
      args: [
        '-e',
        'setInterval(() => {}, 1000)',
      ],
    });
    expect((await overWebSocket.stop(handle.id, 'enough')).kind).toBe('stopped');
    expect((await settled).status).toBe('stopped');
  });

  it('refuses a request with stdin, as a runCode node sends, instead of hanging', async () => {
    const refusal = await overWebSocket
      .spawn({
        command: 'node',
        args: [
          '-e',
          ECHO_UPPER,
        ],
        stdin: 'hello',
      })
      .catch((e: unknown) => e);
    assert(isNoeticConfigError(refusal));
    expect(refusal.code).toBe('SUBPROCESS_CANNOT_END_INPUT');
  });

  it('refuses a step request', async () => {
    const refusal = await overWebSocket
      .spawn({
        kind: 'step',
        stepId: 'plan',
        serializedInput: null,
        executionId: 'e-1',
        overrides: {},
      })
      .catch((e: unknown) => e);
    assert(isNoeticConfigError(refusal));
    expect(refusal.code).toBe('SUBPROCESS_RUNS_NO_STEPS');
  });
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('an abort before the runner has connected', () => {
  it('ends a WebSocket still waiting for the runner to answer', async () => {
    // Takes connections and never answers the upgrade.
    const silent = createServer();
    const arrived = Promise.withResolvers<void>();
    const dropped = Promise.withResolvers<void>();
    silent.on('connection', (socket) => {
      arrived.resolve();
      socket.on('error', () => undefined);
      socket.on('close', () => dropped.resolve());
      socket.resume();
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()));
    const address = silent.address();
    assert(address && typeof address === 'object');
    const aborter = new AbortController();
    try {
      const opening = createWebSocketSubprocessAdapter({
        url: `ws://127.0.0.1:${address.port}`,
        token: TOKEN,
      })
        .open({
          signal: aborter.signal,
        })
        .catch((e: unknown) => e);
      await arrived.promise;
      aborter.abort('interrupted');
      expect(isAcpConnectError(await opening)).toBe(true);
      await dropped.promise;
    } finally {
      silent.close();
    }
  });

  it('stops the command that starts the runner at once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetic-runner-abort-'));
    const path = join(dir, 'pid');
    const aborter = new AbortController();
    try {
      const opening = createCommandSubprocessAdapter({
        command: 'sh',
        args: [
          '-c',
          'echo $$ > "$0"; exec sleep 30',
          path,
        ],
      })
        .open({
          signal: aborter.signal,
        })
        .catch((e: unknown) => e);
      aborter.abort('interrupted');
      expect(isAcpConnectError(await opening)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const pid = existsSync(path) ? Number(readFileSync(path, 'utf8')) : undefined;
      expect(pid !== undefined && isRunning(pid)).toBe(false);
    } finally {
      rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  });
});

describe('createWebSocketSubprocessAdapter', () => {
  it('refuses ws:// to a host that is not loopback', () => {
    expect(() =>
      createWebSocketSubprocessAdapter({
        url: 'ws://build.example.com:8080',
        token: TOKEN,
      }),
    ).toThrow('wss://');
  });

  it('reports a runner that refuses the token', async () => {
    const listener = await listenAcpRunner({
      token: TOKEN,
    });
    try {
      const failure = await createWebSocketSubprocessAdapter({
        url: listener.url,
        token: 'wrong',
      })
        .open({})
        .catch((e: unknown) => e);
      expect(String(failure)).toContain('refused the connection');
    } finally {
      await listener.close();
    }
  });
});

describe('a runner that has stopped answering', () => {
  it('holds up closing its WebSocket for seconds, and keeps no connection', async () => {
    const dropped = Promise.withResolvers<void>();
    // Takes the upgrade, then says nothing more, not even to a close.
    const silent = createServer((socket) => {
      socket.once('data', (request) => {
        const key = /sec-websocket-key: (.+)\r\n/i.exec(request.toString())?.[1];
        const accept = createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
      });
      socket.on('error', () => undefined);
      socket.on('close', () => dropped.resolve());
    });
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const address = silent.address();
    assert(address && typeof address === 'object');
    try {
      const link = await createWebSocketSubprocessAdapter({
        url: `ws://127.0.0.1:${address.port}`,
        token: TOKEN,
      }).open?.({});
      assert(link);
      const started = Date.now();
      await link.close();
      expect(Date.now() - started).toBeLessThan(4e3);
      await dropped.promise;
    } finally {
      silent.close();
    }
  }, 10e3);
});
