/**
 * The remote runner, end to end: a real ACP agent process started by the
 * runner calls a bridged tool through the runner's loopback port, over a
 * WebSocket and over stdio, and gets the result a `callModel` model would.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentHarness, execute, step, tool } from '@noetic-tools/core';
import type { FrameLink, Item, RunnerFrame, SubprocessAdapter } from '@noetic-tools/types';
import { isNoeticConfigError, RunnerFrameSchema } from '@noetic-tools/types';
import { z } from 'zod';
import {
  createCommandSubprocessAdapter,
  createWebSocketSubprocessAdapter,
} from '../../platform-node/src/runner-subprocess-adapters';
import { codex, customAcpAgent } from '../src/agents';
import { defineAcpAgent } from '../src/define';
import type { AcpRunnerListener } from '../src/remote';
import { listenAcpRunner, serveAcpRunner } from '../src/remote';
import { claudeToolWiring } from '../src/tool-wiring';

const FIXTURE = join(import.meta.dir, 'fixtures', 'tool-agent.ts');
const BIN = join(import.meta.dir, '..', 'src', 'bin.ts');
const TOKEN = 'runner-test-token-0123456789';

const echo = tool({
  name: 'echo',
  description: 'Echo the text.',
  input: z.object({
    text: z.string(),
  }),
  output: z.string(),
  execute: async ({ text }) => `echo: ${text}`,
});

interface Seen {
  url: string;
  names: string[];
  result: string;
  env: string | null;
}

async function runAgent(subprocess: SubprocessAdapter): Promise<{
  seen: Seen;
  items: Item[];
}> {
  const ctx = new AgentHarness({
    name: 'runner',
    params: {},
    environment: {
      subprocess,
    },
  }).createContext();
  const out = await execute(
    step.acpAgent({
      id: 'remote',
      agent: defineAcpAgent({
        agentId: 'tool-agent',
        command: {
          command: process.execPath,
          args: [
            FIXTURE,
          ],
          env: {
            NOETIC_TOOL_AGENT_MARK: 'launched-remotely',
          },
        },
        tools: claudeToolWiring,
      }),
      prompt: 'call echo',
      tools: [
        echo,
      ],
    }),
    undefined,
    ctx,
  );
  return {
    seen: JSON.parse(String(out)),
    items: [
      ...ctx.itemLog.items,
    ],
  };
}

function outputs(items: Item[]): string[] {
  return items.flatMap((item) =>
    item.type === 'function_call_output'
      ? [
          item.output,
        ]
      : [],
  );
}

describe('remote runner over WebSocket', () => {
  let listener: AcpRunnerListener;
  beforeAll(async () => {
    listener = await listenAcpRunner({
      token: TOKEN,
    });
  });
  afterAll(async () => {
    await listener.close();
  });

  it('serves the bridge on the runner, and the call matches callModel', async () => {
    const { seen, items } = await runAgent(
      createWebSocketSubprocessAdapter({
        url: listener.url,
        token: TOKEN,
      }),
    );
    expect(seen.names).toEqual([
      'echo',
    ]);
    expect(seen.result).toBe('echo: over the runner');
    expect(seen.env).toBe('launched-remotely');
    expect(new URL(seen.url).hostname).toBe('127.0.0.1');
    expect(outputs(items)).toEqual([
      'echo: over the runner',
    ]);
  });

  it('refuses a wrong token', async () => {
    const failure = await createWebSocketSubprocessAdapter({
      url: listener.url,
      token: 'wrong-token-wrong-token',
    })
      .open({})
      .catch((e: unknown) => e);
    expect(String(failure)).toContain('refused the connection');
  });

  it('refuses a plain ws:// URL off the loopback interface', () => {
    expect(() =>
      createWebSocketSubprocessAdapter({
        url: 'ws://build-host.example:7000',
        token: TOKEN,
      }),
    ).toThrow(TypeError);
  });
});

describe('remote runner rules', () => {
  it('will not listen off the loopback interface without TLS', async () => {
    const failure = await listenAcpRunner({
      host: '0.0.0.0',
      token: TOKEN,
    }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(TypeError);
  });

  it('starts only allowed commands', async () => {
    const listener = await listenAcpRunner({
      token: TOKEN,
      allow: [
        {
          command: 'npx',
          args: [
            '-y',
            '@agentclientprotocol/codex-acp',
          ],
        },
      ],
    });
    try {
      const link = await createWebSocketSubprocessAdapter({
        url: listener.url,
        token: TOKEN,
      }).open({});
      const failure = await link
        .launch({
          command: 'sh',
          args: [
            '-c',
            'echo hi',
          ],
        })
        .catch((e: unknown) => e);
      expect(String(failure)).toContain('does not start');
      await link.close();
    } finally {
      await listener.close();
    }
  });

  it('serves over TLS with the bearer token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-tls-'));
    const cert = join(dir, 'cert.pem');
    const key = join(dir, 'key.pem');
    execFileSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
    ]);
    const listener = await listenAcpRunner({
      host: 'localhost',
      token: TOKEN,
      tls: {
        cert: readFileSync(cert, 'utf8'),
        key: readFileSync(key, 'utf8'),
      },
    });
    try {
      expect(listener.url).toStartWith('wss://');
      const { seen } = await runAgent(
        createWebSocketSubprocessAdapter({
          url: listener.url,
          token: TOKEN,
          ca: readFileSync(cert, 'utf8'),
        }),
      );
      expect(seen.result).toBe('echo: over the runner');
    } finally {
      await listener.close();
    }
  });
});

describe('remote runner over stdio', () => {
  it('runs through a command that starts the runner, as ssh would', async () => {
    const { seen, items } = await runAgent(
      createCommandSubprocessAdapter({
        command: process.execPath,
        args: [
          BIN,
          'serve',
          '--stdio',
        ],
      }),
    );
    expect(seen.result).toBe('echo: over the runner');
    expect(outputs(items)).toEqual([
      'echo: over the runner',
    ]);
  });
});

describe.skipIf(process.platform === 'win32')('a keeper that never answers a runner', () => {
  it.each([
    [
      'is told to stop its agent when the host has it killed',
      'kill',
      'stop',
    ],
    [
      'is let go of when the channel closes',
      'close',
      'release',
    ],
  ])(
    '%s',
    async (_name, how, last) => {
      // A runner connects only to sockets in its user's own keeper directory.
      const home = join(tmpdir(), `noetic-acp-${process.getuid?.()}`);
      mkdirSync(home, {
        recursive: true,
        mode: 0o700,
      });
      const address = join(home, `silent-${how}-${process.pid}.sock`);
      const lines: string[] = [];
      const greeted = Promise.withResolvers<void>();
      const dropped = Promise.withResolvers<void>();
      const keeper = net.createServer((socket) => {
        socket.on('data', (chunk) => {
          for (const line of chunk.toString().trim().split('\n')) {
            lines.push(JSON.parse(line).keeper);
          }
          greeted.resolve();
        });
        socket.on('close', () => dropped.resolve());
      });
      await new Promise<void>((resolve) => keeper.listen(address, resolve));
      let receive: (frame: unknown) => void = () => undefined;
      let drop: () => void = () => undefined;
      const link: FrameLink = {
        send: () => undefined,
        onFrame: (listener) => {
          receive = listener;
        },
        onClose: (listener) => {
          drop = listener;
        },
        close: async () => drop(),
      };
      try {
        const served = serveAcpRunner(link);
        receive({
          t: 'keep',
          id: 'h1',
          whenHostExits: 'keep',
        });
        receive({
          t: 'attach',
          id: 'h2',
          handle: {
            kind: 'noetic-acp-keeper',
            version: 1,
            address,
            token: 'x'.repeat(72),
          },
        });
        await greeted.promise;
        if (how === 'kill') {
          receive({
            t: 'kill',
            id: 'h2',
          });
        } else {
          drop();
        }
        await dropped.promise;
        expect(lines).toEqual([
          'hello',
          last,
        ]);
        drop();
        await served;
      } finally {
        keeper.close();
        rmSync(address, {
          force: true,
        });
      }
    },
    15e3,
  );
});

describe('attached transports', () => {
  const attach = async (): Promise<never> => {
    throw new Error('unused');
  };
  const codeFor = (agent: ReturnType<typeof codex>): string | undefined => {
    try {
      step.acpAgent({
        id: 'attached',
        agent,
        prompt: 'go',
        tools: [
          echo,
        ],
      });
      return undefined;
    } catch (e) {
      assert(isNoeticConfigError(e));
      return e.code;
    }
  };

  it('ACP_TRANSPORT_CANNOT_LAUNCH when the wiring has launch settings', () => {
    expect(
      codeFor(
        codex({
          transport: attach,
        }),
      ),
    ).toBe('ACP_TRANSPORT_CANNOT_LAUNCH');
  });

  it('ACP_TRANSPORT_CANNOT_REACH when it has none', () => {
    expect(
      codeFor(
        customAcpAgent({
          agentId: 'attached',
          transport: attach,
        }),
      ),
    ).toBe('ACP_TRANSPORT_CANNOT_REACH');
  });

  it('a preset on a runner takes tools', () => {
    expect(
      codeFor(
        codex({
          subprocess: 'runner',
        }),
      ),
    ).toBeUndefined();
  });
});

describe('a runner port', () => {
  it('forwards nothing of a request the agent hangs up on halfway, and serves the next', async () => {
    const frames: RunnerFrame[] = [];
    let deliver: (frame: unknown) => void = () => undefined;
    let hangUp: () => void = () => undefined;
    const served = serveAcpRunner({
      send: (frame) => {
        frames.push(RunnerFrameSchema.parse(frame));
      },
      onFrame: (listener) => {
        deliver = listener;
      },
      onClose: (listener) => {
        hangUp = () => listener();
      },
      close: async () => undefined,
    });
    const frame = async <T extends RunnerFrame['t']>(t: T) => {
      for (;;) {
        const found = frames.find(
          (
            sent,
          ): sent is Extract<
            RunnerFrame,
            {
              t: T;
            }
          > => sent.t === t,
        );
        if (found) {
          return found;
        }
        await Bun.sleep(5);
      }
    };
    deliver({
      t: 'reach',
      id: 'h1',
      path: '/mcp/abc',
    });
    const { url } = await frame('reached');
    const half = net.connect(Number(new URL(url).port), '127.0.0.1');
    half.write('POST /mcp/abc HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nhalf');
    await Bun.sleep(50);
    half.destroy();
    await Bun.sleep(50);
    expect(frames.map(({ t }) => t)).toEqual([
      'reached',
    ]);

    const whole = fetch(url, {
      method: 'POST',
      body: 'whole',
    });
    const { id } = await frame('request');
    deliver({
      t: 'response',
      id,
      status: 202,
      headers: [],
    });
    deliver({
      t: 'end',
      id,
    });
    expect((await whole).status).toBe(202);
    hangUp();
    await served;
  });
});
