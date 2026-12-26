/**
 * What a run that was cut off had finished, as its ledger has it
 * (spec 08 § Delivery Modes, spec 23a § New or a copy).
 */

import { describe, expect, it } from 'bun:test';
import type { Item } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { finishedCallsApart, finishedWork } from '../../src/harness/finished-items';
import { ROUND_KIND, roundPath } from '../../src/runtime/durable/carried-calls';
import type { StepLedgerEntry, StepLedgerWindow } from '../../src/runtime/durable/step-ledger';
import type { HeldRecord } from '../../src/runtime/held-calls';
import { heldArgsHash } from '../../src/runtime/held-calls';
import { makeMessage } from '../_helpers';

const STEP = 'agent';
const STEER = makeMessage('user', 'steer', 'steer-m');
const ANSWER = makeMessage('assistant', 'done', 'answer');

const ROUND: StepLedgerEntry = {
  path: roundPath(STEP, 0),
  stepId: STEP,
  completedAt: '2026-01-01T00:00:00.000Z',
  kind: ROUND_KIND,
  output: {
    items: [
      ANSWER,
    ],
    input: [],
    usage: {
      inputTokens: 1,
      outputTokens: 1,
    },
    cost: 0,
    steers: [
      'm',
    ],
  },
  items: [
    STEER,
  ],
};

const FINISHED_STEP: StepLedgerEntry = {
  path: STEP,
  stepId: STEP,
  completedAt: '2026-01-01T00:00:00.000Z',
  kind: 'callModel',
  output: 'done',
  items: [
    STEER,
    ANSWER,
  ],
  steers: [
    'm',
  ],
};

/** These entries on record, stored in this order. */
function windowOf(entries: ReadonlyArray<StepLedgerEntry>): StepLedgerWindow {
  return {
    entries: new Map(
      entries.map((entry) => [
        entry.path,
        entry,
      ]),
    ),
    seqs: new Map(
      entries.map(({ path }, seq) => [
        path,
        seq,
      ]),
    ),
    nextSeq: entries.length,
  };
}

const READING = {
  executionId: 'e',
  holds: {
    prior: async () => ({}),
    closed: async () => undefined,
    hasBegun: async () => false,
  },
  parse: (raw: unknown[]) => frameworkCast<Item[]>(raw),
};

/** What the run with these entries on record had finished. */
const finishedOf = (...entries: StepLedgerEntry[]) => finishedWork(windowOf(entries), READING);

const WORK = {
  items: [
    STEER,
    ANSWER,
  ],
  steers: [
    'm',
  ],
};

describe('what a run had finished', () => {
  it('is what the rounds of a step that goes on added, and the steers they took', async () => {
    expect(await finishedOf(ROUND)).toEqual(WORK);
  });

  it('is what a finished step added, and the steers it took', async () => {
    expect(await finishedOf(FINISHED_STEP)).toEqual(WORK);
  });

  it('has a step once when its host died before the rounds of the step left the record', async () => {
    expect(await finishedOf(ROUND, FINISHED_STEP)).toEqual(WORK);
  });
});

describe('the calls that a run had finished apart from its thread', () => {
  const CALLS = [
    {
      type: 'function_call',
      callId: 'a',
      name: 'lookup',
      arguments: '{}',
    },
    {
      type: 'function_call_output',
      callId: 'a',
      output: 'found',
    },
  ];
  /** The first round of a step in a child that goes on. */
  const APART: StepLedgerEntry = {
    ...ROUND,
    namespaceOwner: '["/c#0"]',
    items: [],
    output: {
      items: [
        ANSWER,
        ...CALLS,
      ],
      input: [],
      usage: {
        inputTokens: 1,
        outputTokens: 1,
      },
      cost: 0,
    },
  };

  it('are those alone, without what the model said beside them', async () => {
    expect(
      await finishedCallsApart(
        windowOf([
          APART,
        ]),
        READING,
      ),
    ).toEqual([
      {
        path: STEP,
        items: CALLS,
      },
    ]);
  });

  it.each([
    [
      'may have begun',
      true,
      'Interrupted while it was running. It may have taken effect.',
    ],
    [
      'had not begun',
      false,
      'Not run: the turn was cut off before it started. Ask for it again if it is still needed.',
    ],
  ])('have a call that %s as its path was lost, after the same reasoning', async (_what, hasBegun, output) => {
    const args = '{}';
    const open = {
      type: 'function_call',
      callId: 'open',
      name: 'pay',
      arguments: args,
    };
    const kept = [
      {
        type: 'reasoning',
        id: 'r1',
      },
      ...CALLS.slice(0, 1),
      open,
      ...CALLS.slice(1),
    ];
    const [apart] = await finishedCallsApart(
      windowOf([
        {
          ...FINISHED_STEP,
          path: 'above',
          carriedCalls: [
            {
              path: STEP,
              items: kept,
            },
          ],
        },
      ]),
      {
        ...READING,
        holds: {
          prior: async () => ({
            record: frameworkCast<HeldRecord>({
              name: 'pay',
              rawHash: heldArgsHash('pay', JSON.parse(args)),
            }),
          }),
          closed: async () => undefined,
          hasBegun: async () => hasBegun,
        },
      },
    );
    expect(apart?.items).toMatchObject([
      ...kept,
      {
        callId: 'open',
        output,
      },
    ]);
  });

  it('are with those it went on from, also when another step came to its place before', async () => {
    const flowPath = '/code/c#0/agent#0';
    const [first, answer] = CALLS;
    const other = [
      {
        ...first,
        callId: 'b',
      },
      {
        ...answer,
        callId: 'b',
      },
    ];
    const [, own] = await finishedCallsApart(
      windowOf([
        {
          ...FINISHED_STEP,
          path: 'above',
          carriedCalls: [
            {
              path: 'other',
              flowPath,
              items: other,
            },
          ],
        },
        {
          ...APART,
          flowPath,
        },
      ]),
      {
        ...READING,
        carriedCalls: [
          {
            path: STEP,
            flowPath,
            items: other,
          },
        ],
      },
    );
    expect(own?.path).toBe(STEP);
    expect(own?.items).toEqual([
      ...other,
      ...CALLS,
    ]);
  });

  /** The calls that the step at `path`, which came `nth`, made in this run or in one before. */
  const callsAt = (
    path: string,
    nth: number,
  ): {
    path: string;
    flowPath: string;
    items: unknown[];
  } => ({
    path,
    flowPath: `/c#${nth}`,
    items: CALLS.map((item) => ({
      ...item,
      callId: path,
    })),
  });
  const ranAt = (path: string, nth: number): StepLedgerEntry => ({
    ...APART,
    path: roundPath(path, 0),
    flowPath: `/c#${nth}`,
    output: {
      ...frameworkCast<object>(APART.output),
      items: callsAt(path, nth).items.map((item) => ({
        ...frameworkCast<object>(item),
        callId: `new-${path}`,
      })),
    },
  });

  it.each([
    [
      'first',
      [
        'o3',
        'o1',
      ],
    ],
    [
      'last',
      [
        'o1',
        'o3',
      ],
    ],
  ])('are with those it went on from, when its record came %s', async (_when, order) => {
    const found = await finishedCallsApart(
      windowOf(order.map((path) => ranAt(path, path === 'o3' ? 0 : 1))),
      {
        ...READING,
        carriedCalls: [
          callsAt('o1', 0),
        ],
      },
    );
    const idsOf = (path: string): unknown[] =>
      (found.find((calls) => calls.path === path)?.items ?? []).map((item) =>
        Reflect.get(Object(item), 'callId'),
      );
    // The new one came to the place that `o1` had, and went on from what was done there.
    expect(idsOf('o3')).toEqual([
      'o1',
      'o1',
      'new-o3',
      'new-o3',
    ]);
    expect(idsOf('o1')).toEqual([
      'o1',
      'o1',
      'new-o1',
      'new-o1',
    ]);
  });

  it('come before those of earlier runs, the ones that another step went on from last', async () => {
    const found = await finishedCallsApart(
      windowOf([
        ranAt('now', 0),
        ranAt('added', 2),
      ]),
      {
        ...READING,
        carriedCalls: [
          callsAt('before', 0),
          callsAt('beside', 1),
        ],
      },
    );
    expect(found.map(({ path }) => path)).toEqual([
      'now',
      'added',
      'beside',
      'before',
    ]);
  });

  it('are not those of a named context, which keeps its own history', async () => {
    expect(
      await finishedCallsApart(
        windowOf([
          {
            ...APART,
            contextNamespace: 'notes',
          },
        ]),
        READING,
      ),
    ).toEqual([]);
  });
});
