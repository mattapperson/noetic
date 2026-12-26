/**
 * A turn that replaces another does so in the write that begins it, and by what storage holds then
 * (spec 23a § New or a copy). Here a message comes to a thread whose host died in a turn that waits
 * for an approval, and something else happens before each storage operation up to that write.
 */

import { describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { approve, CountedThread, send, statusOf, until } from './_counted';
import { gated, THREAD } from './_worker';

//#region Types

const MAX_OPS = 100;
const LANES = 8;
/** The message of the turn that is replaced, and the one that replaces it. */
const OLD = 'hold old';
const NEW = 'new';
const OTHER = 'other';
const RECORD = 'session:t';

const KINDS = [
  'plain',
  'swap',
  'guarded',
] as const;
const MODES = [
  'next-turn',
  'interrupt',
] as const;
const EVENTS = [
  'a decision here',
  'a decision elsewhere',
  'an abort here',
  'an abort elsewhere',
  'the old message again here',
  'the old message again elsewhere',
  'a turn elsewhere',
  'the death of the host',
  'a failure',
  'a failure that lasts for writes',
  'a lost reply',
] as const;

interface Cell {
  readonly kind: (typeof KINDS)[number];
  readonly mode: (typeof MODES)[number];
  readonly event: (typeof EVENTS)[number];
}

interface Hosts {
  readonly here: AgentHarness;
  readonly elsewhere: AgentHarness;
}

//#endregion

//#region Helpers

const RecordSchema = z.object({
  turn: z
    .object({
      messageIds: z.array(z.string()),
      parked: z.unknown().optional(),
    })
    .optional(),
});

const turnIn = (record: unknown) => RecordSchema.safeParse(record).data?.turn;
const forEver = (): Promise<never> => new Promise(() => {});
const succeeds = (work: Promise<unknown>): Promise<boolean> =>
  work.then(
    () => true,
    () => false,
  );
const within = <T>(work: Promise<T>, ms: number): Promise<T | undefined> =>
  Promise.race([
    work,
    Bun.sleep(ms).then(() => undefined),
  ]);

/** Leaves the turn of `OLD` on record, cut off as it waits for an approval. */
async function dieWaiting(thread: CountedThread): Promise<void> {
  let isDead = false;
  const dying = thread.open(
    gated(thread.storage, (key, next) => {
      isDead ||= key === RECORD && turnIn(next)?.parked !== undefined;
      return isDead ? forEver() : undefined;
    }),
  );
  await send(dying, OLD);
  await until(async () => isDead || (await dying.pending(THREAD)).length > 0, 5e3);
  isDead = true;
  await thread.expire();
}

/** Approves the call of `OLD`. Resolves whether it still waited for that. */
async function decide(host: AgentHarness): Promise<boolean> {
  const isPending = (await host.pending(THREAD)).length > 0;
  return isPending && (await succeeds(approve(host, OLD)));
}

/** What happens. Resolves whether it was accepted. */
const HAPPENS: Partial<
  Record<Cell['event'], (hosts: Hosts, thread: CountedThread) => Promise<boolean>>
> = {
  'a decision here': ({ here }) => decide(here),
  'a decision elsewhere': ({ elsewhere }) => decide(elsewhere),
  'an abort here': ({ here }) => succeeds(here.abort(THREAD)),
  'an abort elsewhere': ({ elsewhere }) => succeeds(elsewhere.abort(THREAD)),
  'the old message again here': ({ here }) => succeeds(send(here, OLD)),
  'the old message again elsewhere': ({ elsewhere }) => succeeds(send(elsewhere, OLD)),
  'a turn elsewhere': async ({ elsewhere }, thread) => {
    await thread.expire();
    const isSent = await succeeds(send(elsewhere, OTHER));
    await until(() => thread.countOf(OTHER) > 0, 200);
    return isSent;
  },
};

const isBegin = (key: string, next: unknown): boolean =>
  key === RECORD && turnIn(next)?.messageIds.includes(NEW) === true;

const fail = (): never => {
  throw new Error('disk');
};

/** What an operation of the host meets once the event has happened. */
async function meetAfterwards(event: Cell['event'], key: string, next: unknown): Promise<void> {
  if (event === 'the death of the host') {
    await forEver();
  }
  const isWrite = next !== undefined && !key.startsWith('turn-lease');
  if (event === 'a failure that lasts for writes' && isWrite) {
    fail();
  }
}

/** The event happens right before an operation of the host. */
async function meet(event: Cell['event'], happen: () => Promise<unknown>): Promise<void> {
  if (event === 'the death of the host') {
    await forEver();
  }
  if (event.startsWith('a failure')) {
    fail();
  }
  await happen();
}

/** `storage` for a host to which the event of `cell` happens at its operation `at`. */
function eventful(
  storage: StorageAdapter,
  { kind, event }: Cell,
  {
    at,
    happen,
  }: {
    at: number;
    happen: () => Promise<unknown>;
  },
): {
  storage: StorageAdapter;
  readonly state: {
    count: number;
    hasHappened: boolean;
    hasBegun: boolean;
  };
} {
  const state = {
    count: 0,
    hasHappened: false,
    hasBegun: false,
  };
  const isReplyLost = event === 'a lost reply';
  const before = async (key: string, next?: unknown): Promise<void> => {
    if (state.hasHappened) {
      return meetAfterwards(event, key, next);
    }
    if (state.hasBegun) {
      return;
    }
    state.count += 1;
    // Without `swap` nothing guards the moment between the last read and the write (spec 23a).
    const isOpen = kind === 'plain' && HAPPENS[event] !== undefined && isBegin(key, next);
    if (state.count !== at || isOpen || isReplyLost) {
      state.hasBegun ||= isBegin(key, next) && !isReplyLost;
      return;
    }
    state.hasHappened = true;
    await meet(event, happen);
  };
  const after = (key: string, next: unknown): void => {
    if (!isReplyLost || state.hasBegun || state.hasHappened) {
      return;
    }
    if (state.count >= at) {
      state.hasHappened = true;
      fail();
    }
    state.hasBegun = isBegin(key, next);
  };
  const { swap, swapGuarded } = storage;
  const landing: StorageAdapter = {
    ...storage,
    set: async (key, value) => {
      await storage.set(key, value);
      after(key, value);
    },
    ...(swap && {
      swap: async (key, prev, next) => {
        const isSaved = await swap(key, prev, next);
        after(key, next);
        return isSaved;
      },
    }),
    ...(swapGuarded && {
      swapGuarded: async (change) => {
        const isSaved = await swapGuarded(change);
        after(change.key, change.next);
        return isSaved;
      },
    }),
  };
  return {
    storage: gated(landing, before),
    state,
  };
}

/**
 * Everything that can still go on does, on one host after another. A turn that cannot park waits for
 * an approval as it runs.
 */
async function settle(hosts: readonly AgentHarness[]): Promise<void> {
  for (const host of hosts) {
    for (let quiet = 0, tries = 0; quiet < 3 && tries < 300; tries += 1) {
      await approve(host).catch(() => undefined);
      if (host.getStatus(THREAD).kind === 'idle') {
        await within(
          host.wake(THREAD).catch(() => undefined),
          20,
        );
      }
      await Bun.sleep(2);
      quiet = host.getStatus(THREAD).kind === 'idle' ? quiet + 1 : 0;
    }
  }
}

/** What is wrong with what became of `text`, which is sent again when it is still to be. */
async function problemOf({
  thread,
  host,
  text,
  mayDrop,
  mayRetry,
}: {
  thread: CountedThread;
  host: AgentHarness;
  text: string;
  mayDrop: boolean;
  mayRetry: boolean;
}): Promise<string> {
  if (thread.countOf(text) === 0) {
    const status = await statusOf(host, text);
    if (status === 'dropped') {
      return mayDrop ? '' : `${text} was dropped`;
    }
    if (!mayRetry) {
      return `${text} did not run: ${status}`;
    }
    await send(host, text);
    await settle([
      host,
    ]);
  }
  const repeats = thread.repeatsOf(text);
  return repeats && `${text} ${repeats}`;
}

async function outcomeAt(
  cell: Cell,
  at: number,
): Promise<{
  hasHappened: boolean;
  problem: string;
}> {
  const { kind, mode, event } = cell;
  const thread = new CountedThread(kind);
  await dieWaiting(thread);
  const elsewhere = thread.open();
  let isAccepted = false;
  const { storage, state } = eventful(thread.storage, cell, {
    at,
    happen: async () => {
      // One that waits for this start to end goes on beside it.
      await within(
        (
          HAPPENS[event]?.(
            {
              here,
              elsewhere,
            },
            thread,
          ) ?? Promise.resolve(false)
        ).then((accepted) => {
          isAccepted = accepted;
        }),
        300,
      );
    },
  });
  const here: AgentHarness = thread.open(storage);
  const isSent = await within(
    succeeds(
      send(here, NEW, {
        deliveryMode: mode,
      }),
    ),
    1e3,
  );
  const told = succeeds(here.getAgentResponse(THREAD));
  // One that waits for a person where turns cannot park goes on below.
  const rests = kind === 'plain' ? 100 : 2e3;
  await within(here.waitForIdle(), rests);
  await within(elsewhere.waitForIdle(), rests);
  const isFailure = event.startsWith('a failure') || event === 'a lost reply';
  // Storage works again.
  state.hasHappened &&= event === 'the death of the host';
  const hasHappened = state.hasHappened || isAccepted || (isFailure && state.count >= at);
  state.hasBegun = true;
  const isAbort = event.startsWith('an abort');
  const isDead = event === 'the death of the host';
  const wasTold = (await within(told, 100)) === false;
  await thread.expire();
  const fresh = thread.open();
  await settle(
    isDead
      ? [
          fresh,
        ]
      : [
          here,
          elsewhere,
          fresh,
        ],
  );
  const problems = [
    await problemOf({
      thread,
      host: fresh,
      text: NEW,
      mayDrop: isAbort,
      mayRetry: isDead || isSent !== true || wasTold,
    }),
    await problemOf({
      thread,
      host: fresh,
      text: OLD,
      // It began elsewhere again, and parked: an `interrupt` drops what such a turn had.
      mayDrop: isAbort || (mode === 'interrupt' && event === 'the old message again elsewhere'),
      // Its host died. Unless it was decided about or came again, it runs when it is sent again.
      mayRetry:
        !isAccepted ||
        isAbort ||
        event === 'a turn elsewhere' ||
        (mode === 'interrupt' && event.startsWith('a decision')),
    }),
  ];
  thread.stop();
  return {
    hasHappened,
    problem: problems.filter(Boolean).join('; '),
  };
}

/** What goes wrong at each operation, until the turn has begun. */
async function wrongIn(cell: Cell): Promise<string[]> {
  const wrong: string[] = [];
  for (let from = 1; from < MAX_OPS; from += LANES) {
    const found = await Promise.all(
      Array.from(
        {
          length: LANES,
        },
        (_, lane) => outcomeAt(cell, from + lane),
      ),
    );
    for (const [lane, { problem }] of found.entries()) {
      if (problem) {
        wrong.push(`at ${from + lane}: ${problem}`);
      }
    }
    if (found.every(({ hasHappened }) => !hasHappened)) {
      expect(from).toBeGreaterThan(1);
      return wrong;
    }
  }
  throw new Error('there is no end to the operations');
}

//#endregion

describe('a turn that replaces one whose host died', () => {
  it.each(
    KINDS.flatMap((kind) =>
      MODES.flatMap((mode) =>
        // Without `swap` nothing keeps two hosts apart (spec 23 § One writer per turn).
        EVENTS.filter((event) => kind !== 'plain' || !event.endsWith('elsewhere')).map((event) => ({
          kind,
          mode,
          event,
        })),
      ),
    ),
  )('loses and repeats nothing, $kind, $mode, with $event before its write', async (cell) => {
    expect(await wrongIn(cell)).toEqual([]);
  }, 6e4);
});
