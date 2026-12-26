/** Which finished tool calls a step's ledger entry carries, and how many (spec 23a § Children and paths of a replaced turn). */

import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { finishedCalls, fittingCalls } from '../../src/runtime/durable/carried-calls';
import type { StepLedgerEntry } from '../../src/runtime/durable/step-ledger';
import { createStepLedgerStore, StepLedger } from '../../src/runtime/durable/step-ledger';
import { createInMemoryStorage } from '../../src/runtime/in-memory-storage';
import { notRunResult } from '../../src/util/not-run';

//#region Helpers

const call = (callId: string) => ({
  type: 'function_call',
  callId,
  name: 'lookup',
  arguments: '{}',
});
const result = (callId: string, output = 'found') => ({
  type: 'function_call_output',
  callId,
  output,
});
const reasoning = (id: string) => ({
  type: 'reasoning',
  id,
});
const said = {
  type: 'message',
  role: 'assistant',
};

const CALLS = [
  call('a'),
  result('a'),
];

function entry(path: string, rest: Partial<StepLedgerEntry> = {}): StepLedgerEntry {
  return {
    path,
    stepId: 'step',
    kind: 'spawn',
    output: 'done',
    completedAt: '2026-01-01T00:00:00.000Z',
    ...rest,
  };
}

const modelStep = (path: string, items: unknown[] = CALLS): StepLedgerEntry =>
  entry(path, {
    kind: 'callModel',
    namespaceOwner: '["/c#0"]',
    items,
  });

function ledgerOf(maxEntryBytes?: number): StepLedger {
  return new StepLedger({
    executionId: 'e',
    store: createStepLedgerStore({
      storage: createInMemoryStorage(),
    }),
    retention: {
      maxEntryBytes,
    },
  });
}

//#endregion

describe('finishedCalls', () => {
  it('keeps each call with its result and the reasoning that led to it', () => {
    const items = [
      reasoning('r1'),
      reasoning('r2'),
      call('a'),
      call('b'),
      result('a'),
      result('b'),
    ];
    expect(finishedCalls(items)).toEqual(items);
  });

  it('leaves out what led to no finished call, and keeps whole what came after the same reasoning', () => {
    expect(
      finishedCalls([
        {
          type: 'message',
          role: 'user',
        },
        reasoning('r1'),
        said,
        reasoning('r2'),
        call('open'),
        reasoning('r3'),
        said,
        call('a'),
        result('a'),
        result('of no call'),
        reasoning('r4'),
        said,
      ]),
    ).toEqual([
      reasoning('r3'),
      said,
      call('a'),
      result('a'),
    ]);
  });

  it('does not take reasoning over what a person said or a result for that of a later call', () => {
    const steer = {
      type: 'message',
      role: 'user',
    };
    expect(
      finishedCalls([
        reasoning('r1'),
        said,
        steer,
        call('a'),
        result('a'),
        reasoning('r2'),
        call('open'),
        result('of no call'),
        call('b'),
        result('b'),
      ]),
    ).toEqual([
      call('a'),
      result('a'),
      call('b'),
      result('b'),
    ]);
  });

  /** As it is once it was stored and read: what tells it from a result has to be read too. */
  const notRun = (callId: string): unknown =>
    JSON.parse(
      JSON.stringify(
        notRunResult({
          id: `fc_${callId}`,
          type: 'function_call',
          status: 'completed',
          callId,
          name: 'work',
          arguments: '{}',
        }),
      ),
    );

  it('does not take a call that was not run for one that finished', () => {
    expect(
      finishedCalls([
        reasoning('r1'),
        call('a'),
        notRun('a'),
      ]),
    ).toEqual([]);
    expect(
      finishedCalls([
        call('a'),
        call('b'),
        result('a'),
        notRun('b'),
      ]),
    ).toEqual([
      call('a'),
      result('a'),
    ]);
  });

  it('takes a result for that of a call when only its id or its status is as of one not run', () => {
    const { id, ...anyId } = z.looseObject({}).parse(notRun('a'));
    const { status, ...anyStatus } = z.looseObject({}).parse(notRun('a'));
    expect([
      id,
      status,
    ]).toEqual([
      'not-run-a',
      'incomplete',
    ]);
    for (const given of [
      anyId,
      anyStatus,
    ]) {
      expect(
        finishedCalls([
          call('a'),
          given,
        ]),
      ).toEqual([
        call('a'),
        given,
      ]);
    }
  });

  it('keeps a call that was not run beside one that finished after the same reasoning', () => {
    const items = [
      reasoning('r1'),
      call('a'),
      call('b'),
      result('a'),
      notRun('b'),
    ];
    expect(finishedCalls(items)).toEqual(items);
    // Nor does it answer a later call with its id.
    expect(
      finishedCalls([
        ...items,
        reasoning('r2'),
        call('b'),
      ]),
    ).toEqual(items);
    expect(
      finishedCalls([
        ...items,
        call('b'),
        result('b'),
      ]),
    ).toEqual([
      ...items,
      call('b'),
      result('b'),
    ]);
  });

  it('leaves a call without a result as it is beside one that finished after the same reasoning', () => {
    const items = [
      reasoning('r1'),
      call('a'),
      call('open'),
      result('a'),
    ];
    expect(finishedCalls(items)).toEqual(items);
  });

  it('does not take the result of a later call with the same id for that of one without', () => {
    expect(
      finishedCalls([
        call('a'),
        ...CALLS,
      ]),
    ).toEqual(CALLS);
  });

  it('leaves out what no provider is sent, also after the reasoning of a finished call', () => {
    const custom = {
      type: 'noetic:decision',
      callId: 'a',
    };
    expect(
      finishedCalls([
        reasoning('r1'),
        custom,
        call('a'),
        null,
        result('a'),
      ]),
    ).toEqual([
      reasoning('r1'),
      ...CALLS,
    ]);
  });

  it('has nothing of items it does not know', () => {
    expect(
      finishedCalls([
        null,
        'text',
        {
          id: 1,
        },
      ]),
    ).toEqual([]);
  });
});

describe('fittingCalls', () => {
  const first = {
    path: '/a',
    items: CALLS,
  };
  const second = {
    path: '/b',
    items: CALLS,
  };
  const size = JSON.stringify(first).length;

  it.each([
    [
      -1,
      [],
    ],
    [
      0,
      [
        first,
      ],
    ],
    [
      1,
      [
        first,
      ],
    ],
  ])('takes what fits the cap to the byte (%d)', (more, expected) => {
    expect(
      fittingCalls(
        [
          first,
          second,
        ],
        size + 5 + more,
        'x'.repeat(5),
      ),
    ).toEqual(expected);
  });

  it('takes a smaller one that comes after one that does not fit', () => {
    const large = {
      path: '/large',
      items: [
        call('a'),
        result('a', 'x'.repeat(500)),
      ],
    };
    expect(
      fittingCalls(
        [
          large,
          second,
        ],
        size,
      ),
    ).toEqual([
      second,
    ]);
  });

  it('counts bytes, and not characters', () => {
    const wide = {
      path: '/a',
      items: [
        '€'.repeat(100),
      ],
    };
    expect(
      fittingCalls(
        [
          wide,
        ],
        JSON.stringify(wide).length,
      ),
    ).toEqual([]);
  });
});

describe('StepLedger.withCarriedCalls', () => {
  it('takes over the calls of the steps beneath, through every step above them', async () => {
    const ledger = ledgerOf();
    await ledger.record(modelStep('/c#0/d#0/agent#0'));
    const inner = ledger.withCarriedCalls(entry('/c#0/d#0'));
    await ledger.record(inner);
    const outer = ledger.withCarriedCalls(entry('/c#0'));
    const carriedCalls = [
      {
        path: '/c#0/d#0/agent#0',
        items: CALLS,
      },
    ];
    expect(inner.carriedCalls).toEqual(carriedCalls);
    expect(outer.carriedCalls).toEqual(carriedCalls);
  });

  it('leaves alone a step with none beneath it: those of the thread itself are among its items', async () => {
    const ledger = ledgerOf();
    await ledger.record({
      ...modelStep('/l#0/agent#0'),
      namespaceOwner: undefined,
    });
    const above = entry('/l#0', {
      items: CALLS,
    });
    expect(ledger.withCarriedCalls(above)).toBe(above);
  });

  it('leaves out a named context, which keeps its own history', async () => {
    const ledger = ledgerOf();
    await ledger.record({
      ...modelStep('/c#0/agent#0'),
      contextNamespace: 'reviews',
    });
    expect(ledger.withCarriedCalls(entry('/c#0')).carriedCalls).toBeUndefined();
  });

  it('leaves out what a tool of the step did in a named context', async () => {
    const ledger = ledgerOf();
    await ledger.record({
      ...modelStep('/c#0/agent#0', [
        call('named'),
        result('named'),
        ...CALLS,
      ]),
      itemNamespaces: [
        [
          'notes',
          '1',
        ],
        [
          'notes',
          '2',
        ],
        null,
        null,
      ],
    });
    expect(ledger.withCarriedCalls(entry('/c#0')).carriedCalls).toEqual([
      {
        path: '/c#0/agent#0',
        items: CALLS,
      },
    ]);
  });

  it('has what a model step that did not finish went on from itself before what it did', async () => {
    const ledger = ledgerOf();
    const path = '/p#0[a]/agent#0';
    ledger.carry([
      {
        path,
        items: CALLS,
      },
    ]);
    const since = [
      call('b'),
      result('b'),
    ];
    await ledger.record(
      entry(`${path}/round#0`, {
        kind: 'callModel:round',
        output: {
          items: since,
        },
      }),
    );
    expect(ledger.withCarriedCalls(entry('/p#0')).carriedCalls).toEqual([
      {
        path,
        items: [
          ...CALLS,
          ...since,
        ],
      },
    ]);
  });

  it('takes what a model step that did not finish had finished, round by round', async () => {
    const ledger = ledgerOf();
    const at = '/p#0[a]/agent#0';
    const later = [
      call('b'),
      call('open'),
    ];
    const roundOf = (round: number, items: unknown[]): StepLedgerEntry =>
      entry(`${at}/round#${round}`, {
        kind: 'callModel:round',
        output: {
          items,
        },
      });
    await ledger.record(roundOf(0, CALLS));
    await ledger.record(roundOf(1, later));
    await ledger.record(
      entry(`${at}/round#1/call:b`, {
        kind: 'callModel:call',
        output: {
          output: 'found',
          itemId: 'result-item',
        },
      }),
    );
    expect(ledger.withCarriedCalls(entry('/p#0')).carriedCalls).toEqual([
      {
        path: at,
        items: [
          ...CALLS,
          call('b'),
          {
            id: 'result-item',
            type: 'function_call_output',
            status: 'completed',
            callId: 'b',
            output: 'found',
          },
        ],
      },
    ]);
  });

  it('never has a step go unrecorded: calls that do not fit are left out', async () => {
    const items = [
      call('a'),
      result('a', 'x'.repeat(300)),
    ];
    const output = 'y'.repeat(300);
    const ledger = ledgerOf(500);
    expect(await ledger.record(modelStep('/c#0/agent#0', items))).toBe(true);
    const above = ledger.withCarriedCalls(
      entry('/c#0', {
        output,
      }),
    );
    expect(above.carriedCalls).toBeUndefined();
    expect(await ledger.record(above)).toBe(true);
    expect(ledger.stats.droppedOversize).toBe(0);
  });
});
