/**
 * How a decision is named in storage, whether a run has taken it up, and how long the turn's
 * record says that its options count (spec 23 § Which options a turn runs with).
 */

import { describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { storageGetMany } from '@noetic-tools/context';
import type { Context } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { ThreadRecord } from '../../src/harness/thread-record';
import { createSessionStore } from '../../src/runtime/durable/session-store';
import { HeldCalls, heldArgsHash } from '../../src/runtime/held-calls';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import type { AcceptedDecision } from '../../src/runtime/path-records';
import { heldCallOf } from '../../src/runtime/path-records';
import { isCleared } from '../harness/_stored-thread';

//#region Fixtures

const EXECUTION = 'exec-1';

const approval = (callId: string, amount: number) => ({
  callId,
  name: 'refund',
  args: {
    amount,
  },
  argsHash: heldArgsHash('refund', {
    amount,
  }),
  reason: 'approval' as const,
});

const approve = (callId: string) => ({
  callId,
  resolution: {
    action: 'allow' as const,
  },
});

const output = (callId: string) => ({
  callId,
  resolution: {
    output: 'given',
  },
});

/** Two harnesses on one storage. */
function twoHosts(): {
  deciding: HeldCalls;
  running: HeldCalls;
} {
  const storage = createInMemoryStorage({
    swap: true,
  });
  return {
    deciding: new HeldCalls(storage, Date.now),
    running: new HeldCalls(storage, Date.now),
  };
}

/** Stores the path as its graph does once it failed for the `attempt`th time. Resolves its hash. */
async function failPath(holds: HeldCalls, attempt: number): Promise<string> {
  const record = await holds.paths.change(EXECUTION, 'path_1', (prior) => ({
    ...prior,
    callId: 'path_1',
    id: 'build',
    graph: 'g',
    parallel: 'g',
    dependsOn: [],
    index: 0,
    nonce: 'n',
    attempt,
    state: 'held',
    decided: undefined,
  }));
  assert(record);
  return heldCallOf(record).argsHash;
}

/** An open graph with nothing in it, as its run opened it. */
const openGraph = (holds: HeldCalls) =>
  holds.graphs.open(EXECUTION, {
    graph: 'g',
    parallel: 'tasks',
    next: 0,
  });

type Change = Parameters<HeldCalls['graphs']['apply']>[2];

const adding = (id: string): Change => ({
  add: {
    key: `key_${id}`,
    hash: id,
    nodes: () => [
      {
        id,
      },
    ],
  },
});

const CLOSE: Change = {
  close: true,
};

/** Allows what is asked about `callId` now, by its name. */
async function approveOpen(holds: HeldCalls, callId: string): Promise<AcceptedDecision> {
  const path = await holds.paths.load(EXECUTION, callId);
  const call = await holds.load(EXECUTION, callId);
  return accept(
    holds.resolve(EXECUTION, {
      ...approve(callId),
      questionId: path ? heldCallOf(path).questionId : call?.nonce,
    }),
  );
}

async function accept(work: Promise<AcceptedDecision | undefined>): Promise<AcceptedDecision> {
  const decision = await work;
  assert(decision);
  return decision;
}

const changeGraph = (holds: HeldCalls, change: Change): Promise<AcceptedDecision> =>
  accept(holds.graphs.apply(EXECUTION, 'tasks', change).then(({ decision }) => decision));

/** Has a decision on record, and resolves what puts another one there once that was taken up. */
const DECIDED_AGAIN: Record<
  string,
  (holds: HeldCalls) => Promise<() => Promise<AcceptedDecision>>
> = {
  'a held call': async (holds) => {
    const decide = async (): Promise<AcceptedDecision> => {
      await holds.close(EXECUTION, 'a');
      await holds.open(EXECUTION, approval('a', 1));
      return approveOpen(holds, 'a');
    };
    await decide();
    return decide;
  },
  'a path': async (holds) => {
    let attempt = 0;
    const decide = async (): Promise<AcceptedDecision> => {
      attempt += 1;
      await failPath(holds, attempt);
      return approveOpen(holds, 'path_1');
    };
    await decide();
    return decide;
  },
  'a graph': async (holds) => {
    await openGraph(holds);
    await changeGraph(holds, adding('p'));
    return () => changeGraph(holds, adding('q'));
  },
};

const untaken = async (holds: HeldCalls, { of }: AcceptedDecision): Promise<boolean> =>
  (await holds.untaken(EXECUTION)).has(of);

/** The turn's record, whose decisions no run has taken up are those in `news`. */
function recordOf(news: Set<string>): ThreadRecord {
  return new ThreadRecord(
    {
      store: createSessionStore(createInMemoryStorage()),
      restore: async () => null,
      finishedWork: async () => ({
        items: [],
        steers: [],
        carriedCalls: [],
      }),
      dropExecution: async () => {},
      restartExecution: async () => {},
      parseItems: () => [],
      now: Date.now,
      untaken: async () => news,
    },
    't',
  );
}

const ctx = frameworkCast<Context>({
  id: EXECUTION,
  tokens: {},
});

const begin = (record: ThreadRecord) =>
  record.begin(
    ctx,
    [
      'go',
    ],
    {
      version: undefined,
      stored: undefined,
    },
  );

const note = (record: ThreadRecord, of: string, isAgain = false): Promise<boolean> =>
  record.readyAfterAnswer(EXECUTION, {
    decision: {
      of,
      isAgain,
    },
    isDue: false,
  });

const park = (record: ThreadRecord): Promise<void> =>
  record.park(ctx, {
    until: undefined,
    queued: [],
    isAnswered: false,
  });

const STUCK = {
  path: 'x',
  from: 'v1',
  to: 'v2',
};

const decidedOn = async (record: ThreadRecord): Promise<string[]> => [
  ...(await record.decided(EXECUTION)).keys(),
];

//#endregion

describe('an accepted decision', () => {
  it('on a held call is untaken until a run takes it up, on any harness', async () => {
    const { deciding, running } = twoHosts();
    await running.open(EXECUTION, approval('a', 1));
    const decision = await accept(deciding.resolve(EXECUTION, approve('a')));
    expect(decision.isAgain).toBe(false);
    expect(await untaken(running, decision)).toBe(true);
    await running.acknowledge(EXECUTION);
    expect(await untaken(deciding, decision)).toBe(false);
    expect(await deciding.resolve(EXECUTION, approve('a'))).toEqual({
      of: decision.of,
      isAgain: true,
    });
  });

  it('on a held call is not taken for one on the same call held again', async () => {
    const { deciding, running } = twoHosts();
    await running.open(EXECUTION, approval('a', 1));
    const first = await accept(deciding.resolve(EXECUTION, approve('a')));
    await running.close(EXECUTION, 'a');
    await running.open(EXECUTION, approval('a', 1));
    const second = await approveOpen(deciding, 'a');
    expect(await untaken(deciding, first)).toBe(false);
    expect(await untaken(deciding, second)).toBe(true);
  });

  it('on a path is not taken for one on a later failure of that path', async () => {
    const { deciding, running } = twoHosts();
    await failPath(running, 1);
    const first = await accept(deciding.resolve(EXECUTION, approve('path_1')));
    await running.acknowledge(EXECUTION);
    await failPath(running, 3);
    const second = await approveOpen(deciding, 'path_1');
    expect(await untaken(deciding, first)).toBe(false);
    expect(await untaken(deciding, second)).toBe(true);
  });

  it('that gives a running path an output is untaken too, but brings no turn back', async () => {
    const { deciding, running } = twoHosts();
    await failPath(running, 1);
    await running.paths.change(
      EXECUTION,
      'path_1',
      (record) =>
        record && {
          ...record,
          state: 'running',
        },
    );
    const decision = await accept(deciding.resolve(EXECUTION, output('path_1')));
    expect(await untaken(running, decision)).toBe(true);
    expect(await running.hasAnswer(EXECUTION)).toBe(false);
    await running.acknowledge(EXECUTION);
    expect(await untaken(running, decision)).toBe(false);
  });

  it('on one of many held calls is found, in one go when there are few', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    let reads = 0;
    const holds = new HeldCalls(
      {
        ...storage,
        getMany: (keys) => {
          reads += 1;
          return storageGetMany(storage, keys);
        },
      },
      Date.now,
    );
    const callIds = [
      'a',
      'b',
      'c',
      'd',
    ];
    for (const callId of callIds) {
      await holds.open(EXECUTION, approval(callId, 1));
    }
    expect(await holds.hasAnswer(EXECUTION)).toBe(false);
    for (const callId of callIds.toReversed()) {
      await holds.resolve(EXECUTION, approve(callId));
      expect(await holds.hasAnswer(EXECUTION)).toBe(true);
    }
    reads = 0;
    expect(await holds.hasAnswer(EXECUTION)).toBe(true);
    expect(reads).toBe(1);
    await holds.acknowledge(EXECUTION);
    expect(await holds.hasAnswer(EXECUTION)).toBe(false);
  });

  it('on a held call is found among a thousand that were settled, in a few reads', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const reads: number[] = [];
    const holds = new HeldCalls(
      {
        ...storage,
        get: (key) => {
          reads.push(1);
          return storage.get(key);
        },
        getMany: (keys) => {
          reads.push(keys.length);
          return storageGetMany(storage, keys);
        },
      },
      Date.now,
    );
    for (let i = 0; i < 1e3; i += 1) {
      await holds.open(EXECUTION, approval(`settled_${i}`, 1));
      await holds.close(EXECUTION, `settled_${i}`, 'cancelled');
    }
    await holds.open(EXECUTION, approval('a', 1));
    reads.length = 0;
    expect(await holds.unanswered(EXECUTION)).toMatchObject([
      {
        callId: 'a',
      },
    ]);
    expect(reads).toHaveLength(11);
    await holds.resolve(EXECUTION, approve('a'));
    reads.length = 0;
    expect(await holds.hasAnswer(EXECUTION)).toBe(true);
    expect(reads).toHaveLength(11);
  });

  it('that adds to a graph is untaken until a run has acted on that addition', async () => {
    const { deciding, running } = twoHosts();
    await openGraph(running);
    const first = await changeGraph(deciding, adding('p'));
    const seen = await running.graphs.current(EXECUTION, 'g');
    assert(seen);
    const second = await changeGraph(deciding, adding('q'));
    await running.graphs.acknowledge(EXECUTION, seen);
    expect(await untaken(deciding, first)).toBe(false);
    expect(await untaken(deciding, second)).toBe(true);
    expect(await changeGraph(deciding, adding('q'))).toEqual({
      of: second.of,
      isAgain: true,
    });
    await running.acknowledge(EXECUTION);
    expect(await untaken(deciding, second)).toBe(false);
  });

  it('that adds to a graph is untaken when its process died before it was carried out', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const running = new HeldCalls(storage, Date.now);
    await openGraph(running);
    let isDead = false;
    const dying = new HeldCalls(
      {
        ...storage,
        swap: async (key, prev, next) => {
          if (isDead) {
            throw new Error('dead');
          }
          isDead = key.includes(':graph:');
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
      },
      Date.now,
    );
    await expect(dying.graphs.apply(EXECUTION, 'tasks', adding('p'))).rejects.toThrow('dead');
    const names = await running.untaken(EXECUTION);
    expect(names.size).toBe(1);
    const again = await changeGraph(running, adding('p'));
    expect(names.has(again.of)).toBe(true);
    expect(await untaken(running, again)).toBe(true);
  });

  it.each(
    Object.keys(DECIDED_AGAIN),
  )('on %s is left untaken by a run that was replaced while it read', async (about) => {
    // Every read in turn comes back only after another harness has gone on, and has its own answer.
    for (let late = 1; ; late += 1) {
      const storage = createInMemoryStorage({
        swap: true,
      });
      const other = new HeldCalls(storage, Date.now);
      const decideAgain = await DECIDED_AGAIN[about](other);
      let reads = 0;
      let since: AcceptedDecision | undefined;
      const read = async (): Promise<void> => {
        reads += 1;
        if (reads === late) {
          await other.acknowledge(EXECUTION);
          since = await decideAgain();
        }
      };
      const replaced = new HeldCalls(
        {
          ...storage,
          get: async (key) => {
            await read();
            return storage.get(key);
          },
          list: async (prefix) => {
            await read();
            return storage.list(prefix);
          },
        },
        Date.now,
      );
      await replaced.acknowledge(EXECUTION, () => reads < late);
      if (!since) {
        expect(await other.untaken(EXECUTION)).toEqual(new Set());
        return;
      }
      expect(await untaken(other, since)).toBe(true);
    }
  });

  it('that closes a graph is untaken until a run has acted on it', async () => {
    const { deciding, running } = twoHosts();
    await openGraph(running);
    const decision = await changeGraph(deciding, CLOSE);
    expect(await untaken(running, decision)).toBe(true);
    await running.acknowledge(EXECUTION);
    expect(await untaken(running, decision)).toBe(false);
    expect(await changeGraph(deciding, CLOSE)).toEqual({
      of: decision.of,
      isAgain: true,
    });
  });
});

describe('a decision that a run does away with before it hears of it', () => {
  /** The names that the run puts on its turn's record, each with whether storage still had it untaken. */
  function noting(running: HeldCalls): Array<
    [
      string,
      boolean,
    ]
  > {
    const noted: Array<
      [
        string,
        boolean,
      ]
    > = [];
    running.recorders.set(EXECUTION, async (names) => {
      for (const of of names) {
        noted.push([
          of,
          (await running.untaken(EXECUTION)).has(of),
        ]);
      }
    });
    return noted;
  }

  it('is left for the run to act on when a steer would skip its call', async () => {
    const { deciding, running } = twoHosts();
    const noted = noting(running);
    await running.open(EXECUTION, approval('call_1', 5));
    const decision = await accept(deciding.resolve(EXECUTION, approve('call_1')));
    expect(await running.close(EXECUTION, 'call_1', 'skipped')).toBe(false);
    expect(noted).toEqual([]);
    expect(await untaken(running, decision)).toBe(true);
    expect((await running.load(EXECUTION, 'call_1'))?.resolution).toEqual({
      action: 'allow',
    });
  });

  for (const by of [
    'cancelled',
    undefined,
  ] as const) {
    it(`is noted first when its call is closed: ${by ?? 'settled'}`, async () => {
      const { deciding, running } = twoHosts();
      const noted = noting(running);
      await running.open(EXECUTION, approval('call_1', 5));
      const decision = await accept(deciding.resolve(EXECUTION, approve('call_1')));
      await running.close(EXECUTION, 'call_1', by);
      expect(noted).toEqual([
        [
          decision.of,
          true,
        ],
      ]);
      expect(await untaken(running, decision)).toBe(false);
    });
  }

  it('is left for the run to act on when the answer lands as the call is being skipped', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const deciding = new HeldCalls(storage, Date.now);
    const { swap } = storage;
    assert(swap);
    let decision: AcceptedDecision | undefined;
    const running = new HeldCalls(
      {
        ...storage,
        get: (key) => storage.get(key),
        swap: async (key, prev, next) => {
          // The first write of the close: the run has read the call as unanswered by then.
          if (isClosing && !decision) {
            decision = await deciding.resolve(EXECUTION, approve('call_1'));
          }
          return swap.call(storage, key, prev, next);
        },
      },
      Date.now,
    );
    let isClosing = false;
    const noted = noting(running);
    await running.open(EXECUTION, approval('call_1', 5));
    isClosing = true;
    expect(await running.close(EXECUTION, 'call_1', 'skipped')).toBe(false);
    assert(decision);
    expect(noted).toEqual([]);
    expect(await untaken(running, decision)).toBe(true);
    // Sent again, it is the same decision.
    expect(await deciding.resolve(EXECUTION, approve('call_1'))).toEqual({
      of: decision.of,
      isAgain: true,
    });
  });

  it('is refused once its call was skipped, which is on record but no held call', async () => {
    const { deciding, running } = twoHosts();
    await running.open(EXECUTION, approval('call_1', 5));
    expect(await running.close(EXECUTION, 'call_1', 'skipped')).toBe(true);
    await expect(deciding.resolve(EXECUTION, approve('call_1'))).rejects.toMatchObject({
      noeticError: {
        kind: 'hold_refused',
      },
    });
    for (const host of [
      deciding,
      running,
    ]) {
      expect(await host.list(EXECUTION)).toEqual([]);
      expect(await host.load(EXECUTION, 'call_1')).toBeUndefined();
      expect(await host.prior(EXECUTION, 'call_1', () => true)).toEqual({});
      expect((await host.closed(EXECUTION, 'call_1'))?.callId).toBe('call_1');
    }
    // Asked about again, it is a new question.
    await running.open(EXECUTION, approval('call_1', 5));
    expect(await running.closed(EXECUTION, 'call_1')).toBeUndefined();
    expect(await running.list(EXECUTION)).toHaveLength(1);
    await running.clear(EXECUTION);
    expect(await running.closed(EXECUTION, 'call_1')).toBeUndefined();
  });

  it('is refused once a call that is being closed was marked, though it is not cleared yet', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const deciding = new HeldCalls(storage, Date.now);
    let answered: Promise<unknown> | undefined;
    const running = new HeldCalls(
      {
        ...storage,
        swap: async (key, prev, next) => {
          if (isCleared(next)) {
            answered = deciding.resolve(EXECUTION, approve('call_1'));
            await answered.catch(() => undefined);
          }
          return (await storage.swap?.(key, prev, next)) ?? false;
        },
      },
      Date.now,
    );
    await running.open(EXECUTION, approval('call_1', 5));
    await running.close(EXECUTION, 'call_1', 'cancelled');
    assert(answered);
    await expect(answered).rejects.toMatchObject({
      noeticError: {
        kind: 'hold_refused',
      },
    });
    expect(await running.list(EXECUTION)).toEqual([]);
  });

  it('is noted first when the call is held for something else', async () => {
    const { deciding, running } = twoHosts();
    const noted = noting(running);
    await running.open(EXECUTION, approval('call_1', 5));
    const decision = await accept(deciding.resolve(EXECUTION, approve('call_1')));
    await running.open(EXECUTION, approval('call_1', 6));
    expect(noted).toEqual([
      [
        decision.of,
        true,
      ],
    ]);
  });

  it('is noted first when it was about a path that is dropped with its graph', async () => {
    const { deciding, running } = twoHosts();
    const noted = noting(running);
    await failPath(running, 1);
    const decision = await accept(deciding.resolve(EXECUTION, approve('path_1')));
    await running.dropPaths(EXECUTION, await running.paths.list(EXECUTION), () => true);
    expect(noted).toEqual([
      [
        decision.of,
        true,
      ],
    ]);
    expect(await running.paths.list(EXECUTION)).toEqual([]);
  });

  it('is noted first, under its one name, when it was about a graph that is over', async () => {
    const { deciding, running } = twoHosts();
    const noted = noting(running);
    await openGraph(running);
    const added = await changeGraph(deciding, adding('p'));
    const closed = await changeGraph(deciding, CLOSE);
    await running.graphs.forget(
      EXECUTION,
      await running.graphs.recordsOf(EXECUTION, () => true),
      () => true,
    );
    expect(noted).toEqual([
      [
        added.of,
        true,
      ],
      [
        closed.of,
        true,
      ],
    ]);
  });

  it('is noted when an addition lands as the graph is being forgotten, and refused after it', async () => {
    const storage = createInMemoryStorage({
      swap: true,
    });
    const deciding = new HeldCalls(storage, Date.now);
    const { swap } = storage;
    assert(swap);
    let isEnding = false;
    let decision: AcceptedDecision | undefined;
    let late: Promise<unknown> | undefined;
    const running = new HeldCalls(
      {
        ...storage,
        swap: async (key, prev, next) => {
          if (isEnding && !decision) {
            decision = await changeGraph(deciding, adding('p'));
          }
          if (key.endsWith(':graph:g') && isCleared(next)) {
            late = changeGraph(deciding, adding('q'));
            await late.catch(() => undefined);
          }
          return swap.call(storage, key, prev, next);
        },
      },
      Date.now,
    );
    const noted = noting(running);
    await openGraph(running);
    isEnding = true;
    await running.graphs.forget(
      EXECUTION,
      await running.graphs.recordsOf(EXECUTION, () => true),
      () => true,
    );
    assert(decision);
    expect(noted.map(([of]) => of)).toEqual([
      decision.of,
    ]);
    assert(late);
    await expect(late).rejects.toMatchObject({
      code: 'closed',
    });
  });
});

describe('the decisions that a turn has on record', () => {
  it('each count until it rests after a run took that one up', async () => {
    const news = new Set([
      'first',
    ]);
    const record = recordOf(news);
    await begin(record);
    await park(record);
    await note(record, 'first');
    expect(await decidedOn(record)).toEqual([
      'first',
    ]);
    await begin(record);
    news.clear();
    // The run hears one, and not the other.
    news.add('heard').add('missed');
    await note(record, 'heard');
    await note(record, 'missed');
    news.delete('heard');
    expect(await decidedOn(record)).toEqual([
      'first',
      'heard',
      'missed',
    ]);
    await park(record);
    expect(await decidedOn(record)).toEqual([
      'missed',
    ]);
  });

  it.each([
    [
      'fails',
      (record: ThreadRecord) => record.stop(ctx, 'it failed', 1),
      [],
    ],
    [
      'gets stuck',
      (record: ThreadRecord) => record.stick(ctx, STUCK),
      [],
    ],
    [
      'is cut',
      (record: ThreadRecord) =>
        record.cut(ctx, {
          reason: 'down',
          count: 1,
          at: 1,
        }),
      [
        'heard',
      ],
    ],
  ])('count as the turn %s, or not', async (_, rest, expected) => {
    const record = recordOf(new Set());
    await begin(record);
    await record.takeUp(EXECUTION, [
      'heard',
    ]);
    await rest(record);
    expect(await decidedOn(record)).toEqual(expected);
  });

  it('keep one as begun when its run died before saying so, and the turn got stuck', async () => {
    const news = new Set([
      'unsaid',
    ]);
    const record = recordOf(news);
    await begin(record);
    await park(record);
    await note(record, 'unsaid');
    expect(await record.decided(EXECUTION)).toEqual(
      new Map([
        [
          'unsaid',
          true,
        ],
      ]),
    );
    await begin(record);
    // The process dies here, so storage goes on saying that no run took it up.
    await record.stick(ctx, STUCK);
    await note(record, 'unsaid', true);
    // It counts, but its `keptSteers` does not: steers may have been accepted since it was begun.
    expect(await record.decided(EXECUTION)).toEqual(
      new Map([
        [
          'unsaid',
          false,
        ],
      ]),
    );
  });

  it('do not have one whose run came to rest before it was noted', async () => {
    const record = recordOf(new Set());
    await begin(record);
    await park(record);
    await note(record, 'late');
    expect(await decidedOn(record)).toEqual([]);
  });

  it('have one sent again until the turn rests after the run that did it', async () => {
    const news = new Set([
      'again',
    ]);
    const record = recordOf(news);
    await begin(record);
    // The process that accepted it died before it was noted, so the run that takes it up does that.
    await record.takeUp(EXECUTION, [
      'again',
    ]);
    news.clear();
    await note(record, 'again', true);
    expect(await decidedOn(record)).toEqual([
      'again',
    ]);
    await park(record);
    await note(record, 'again', true);
    expect(await decidedOn(record)).toEqual([]);
  });

  it('do not have one of an earlier run that is noted once the next one runs', async () => {
    const record = recordOf(new Set());
    await begin(record);
    await park(record);
    await begin(record);
    await note(record, 'late');
    expect(await decidedOn(record)).toEqual([]);
  });

  it('are the last two hundred, however many a run takes up', async () => {
    const record = recordOf(new Set());
    await begin(record);
    const names = Array.from(
      {
        length: 201,
      },
      (_, i) => `path_${i}`,
    );
    await record.takeUp(EXECUTION, names.slice(0, 199));
    expect(await decidedOn(record)).toHaveLength(199);
    await record.takeUp(EXECUTION, names.slice(199, 200));
    expect(await decidedOn(record)).toEqual(names.slice(0, 200));
    await record.takeUp(EXECUTION, names.slice(200));
    expect(await decidedOn(record)).toEqual(names.slice(1));
  });

  it.each([
    [
      'continue' as const,
      2,
    ],
    [
      'restart' as const,
      1,
    ],
  ])('have the settling of a stuck turn: %s', async (action, count) => {
    const news = new Set([
      'approval',
    ]);
    const record = recordOf(news);
    await begin(record);
    await record.stick(ctx, STUCK);
    await note(record, 'approval');
    await record.settle({
      action,
    });
    expect(await decidedOn(record)).toHaveLength(count);
    // A turn that is to run from the top gives up what is decided until it does.
    news.add('later');
    await note(record, 'later');
    expect(await decidedOn(record)).toHaveLength(action === 'restart' ? 1 : 3);
  });

  it('say which of them no run has begun with', async () => {
    const news = new Set([
      'approval',
    ]);
    const record = recordOf(news);
    await begin(record);
    await record.stick(ctx, STUCK);
    await note(record, 'approval');
    await record.settle({
      action: 'continue',
    });
    expect([
      ...(await record.decided(EXECUTION)).values(),
    ]).toEqual([
      true,
      true,
    ]);
    // The process ends before it notes that it took the answer up.
    await begin(record);
    expect([
      ...(await record.decided(EXECUTION)).values(),
    ]).toEqual([
      false,
      false,
    ]);
  });
});
