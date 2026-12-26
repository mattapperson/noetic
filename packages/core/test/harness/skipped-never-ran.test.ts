/**
 * A call that waited for an approval, and that a steer skipped, never ran. The next host knows that
 * too when the one that skipped it died before the round was on record (spec 08 § Steers).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { SteerPoint } from '@noetic-tools/types';
import {
  as,
  askOnce,
  ignore,
  leftIn,
  STORAGES,
  sentTexts,
  steerLayer,
  stopServers,
  THREAD,
  toldOf,
  twoHolds,
  untilOpen,
  userText,
  within,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

const STEER = 'and hurry';
/** Long enough that no turn parks. */
const LIVE = 6e4;
const NEVER_BEGUN = 'Skipped: a new message arrived before this tool call ran.';
const CUT = 'Interrupted while it was running. It may have taken effect.';
const isHeldKey = (key: string): boolean => key.includes(':held:');

/** `storage` for a host that dies once `isLast` says so of a write that landed. */
function dyingAfter(storage: StorageAdapter, isLast: (key: string) => boolean) {
  const died = Promise.withResolvers<void>();
  let isDead = false;
  const around = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    if (isDead) {
      return new Promise(() => undefined);
    }
    const done = await run();
    if (!isDead && isLast(key)) {
      isDead = true;
      died.resolve();
    }
    return isDead ? new Promise(() => undefined) : done;
  };
  const { swap, swapGuarded } = storage;
  const dying: StorageAdapter = {
    ...storage,
    get: (key) => (isDead ? new Promise(() => undefined) : storage.get(key)),
    set: (key, value) => around(key, () => storage.set(key, value)),
    delete: (key) => around(key, () => storage.delete(key)),
    swap: swap && ((key, prev, next) => around(key, () => swap(key, prev, next))),
    swapGuarded: swapGuarded && ((change) => around(change.key, () => swapGuarded(change))),
  };
  return {
    storage: dying,
    died: died.promise,
  };
}

/** What a host leaves that dies once it has written `writes` times to the holds that a steer skips. */
async function skippedAndDied(
  make: () => StorageAdapter,
  writes: number,
): Promise<{
  storage: StorageAdapter;
  runs: string[];
}> {
  const { runs, open } = twoHolds();
  const storage = make();
  let left = Number.POSITIVE_INFINITY;
  const { storage: dying, died } = dyingAfter(storage, (key) => {
    left -= isHeldKey(key) ? 1 : 0;
    return left === 0;
  });
  const harness = open(dying, LIVE);
  await harness.execute('start', as('start'));
  await untilOpen(harness, [
    'a',
    'b',
  ]);
  left = writes;
  void ignore(
    harness.execute(
      [
        userText(STEER),
      ],
      as('steer', 'next-item'),
    ),
  );
  await within(died, 'its last write');
  return {
    storage: await leftIn(storage, make),
    runs,
  };
}

/** What the model was told of any call, in all its rounds. */
const outputs = ({ server }: ReturnType<typeof twoHolds>): string[] =>
  server.rounds.flatMap(({ input }) =>
    (input ?? []).flatMap((entry) => {
      const text = JSON.stringify(entry);
      return text.includes('function_call_output')
        ? [
            text,
          ]
        : [];
    }),
  );

//#endregion

describe.each([
  ...STORAGES,
])('a held call that a steer skipped on a host that died then (storage: $kind)', ({ make }) => {
  // It marks each of the two.
  const BOTH = 2;

  it('is left out when an interrupt replaces the turn, and is asked about anew', async () => {
    const { storage, runs } = await skippedAndDied(make, BOTH);
    const next = twoHolds();
    const harness = next.open(storage, LIVE);
    void ignore(harness.execute('start', as('start')));
    await harness.execute('stop', as('stop', 'interrupt'));
    await untilOpen(harness, [
      'a',
      'b',
    ]);
    expect(outputs(next)).toEqual([]);
    expect(sentTexts(next.server)).toContain('stop');
    expect(runs).toEqual([]);
    expect(next.runs).toEqual([]);
  });

  it.each([
    SteerPoint.Held,
    SteerPoint.BeforeToolCall,
  ])('is told to have been skipped before it ran when the turn goes on (%s)', async (point) => {
    const { storage } = await skippedAndDied(make, BOTH);
    const next = twoHolds();
    const harness = next.open(storage, LIVE, {
      contextLayers: [
        steerLayer([
          point,
        ]),
      ],
    });
    await harness.execute('start', as('start'));
    await ignore(
      harness.execute(
        [
          userText(STEER),
        ],
        as('steer', 'next-item'),
      ),
    );
    await within(harness.getAgentResponse(THREAD), 'the turn');
    expect(toldOf(next.server)).toEqual({
      a: NEVER_BEGUN,
      b: NEVER_BEGUN,
    });
    expect(sentTexts(next.server)).toContain(STEER);
    expect(next.runs).toEqual([]);
  });

  it('is told that it may have run when an older host skipped it, which kept nothing of it', async () => {
    const { storage } = await skippedAndDied(make, BOTH);
    for (const key of (await storage.list('')).filter(isHeldKey)) {
      await storage.delete(key);
    }
    const next = twoHolds();
    const harness = next.open(storage, LIVE);
    void ignore(harness.execute('start', as('start')));
    await harness.execute('stop', as('stop', 'interrupt'));
    await within(harness.getAgentResponse(THREAD), 'the turn');
    expect(toldOf(next.server)).toEqual({
      a: CUT,
      b: CUT,
    });
  });
});

describe.each([
  ...STORAGES,
])('what is kept of a held call that a steer skipped (storage: $kind)', ({ make }) => {
  it('is no open question, and goes as its turn ends', async () => {
    const storage = make();
    // How many the storage has as each turn asks the model the last time.
    const kept: number[] = [];
    let turns = 0;
    const heldKeys = async (): Promise<string[]> => (await storage.list('')).filter(isHeldKey);
    // Every turn asks for the same two calls, under the same ids.
    const { server, open, runs } = twoHolds(undefined, async (input) => {
      const isSkipped = input
        .slice(input.findLastIndex((entry) => JSON.stringify(entry).includes(`start ${turns}`)))
        .some((entry) => JSON.stringify(entry).includes('function_call_output'));
      if (isSkipped) {
        kept.push((await heldKeys()).length);
        shown.push(await harness.pending(THREAD));
        const stored = JSON.stringify(await harness.getStoredThread(THREAD.threadId));
        shown.push(stored.includes('call_') ? stored : []);
      }
      return askOnce(isSkipped ? input : []);
    });
    const shown: unknown[] = [];
    const harness = open(storage, LIVE);
    for (turns = 1; turns <= 4; turns += 1) {
      await harness.execute(`start ${turns}`, as(`start-${turns}`));
      await untilOpen(harness, [
        'a',
        'b',
      ]);
      await harness.execute(
        [
          userText(`${STEER} ${turns}`),
        ],
        as(`steer-${turns}`, 'next-item'),
      );
      await harness.waitForIdle();
      expect(await heldKeys()).toEqual([]);
    }
    expect(kept).toEqual([
      2,
      2,
      2,
      2,
    ]);
    expect(shown.flat()).toEqual([]);
    expect(runs).toEqual([]);
    expect(server.rounds).toHaveLength(8);
  });
});
