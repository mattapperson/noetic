/**
 * The message of a turn whose host died, delivered with an `interrupt` and with others, and one that
 * was sent again to a turn that finishes all the same (spec 23a § New or a copy).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { DeliveryMode, StorageAdapter } from '@noetic-tools/types';
import { stepLedgerPrefix } from '../../src/runtime/durable/step-ledger';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { until } from './_counted';
import type { Harness } from './_delivery';
import { holding, runToEnd } from './_delivery';
import {
  allow,
  as,
  askOnce,
  holdElsewhere,
  ignore,
  RECORD,
  STORAGES,
  savedTurn,
  sentTexts,
  settle,
  stopServers,
  THREAD,
  twoHolds,
  untilOpen,
  userText,
} from './_two-holds';
import { faulty } from './_worker';

//#region Helpers

afterEach(stopServers);

const SHARED = STORAGES.filter(({ kind }) => kind !== 'none');

/** Has the record keep the message `id` for a turn of its own, as another host would. */
async function keep(storage: StorageAdapter, id: string, turn?: object): Promise<void> {
  const record = await storage.get<{
    turn?: object;
  }>(RECORD);
  await storage.set(RECORD, {
    ...record,
    turn: {
      ...record?.turn,
      ...turn,
    },
    steers: [
      {
        id,
        input: [
          userText(id),
        ],
        deliveryMode: 'next-turn',
        enqueuedAt: 1,
      },
    ],
  });
}

async function statuses(harness: Harness): Promise<Record<string, string>> {
  const { messages = [] } = (await harness.getStoredThread('t')) ?? {};
  return Object.fromEntries(
    messages.map(({ id, status }) => [
      id,
      status,
    ]),
  );
}

/**
 * The host of `start` dies once `a` has run, with `kept` waiting behind the turn. `sent` then come
 * together to another host. Resolves what the model heard, which tools ran, and what is said of each.
 */
async function deliver(
  storage: StorageAdapter,
  {
    state,
    sent,
    again = 'next-turn',
  }: {
    state: 'cut' | 'parked';
    sent: ReadonlyArray<'start' | 'now' | 'kept'>;
    /** How `start` comes when it is not the first. */
    again?: DeliveryMode;
  },
) {
  const { server, open, runs } = twoHolds();
  const dead = open(storage, state === 'cut' ? 1e4 : 0);
  await dead.execute('start', as('start'));
  if (state === 'cut') {
    await holding(dead);
  } else {
    await dead.waitForIdle();
  }
  await dead.execute(allow('a'), THREAD);
  if (state === 'cut') {
    await untilOpen(dead, [
      'b',
    ]);
  } else {
    await dead.waitForIdle();
  }
  await settle();
  expect(runs).toEqual([
    'a',
  ]);
  expect((await savedTurn(storage))?.parked !== undefined).toBe(state === 'parked');
  await keep(storage, 'kept');
  await (await holdElsewhere(storage))();
  const harness = open(storage, 1e4);
  const modeOf = (id: string, at: number): DeliveryMode => {
    if (id === 'now') {
      return 'interrupt';
    }
    return id === 'start' && at > 0 ? again : 'next-turn';
  };
  await Promise.all(sent.map((id, at) => harness.execute(id, as(id, modeOf(id, at)))));
  await runToEnd(harness);
  return {
    heard: sentTexts(server),
    runs,
    statuses: await statuses(harness),
  };
}

//#endregion

describe.each(SHARED)('a message that comes with an interrupt and a kept one ($kind)', ({
  make,
}) => {
  it('goes ahead of the interrupt with what its cut turn had finished', async () => {
    expect(
      await deliver(make(), {
        state: 'cut',
        sent: [
          'start',
          'now',
          'kept',
        ],
      }),
    ).toEqual({
      heard: [
        'start',
        'now',
        'kept',
      ],
      runs: [
        'a',
      ],
      statuses: {
        start: 'answered',
        now: 'answered',
        kept: 'answered',
      },
    });
  });

  // The tools that run after the first are what the model asks for once it hears `now`.
  it('goes with its parked turn, and its sender is told', async () => {
    expect(
      await deliver(make(), {
        state: 'parked',
        sent: [
          'start',
          'now',
          'kept',
        ],
      }),
    ).toEqual({
      heard: [
        'now',
        'kept',
      ],
      runs: [
        'a',
        'a',
        'b',
      ],
      statuses: {
        start: 'dropped',
        now: 'answered',
        kept: 'answered',
      },
    });
  });

  it.each([
    [
      'cut',
      'next-turn',
    ],
    [
      'cut',
      'next-item',
    ],
    [
      'parked',
      'next-turn',
    ],
    [
      'parked',
      'next-item',
    ],
  ] as const)('keeps what its %s turn had finished when it comes before and after, %s', async (state, again) => {
    expect(
      await deliver(make(), {
        state,
        sent: [
          'start',
          'now',
          'start',
        ],
        again,
      }),
    ).toEqual({
      heard: [
        'start',
        'now',
        'kept',
      ],
      runs: [
        'a',
      ],
      statuses: {
        start: 'answered',
        now: 'answered',
        kept: 'answered',
      },
    });
  });

  it.each([
    'cut',
    'parked',
  ] as const)('keeps what its %s turn had finished when it joins the interrupt as a steer', async (state) => {
    expect(
      await deliver(make(), {
        state,
        sent: [
          'now',
          'start',
          'kept',
        ],
        again: 'next-item',
      }),
    ).toEqual({
      heard: [
        'now',
        'start',
        'kept',
      ],
      runs: [
        'a',
      ],
      statuses: {
        start: 'answered',
        now: 'answered',
        kept: 'answered',
      },
    });
  });

  it.each([
    'cut',
    'parked',
  ] as const)('is new when it was sent after the interrupt: its %s turn ends', async (state) => {
    expect(
      await deliver(make(), {
        state,
        sent: [
          'now',
          'start',
          'kept',
        ],
      }),
    ).toEqual({
      heard: [
        'now',
        'kept',
        'start',
      ],
      runs: [
        'a',
        'a',
        'b',
      ],
      statuses: {
        start: 'answered',
        now: 'answered',
        kept: 'answered',
      },
    });
  });
});

describe.each(SHARED)('a turn that finishes though an interrupt had given it up ($kind)', ({
  make,
}) => {
  // The host that was sent the interrupt died before it could replace the turn.
  it.each([
    'start',
    'more',
  ])('has %s, sent again since to another host, run once more', async (id) => {
    const { server, open, runs } = twoHolds();
    const storage = make();
    const harness = open(storage, 1e4, {
      steerWhileHeld: 'defer',
    });
    await harness.execute('start', as('start'));
    await holding(harness);
    await harness.execute('more', as('more', 'between-rounds'));
    await settle();
    await harness.execute(allow('a'), THREAD);
    await settle();
    await keep(storage, id, {
      sentAgain: [
        id,
      ],
    });
    await runToEnd(harness);
    expect(sentTexts(server)).toEqual([
      'start',
      'more',
      id,
    ]);
    expect(runs).toEqual([
      'a',
      'b',
    ]);
    expect(await statuses(harness)).toEqual({
      start: 'answered',
      more: 'answered',
    });
    expect((await storage.get<object>(RECORD)) ?? {}).toMatchObject({
      steers: [],
    });
  });
});

describe('storage without swap', () => {
  it('keeps what a cut turn stored for as long as that is on record, whatever write fails', async () => {
    const wrong: string[] = [];
    let isHit = true;
    for (let at = 1; isHit; at += 1) {
      let onAsked: (() => void) | undefined;
      const { open } = twoHolds(undefined, (input) => {
        onAsked?.();
        return askOnce(input);
      });
      const storage = createInMemoryStorage();
      const first = faulty(storage, 'fails');
      const dead = open(first.storage, 1e4);
      await dead.execute('start', as('start'));
      await holding(dead);
      await dead.execute(allow('a'), THREAD);
      await untilOpen(dead, [
        'b',
      ]);
      await settle();
      first.die();
      const cut = await savedTurn(storage);
      assert(cut);

      const second = faulty(storage, 'fails');
      const dying = open(second.storage, 1e4);
      let isAsked = false;
      // It dies as its new turn has begun: only what failed before that counts.
      onAsked = () => {
        isAsked = true;
        isHit = second.isHit();
        second.die();
      };
      second.arm(at);
      await Promise.all([
        ignore(dying.execute('start', as('start'))),
        ignore(dying.execute('now', as('now', 'interrupt'))),
      ]);
      await until(() => isAsked || dying.getStatus(THREAD).kind === 'idle', 500);
      isHit = isAsked ? isHit : second.isHit();
      second.die();
      onAsked = undefined;

      const isOnRecord = (await savedTurn(storage))?.executionId === cut.executionId;
      const stored = await storage.list(stepLedgerPrefix(cut.executionId));
      if (isOnRecord && stored.length === 0) {
        wrong.push(`operation ${at}`);
      }
      expect(at).toBeLessThan(200);
    }
    expect(wrong).toEqual([]);
  }, 6e4);
});
