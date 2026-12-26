/**
 * Turns that an earlier release left, whose steps do not get the numbers again that it gave them:
 * their code starts them in another order now, or one failed before and was run again. No `durable`
 * tool that finished or had begun runs again unless a person said so, and no step gets the result
 * of another call.
 *
 * `uneven-steps-5.22.0-next.40.json.gz` has what core 5.22.0-next.40 left. Do not write it with the
 * code under test.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import assert from 'node:assert';
import { z } from 'zod';
import { invokeTool, runCode } from '../../src/builders/step-builders';
import { tool } from '../../src/builders/tool-builder';
import { AgentHarness } from '../../src/harness/agent-harness';
import type { Again, Outcome, Turn } from './_numbered-steps';
import { goesOn, nameOf, unevenTurns } from './_numbered-steps';
import { quickLooks, storageOf } from './_worker';

quickLooks();

const LeftSchema = z.record(
  z.string(),
  z.object({
    records: z.array(
      z.tuple([
        z.string(),
        z.unknown(),
      ]),
    ),
  }),
);

let left: z.infer<typeof LeftSchema> = {};
beforeAll(async () => {
  const file = Bun.file(`${import.meta.dir}/../fixtures/uneven-steps-5.22.0-next.40.json.gz`);
  const text = new TextDecoder().decode(Bun.gunzipSync(await file.bytes()));
  left = LeftSchema.parse(JSON.parse(text));
});

/** Every order of the numbers below `count`, the one they have first. */
function ordersOf(count: number): number[][] {
  if (count === 0) {
    return [
      [],
    ];
  }
  const last = count - 1;
  return ordersOf(last).flatMap((order) =>
    [
      ...order,
      last,
    ]
      .map((_number, at) => [
        ...order.slice(0, last - at),
        last,
        ...order.slice(last - at),
      ])
      .toSorted((a, b) => a.join().localeCompare(b.join())),
  );
}

const count = (all: ReadonlyArray<unknown>, one: unknown): number =>
  all.filter((each) => each === one).length;

/** Holds `outcome` to what any way to go on with `turn` has to be. */
function holds(turn: Turn, { ran, asked, end }: Outcome): void {
  const states = [
    ...turn.left,
  ];
  const got = end.split(',');
  // The earlier release did not keep which calls a step made: the turn stops where that is in doubt.
  const isStuck = turn.isNested && end.includes('stuck');
  if (!isStuck) {
    expect(got).toHaveLength(states.length);
  }
  if (turn.isNested && turn.isSameInput && !turn.isSameArgs) {
    // Nothing on record tells such steps apart: only the code of each knows which call it makes.
    const outcomes = asked.filter((one) => one.startsWith('outcome')).length;
    expect(ran.length).toBeLessThanOrEqual(outcomes + count(states, 'w'));
    return;
  }
  const argsOf = (at: number): number => (turn.isSameArgs ? 0 : at);
  for (const args of new Set(states.map((_state, at) => argsOf(at)))) {
    const steps = states.flatMap((state, at) =>
      argsOf(at) === args
        ? [
            state,
          ]
        : [],
    );
    const runs = ran.filter((at) => argsOf(at) === args).length;
    const given = JSON.stringify({
      order: args,
    });
    const outcomes = count(asked, `outcome ${given}`);
    // Each run has a person's word, and one of what was not only waiting has it for its outcome.
    expect(runs).toBeLessThanOrEqual(outcomes + count(asked, `approval ${given}`));
    expect(runs).toBeLessThanOrEqual(outcomes + count(steps, 'w'));
  }
  if (turn.isSameArgs || isStuck) {
    return;
  }
  for (const [at, state] of states.entries()) {
    expect(got[at]).toMatch(new RegExp(`^(earlier|later) ${at}$`));
    if (state === 'd' && !turn.isNested) {
      expect(got[at]).toBe(`earlier ${at}`);
    }
  }
}

const cases: Array<{
  name: string;
  turn: Turn;
  again: Again;
}> = unevenTurns().flatMap((turn) => {
  const orders = ordersOf(turn.left.length).map((order) => ({
    name: `${nameOf(turn)}, then ${order.join('')}`,
    turn,
    again: {
      order,
    },
  }));
  return turn.fails === undefined
    ? orders
    : orders.flatMap((one) => [
        one,
        {
          ...one,
          name: `${one.name}, failed again`,
          again: {
            ...one.again,
            failsAgain: true,
          },
        },
      ]);
});

describe('steps that an earlier release gave other numbers', () => {
  let warn: ReturnType<typeof spyOn>;
  beforeEach(() => {
    warn = spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it.each(cases)('never act twice unasked: $name', async ({ name: _name, turn, again }) => {
    const was = left[nameOf(turn)];
    assert(was);
    const storage = storageOf('swap');
    for (const [key, value] of was.records) {
      await storage.set(key, value);
    }
    const release = {
      AgentHarness,
      invokeTool,
      runCode,
      tool,
    };
    holds(
      turn,
      await goesOn(release, {
        turn,
        storage,
        again,
      }),
    );
  });
});
