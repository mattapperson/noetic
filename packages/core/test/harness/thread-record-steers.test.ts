// Which steers a thread record keeps: from when a running turn accepts them until the
// turn ends, minus any the next turn takes as its input.

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/context';
import type { Context, Item } from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import type { KeptSteer } from '../../src/harness/thread-record';
import { ThreadRecord } from '../../src/harness/thread-record';
import { ContextImpl } from '../../src/runtime/context-impl';
import { createSessionStore } from '../../src/runtime/durable/session-store';
import type { LedgerFence } from '../../src/runtime/durable/step-ledger';
import { StepLedger } from '../../src/runtime/durable/step-ledger';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import type { QueuedMessage } from '../../src/runtime/message-queue';
import { inMode, makeMessage, makeMockHarness } from '../_helpers';

//#region Fixtures

function makeRecord(storage = createInMemoryStorage()): ThreadRecord {
  return new ThreadRecord(
    {
      store: createSessionStore(storage),
      restore: async () => null,
      finishedWork: async () => ({
        items: [],
        steers: [],
        carriedCalls: [],
      }),
      dropExecution: async () => {},
      restartExecution: async () => {},
      parseItems: (raw) => frameworkCast<Item[]>(raw),
      now: Date.now,
    },
    't',
  );
}

function message(id: string, deliveryMode: QueuedMessage['deliveryMode']): QueuedMessage {
  return {
    id,
    input: id,
    ...inMode(deliveryMode),
    options: {},
    enqueuedAt: 1,
  };
}

const STORAGE: Record<string, () => StorageAdapter> = {
  'no swap': () => createInMemoryStorage(),
  'plain swap': () => ({
    ...createInMemoryStorage({
      swap: true,
    }),
    swapGuarded: undefined,
  }),
  'guarded swap': () =>
    createInMemoryStorage({
      swap: true,
    }),
};

/** A turn on a flow with no version and no source. */
const NO_FLOW = {
  version: undefined,
  stored: undefined,
};

const ctx = frameworkCast<Context>({
  id: 'exec-1',
});

/** The turn's context once it applied or dropped the steers `ids`. */
function ctxThatTook(...ids: string[]): Context {
  const ledger = new StepLedger({
    executionId: ctx.id,
  });
  for (const id of ids) {
    ledger.noteSteer('agent#0', id);
  }
  return new ContextImpl({
    id: ctx.id,
    harness: makeMockHarness(),
    ledger,
  });
}

/** A fence at a fixed term, as a turn lease gives the record. */
function fenceAt(term: number): LedgerFence {
  return {
    term,
    assert: () => {},
    verify: async () => {},
    lose: (reason) =>
      new NoeticErrorImpl({
        kind: 'lease_lost',
        executionId: ctx.id,
        term,
        reason,
      }),
  };
}

//#endregion

describe('ThreadRecord steers', () => {
  for (const { what, sendings, order } of [
    {
      what: 'before this one was sent anything',
      sendings: [
        'there one',
        'here one',
        'here two',
        'there three',
        'there one kept',
      ],
      order: 'one two three',
    },
    {
      what: 'after a message that was sent there',
      sendings: [
        'here one',
        'here two',
        'there three',
        'there one',
        'there one kept',
      ],
      order: 'one two three',
    },
    {
      what: 'before the messages of either were kept, behind one that was sent there',
      sendings: [
        'there three',
        'there one',
        'here one',
        'here two',
        'there three kept',
        'there one kept',
      ],
      order: 'three one two',
    },
  ]) {
    for (const ahead of [
      -1e6,
      1e6,
    ]) {
      it(`goes ahead of what was sent here later: one that another harness was sent ${what}, whose clock is off by ${ahead} ms`, async () => {
        const storage = createInMemoryStorage({
          swap: true,
        });
        const records: Record<string, ThreadRecord> = {
          here: makeRecord(storage),
          there: makeRecord(storage),
        };
        let time = 0;
        const sent = new Map<string, QueuedMessage>();
        const keep = (host: string, id: string): Promise<unknown> => {
          const kept = sent.get(`${host} ${id}`);
          assert(kept);
          return records[host].keepSteer(kept);
        };
        const isKeptAsSent = (host: string, id: string): boolean =>
          (host === 'here' && id === 'two') ||
          (host === 'there' &&
            id === 'three' &&
            !sendings.some((sending) => sending === 'there three kept'));
        for (const sending of sendings) {
          const [host, id, kept] = sending.split(' ');
          if (kept) {
            await keep(host, id);
            continue;
          }
          time += 1;
          sent.set(`${host} ${id}`, {
            ...message(id, 'between-rounds'),
            sentAs: time,
            enqueuedAt: time + (host === 'there' ? ahead : 0),
          });
          await records[host].sendAgain(id);
          if (isKeptAsSent(host, id)) {
            await keep(host, id);
          }
        }
        const keptOrder = async (inHand?: ReadonlyArray<QueuedMessage>): Promise<string> =>
          (await records.here.steers('next', inHand)).map(({ id }) => id).join(' ');
        // A turn that begins with it here has it there too, before anything is kept.
        const inHand = sent.get('here one');
        assert(inHand);
        const before = await keptOrder();
        expect(before).not.toBe(order);
        for (let read = 0; read < 2; read += 1) {
          expect(
            await keptOrder([
              inHand,
            ]),
          ).toBe(order);
        }
        // It only looked: the write below still has to find that `there` kept it.
        expect(await keptOrder()).toBe(before);
        await keep('here', 'one');
        expect(await keptOrder()).toBe(order);
      });
    }
  }

  it('keeps steers, but not messages for the next turn', async () => {
    const record = makeRecord();
    await record.keepSteer(message('a', 'between-rounds'));
    await record.keepSteer(message('b', 'next-turn'));
    await record.keepSteer(message('c', 'next-item'));
    await record.keepSteer(message('a', 'between-rounds'));

    expect(
      (await record.steers()).map((steer) => [
        steer.id,
        steer.deliveryMode,
      ]),
    ).toEqual([
      [
        'a',
        'between-rounds',
      ],
      [
        'c',
        'next-item',
      ],
    ]);
  });

  it('keeps a message for a parked turn only while that turn is parked', async () => {
    const { swapGuarded: _guarded, ...storage } = createInMemoryStorage({
      swap: true,
    });
    const record = makeRecord(storage);
    const turn = {
      executionId: 'exec-1',
      messageIds: [
        'm',
      ],
      parked: {},
    };
    await storage.set('session:t', {
      items: [],
      turn,
    });
    expect(await record.keepQueued(message('a', 'next-turn'), turn)).toBe(true);
    expect(
      await record.keepQueued(message('b', 'next-turn'), {
        ...turn,
        executionId: 'exec-0',
      }),
    ).toBe(false);
    await storage.set('session:t', {
      ...(await storage.get<object>('session:t')),
      turn: {
        ...turn,
        parked: undefined,
      },
    });
    expect(await record.keepQueued(message('c', 'next-turn'), turn)).toBe(false);
    expect((await record.steers()).map((steer) => steer.id)).toEqual([
      'a',
    ]);
  });

  it('keeps no message that the turn on record has or a finished one had', async () => {
    const storage = createInMemoryStorage();
    const record = makeRecord(storage);
    await storage.set('session:t', {
      items: [],
      turn: {
        executionId: 'exec-2',
        messageIds: [
          'current',
        ],
      },
      done: [
        {
          executionId: 'exec-1',
          messageIds: [
            'answered',
          ],
          text: 'an answer',
        },
      ],
    });
    for (const id of [
      'current',
      'answered',
      'new',
    ]) {
      await record.keepQueued(message(id, 'next-turn'), {
        executionId: 'exec-2',
      });
    }
    expect((await record.steers()).map((steer) => steer.id)).toEqual([
      'new',
    ]);
  });

  it.each([
    'continue',
    'restart',
  ] as const)("'%s' does not bring back a stuck turn that another host abandoned first", async (action) => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    await storage.set('session:t', {
      items: [],
      turn: {
        executionId: 'exec-1',
        messageIds: [
          'm',
        ],
        stuck: {
          path: 'x',
          from: '1',
          to: '2',
        },
      },
    });
    const other = makeRecord(storage);
    let isAhead = false;
    const record = makeRecord({
      ...storage,
      async swap(key, prev, next) {
        if (!isAhead) {
          isAhead = true;
          assert(
            await other.settle({
              action: 'abandon',
            }),
          );
        }
        return (await storage.swap?.(key, prev, next)) ?? false;
      },
    });
    await expect(
      record.settle({
        action,
      }),
    ).rejects.toMatchObject({
      noeticError: {
        kind: 'decision_refused',
      },
    });
    expect(await record.turn()).toBeUndefined();
  });

  it('round-trips item input through storage', async () => {
    const record = makeRecord();
    const items = [
      makeMessage('developer', 'use staging', 'item-1'),
    ];
    await record.keepSteer({
      ...message('a', 'between-rounds'),
      input: items,
    });

    expect((await record.steers())[0]?.input).toEqual(items);
  });

  it('keeps only still-queued steers when the turn ends', async () => {
    const record = makeRecord();
    await record.keepSteer(message('applied', 'between-rounds'));
    await record.keepSteer(message('late', 'between-rounds'));

    await record.end(ctxThatTook('applied'), {
      history: [],
      queuedIds: [
        'late',
      ],
    });

    expect((await record.steers()).map((steer) => steer.id)).toEqual([
      'late',
    ]);
  });

  it('keeps a steer a replaced harness stored while the turn ran', async () => {
    const storage = createInMemoryStorage();
    const record = makeRecord(storage);
    await record.keepSteer(message('applied', 'between-rounds'));
    await makeRecord(storage).keepSteer(message('unseen', 'between-rounds'));

    await record.end(ctxThatTook('applied'), {
      history: [],
      queuedIds: [],
    });

    expect((await record.steers()).map((steer) => steer.id)).toEqual([
      'unseen',
    ]);
  });

  it('drops one another harness kept just before the turn began, once the turn applied it', async () => {
    const storage = createInMemoryStorage();
    await makeRecord(storage).keepSteer(message('elsewhere', 'between-rounds'));
    const record = makeRecord(storage);
    const left = await record.begin(
      ctx,
      [
        'go',
      ],
      NO_FLOW,
    );
    expect(left.map((steer) => steer.id)).toEqual([
      'elsewhere',
    ]);
    await record.end(ctxThatTook('elsewhere'), {
      history: [],
      queuedIds: [],
    });

    expect(await record.steers()).toEqual([]);
  });

  // Each order in which a dropped steer can come here again while the turn that drops it begins.
  it.each(
    Object.keys(STORAGE).flatMap((kind) =>
      [
        'before the start write',
        'as the start write lands',
        'after the start write',
      ].map((when) => [
        kind,
        when,
      ]),
    ),
  )('takes a dropped steer that is sent here again off the record with the turn that applied it (%s, %s)', async (kind, when) => {
    const storage = STORAGE[kind]?.();
    assert(storage);
    await makeRecord(storage).keepSteer(message('again', 'between-rounds'));
    let resent: Promise<KeptSteer> | undefined;
    const resend = (): void => {
      resent ??= record.keepSteer(message('again', 'between-rounds'));
    };
    const record: ThreadRecord = makeRecord({
      ...storage,
      set: async (key, value) => {
        await storage.set(key, value);
        resend();
      },
      swap:
        storage.swap &&
        (async (key, prev, next) => {
          const isSaved = (await storage.swap?.(key, prev, next)) ?? false;
          resend();
          return isSaved;
        }),
    });
    if (when === 'before the start write') {
      resend();
    }
    await record.begin(
      ctx,
      [
        'go',
      ],
      NO_FLOW,
      {
        removed: [
          'again',
        ],
        isWanted: () => resent !== undefined,
      },
    );
    resend();
    expect((await resent)?.isStored).toBe(true);
    // Accepted, so a host that dies now leaves it for the next one, which is asked here.
    expect((await makeRecord(storage).steers()).map((steer) => steer.id)).toEqual([
      'again',
    ]);
    await record.end(ctxThatTook('again'), {
      history: [],
      queuedIds: [],
    });
    expect(await record.steers()).toEqual([]);
  });

  it('drops the steers a stuck turn had taken when it is abandoned', async () => {
    const storage = createInMemoryStorage();
    const record = makeRecord(storage);
    await record.keepSteer(message('taken', 'between-rounds'));
    await record.keepSteer(message('waiting', 'between-rounds'));
    await record.begin(
      ctx,
      [
        'go',
      ],
      NO_FLOW,
    );
    const store = createSessionStore(storage);
    const saved = await store.load('t');
    assert(saved?.turn);
    await store.save('t', {
      ...saved,
      turn: {
        ...saved.turn,
        takenSteers: [
          'taken',
        ],
      },
    });
    // The turn runs again, and gets stuck before it takes anything.
    await record.begin(
      ctx,
      [
        'go',
      ],
      NO_FLOW,
      {
        resumeId: ctx.id,
      },
    );
    await record.stick(ctx, {
      path: 'p',
      from: '1',
      to: '2',
    });
    await record.settle({
      action: 'abandon',
    });

    expect((await record.steers()).map((steer) => steer.id)).toEqual([
      'waiting',
    ]);
  });

  it('keeps a steer that a stuck turn took and that storage did not have', async () => {
    const record = makeRecord();
    await record.begin(
      ctx,
      [
        'go',
      ],
      NO_FLOW,
    );
    await record.stick(
      ctx,
      {
        path: 'p',
        from: '1',
        to: '2',
      },
      [
        message('taken', 'between-rounds'),
      ],
    );
    expect((await record.steers()).map((steer) => steer.id)).toEqual([
      'taken',
    ]);
  });

  it('leaves no answer to act on when a turn fails, so no routine wake runs it again', async () => {
    const record = makeRecord();
    await record.begin(
      ctx,
      [
        'go',
      ],
      NO_FLOW,
    );
    await record.readyAfterAnswer(ctx.id);
    expect((await record.turn())?.answerReady).toBe(true);
    await record.stop(ctx, 'it failed', 1);

    const turn = await record.turn();
    assert(turn);
    expect(turn.stopped).toBeDefined();
    expect(turn.answerReady).toBeUndefined();
  });

  it.each([
    [
      'with',
      fenceAt(1),
    ],
    [
      'without',
      undefined,
    ],
  ])('does not begin a turn that was told to restart once its run had loaded, %s a lease', async (_, fence) => {
    const record = makeRecord();
    record.hold(fence);
    const begin = () =>
      record.begin(
        ctx,
        [
          'go',
        ],
        NO_FLOW,
      );
    await begin();
    await record.stick(ctx, {
      path: 'p',
      from: '1',
      to: '2',
    });
    await record.settle({
      action: 'restart',
    });
    await expect(begin()).rejects.toThrow('told to restart');
    expect((await record.turn())?.restart).toBe(true);
  });

  it.each([
    [
      'taken by another turn',
      [
        'b',
      ],
    ],
    [
      'behind a turn on record',
      [
        'a',
        'b',
      ],
    ],
  ])('does not begin a turn with kept messages that are %s', async (_, ids) => {
    const record = makeRecord();
    for (const id of ids) {
      await record.keepSteer(message(id, 'between-rounds'));
    }
    if (ids.includes('a')) {
      await record.begin(
        frameworkCast<Context>({
          id: 'exec-0',
        }),
        [
          'go',
        ],
        NO_FLOW,
      );
    }
    const before = await record.stored();
    expect(
      await record.keeps([
        'a',
        'b',
      ]),
    ).toBe(false);
    await expect(
      record.begin(
        ctx,
        [
          'a',
          'b',
        ],
        NO_FLOW,
        {
          kept: true,
          taken: [
            'a',
            'b',
          ],
        },
      ),
    ).rejects.toThrow('no longer ready to take');
    expect(await record.stored()).toEqual(before);
  });

  it('begins a turn with a message of its own only while the kept ones it starts with are there', async () => {
    const record = makeRecord();
    await record.keepSteer(message('a', 'between-rounds'));
    const begin = (taken: string[]) =>
      record.begin(
        ctx,
        [
          ...taken,
          'new',
        ],
        NO_FLOW,
        {
          taken,
        },
      );
    const before = await record.stored();
    await expect(
      begin([
        'a',
        'gone',
      ]),
    ).rejects.toThrow('no longer ready to take');
    expect(await record.stored()).toEqual(before);
    // The second time stands for a write that landed and is tried again.
    for (let time = 0; time < 2; time += 1) {
      await begin([
        'a',
      ]);
      expect((await record.turn())?.messageIds).toEqual([
        'a',
        'new',
      ]);
      expect(await record.steers()).toEqual([]);
    }
  });

  it('keeps nothing for a turn of a thread that takes durable invocations only', async () => {
    const storage = createInMemoryStorage();
    const record = makeRecord(storage);
    await record.keepSteer(message('a', 'between-rounds'));
    const ids = [
      'a',
    ];
    expect(await record.keeps(ids)).toBe(true);
    await storage.set('session:t', {
      ...(await record.stored()),
      invocations: [],
    });
    expect(await makeRecord(storage).keeps(ids)).toBe(false);
  });

  it.each([
    [
      'still runs',
      undefined,
      true,
    ],
    [
      'has stopped',
      {
        at: 1,
        reason: 'aborted',
      },
      false,
    ],
  ] as const)('keeps a steer for the next turn when the one on record was given up and %s', async (_, stopped, isStored) => {
    const storage = createInMemoryStorage();
    await storage.set('session:t', {
      items: [],
      turn: {
        executionId: 'given-up',
        messageIds: [
          'go',
        ],
        sentAgain: [],
        stopped,
      },
    });
    const record = makeRecord(storage);
    expect(await record.keepSteer(message('late', 'between-rounds'))).toEqual({
      mode: 'next-turn',
      isStored,
    });
    expect(
      (await record.steers()).map(({ id, deliveryMode }) => [
        id,
        deliveryMode,
      ]),
    ).toEqual(
      isStored
        ? [
            [
              'late',
              'next-turn',
            ],
          ]
        : [],
    );
  });

  it('says whether storage took a steer', async () => {
    const storage = createInMemoryStorage();
    expect((await makeRecord(storage).keepSteer(message('a', 'between-rounds'))).isStored).toBe(
      true,
    );
    const failing = makeRecord({
      ...storage,
      set: async () => {
        throw new Error('full');
      },
    });
    expect((await failing.keepSteer(message('b', 'between-rounds'))).isStored).toBe(false);
  });

  it('drops a kept steer once a turn takes it as input', async () => {
    const record = makeRecord();
    await record.keepSteer(message('late', 'between-rounds'));
    await record.keepSteer(message('other', 'between-rounds'));

    await record.begin(
      ctx,
      [
        'late',
      ],
      NO_FLOW,
    );

    expect((await record.steers()).map((steer) => steer.id)).toEqual([
      'other',
    ]);
  });

  it('removes the kept steers a turn drops in the write that records it', async () => {
    const record = makeRecord();
    await record.keepSteer(message('gone', 'between-rounds'));
    await record.keepSteer(message('input', 'between-rounds'));
    await record.keepSteer(message('stays', 'between-rounds'));

    await record.begin(
      ctx,
      [
        'input',
      ],
      NO_FLOW,
      {
        removed: [
          'gone',
        ],
      },
    );

    expect((await record.steers()).map((steer) => steer.id)).toEqual([
      'stays',
    ]);
    expect((await record.turn())?.messageIds).toEqual([
      'input',
    ]);
  });

  it('drops nothing when another harness took the turn at a higher term', async () => {
    const storage = createInMemoryStorage();
    const newer = makeRecord(storage);
    await newer.keepSteer(message('gone', 'between-rounds'));
    newer.hold(fenceAt(2));
    await newer.begin(ctx, [], NO_FLOW);

    const stale = makeRecord(storage);
    stale.hold(fenceAt(1));
    const error = await stale
      .begin(ctx, [], NO_FLOW, {
        removed: [
          'gone',
        ],
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(NoeticErrorImpl);
    assert(error instanceof NoeticErrorImpl);
    expect(error.noeticError.kind).toBe('lease_lost');
    expect((await stale.steers()).map((steer) => steer.id)).toEqual([
      'gone',
    ]);
  });
});

describe('the turn that a redelivery brings back', () => {
  it.each([
    {
      ids: 'm-1 m-2',
      dropped: 'none',
      expected: 'run-1',
    },
    {
      ids: 'm-1',
      dropped: 'none',
      expected: 'run-1',
    },
    {
      ids: 'm-1 m-2',
      dropped: 'm-1',
      expected: undefined,
    },
    {
      ids: 'm-2',
      dropped: 'm-1',
      expected: undefined,
    },
  ])('by $ids is $expected, with $dropped dropped', async ({ ids, dropped, expected }) => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    await storage.set('session:t', {
      items: [],
      turn: {
        executionId: 'run-1',
        messageIds: 'm-1 m-2'.split(' '),
      },
      unanswered: Array(1).fill({
        id: dropped,
        status: 'dropped',
      }),
    });
    const turn = await makeRecord(storage).redelivered(ids.split(' '));
    expect(turn?.executionId).toBe(expected);
  });
});

it('gives up what was decided about a turn with the turn', async () => {
  const storage = createInMemoryStorage({
    swap: true,
  });
  const save = () =>
    storage.set('session:t', {
      items: [],
      turn: {
        executionId: 'run-1',
        messageIds: 'm-1'.split(' '),
        sentAgain: [],
        answerReady: true,
        decided: Array(1).fill({
          of: 'answer-1',
        }),
      },
    });
  const record = makeRecord(storage);
  const abort = () =>
    record.giveUp({
      opening: [
        'm-1',
      ],
    });
  for (const giveUp of [
    abort,
    () => record.giveUpStored('run-1', true),
  ]) {
    await save();
    await giveUp();
    const turn = await record.turn();
    expect(turn?.stopped?.reason).toBe('aborted');
    expect(turn?.decided).toBeUndefined();
    expect(turn?.answerReady).toBeUndefined();
  }
});

describe('a message sent again after its turn was given up', () => {
  /** The record of a turn of `m-1` that was given up and then sent again. */
  async function sentAgain(turn: object = {}, storage = STORAGE['guarded swap']?.()) {
    await storage.set('session:t', {
      items: [],
      turn: {
        executionId: 'run-1',
        messageIds: 'm-1'.split(' '),
        ...turn,
      },
    });
    const record = makeRecord(storage);
    expect(await record.sendAgain('m-1')).toBeUndefined();
    expect((await record.keepSteer(message('m-1', 'next-item'))).isStored).toBe(false);
    await record.giveUp({
      by: 'm-2',
    });
    expect(await record.sendAgain('m-1')).toBe('first');
    return record;
  }

  it('is new, and kept like any other', async () => {
    const record = await sentAgain();
    expect((await record.keepSteer(message('m-1', 'next-item'))).isStored).toBe(true);
    expect((await record.stored())?.steers?.map(({ id }) => id)).toEqual([
      'm-1',
    ]);
  });

  it('stays new when another gives the turn up too', async () => {
    const record = await sentAgain();
    await record.giveUp({
      by: 'm-3',
    });
    await record.giveUp({});
    expect((await record.turn())?.sentAgain).toEqual([
      'm-1',
    ]);
  });

  it('is given up like any other, once a turn has begun with it', async () => {
    const record = await sentAgain();
    await record.begin(
      ctx,
      [
        'm-1',
      ],
      NO_FLOW,
    );
    expect((await record.turn())?.sentAgain).toBeUndefined();
    expect(await record.sendAgain('m-1')).toBeUndefined();
  });

  it.each([
    {
      what: 'is parked',
      isStopped: false,
      kind: 'plain swap',
    },
    {
      what: 'was aborted as it ran',
      isStopped: true,
      kind: 'plain swap',
    },
    {
      // Storage takes a cancellation: this turn never goes on.
      what: 'was aborted as it ran',
      isStopped: true,
      kind: 'guarded swap',
    },
  ] as const)('has the turn that $what taken up or not, on $kind', async ({ isStopped, kind }) => {
    const record = await sentAgain(
      isStopped
        ? {
            stopped: {
              at: 1,
              reason: 'aborted',
            },
          }
        : {
            parked: {},
          },
      STORAGE[kind]?.(),
    );
    await record.readyAfterAnswer('run-1');
    expect((await record.turn())?.answerReady === true).toBe(isStopped);
    await record.begin(
      frameworkCast<Context>({
        id: 'run-1',
      }),
      [
        'm-1',
      ],
      NO_FLOW,
    );
    const turn = await record.turn();
    expect(turn?.sentAgain === undefined).toBe(isStopped && kind === 'plain swap');
  });

  it('is dropped with the turn when that is stuck and the host abandons it', async () => {
    const record = await sentAgain({
      stuck: {
        path: 'agent',
        from: '1',
        to: '2',
      },
    });
    await record.settle({
      action: 'abandon',
    });
    expect((await record.stored())?.unanswered).toEqual([
      {
        id: 'm-1',
        status: 'dropped',
      },
    ]);
  });
});

describe('a turn that is to start something', () => {
  const turn = (executionId: string, stopped = false) => ({
    items: [],
    turn: {
      executionId,
      messageIds: [
        'go',
      ],
      ...(stopped && {
        stopped: {
          at: 1,
          reason: 'aborted',
        },
      }),
    },
  });

  it('may while the thread has it', async () => {
    const storage = createInMemoryStorage();
    await storage.set('session:t', turn('mine'));
    await makeRecord(storage).checkGoesOn('mine');
  });

  it.each([
    [
      'was aborted',
      turn('mine', true),
    ],
    [
      'is off the record',
      {
        items: [],
      },
    ],
    [
      'was replaced',
      turn('theirs'),
    ],
  ])('may not once it %s', async (_, record) => {
    const storage = createInMemoryStorage();
    await storage.set('session:t', record);
    await expect(makeRecord(storage).checkGoesOn('mine')).rejects.toMatchObject({
      noeticError: {
        kind: 'cancelled',
      },
    });
  });

  it('is cut when storage cannot tell', async () => {
    const record = makeRecord({
      ...createInMemoryStorage(),
      get: async () => {
        throw new Error('down');
      },
    });
    await expect(record.checkGoesOn('mine')).rejects.toMatchObject({
      noeticError: {
        kind: 'ledger_write_failed',
      },
    });
  });
});
