/**
 * A step that is about to act and has no record of its own asks first when one is left that can be
 * its own (spec 23a § Actions that no step came to): every kind of action, in every state, however
 * the code starts its steps when it goes on, twice too, and whatever it gives them.
 *
 * `left-steps-5.22.0-next.40.json.gz` has what core 5.22.0-next.40 left of the same turns. Do not
 * write it with the code under test.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import type { ContextData, StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import { inParallel } from '../../src/builders/control-flow-builders';
import { spawn } from '../../src/builders/spawn-builder';
import { callModel, invokeTool, runCode, step } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import {
  createInMemoryConnection,
  inMemoryRefusal,
} from '../../src/connections/in-memory-connection';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { FakeOpenRouter } from '../_helpers';
import type { Hop, Left, Outcome, Release, Turn } from './_left-steps';
import {
  ACTIONS,
  goesOn,
  INPUTS,
  isComposite,
  isOperation,
  leaves,
  nameOf,
  STATES,
  startModel,
} from './_left-steps';
import { faulty, leaseElsewhere, quickLooks, storageOf, THREAD } from './_worker';

quickLooks();

//#region Helpers

const release: Release = {
  AgentHarness,
  callModel,
  createInMemoryConnection,
  inMemoryRefusal,
  inParallel,
  invokeTool,
  runCode,
  spawn,
  step,
  tool,
};

const LeftSchema = z.object({
  records: z.array(
    z.tuple([
      z.string(),
      z.unknown(),
    ]),
  ),
  begun: z.array(
    z.object({
      at: z.number(),
      key: z.string().optional(),
    }),
  ),
});

const OutcomeSchema = LeftSchema.pick({
  begun: true,
}).extend({
  asked: z.array(z.string()),
  end: z.string(),
});
const FixtureSchema = z.object({
  left: z.record(z.string(), LeftSchema),
  /** What the earlier release itself makes of the turns in its known limit. */
  limits: z.record(z.string(), OutcomeSchema),
});

let earlier: Record<string, Left> = {};
let limits: Record<string, Outcome> = {};
let model: FakeOpenRouter;
beforeAll(async () => {
  const file = Bun.file(`${import.meta.dir}/../fixtures/left-steps-5.22.0-next.40.json.gz`);
  const text = new TextDecoder().decode(Bun.gunzipSync(await file.bytes()));
  const fixture = FixtureSchema.parse(JSON.parse(text));
  earlier = fixture.left;
  limits = fixture.limits;
  model = startModel();
});
afterAll(() => model.stop());

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

const BEGUN_BY = [
  'the earlier release',
  'this one',
] as const;
type BegunBy = (typeof BEGUN_BY)[number];

async function leftOf(begunBy: BegunBy, turn: Turn): Promise<Left> {
  if (begunBy === 'this one') {
    return leaves(release, {
      turn,
      model,
      steps: 3,
    });
  }
  // Only the hosts after the first give a changed input: what the first leaves is the same.
  const left =
    earlier[
      nameOf({
        ...turn,
        input: turn.input === 'equal' ? 'equal' : 'same',
      })
    ];
  assert(left);
  return left;
}

const count = (all: ReadonlyArray<string>, one: string): number =>
  all.filter((each) => each === one).length;

/**
 * No action takes place twice without a question, and each step ends with its own result.
 */
function holds(turn: Turn, { begun, asked, end }: Outcome, begunBy: BegunBy): void {
  if (begunBy === 'the earlier release' && isComposite(turn.action) && end.includes('stuck')) {
    // It did not keep which calls a step made, and the turn stops where that is in doubt.
    expect(begun.length - new Set(begun.map(({ at }) => at)).size).toBeLessThanOrEqual(
      asked.filter((one) => one.startsWith('outcome')).length,
    );
    return;
  }
  for (const at of [
    0,
    1,
    2,
  ]) {
    const own = begun.filter((one) => one.at === at);
    // A `once` operation takes place once for each key.
    const times =
      turn.action === 'once operation' ? new Set(own.map(({ key }) => key)).size : own.length;
    expect(times).toBeLessThanOrEqual(1 + count(asked, `outcome ${at}`));
  }
  if (isOperation(turn.action) && /unknown outcome|is stuck/.test(end)) {
    // There is no question for these: the turn ends, for a person to look.
    return;
  }
  expect(end.replaceAll('earlier', 'later')).toBe('later 0,later 1,later 2');
}

const CHANGED: ReadonlyArray<ReadonlyArray<number>> = [
  [
    0,
    2,
    1,
  ],
  [
    1,
    0,
    2,
  ],
  [
    1,
    2,
    0,
  ],
  [
    2,
    0,
    1,
  ],
  [
    2,
    1,
    0,
  ],
];
const DEATHS = [
  'in an action',
  'at the end',
] as const;

/** The ways to go on, each a list of the hosts that do. */
const WAYS: Record<string, ReadonlyArray<ReadonlyArray<Hop>>> = {
  'in the same order': [
    [
      {
        order: [
          0,
          1,
          2,
        ],
      },
    ],
  ],
  'in another order': CHANGED.map((order) => [
    {
      order,
    },
  ]),
  'in another order each time': CHANGED.flatMap((order) =>
    DEATHS.map((dies) => [
      {
        order,
        dies,
      },
      {
        order: order.toReversed(),
      },
    ]),
  ),
};

const turns: Turn[] = ACTIONS.flatMap((action) =>
  STATES.filter((state) => !(isOperation(action) && state === 'waiting')).flatMap((state) =>
    INPUTS.map((input) => ({
      action,
      state,
      input,
    })),
  ),
);
/**
 * Whether anything on record tells the steps apart. Not if equal steps with an equal input differ
 * only in their code. The earlier release kept no arguments of an operation that finished, either.
 */
const isToldApart = (begunBy: BegunBy, { action, input }: Turn): boolean =>
  input !== 'equal' || action === 'tool' || (isOperation(action) && begunBy === 'this one');

const cases = BEGUN_BY.flatMap((begunBy) =>
  turns
    .filter((turn) => isToldApart(begunBy, turn))
    .flatMap((turn) =>
      Object.keys(WAYS).map((way) => ({
        name: `${nameOf(turn)}, begun by ${begunBy}, goes on ${way}`,
        begunBy,
        turn,
        way,
      })),
    ),
);

//#endregion

describe('the actions that a host left', () => {
  it.each(cases)('do not take place again unasked: $name', async ({ begunBy, turn, way }) => {
    const ways = WAYS[way];
    assert(ways);
    const left = await leftOf(begunBy, turn);
    const outcomes = await Promise.all(
      ways.map((hops) =>
        goesOn(release, {
          turn,
          model,
          left,
          hops,
        }),
      ),
    );
    for (const outcome of outcomes) {
      holds(turn, outcome, begunBy);
    }
  });
});

/** The questions that going on in the same order comes to: only for what was cut off or waited. */
function askedOf({ action, state }: Turn): string[] {
  if (state === 'waiting') {
    return [
      'approval 0',
    ];
  }
  return state === 'cut off' && !isOperation(action)
    ? [
        'outcome 0',
      ]
    : [];
}

/**
 * A step that failed was run again once others had begun, and its number then tells of another order.
 * The earlier release did it again unasked, or gave its result to another.
 */
const isInOrder = (begunBy: BegunBy, { state, input }: Turn): boolean =>
  state !== 'failed and run again' || (input === 'same' && begunBy === 'this one');

describe('the same steps in the same order', () => {
  const same = BEGUN_BY.flatMap((begunBy) =>
    turns
      .filter((turn) => turn.input !== 'changed' && isInOrder(begunBy, turn))
      .map((turn) => ({
        name: `${nameOf(turn)}, begun by ${begunBy}`,
        begunBy,
        turn,
      })),
  );
  it.each(same)('ask about nothing else: $name', async ({ begunBy, turn }) => {
    const { asked, begun, end } = await goesOn(release, {
      turn,
      model,
      left: await leftOf(begunBy, turn),
      hops: [
        {
          order: [
            0,
            1,
            2,
          ],
        },
      ],
    });
    expect(asked).toEqual(askedOf(turn));
    if (turn.action === 'operation with effects' && turn.state === 'cut off') {
      expect(end).toContain('unknown outcome');
      return;
    }
    const isOpen = turn.state === 'cut off' || turn.state === 'waiting';
    expect(end).toBe(`${isOpen ? 'later' : 'earlier'} 0,earlier 1,later 2`);
    expect(begun.filter(({ at }) => at === 1)).toHaveLength(1);
  });
});

describe('a step that the earlier release recorded without its calls', () => {
  // It kept the steps in a `runCode` step: those are asked about one by one.
  const composites = ACTIONS.filter(
    (action) => isComposite(action) && action !== 'tool in runCode',
  );
  const goes = async (action: Turn['action'], isContinued?: true): Promise<Outcome> => {
    const turn: Turn = {
      action,
      state: 'finished',
      input: 'changed',
    };
    return goesOn(release, {
      turn,
      model,
      left: await leftOf('the earlier release', turn),
      hops: [
        {
          order: [
            0,
            1,
            2,
          ],
          isContinued,
        },
      ],
    });
  };

  it.each(
    composites.map((action) => ({
      action,
    })),
  )('stops the turn before it makes one again, and one decision settles that: $action', async ({
    action,
  }) => {
    const stopped = await goes(action);
    expect(stopped.asked).toEqual([]);
    expect(stopped.end).toContain('stuck');
    expect(new Set(stopped.begun.map(({ at }) => at)).size).toBe(stopped.begun.length);
    const { asked, end } = await goes(action, true);
    expect(asked).toEqual([
      'continue',
    ]);
    expect(end).toBe('later 0,later 1,later 2');
  });
});

/**
 * The known limit: a step finished, an equal one with an equal input left nothing, and only their
 * code differs. Started the other way round, each gets what the other had, and the action of one
 * takes place again. Nothing on record says so. It has to stay as narrow as this.
 */
describe('steps that only their code tells apart', () => {
  const ORDER = [
    2,
    0,
    1,
  ];
  const mixedUp = (at: Outcome): object => ({
    begun: at.begun.map((one) => one.at),
    asked: at.asked,
    end: at.end,
  });
  const LIMIT = {
    begun: [
      0,
      1,
      1,
    ],
    asked: [],
    end: 'earlier 1,later 1,earlier 0',
  };
  const finished = (action: Turn['action']): Turn => ({
    action,
    state: 'finished',
    input: 'equal',
  });
  const turnOf = (action: Turn['action'], begunBy: BegunBy) => ({
    name: `${action}, begun by ${begunBy}`,
    action,
    begunBy,
  });
  const goesOnMixed = async (action: Turn['action'], begunBy: BegunBy): Promise<object> =>
    mixedUp(
      await goesOn(release, {
        turn: finished(action),
        model,
        left: await leftOf(begunBy, finished(action)),
        hops: [
          {
            order: ORDER,
          },
        ],
      }),
    );
  const all = BEGUN_BY.flatMap((begunBy) => ACTIONS.map((action) => turnOf(action, begunBy)));

  it.each(
    ACTIONS.map((action) => ({
      action,
    })),
  )('get the result of another with the earlier release: $action', ({ action }) => {
    const outcome = limits[action];
    assert(outcome);
    expect(mixedUp(outcome)).toEqual(LIMIT);
  });

  it.each(
    all.filter(({ action, begunBy }) => !isToldApart(begunBy, finished(action))),
  )('get the result of another with this one too: $name', async ({ action, begunBy }) => {
    expect(await goesOnMixed(action, begunBy)).toEqual(LIMIT);
  });

  it.each(
    all.filter(({ action, begunBy }) => isToldApart(begunBy, finished(action))),
  )('get their own where their arguments are on record: $name', async ({ action, begunBy }) => {
    expect(await goesOnMixed(action, begunBy)).toEqual({
      begun: [
        0,
        1,
        2,
      ],
      asked: [],
      end: 'earlier 0,earlier 1,later 2',
    });
  });
});

it('gives a resumed tool step its arguments once, with the steps that its function starts', async () => {
  const own = storageOf('swap');
  const dying = faulty(own, 'fails');
  const booked = Promise.withResolvers<void>();
  const isPaying = Promise.withResolvers<void>();
  let books = 0;
  let calls = 0;
  const toolOf = (name: string, execute: () => Promise<string>) =>
    tool({
      name,
      description: name,
      input: z.object({
        order: z.number(),
      }),
      output: z.string(),
      durable: true,
      execute,
    });
  const hostOf = (storage: StorageAdapter, pays: () => Promise<string>): AgentHarness =>
    new AgentHarness({
      name: 'left',
      params: {},
      agentGraph: runCode<ContextData, string, string>({
        id: 'code',
        execute: async (_input, ctx) =>
          String(
            await ctx.harness.run(
              invokeTool({
                id: 'pays',
                args: async (_given: unknown, at) => {
                  calls += 1;
                  await at.harness.run(
                    invokeTool({
                      id: 'books',
                      args: {
                        order: 1,
                      },
                      tool: toolOf('books', async () => {
                        books += 1;
                        booked.resolve();
                        return 'booked';
                      }),
                    }),
                    'go',
                    at,
                  );
                  return {
                    order: 2,
                  };
                },
                tool: toolOf('pays', pays),
              }),
              'go',
              ctx,
            ),
          ),
      }),
      environment: {
        storage: {
          adapter: storage,
          park: {
            graceMs: 0,
            autoWake: false,
          },
        },
      },
    });
  const message = {
    ...THREAD,
    messageId: 'm-1',
  };
  await hostOf(dying.storage, () => {
    isPaying.resolve();
    return new Promise(() => undefined);
  }).execute('go', message);
  await booked.promise;
  await isPaying.promise;
  dying.die();
  await leaseElsewhere(own, 0);
  calls = 0;
  const second = hostOf(own, async () => 'paid');
  await second.execute('go', message);
  while ((await second.pending(THREAD)).length === 0) {
    await Bun.sleep(1);
  }
  // The code went as far as the question once.
  expect({
    calls,
    books,
  }).toEqual({
    calls: 1,
    books: 1,
  });
  await second.close();
});
