/**
 * Which recorded steps are namesakes of the one that code starts now: the ledger reads that from
 * their paths, and a step id can have the same signs in it that part a path. Here each path is known
 * by its parts, so what the ledger has to say is known without reading any.
 */

import { describe, expect, it } from 'bun:test';
import { isNoeticError } from '@noetic-tools/types';
import type { Namesakes, StepLedgerEntry } from '../../src/runtime/durable/step-ledger';
import { StepLedger } from '../../src/runtime/durable/step-ledger';

const PLAIN = [
  'pay',
  'pay-eu',
  'payer',
  'a b',
];
const PARTED = [
  'pay',
  'pay:eu',
  'pay:eu/x',
  'pay:eu[1]',
  'a/b',
];
const TAILS = [
  '',
  '/c#0',
  '[p]',
  '[p]/z#0',
];

interface Left {
  readonly chain: ReadonlyArray<Namesakes>;
  readonly path: string;
  readonly hasEffect: boolean;
}

function randomOf(seed: number): (below: number) => number {
  let state = seed * 7919;
  const next = (below: number): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  next(2);
  next(2);
  return next;
}

/** Steps that code started, each in the one before. */
function chainOf(ids: ReadonlyArray<string>, next: (below: number) => number): Namesakes[] {
  const chain: Namesakes[] = [];
  const depth = 1 + next(3);
  let above = '/code#0';
  while (chain.length < depth) {
    const prefix = `${above}/${ids[next(ids.length)]}:`;
    const path = `${prefix}h${next(3)}#${next(2)}`;
    chain.push({
      prefix,
      path,
    });
    above = path + TAILS[next(TAILS.length)];
  }
  return chain;
}

/** What a run of this version has to be told, by the parts of each path. */
class Known {
  private readonly reached = new Set<string>();

  constructor(private readonly left: ReadonlyArray<Left>) {}

  hasReached(path: string): boolean {
    return this.reached.has(path);
  }

  /** Whether coming to `step` stops the turn. */
  stops(step: Namesakes, isReplayed: boolean): boolean {
    this.reached.add(step.path);
    const isWithin = ({ path, chain }: Left): boolean =>
      path === step.path || chain.some((part) => part.path === step.path);
    if (isReplayed || this.left.some(isWithin)) {
      return false;
    }
    return this.left.some(
      ({ chain, hasEffect }) =>
        hasEffect &&
        chain.some(({ prefix, path }) => prefix === step.prefix && !this.reached.has(path)),
    );
  }
}

function isStuck(run: () => void): boolean {
  try {
    run();
    return false;
  } catch (error) {
    expect(isNoeticError(error) && error.noeticError.kind).toBe('turn_stuck');
    return true;
  }
}

/** Compares the two on random steps. Resolves how often a turn stopped. */
function compare(ids: ReadonlyArray<string>, seed: number): number {
  const next = randomOf(seed);
  const pool = Array.from(
    {
      length: 10,
    },
    () => chainOf(ids, next),
  );
  const left = new Map<string, Left>();
  for (const chain of pool) {
    const last = chain[chain.length - 1]?.path ?? '';
    const path = last + (next(3) > 0 ? '' : '/in#0');
    if (next(3) > 0) {
      left.set(path, {
        chain,
        path,
        hasEffect: next(4) > 0,
      });
    }
  }
  const entries = [
    ...left.values(),
  ].map(
    ({ path, hasEffect }): StepLedgerEntry => ({
      path,
      stepId: 'x',
      kind: 'runCode',
      output: 1,
      completedAt: '2026-01-01T00:00:00.000Z',
      version: '1',
      ...(hasEffect && {
        effect: true,
      }),
    }),
  );
  const ledger = new StepLedger({
    executionId: 'e',
    recovered: {
      entries: new Map(
        entries.map((entry) => [
          entry.path,
          entry,
        ]),
      ),
      seqs: new Map(
        entries.map(({ path }, at) => [
          path,
          at,
        ]),
      ),
      nextSeq: entries.length,
    },
  });
  ledger.runAs('2');
  const known = new Known([
    ...left.values(),
  ]);
  for (let turn = 0; turn < 25; turn += 1) {
    const chain = pool[next(pool.length)] ?? [];
    for (const { prefix, path } of chain) {
      const tail = TAILS[next(TAILS.length)];
      expect(ledger.hasReached(path + tail, prefix)).toBe(known.hasReached(path));
    }
    // A run comes to what a step is part of before it comes to the step.
    for (const [at, step] of chain.entries()) {
      const isReplayed = at < chain.length - 1 || left.has(step.path);
      const isStop = known.stops(step, isReplayed);
      expect(isStuck(() => ledger.noteReached(step, isReplayed))).toBe(isStop);
      if (isStop) {
        return 1;
      }
    }
  }
  return 0;
}

describe('an agent whose place an earlier release gave to another', () => {
  const place = '/code#0/child#0';
  const round = `${place}/agent#0/round#0`;

  /** Another child goes on at the one that was cut off, whose agent has called a tool. */
  function comesTo({ hasEffect, accepts }: { hasEffect: boolean; accepts?: string }): void {
    const ledger = new StepLedger({
      executionId: 'e',
      recovered: {
        entries: new Map([
          [
            round,
            {
              path: round,
              stepId: 'agent',
              kind: 'callModel:round',
              output: {},
              inputHash: 'first',
              completedAt: '2026-01-01T00:00:00.000Z',
              ...(hasEffect && {
                effect: true,
              }),
            },
          ],
        ]),
        seqs: new Map([
          [
            round,
            0,
          ],
        ]),
        nextSeq: 1,
      },
    });
    if (accepts !== undefined) {
      ledger.acceptVersionLoss([
        accepts,
      ]);
    }
    const found = ledger.olderPlaceOf('/code#0/child:second#0', {
      start: '/code#0/child#',
      at: 0,
      call: undefined,
      kind: 'spawn',
      inputHash: 'second',
      isTaken: () => false,
      isExpected: () => false,
    });
    expect(found).toBe(place);
    ledger.take(round, {
      id: 'agent',
      kind: 'callModel:round',
      inputHash: 'second',
    });
  }

  it.each([
    {
      name: 'stops the turn, as only its rounds say that its tools ran',
      left: {
        hasEffect: true,
      },
      isStop: true,
    },
    {
      name: 'goes on when nothing had a lasting effect',
      left: {
        hasEffect: false,
      },
      isStop: false,
    },
    {
      name: 'goes on once the host said so',
      left: {
        hasEffect: true,
        accepts: round,
      },
      isStop: false,
    },
  ])('$name', ({ left, isStop }) => {
    expect(isStuck(() => comesTo(left))).toBe(isStop);
  });
});

describe('the namesakes of a step that code starts', () => {
  it.each([
    {
      name: 'plain ids',
      ids: PLAIN,
    },
    {
      name: 'ids with the signs that part a path',
      ids: PARTED,
    },
  ])('are the steps with its id alone: $name', ({ ids }) => {
    let stops = 0;
    for (let seed = 1; seed <= 1500; seed += 1) {
      stops += compare(ids, seed);
    }
    expect(stops).toBeGreaterThan(200);
    expect(stops).toBeLessThan(1500);
  });
});
