/**
 * An `abort()` of a running invocation whose storage fails, or whose host dies, at any operation:
 * the invocation is withdrawn all the same, and the one queued behind it runs (spec 23a § Sessions).
 */

import { describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import {
  AgentHarness,
  contextInvocations,
  contextThread,
  createMessage,
  NoeticErrorImpl,
  runCode,
} from '../../src/index';
import type { Fault } from './_worker';
import { FAULTS, faulty, storageOf } from './_worker';

const threadId = contextThread({
  account: 'account',
  workspace: 'workspace',
  agent: 'agent',
  conversation: 'conversation',
  key: 'planner',
  generation: '1',
});
const REVISION = 'r1';
const MAX_OPS = 60;
const KINDS = [
  'swap',
  'guarded',
] as const;
type Kind = (typeof KINDS)[number];

interface Host {
  readonly harness: AgentHarness;
  readonly journal: ReturnType<typeof contextInvocations>;
}

function hostOn(adapter: StorageAdapter, onRun: () => Promise<unknown>): Host {
  const harness = new AgentHarness({
    name: 'context',
    params: {},
    version: REVISION,
    agentGraph: runCode({
      id: 'work',
      execute: async (_input: string, ctx) => {
        await onRun();
        if (ctx.aborted) {
          throw new NoeticErrorImpl({
            kind: 'cancelled',
            reason: 'aborted',
          });
        }
        return 'done';
      },
    }),
    environment: {
      storage: {
        adapter,
      },
    },
  });
  return {
    harness,
    journal: contextInvocations(harness, async () => true),
  };
}

async function queue({ journal }: Host, id: string): Promise<void> {
  const ticket = {
    threadId,
    id,
    fence: 1,
  };
  (
    await journal.prepare(ticket, REVISION, [
      createMessage(id, 'user'),
    ])
  ).unwrap();
  (await journal.accept(ticket)).unwrap();
}

async function statusOf({ journal }: Host, id: string): Promise<string> {
  return (
    await journal.receipt({
      threadId,
      id,
    })
  ).unwrap().status;
}

interface Ending {
  /** Whether the operation was reached. */
  readonly isHit: boolean;
  /** Whether `abort()` resolved. */
  readonly hasResolved: boolean;
  readonly storage: StorageAdapter;
  /** A host that comes after the one that aborted. */
  readonly next: Host;
}

/** Abort `one`, with `two` queued behind it, as the operation with number `at` goes wrong. */
async function abortWith(kind: Kind, fault: Fault, at: number): Promise<Ending> {
  const storage = storageOf(kind);
  const broken = faulty(storage, fault);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = hostOn(broken.storage, () => {
    entered.resolve();
    return release.promise;
  });
  await queue(first, 'one');
  await first.harness.wake({
    threadId,
  });
  await entered.promise;
  await queue(first, 'two');
  broken.arm(at);
  let hasResolved = false;
  const aborted = first.harness
    .abort({
      threadId,
    })
    .then(() => {
      hasResolved = true;
    })
    .catch(() => undefined);
  await Bun.sleep(1);
  release.resolve();
  await Promise.race([
    aborted,
    Bun.sleep(40),
  ]);
  broken.disarm();
  broken.die();
  // The lease of a host that died runs out.
  const key = `turn-lease:${threadId}`;
  const lease = await storage.get<object>(key);
  await storage.set(key, {
    ...lease,
    heldUntil: 0,
  });
  return {
    isHit: broken.isHit(),
    hasResolved,
    storage,
    next: hostOn(storage, async () => undefined),
  };
}

/** Try every operation, until one is not reached any more. */
async function eachOperation(
  kind: Kind,
  fault: Fault,
  check: (ending: Ending) => Promise<string | undefined>,
): Promise<{
  tried: number;
  wrong: string[];
}> {
  const wrong: string[] = [];
  for (let at = 1; at < MAX_OPS; at += 1) {
    const ending = await abortWith(kind, fault, at);
    if (!ending.isHit) {
      return {
        tried: at - 1,
        wrong,
      };
    }
    const problem = await check(ending);
    if (problem) {
      wrong.push(`operation ${at}: ${problem}`);
    }
  }
  throw new Error('there is no end to the operations');
}

const CASES = KINDS.flatMap((kind) =>
  FAULTS.map(
    (fault) =>
      [
        kind,
        fault,
      ] as const,
  ),
);

describe('an abort of a running invocation, on storage with', () => {
  it.each(CASES)('%s, when an operation %s: a wake runs what is behind it', async (kind, fault) => {
    const { tried, wrong } = await eachOperation(
      kind,
      fault,
      async ({ next, hasResolved, storage }) => {
        const before = await statusOf(next, 'one');
        if (hasResolved && before !== 'withdrawn') {
          return `abort() resolved, and it is ${before}`;
        }
        const isMarked = JSON.stringify(await storage.get(`session:${threadId}`)).includes(
          'sentAgain',
        );
        for (let i = 0; i < 3; i += 1) {
          if ((await statusOf(next, 'two')) !== 'completed') {
            expect(await next.harness.getNextWakeTime()).toBeLessThanOrEqual(Date.now());
          }
          await next.harness.wake();
          await next.harness.waitForIdle();
        }
        const after = `${await statusOf(next, 'one')} ${await statusOf(next, 'two')}`;
        // Before anything says that it was aborted, a host that dies left it cut off: it goes on.
        const isRight =
          after === 'withdrawn completed' ||
          (!hasResolved && !isMarked && after === 'completed completed');
        return isRight ? undefined : after;
      },
    );
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(5);
  });

  it.each(CASES)('%s, when an operation %s: a second abort withdraws it', async (kind, fault) => {
    const { wrong } = await eachOperation(kind, fault, async ({ next }) => {
      await next.harness.abort({
        threadId,
      });
      const after = await statusOf(next, 'one');
      return after === 'withdrawn' ? undefined : after;
    });
    expect(wrong).toEqual([]);
  });

  it.each(KINDS)('%s, by another host, leaves the one that runs to end it', async (kind) => {
    const storage = storageOf(kind);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = hostOn(storage, () => {
      entered.resolve();
      return release.promise;
    });
    const second = hostOn(storage, async () => undefined);
    await queue(first, 'one');
    await first.harness.wake({
      threadId,
    });
    await entered.promise;
    await second.harness.abort({
      threadId,
    });
    expect(await statusOf(second, 'one')).toBe('running');
    release.resolve();
    await first.harness.waitForIdle();
    await second.harness.wake();
    expect(await statusOf(second, 'one')).toBe('withdrawn');
  });
});
