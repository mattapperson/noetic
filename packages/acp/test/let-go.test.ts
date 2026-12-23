/**
 * A host that loses its lease, or whose turn is cut to be resumed, lets go of
 * its agent instead of stopping it, so the host that takes the turn over finds
 * the agent still at work. An abort of the turn still stops the agent. Real
 * keepers and agent processes, on this machine and through a remote runner.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StorageAdapter, SubprocessAdapter } from '@noetic-tools/core';
import { AgentHarness, createInMemoryStorage, isNoeticError, step } from '@noetic-tools/core';
import type { AcpSessionPolicy, Context } from '@noetic-tools/types';
import { createLocalSubprocessAdapter } from '../../platform-node/src/local-subprocess-adapter';
import {
  createCommandSubprocessAdapter,
  createWebSocketSubprocessAdapter,
} from '../../platform-node/src/runner-subprocess-adapters';
import { customAcpAgent } from '../src/agents';
import { startKeeper } from '../src/keeper/client';
import { listenAcpRunner, serveAcpRunner } from '../src/remote';

const POSIX = process.platform !== 'win32';
const AGENT = fileURLToPath(new URL('./fixtures/keeper-agent.ts', import.meta.url));
const BIN = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const TOKEN = 'let-go-test-token-0123456789';
const THREAD = 't';

//#region Fixtures

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await holds()) {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Where the agents of one test list their pids; those left over are stopped after it. */
function pidFile(): {
  path: string;
  pids: () => number[];
} {
  const dir = mkdtempSync(join(tmpdir(), 'noetic-let-go-'));
  const path = join(dir, 'pids');
  const pids = (): number[] =>
    existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(Number) : [];
  cleanups.push(() => {
    for (const pid of pids().filter(alive)) {
      process.kill(pid, 'SIGKILL');
    }
    rmSync(dir, {
      recursive: true,
      force: true,
    });
  });
  return {
    path,
    pids,
  };
}

function hostOf(opts: {
  storage: StorageAdapter;
  pids: string;
  subprocess: SubprocessAdapter;
  session?: AcpSessionPolicy;
  /** What this host answers the agent's question with; without it the question stays open. */
  answers?: 'allow';
  /** Allow the first question only, and leave the rest open. */
  answersOnce?: boolean;
  killAgentsOnExit?: boolean;
  /** Told of the step's context as it starts. */
  onContext?: (ctx: Pick<Context, 'abort'>) => void;
}): AgentHarness {
  let asked = 0;
  const harness = new AgentHarness({
    name: 'let-go',
    params: {},
    killAgentsOnExit: opts.killAgentsOnExit,
    environment: {
      storage: {
        adapter: opts.storage,
        lease: {
          ttlMs: 300,
          waitMs: 5e3,
        },
      },
      subprocess: opts.subprocess,
    },
    agentGraph: step.acpAgent({
      id: 'code',
      agent: customAcpAgent({
        agentId: 'kept',
        command: process.execPath,
        args: [
          AGENT,
        ],
        env: {
          KEEPER_AGENT_PIDS: opts.pids,
        },
      }),
      tools: [],
      session: opts.session,
      prompt: (ctx) => {
        opts.onContext?.(ctx);
        return 'ask';
      },
      ...(opts.answers
        ? {
            permissions: {
              default: opts.answers,
            },
          }
        : {
            onPermissionRequest: async (): Promise<{
              decision: 'allow';
            }> => {
              asked += 1;
              if (!opts.answersOnce || asked > 1) {
                await new Promise(() => undefined);
              }
              return {
                decision: 'allow',
              };
            },
          }),
    }),
  });
  cleanups.push(() => harness.close());
  return harness;
}

/**
 * Start the turn on `harness` and wait until its agent's session is on record.
 * `ended` says how the turn ended: `answered`, why it was cut, or its error's kind.
 */
async function startTurn(
  harness: AgentHarness,
  storage: StorageAdapter,
): Promise<{
  ended: Promise<string>;
}> {
  await harness.execute('go', {
    threadId: THREAD,
    messageId: 'go',
  });
  const ended = harness
    .getAgentResponse({
      threadId: THREAD,
    })
    .then(
      (answer) => answer.cut?.reason ?? 'answered',
      (error: unknown) => (isNoeticError(error) ? error.noeticError.kind : String(error)),
    );
  await until('the session record', async () =>
    (await storage.list('')).some((key) => key.endsWith('/acp-session')),
  );
  await Bun.sleep(300);
  return {
    ended,
  };
}

/** Another host takes the thread's lease; the holder learns at its next renewal. */
async function takeLease(storage: StorageAdapter): Promise<void> {
  const key = (await storage.list('turn-lease:'))[0];
  assert(key);
  const lease = await storage.get<Record<string, unknown>>(key);
  assert(lease);
  await storage.set(key, {
    ...lease,
    holder: 'another-host',
    term: Number(lease.term) + 1,
    heldUntil: Date.now() + 1,
  });
}

/** Where a turn's agent runs. */
interface Place {
  subprocess: SubprocessAdapter;
  /** Drop every link to the runner, and give an adapter that reaches it anew. */
  dropLinks?(): Promise<SubprocessAdapter>;
}

/** A runner over WebSocket, on loopback. */
async function webSocketPlace(): Promise<Place> {
  const listener = await listenAcpRunner({
    token: TOKEN,
  });
  cleanups.push(() => listener.close());
  return {
    subprocess: createWebSocketSubprocessAdapter({
      url: listener.url,
      token: TOKEN,
    }),
    async dropLinks() {
      await listener.close();
      return (await webSocketPlace()).subprocess;
    },
  };
}

/** A runner a local command starts, as ssh would; its pids are listed so a test can kill it. */
async function commandPlace(): Promise<Place> {
  const { path, pids } = pidFile();
  const subprocess = createCommandSubprocessAdapter({
    command: 'sh',
    args: [
      '-c',
      'echo $$ >> "$0"; exec "$@"',
      path,
      process.execPath,
      BIN,
      'serve',
      '--stdio',
    ],
  });
  return {
    subprocess,
    async dropLinks() {
      for (const pid of pids().filter(alive)) {
        process.kill(pid, 'SIGKILL');
      }
      return subprocess;
    },
  };
}

const RUNNERS: Array<
  [
    string,
    () => Promise<Place>,
  ]
> = [
  [
    'through a runner over WebSocket',
    webSocketPlace,
  ],
  [
    "through a runner over a command's stdio",
    commandPlace,
  ],
];

const PLACES: typeof RUNNERS = [
  [
    'on this machine',
    async () => ({
      subprocess: createLocalSubprocessAdapter(),
    }),
  ],
  ...RUNNERS,
];

//#endregion

describe.skipIf(!POSIX).each(PLACES)('a turn whose agent runs %s', (_place, open) => {
  const letGoCases: Array<
    [
      why: 'lease' | 'turn_cut',
      session: AcpSessionPolicy | undefined,
    ]
  > = [
    [
      'lease',
      undefined,
    ],
    [
      'lease',
      {
        keepAlive: 'run',
      },
    ],
    [
      'lease',
      {
        keepAlive: 'harness',
      },
    ],
    [
      'turn_cut',
      undefined,
    ],
  ];

  it.each(letGoCases)(
    'leaves its agent to the next host (%s, session: %j)',
    async (why, session) => {
      const { subprocess } = await open();
      const { path, pids } = pidFile();
      const storage = createInMemoryStorage({
        swap: true,
      });
      let running: Pick<Context, 'abort'> | undefined;
      const first = hostOf({
        storage,
        pids: path,
        subprocess,
        session,
        onContext: (ctx) => {
          running = ctx;
        },
      });
      const { ended } = await startTurn(first, storage);
      if (why === 'lease') {
        await takeLease(storage);
      } else {
        running?.abort(why);
      }
      await ended;

      const second = hostOf({
        storage,
        pids: path,
        subprocess,
        session,
        answers: 'allow',
      });
      await second.execute('go', {
        threadId: THREAD,
        messageId: 'go',
      });
      const answer = await second.getAgentResponse({
        threadId: THREAD,
      });

      // The second host answered the question the first left open, in one agent.
      expect(answer.text).toBe('one two');
      expect(pids()).toHaveLength(1);
      await Promise.all([
        first.close(),
        second.close(),
      ]);
      await until('the agent to stop', () => !pids().some(alive));
    },
    30e3,
  );

  it('leaves its agent to the next host when the lease goes as the session is recorded', async () => {
    const { path, pids } = pidFile();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const { swap } = storage;
    assert(swap);
    let taken = false;
    const harness = hostOf({
      storage: {
        ...storage,
        swap: async (key, expected, next) => {
          const stored = await swap(key, expected, next);
          if (stored && !taken && key.endsWith('/acp-session')) {
            taken = true;
            await takeLease(storage);
          }
          return stored;
        },
      },
      pids: path,
      subprocess: (await open()).subprocess,
    });
    await harness.execute('go', {
      threadId: THREAD,
      messageId: 'go',
    });
    const answer = await harness.getAgentResponse({
      threadId: THREAD,
    });
    expect(answer.cut?.reason).toBe('lease_lost');
    await Bun.sleep(500);
    expect(pids().filter(alive)).toHaveLength(1);
  }, 30e3);

  it('stops an agent no other host can take over', async () => {
    const { path, pids } = pidFile();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const harness = hostOf({
      storage,
      pids: path,
      subprocess: (await open()).subprocess,
      session: {
        keepAlive: 'harness',
        reuse: 'shared',
      },
    });
    const { ended } = await startTurn(harness, storage);
    expect(pids().filter(alive)).toHaveLength(1);
    await takeLease(storage);
    await ended;
    // While the harness is still open: nothing else would stop it sooner.
    await until('the agent to stop', () => !pids().some(alive));
  }, 30e3);

  it('cancels its prompt on a shared agent an earlier turn started', async () => {
    const { path, pids } = pidFile();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const harness = hostOf({
      storage,
      pids: path,
      subprocess: (await open()).subprocess,
      session: {
        keepAlive: 'harness',
        reuse: 'shared',
      },
      answersOnce: true,
    });
    await harness.execute('first', {
      threadId: THREAD,
      messageId: 'first',
    });
    const answer = await harness.getAgentResponse({
      threadId: THREAD,
    });
    expect(answer.text).toBe('one two');
    const { ended } = await startTurn(harness, storage);
    expect(existsSync(`${path}.cancelled`)).toBe(false);
    await takeLease(storage);
    // The agent stays for the harness's other turns, but not at work on this one.
    await until('the prompt to be cancelled', () => existsSync(`${path}.cancelled`));
    expect(await ended).toBe('lease_lost');
    expect(pids().filter(alive)).toHaveLength(1);
  }, 30e3);

  it('stops its agent when the turn is aborted', async () => {
    const { path, pids } = pidFile();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const harness = hostOf({
      storage,
      pids: path,
      subprocess: (await open()).subprocess,
    });
    const { ended } = await startTurn(harness, storage);
    expect(pids().filter(alive)).toHaveLength(1);
    await harness.abort({
      threadId: THREAD,
    });
    await ended;
    await until('the agent to stop', () => !pids().some(alive));
  }, 30e3);
});

describe.skipIf(!POSIX).each(RUNNERS)('a turn whose agent runs %s', (_place, open) => {
  it('is resumed in the same agent when the link drops', async () => {
    const { subprocess, dropLinks } = await open();
    assert(dropLinks);
    const { path, pids } = pidFile();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const first = hostOf({
      storage,
      pids: path,
      subprocess,
    });
    const { ended } = await startTurn(first, storage);
    const reached = await dropLinks();
    expect(await ended).toBe('acp_link_lost');
    expect(pids().filter(alive)).toHaveLength(1);

    const second = hostOf({
      storage,
      pids: path,
      subprocess: reached,
      answers: 'allow',
    });
    await second.execute('go', {
      threadId: THREAD,
      messageId: 'go',
    });
    const answer = await second.getAgentResponse({
      threadId: THREAD,
    });
    expect(answer.text).toBe('one two');
    expect(pids()).toHaveLength(1);
  }, 30e3);

  it('leaves its agent to the next host even when agents stop with their host', async () => {
    const { subprocess } = await open();
    const { path, pids } = pidFile();
    const storage = createInMemoryStorage({
      swap: true,
    });
    const harness = hostOf({
      storage,
      pids: path,
      subprocess,
      killAgentsOnExit: true,
    });
    const { ended } = await startTurn(harness, storage);
    await takeLease(storage);
    await ended;
    await Bun.sleep(3e3);
    expect(pids().filter(alive)).toHaveLength(1);
  }, 30e3);
});

describe.skipIf(!POSIX)('a runner whose host goes away while an agent starts', () => {
  it('leaves no agent behind: no host learned how to reach it', async () => {
    const { path, pids } = pidFile();
    let deliver: (frame: unknown) => void = () => undefined;
    let drop: () => void = () => undefined;
    const served = serveAcpRunner({
      send: () => undefined,
      onFrame: (listener) => {
        deliver = listener;
      },
      onClose: (listener) => {
        drop = () => listener();
      },
      close: async () => undefined,
    });
    deliver({
      t: 'keep',
      id: 'h1',
      whenHostExits: 'keep',
    });
    deliver({
      t: 'start',
      id: 'h2',
      kind: 'launch',
      command: process.execPath,
      args: [
        AGENT,
      ],
      env: {
        KEEPER_AGENT_PIDS: path,
      },
    });
    drop();
    await served;
    await Bun.sleep(2e3);
    expect(pids().filter(alive)).toEqual([]);
  }, 30e3);

  it('lets go of a kept agent it was still attaching to', async () => {
    const { path, pids } = pidFile();
    const keeper = await startKeeper('runner', {
      whenHostExits: 'keep',
      detachedTimeoutMs: 1e3,
    });
    assert(keeper);
    await keeper.launch({
      command: process.execPath,
      args: [
        AGENT,
      ],
      env: {
        KEEPER_AGENT_PIDS: path,
      },
    });
    await until('the agent to start', () => pids().length === 1);
    let deliver: (frame: unknown) => void = () => undefined;
    let drop: () => void = () => undefined;
    const served = serveAcpRunner({
      send: () => undefined,
      onFrame: (listener) => {
        deliver = listener;
      },
      onClose: (listener) => {
        drop = () => listener();
      },
      close: async () => undefined,
    });
    deliver({
      t: 'attach',
      id: 'h1',
      handle: keeper.handle,
    });
    drop();
    await served;
    // With no host left, the keeper's own limit applies.
    await until('the agent to stop', () => !pids().some(alive));
  }, 30e3);
});
