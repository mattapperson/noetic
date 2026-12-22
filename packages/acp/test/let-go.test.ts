/**
 * A host that loses its lease, or whose turn is cut to be resumed, lets go of
 * its agent instead of stopping it, so the host that takes the turn over finds
 * the agent still at work. An abort of the turn still stops the agent. Real
 * keepers and agent processes.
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
import { customAcpAgent } from '../src/agents';

const POSIX = process.platform !== 'win32';
const AGENT = fileURLToPath(new URL('./fixtures/keeper-agent.ts', import.meta.url));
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
  /** Told of the step's context as it starts. */
  onContext?: (ctx: Pick<Context, 'abort'>) => void;
}): AgentHarness {
  const harness = new AgentHarness({
    name: 'let-go',
    params: {},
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
            onPermissionRequest: () => new Promise(() => undefined),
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
}

const PLACES: Array<
  [
    string,
    () => Promise<Place>,
  ]
> = [
  [
    'on this machine',
    async () => ({
      subprocess: createLocalSubprocessAdapter(),
    }),
  ],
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
