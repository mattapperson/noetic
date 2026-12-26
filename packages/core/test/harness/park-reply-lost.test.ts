/**
 * Storage takes the write that parks a turn, and its reply is lost (spec 23 § Parked turns). The
 * record says that the turn is parked, so whoever waits hears that, and the host that parked it
 * still wakes it when its time comes.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/types';
import { frameworkCast, isNoeticError } from '@noetic-tools/types';
import { until } from './_counted';
import type { Saved } from './_two-holds';
import {
  as,
  ignore,
  LEASED,
  RECORD,
  savedTurn,
  stopServers,
  THREAD,
  twoHolds,
  within,
} from './_two-holds';
import { gated } from './_worker';

afterEach(stopServers);

const DUE_IN_MS = 300;

type Stored = Saved & {
  term?: number;
};

/** What storage does with the write that parks the turn, before it fails. */
type Taking = (storage: StorageAdapter, next: Stored) => Promise<void>;

const LANDS: Taking = (storage, next) => storage.set(RECORD, next);

/** A turn on a call that is denied when nobody answers in time, as its park write fails. */
async function parks(make: () => StorageAdapter, take: Taking) {
  const storage = make();
  const { open } = twoHolds();
  let count = 0;
  const harness = open(
    gated(storage, async (key, next) => {
      const record = key === RECORD ? frameworkCast<Stored | undefined>(next) : undefined;
      if (!record?.turn?.parked || count > 0) {
        return;
      }
      count += 1;
      await take(storage, record);
      throw new Error('the reply is lost');
    }),
    0,
    {
      approveToolCall: async () => ({
        action: 'hold',
        dueAt: Date.now() + DUE_IN_MS,
        onDue: 'deny',
      }),
    },
  );
  const ends: string[] = [];
  const follow = async (): Promise<void> => {
    for await (const { type } of harness.getFullStream(THREAD)) {
      const [, name = ''] = type.split(':');
      if (/^turn_(parked|cut|aborted|completed)$/.test(name)) {
        ends.push(name);
      }
    }
  };
  void ignore(follow());
  await harness.execute('go', as('start'));
  const told = await within(
    harness.getAgentResponse(THREAD).then(
      ({ parked, cut }) => parked ?? (cut ? 'cut' : 'an answer'),
      (error: unknown) => {
        assert(isNoeticError(error));
        return error.noeticError.kind;
      },
    ),
    'the turn',
  );
  expect(count).toBe(1);
  return {
    storage,
    harness,
    told,
    ends,
  };
}

describe.each([
  ...LEASED,
])('a park whose reply is lost (storage: $kind)', ({ make }) => {
  it('is told as a park, and ends here when its deadline comes', async () => {
    const { storage, harness, told, ends } = await parks(make, LANDS);
    assert(typeof told === 'object' && told.wakeAt);
    expect(ends).toEqual([
      'turn_parked',
    ]);
    expect(await harness.getNextWakeTime()).toBe(told.wakeAt);
    // Nobody wakes it but this host's own timer.
    expect(await until(async () => (await savedTurn(storage)) === undefined, 5e3)).toBe(true);
    await harness.waitForIdle();
    expect(ends.at(-1)).toBe('turn_completed');
  }, 1e4);

  it('is told as a cut when storage did not take it', async () => {
    const { harness, told } = await parks(make, async () => {});
    // The turn is still on record, and is to run again: nobody is told that it failed.
    expect(told).toBe('cut');
    await harness.abort(THREAD);
  });

  it.each([
    [
      'another host wrote the record since',
      (record: Stored): Stored => ({
        ...record,
        term: (record.term ?? 0) + 1,
      }),
    ],
    [
      'an abort stopped the turn since',
      (record: Stored): Stored => ({
        ...record,
        turn: record.turn && {
          ...record.turn,
          stopped: {
            at: 1,
            reason: 'aborted',
          },
        },
      }),
    ],
  ])('is not told as a park when %s', async (_what, since) => {
    const { told, harness } = await parks(make, (storage, next) =>
      storage.set(RECORD, since(next)),
    );
    expect(told).toBeOneOf([
      'cut',
      'cancelled',
    ]);
    await harness.close();
  });
});
