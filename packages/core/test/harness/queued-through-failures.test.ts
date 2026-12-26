/**
 * A message that waits behind a turn as storage fails, once or until the thread rests, whichever way
 * that turn ends. `execute()` resolved, so it is not lost: it runs, or whoever waits is told and it
 * can be sent again (spec 23a § New or a copy).
 */

import { describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { CountedThread, send, statusOf, until } from './_counted';
import { gated, THREAD } from './_worker';

//#region Types

const MAX_OPS = 200;
/** Runs every cell: otherwise a steer as it is sent, and any other message after that. */
const IS_FULL = process.env.QUEUED_FULL === '1';
/** How many operations are tried at once, each on a thread of its own. */
const LANES = 8;
/** How long one attempt may take. What waits longer hangs, and is reported as that. */
const ATTEMPT_MS = 1e4;
const FIRST = 'one';
const WAITING = 'two';
const HELD = 'hold x';
const KINDS = [
  'plain',
  'swap',
  'guarded',
] as const;
/** What becomes of the turn that the message waits behind. */
const ENDS = [
  'answers',
  'parks',
  'is aborted',
  'is aborted elsewhere',
  'is replaced',
  'rests, parked, and is aborted',
] as const;
const MODES = [
  'next-turn',
  'next-item',
] as const;
/**
 * The operation fails alone, or with all that follow until the thread rests: of each kind, or the
 * writes only. Or it is a write that storage takes, and only its reply is lost.
 */
const FAILURES = [
  'loses a reply',
  'heals',
  'lasts',
  'lasts for writes',
] as const;

const FAULTS_OF_USAGE = [
  'fails',
  'lands and fails',
] as const;

/** Whether storage works until the message was sent. */
const SENT = [
  'after it was sent',
  'as it is sent',
] as const;

interface Cell {
  readonly kind: (typeof KINDS)[number];
  readonly end: (typeof ENDS)[number];
  readonly mode: (typeof MODES)[number];
  readonly failure: (typeof FAILURES)[number];
  readonly since: (typeof SENT)[number];
}

const CELLS: ReadonlyArray<Cell> = KINDS.flatMap((kind) =>
  // Without a lease no turn parks, or hears of another host.
  ENDS.filter(
    (end) =>
      kind !== 'plain' ||
      end.startsWith('answers') ||
      end === 'is aborted' ||
      end === 'is replaced',
  ).flatMap((end) =>
    MODES.flatMap((mode) =>
      FAILURES.flatMap((failure) =>
        SENT.map((since) => ({
          kind,
          end,
          mode,
          failure,
          since,
        })),
      ),
    ),
  ),
).filter(
  ({ mode, since }) => IS_FULL || (mode === 'next-turn') === (since === 'after it was sent'),
);

//#endregion

//#region Helpers

const quietly = (work: Promise<unknown>): Promise<unknown> => work.catch(() => undefined);

/** Whether an operation fails after the first one that did. The turn keeps its lease as writes fail. */
const isFailing = (failure: Cell['failure'], key: string, next: unknown): boolean =>
  failure === 'lasts' ||
  (failure === 'lasts for writes' && next !== undefined && !key.startsWith('turn-lease'));

/** `storage` whose writes, deletions too, happen before `after` is called. */
function writing(storage: StorageAdapter, after: (key: string) => void): StorageAdapter {
  const { swap, swapGuarded } = storage;
  const around = async <T>(key: string, write: () => Promise<T>): Promise<T> => {
    const written = await write();
    after(key);
    return written;
  };
  return {
    ...storage,
    set: (key, value) => around(key, () => storage.set(key, value)),
    delete: (key) => around(key, () => storage.delete(key)),
    ...(swap && {
      swap: (key, prev, next) => around(key, () => swap(key, prev, next)),
    }),
    ...(swapGuarded && {
      swapGuarded: (change) => around(change.key, () => swapGuarded(change)),
    }),
  };
}

const EventSchema = z.object({
  type: z.string().startsWith('counted:turn_'),
  data: z.object({
    turnId: z.string(),
    messageIds: z.array(z.string()).optional(),
    errorKind: z.string().optional(),
    reason: z.string().optional(),
  }),
});

/** What whoever follows the thread's events hears: how the first turn that has a message ended, by its id. */
function follow(host: AgentHarness): ReadonlyMap<string, string> {
  const turns = new Map<string, readonly string[]>();
  const heard = new Map<string, string>();
  const listen = async (): Promise<void> => {
    for await (const event of host.getFullStream(THREAD)) {
      const { type = '', data } = EventSchema.safeParse(event).data ?? {};
      if (!data) {
        continue;
      }
      if (data.messageIds) {
        turns.set(data.turnId, data.messageIds);
        continue;
      }
      for (const id of turns.get(data.turnId) ?? []) {
        if (!heard.has(id)) {
          heard.set(
            id,
            type === 'counted:turn_cut'
              ? 'cut'
              : (data.errorKind ?? data.reason ?? type.slice('counted:turn_'.length)),
          );
        }
      }
    }
  };
  void quietly(listen());
  return heard;
}

/**
 * What is wrong with how the first turn is said to have ended: what the record says of it decides.
 * One that goes on, as when an abort could not be stored, is not said to be over.
 */
async function endProblem(
  host: AgentHarness,
  heard: string | undefined,
  canTell: boolean,
): Promise<string> {
  const { turn, messages } = (await host.getStoredThread(THREAD.threadId)) ?? {};
  const isOwn = turn?.messageIds.includes(FIRST) === true;
  const status = messages?.find(({ id }) => id === FIRST)?.status;
  if (status === 'answered') {
    return heard === 'completed' ? '' : `answered, but told ${heard}`;
  }
  if (isOwn && turn?.parked) {
    return heard === 'parked' ? '' : `parked, but told ${heard}`;
  }
  if (status === 'dropped') {
    return heard === 'cancelled' || (!canTell && heard !== 'completed')
      ? ''
      : `aborted, but told ${heard}`;
  }
  return heard === 'cancelled' || heard === 'completed' ? `goes on, but told ${heard}` : '';
}

/**
 * Lets time go by until the message ran, with nothing but the routine wakes that the harness asks
 * for. Resolves whether it did, or waits for a person.
 */
async function startsByItself(thread: CountedThread, host: AgentHarness): Promise<boolean> {
  for (let wakes = 0; wakes < 6 && thread.countOf(WAITING) === 0; wakes += 1) {
    const due = await host.getNextWakeTime();
    if (due === undefined) {
      return (await host.pending(THREAD)).length > 0;
    }
    thread.ahead = Math.max(thread.ahead, due - Date.now() + 1);
    await host.wake();
    await host.waitForIdle();
  }
  return thread.countOf(WAITING) > 0;
}

/** Whether whoever waits for the thread is told of a failure. */
const isTold = (host: AgentHarness): Promise<boolean> =>
  Promise.race([
    host.getAgentResponse(THREAD).then(
      () => false,
      () => true,
    ),
    Bun.sleep(300).then(() => false),
  ]);

const FINISH: Record<Cell['end'], (host: AgentHarness, thread: CountedThread) => Promise<unknown>> =
  {
    answers: () => Promise.resolve(),
    parks: () => Promise.resolve(),
    'is aborted': (host) => quietly(host.abort(THREAD)),
    'is aborted elsewhere': (_host, thread) => quietly(thread.open().abort(THREAD)),
    'rests, parked, and is aborted': (host) => quietly(host.abort(THREAD)),
    'is replaced': (host) =>
      quietly(
        send(host, 'three', {
          deliveryMode: 'interrupt',
        }),
      ),
  };

/** What is wrong once operation `at` failed. */
async function outcomeAt(
  { kind, end, mode, failure, since }: Cell,
  at: number,
): Promise<{
  failed: string;
  problem: string;
}> {
  const thread = new CountedThread(kind);
  let count = Number.NEGATIVE_INFINITY;
  let failed = '';
  const fail = (does: string, key: string): never => {
    failed ||= `${does} ${key.replace(/[\da-f-]{36}/, '…')}`;
    throw new Error('disk');
  };
  const host = thread.open(
    failure === 'loses a reply'
      ? writing(thread.storage, (key) => {
          count += 1;
          if (count === at) {
            fail('wrote', key);
          }
        })
      : gated(thread.storage, (key, next) => {
          count += 1;
          if (count === at || (count > at && isFailing(failure, key, next))) {
            fail(next === undefined ? 'reads' : 'writes', key);
          }
        }),
  );
  const heard = follow(host);
  thread.hold(FIRST);
  await send(host, FIRST);
  await until(() => thread.countOf(FIRST) > 0, 5e3);
  const isAtRest = end.startsWith('rests');
  if (end === 'parks' || isAtRest) {
    await send(host, HELD, {
      deliveryMode: 'next-item',
    });
  }
  if (isAtRest) {
    thread.letGo();
    await host.getAgentResponse(THREAD);
  }
  if (since === 'as it is sent') {
    count = 0;
  }
  const isRejected = await send(host, WAITING, {
    deliveryMode: mode,
  }).then(
    () => false,
    () => true,
  );
  const told = host.getAgentResponse(THREAD).then(
    () => false,
    () => true,
  );
  if (since === 'after it was sent') {
    count = 0;
  }
  const finished = FINISH[end](host, thread);
  thread.letGo();
  await finished;
  await host.waitForIdle();
  await Bun.sleep(20);
  await host.waitForIdle();
  count = Number.NEGATIVE_INFINITY;
  const wasTold =
    isRejected ||
    (await isTold(host)) ||
    (await Promise.race([
      told,
      Bun.sleep(20).then(() => false),
    ]));
  const toldWrong = isAtRest
    ? ''
    : await endProblem(
        host,
        heard.get(FIRST),
        // With storage gone, a host does not hear of the abort that another one made.
        // One that was cut goes on until the `interrupt` begins.
        end !== 'is replaced' && (end !== 'is aborted elsewhere' || failure !== 'lasts'),
      );
  const problem = await problemWith(thread, host, {
    kind,
    end,
    isRejected,
    wasTold,
    // A steer can have been in the turn that failed.
    isNamed: () => mode === 'next-item' || heard.has(WAITING),
  });
  thread.stop();
  return {
    failed,
    problem: [
      toldWrong,
      problem,
    ]
      .filter(Boolean)
      .join('; '),
  };
}

/** What is wrong with what became of the message, once storage works again. */
async function problemWith(
  thread: CountedThread,
  host: AgentHarness,
  {
    kind,
    end,
    isRejected,
    wasTold,
    isNamed,
  }: Pick<Cell, 'kind' | 'end'> & {
    isRejected: boolean;
    wasTold: boolean;
    /** Whether some turn was said to have the message. */
    isNamed: () => boolean;
  },
): Promise<string> {
  const isWaiting = (await statusOf(host, WAITING)) === 'waiting';
  const record = await thread.storage.get<{
    turn?: {
      takenSteers?: string[];
    };
    steers?: unknown;
    unanswered?: unknown;
  }>('session:t');
  // One that the turn had taken goes with that, also when it failed.
  // Without a lease no wake starts what is kept: the next message does.
  const isBehind = isWaiting && kind !== 'plain' && !record?.turn?.takenSteers?.includes(WAITING);
  if (isBehind && !(await startsByItself(thread, host))) {
    return `nothing is to start it: ${JSON.stringify(record)}`;
  }
  await thread.finish([
    host,
    thread.open(),
  ]);
  const isGivenUp = end.includes('is ');
  if (thread.countOf(WAITING) === 0) {
    const status = await statusOf(host, WAITING);
    if (status === 'dropped') {
      return isGivenUp ? '' : 'dropped';
    }
    if (!wasTold) {
      return `lost, ${status}`;
    }
    if (!isRejected && !isGivenUp && !isNamed()) {
      return 'told, but not of which message';
    }
    await send(host, WAITING);
    await host.waitForIdle();
    await thread.finish([
      host,
    ]);
  }
  return thread.repeatsOf(WAITING);
}

/** What goes wrong at each operation, until there is none left. */
async function wrongIn(cell: Cell): Promise<string[]> {
  const wrong: string[] = [];
  for (let from = 1; from < MAX_OPS; from += LANES) {
    const found = await Promise.all(
      Array.from(
        {
          length: LANES,
        },
        (_, lane) =>
          Promise.race([
            outcomeAt(cell, from + lane),
            Bun.sleep(ATTEMPT_MS).then(() => ({
              failed: 'an operation',
              problem: 'hangs',
            })),
          ]),
      ),
    );
    for (const [lane, { failed, problem }] of found.entries()) {
      if (problem) {
        wrong.push(`operation ${from + lane}, ${failed || 'which did not come'}: ${problem}`);
      }
    }
    if (found.some(({ failed }) => failed === '')) {
      return wrong;
    }
  }
  throw new Error('there is no end to the operations');
}

//#endregion

describe('the usage of a turn whose answer is stored', () => {
  const inputTokensOf = async (thread: CountedThread): Promise<unknown> =>
    (
      await thread.storage.get<{
        usage?: {
          inputTokens: number;
        };
      }>('session:t')
    )?.usage?.inputTokens;

  it.each(KINDS)('is counted with the next one when storage did not take it, %s', async (kind) => {
    const clean = new CountedThread(kind);
    const host = clean.open();
    for (const text of [
      FIRST,
      WAITING,
    ]) {
      await send(host, text);
      expect((await host.getAgentResponse(THREAD)).text).toBe(`re: ${text}`);
    }
    const expected = await inputTokensOf(clean);
    clean.stop();
    expect(expected).toBeGreaterThan(0);

    let missed = 0;
    for (const fault of FAULTS_OF_USAGE) {
      const thread = new CountedThread(kind);
      const { storage } = thread;
      let isArmed = false;
      const failing = thread.open(
        gated(storage, async (key, next) => {
          const record = z
            .looseObject({
              turn: z.unknown().optional(),
              done: z.array(z.unknown()).optional(),
            })
            .safeParse(next).data;
          // The answer is stored, and the write that follows it is that of the usage.
          if (!isArmed || key !== 'session:t' || !record?.done) {
            return;
          }
          const stored = await storage.get<{
            done?: unknown[];
          }>(key);
          if (stored?.done?.length !== record.done.length) {
            return;
          }
          isArmed = false;
          missed += 1;
          if (fault === 'lands and fails') {
            await storage.set(key, next);
          }
          throw new Error('disk');
        }),
      );
      isArmed = true;
      await send(failing, FIRST);
      expect((await failing.getAgentResponse(THREAD)).text).toBe(`re: ${FIRST}`);
      await send(failing, WAITING);
      expect((await failing.getAgentResponse(THREAD)).text).toBe(`re: ${WAITING}`);
      expect(await inputTokensOf(thread)).toBe(expected);
      thread.stop();
    }
    expect(missed).toBe(FAULTS_OF_USAGE.length);
  });
});

describe('a message that waits behind a turn as storage fails', () => {
  it.each(
    CELLS,
  )('is not lost when that turn $end, $kind, $mode, a failure that $failure, $since', async (cell) => {
    expect(await wrongIn(cell)).toEqual([]);
  }, 12e4);
});
