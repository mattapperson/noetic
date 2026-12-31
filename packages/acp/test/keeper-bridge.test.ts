/**
 * The keeper's bridge port outlives the host that serves the bridge: a request
 * the agent sends while no host is attached waits, and goes to the next host's
 * bridge at the same address — so the agent's MCP settings stay valid.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AcpReattachHandle } from '@noetic-tools/types';
import type { KeeperLink } from '../src/keeper/client';
import { attachKeeper, startKeeper } from '../src/keeper/client';
import { openLocalLink } from '../src/stdio';

const POSIX = process.platform !== 'win32';

async function bridge(name: string): Promise<{
  server: Server;
  url: string;
  seen: string[];
}> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`);
    res.writeHead(200, {
      'content-type': 'text/plain',
    });
    res.end(name);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    server,
    url: `http://127.0.0.1:${address.port}/mcp/abc`,
    seen,
  };
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

const ANSWER = 'event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{}}\n\n';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

/** A bridge that answers a call with `chunks` on an event stream, and then ends it or leaves it open. */
async function callBridge(
  chunks: string[],
  ends = false,
): Promise<{
  server: Server;
  url: string;
  /** Settles once a call has been given its chunks. */
  asked: Promise<void>;
  /** The marker each request carried. */
  redelivered: unknown[];
}> {
  const redelivered: unknown[] = [];
  const asked = Promise.withResolvers<void>();
  const server = createServer((req, res) => {
    redelivered.push(req.headers['x-noetic-redelivered']);
    res.on('error', () => undefined);
    res.writeHead(200, {
      'content-type': 'text/event-stream',
    });
    for (const chunk of chunks) {
      res.write(chunk);
    }
    if (ends) {
      res.end();
    }
    setTimeout(asked.resolve, 50);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    server,
    url: `http://127.0.0.1:${address.port}/mcp/abc`,
    asked: asked.promise,
    redelivered,
  };
}

function call(url: string, id: number): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'mcp-session-id': 's',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'act',
      },
    }),
  });
}

/** A keeper with an agent that just waits, and the next host's connection to it. */
async function keptAgent(entry?: { args: string[] }): Promise<{
  link: KeeperLink;
  reach: (target: string) => Promise<string>;
  next: () => Promise<KeeperLink>;
}> {
  const link = await startKeeper('hand-over-test', {
    entry,
    whenHostExits: 'keep',
    detachedTimeoutMs: 0,
  });
  assert(link);
  await link.launch({
    command: process.execPath,
    args: [
      '-e',
      'setInterval(() => {}, 1000)',
    ],
    env: {
      PATH: process.env.PATH,
    },
  });
  return {
    link,
    reach: (target) => link.reach('/mcp/abc', target),
    next: async () => {
      const next = await attachKeeper('hand-over-test', link.handle, {
        whenHostExits: 'keep',
      });
      cleanups.push(() => next.stop());
      return next;
    },
  };
}

describe.skipIf(!POSIX)('the keeper bridge port', () => {
  it('holds a request while no bridge is attached and serves it from the next host', async () => {
    const first = await bridge('first');
    const link = await startKeeper('bridge-test', {
      whenHostExits: 'keep',
      detachedTimeoutMs: 0,
    });
    assert(link);
    // An agent for the keeper to keep: one that just waits.
    await link.launch({
      command: process.execPath,
      args: [
        '-e',
        'setInterval(() => {}, 1000)',
      ],
      env: {
        PATH: process.env.PATH,
      },
    });
    const url = await link.reach('/mcp/abc', first.url);
    expect(new URL(url).pathname).toBe('/mcp/abc');

    const live = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
      },
      body: '{}',
    });
    expect(await live.text()).toBe('first');
    expect(first.seen).toEqual([
      'POST /mcp/abc Bearer t',
    ]);

    // The host goes away, and its bridge with it.
    link.detach();
    await close(first.server);
    await Bun.sleep(100);
    const waiting = fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
      },
      body: '{}',
    });
    await Bun.sleep(150);

    // A new host reattaches and serves the bridge again at the same path.
    const second = await bridge('second');
    const next = await attachKeeper('bridge-test', link.handle, {
      whenHostExits: 'keep',
    });
    try {
      expect(await next.reach('/mcp/abc', second.url)).toBe(url);
      const answered = await waiting;
      expect(answered.status).toBe(200);
      expect(await answered.text()).toBe('second');
      expect(second.seen).toEqual([
        'POST /mcp/abc Bearer t',
      ]);
    } finally {
      await next.stop();
      await close(second.server);
    }
  }, 20e3);

  it('hands a call its host was cut off from to the next host, on the same stream', async () => {
    const { link, reach, next } = await keptAgent();
    const first = await callBridge([
      ': keepalive\n\n',
      'data: {"half',
    ]);
    const url = await reach(first.url);
    const calling = call(url, 7);
    await first.asked;
    link.detach();
    await close(first.server);
    await Bun.sleep(100);

    const second = await callBridge(
      [
        ANSWER,
      ],
      true,
    );
    await (await next()).reach('/mcp/abc', second.url);
    const text = await (await calling).text();
    // Whole events only: nothing of the answer the first host began.
    expect(text).toBe(`: keepalive\n\n${ANSWER}`);
    expect(first.redelivered).toEqual([
      undefined,
    ]);
    expect(second.redelivered).toEqual([
      '1',
    ]);
    await close(second.server);
  }, 20e3);

  it('keeps a call whose host died as it was sent there again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'noetic-keeper-epipe-'));
    cleanups.push(async () =>
      rmSync(dir, {
        recursive: true,
        force: true,
      }),
    );
    const failed = join(dir, 'failed');
    const { link, reach, next } = await keptAgent({
      args: [
        '--preload',
        fileURLToPath(new URL('./fixtures/keeper-epipe.ts', import.meta.url)),
        fileURLToPath(new URL('../src/keeper/main.ts', import.meta.url)),
        failed,
      ],
    });
    // Its answer is cut off, and its port still open: the keeper sends the call there again.
    const first = await callBridge(
      [
        ': keepalive\n\n',
      ],
      true,
    );
    const calling = call(await reach(first.url), 7);
    while (!existsSync(failed)) {
      await Bun.sleep(10);
    }
    link.detach();

    const second = await callBridge(
      [
        ANSWER,
      ],
      true,
    );
    await (await next()).reach('/mcp/abc', second.url);
    expect(await (await calling).text()).toBe(`: keepalive\n\n${ANSWER}`);
    expect(first.redelivered).toEqual([
      undefined,
    ]);
    expect(second.redelivered).toEqual([
      '1',
    ]);
    await close(first.server);
    await close(second.server);
  }, 20e3);

  it('takes a call back from a host that stalled once another serves the bridge', async () => {
    const { reach, next } = await keptAgent();
    const stalled = await callBridge([
      ': keepalive\n\n',
    ]);
    const url = await reach(stalled.url);
    const calling = call(url, 7);
    await stalled.asked;
    // Its process is still there, and so is its connection.
    const second = await callBridge(
      [
        ANSWER,
      ],
      true,
    );
    await (await next()).reach('/mcp/abc', second.url);
    expect(await (await calling).text()).toEndWith(ANSWER);
    expect(second.redelivered).toEqual([
      '1',
    ]);
    await close(stalled.server);
    await close(second.server);
  }, 20e3);

  it('never hands over a call that was answered', async () => {
    const { link, reach, next } = await keptAgent();
    const first = await callBridge([
      ANSWER,
    ]);
    const url = await reach(first.url);
    const calling = call(url, 7);
    await first.asked;
    await Bun.sleep(100);
    link.detach();
    await close(first.server);
    expect(await (await calling).text()).toBe(ANSWER);
    const second = await callBridge(
      [
        ANSWER,
      ],
      true,
    );
    await (await next()).reach('/mcp/abc', second.url);
    await Bun.sleep(100);
    expect(second.redelivered).toEqual([]);
    await close(second.server);
  }, 20e3);

  it('drops a call the agent cancelled while no host was there', async () => {
    const { link, reach, next } = await keptAgent();
    const first = await callBridge([
      ': keepalive\n\n',
    ]);
    const url = await reach(first.url);
    const calling = call(url, 7);
    await first.asked;
    link.detach();
    await close(first.server);
    await Bun.sleep(100);
    const cancelling = fetch(url, {
      method: 'POST',
      headers: {
        'mcp-session-id': 's',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: {
          requestId: 7,
        },
      }),
    });
    expect(await (await calling).text()).toBe(': keepalive\n\n');
    const second = await callBridge(
      [
        ANSWER,
      ],
      true,
    );
    await (await next()).reach('/mcp/abc', second.url);
    await cancelling;
    // Only the notification itself reaches the next host.
    expect(second.redelivered).toEqual([
      undefined,
    ]);
    await close(second.server);
  }, 20e3);

  it('opens a connection for each call, so none goes to one the bridge has closed', async () => {
    const { reach, link } = await keptAgent();
    cleanups.push(() => link.stop());
    const sockets = new Set<unknown>();
    const server = createServer((req, res) => {
      sockets.add(req.socket);
      res.writeHead(200, {
        'content-type': 'text/event-stream',
      });
      res.end(ANSWER);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const url = await reach(`http://127.0.0.1:${address.port}/mcp/abc`);
    for (const id of [
      1,
      2,
    ]) {
      expect(await (await call(url, id)).text()).toBe(ANSWER);
    }
    expect(sockets.size).toBe(2);
    await close(server);
  }, 10e3);

  it('never sends a call again once the agent ended its MCP session', async () => {
    const { reach, link } = await keptAgent();
    cleanups.push(() => link.stop());
    let asked = 0;
    let ended: (() => void) | undefined;
    // Ends the session's open streams unanswered on a DELETE, as the MCP transport does.
    const server = createServer((req, res) => {
      if (req.method === 'DELETE') {
        ended?.();
        res.writeHead(200).end();
        return;
      }
      asked += 1;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
      });
      res.write(': keepalive\n\n');
      ended = () => res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const url = await reach(`http://127.0.0.1:${address.port}/mcp/abc`);
    const calling = await call(url, 7);
    await fetch(url, {
      method: 'DELETE',
      headers: {
        'mcp-session-id': 's',
      },
    });
    expect(await calling.text()).toBe(': keepalive\n\n');
    expect(asked).toBe(1);
    await close(server);
  }, 10e3);

  it('goes on serving calls after the agent cancels one its new host was slow to take', async () => {
    const { link, reach, next } = await keptAgent();
    const first = await callBridge([
      ': keepalive\n\n',
    ]);
    const url = await reach(first.url);
    const calling = call(url, 7);
    await first.asked;
    link.detach();
    await close(first.server);
    await Bun.sleep(100);

    // This host sends no headers for the call handed over, and answers any other.
    const taken = Promise.withResolvers<void>();
    const server = createServer((req, res) => {
      if (req.headers['x-noetic-redelivered'] !== undefined) {
        taken.resolve();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
      });
      res.end(ANSWER);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    await (await next()).reach('/mcp/abc', `http://127.0.0.1:${address.port}/mcp/abc`);
    await taken.promise;
    await fetch(url, {
      method: 'POST',
      headers: {
        'mcp-session-id': 's',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: {
          requestId: 7,
        },
      }),
    });
    expect(await (await calling).text()).toBe(': keepalive\n\n');
    expect(await (await call(url, 8)).text()).toBe(ANSWER);
    await close(server);
  }, 10e3);

  it('refuses a connection with the wrong token', async () => {
    const link = await startKeeper('token-test', {
      whenHostExits: 'stop',
      detachedTimeoutMs: 0,
    });
    assert(link);
    try {
      const error = await attachKeeper(
        'token-test',
        {
          ...link.handle,
          token: 'x'.repeat(72),
        },
        {
          whenHostExits: 'keep',
        },
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(String(error)).toContain('keeper');
    } finally {
      await link.stop();
    }
  });

  it('stops a kept agent no host reattached to within detachedTimeoutMs', async () => {
    const link = await startKeeper('timeout-test', {
      whenHostExits: 'keep',
      detachedTimeoutMs: 200,
    });
    assert(link);
    await link.launch({
      command: process.execPath,
      args: [
        '-e',
        'setInterval(() => {}, 1000)',
      ],
      env: {
        PATH: process.env.PATH,
      },
    });
    link.detach();
    await Bun.sleep(800);
    const error = await attachKeeper('timeout-test', link.handle, {
      whenHostExits: 'keep',
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(String(error)).toContain('no longer running');
  });

  it('leaves no agent when it is told to stop while it starts one', async () => {
    const link = await startKeeper('early-stop-test', {
      whenHostExits: 'keep',
      detachedTimeoutMs: 0,
    });
    assert(link);
    // Names the process, so it is found though the keeper never reports it.
    const marker = `noetic-early-stop-${crypto.randomUUID()}`;
    const launched = link
      .launch({
        command: process.execPath,
        args: [
          '-e',
          'setInterval(() => {}, 1000)',
          marker,
        ],
        env: {
          PATH: process.env.PATH,
        },
      })
      .catch(() => undefined);
    // Written right behind the launch: the keeper reads both at once.
    await link.stop();
    await launched;
    const { stdout } = Bun.spawnSync([
      'pgrep',
      '-f',
      marker,
    ]);
    const left = stdout.toString().trim();
    if (left) {
      Bun.spawnSync([
        'pkill',
        '-f',
        marker,
      ]);
    }
    expect(left).toBe('');
  });

  it.each([
    [
      'lets go of an agent whose keeper is silent when the turn is cut',
      'turn_cut',
      'release',
    ],
    [
      'lets go of an agent whose keeper is silent when the host lost its lease',
      'lease_lost: another host took it',
      'release',
    ],
    [
      'tells a silent keeper to stop when the turn is aborted',
      'aborted',
      'stop',
    ],
  ])(
    '%s',
    async (_name, reason, last) => {
      const dir = mkdtempSync(join(tmpdir(), 'keeper-silent-'));
      const address = join(dir, 'k.sock');
      const lines: string[] = [];
      const dropped = Promise.withResolvers<void>();
      const server = net.createServer((socket) => {
        socket.on('data', (chunk) => {
          for (const line of chunk.toString().trim().split('\n')) {
            lines.push(JSON.parse(line).keeper);
          }
        });
        socket.on('close', () => dropped.resolve());
      });
      await new Promise<void>((resolve) => server.listen(address, resolve));
      const turn = new AbortController();
      try {
        const link = await openLocalLink(
          {},
          {
            signal: turn.signal,
          },
        );
        const handle: AcpReattachHandle = {
          kind: 'noetic-acp-keeper',
          version: 1,
          address,
          token: 'x'.repeat(72),
        };
        const attached = link.attach?.(handle).catch((error: unknown) => String(error));
        await Bun.sleep(100);
        turn.abort(reason);
        expect(await attached).toContain('closed the connection');
        await dropped.promise;
        expect(lines).toEqual([
          'hello',
          last,
        ]);
      } finally {
        server.close();
        rmSync(dir, {
          recursive: true,
          force: true,
        });
      }
    },
    15e3,
  );
});

describe.skipIf(!POSIX)('an agent no host comes back for', () => {
  const abandonedAfter = {
    unpromptedMs: 200,
    silentMs: 1200,
  };

  /** Start an agent that says something every 100 ms for `talksForMs`, then let go of it. */
  async function leave(opts: {
    prompted: boolean;
    talksForMs?: number;
    detachedTimeoutMs?: number;
  }): Promise<KeeperLink> {
    const link = await startKeeper('abandoned-test', {
      whenHostExits: 'keep',
      detachedTimeoutMs: opts.detachedTimeoutMs,
      abandonedAfter,
    });
    assert(link);
    const transport = await link.launch({
      command: process.execPath,
      args: [
        '-e',
        `const until = Date.now() + ${opts.talksForMs ?? 0};
         setInterval(() => {
           if (Date.now() < until) console.log('{"jsonrpc":"2.0","method":"_test/busy"}');
         }, 100);`,
      ],
      env: {
        PATH: process.env.PATH,
      },
    });
    if (opts.prompted) {
      const writer = transport.writable.getWriter();
      await writer.write(
        new TextEncoder().encode(
          '{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"sessionId":"s","prompt":[]}}\n',
        ),
      );
      await Bun.sleep(50);
    }
    link.detach();
    return link;
  }

  /** Whether the keeper still runs its agent; it is stopped either way. */
  async function isKept(link: KeeperLink): Promise<boolean> {
    const next = await attachKeeper('abandoned-test', link.handle, {
      whenHostExits: 'stop',
    }).catch(() => undefined);
    await next?.stop();
    return next !== undefined;
  }

  it('is stopped soon when it was never prompted, even if it talks', async () => {
    const link = await leave({
      prompted: false,
      talksForMs: 1e4,
    });
    await Bun.sleep(1200);
    expect(await isKept(link)).toBe(false);
  });

  it('is kept longer once it was prompted', async () => {
    const link = await leave({
      prompted: true,
    });
    await Bun.sleep(350);
    expect(await isKept(link)).toBe(true);
  });

  it('is stopped once it was prompted and has gone silent', async () => {
    const link = await leave({
      prompted: true,
    });
    await Bun.sleep(2500);
    expect(await isKept(link)).toBe(false);
  });

  it('is kept while it works', async () => {
    const link = await leave({
      prompted: true,
      talksForMs: 1e4,
    });
    await Bun.sleep(2500);
    expect(await isKept(link)).toBe(true);
  });

  it('is kept without limit when its host said so', async () => {
    const link = await leave({
      prompted: false,
      detachedTimeoutMs: 0,
    });
    await Bun.sleep(1200);
    expect(await isKept(link)).toBe(true);
  });
});
