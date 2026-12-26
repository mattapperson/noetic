/**
 * A person answers once for a tool's call, whoever makes the call and wherever the turn is cut off
 * after that (spec 08 § Held tool calls, An answer is used once). A tool whose result is on record
 * does not run again. One that may have started does, with the same idempotency key.
 */

import { describe, expect, it } from 'bun:test';
import type { Kind, Options, Outcome } from './_approved';
import { Approved, CALLERS, PHASES, QUESTIONS } from './_approved';
import { FAULTS } from './_worker';

const MAX_OPS = 150;
const [BEFORE, RUNNING, UNRECORDED] = PHASES;

async function outcomeOf(options: Options, at: number | 'running'): Promise<Outcome | undefined> {
  const scene = new Approved(options);
  try {
    return await scene.cut(at);
  } finally {
    await scene.stop();
  }
}

/** What is wrong with `outcome`, if anything. */
function problemOf({ phase, asked, runs, keys, needless, end }: Outcome, options: Options): string {
  // A value that a person gives stands for the tool's: nothing runs for it.
  const isGiven = options.question !== 'approval';
  const mayRunAgain = !isGiven && (phase === RUNNING || phase === UNRECORDED);
  const isFine =
    asked === 0 &&
    needless === 0 &&
    keys === 1 &&
    runs === (mayRunAgain ? 2 : 1) &&
    // A new host has nobody to tell of a turn that was over when it came.
    (end === 'receipt-77' || (end === 'nothing' && phase === PHASES[4]));
  return isFine ? '' : `${phase}: asked ${asked}, ran ${runs}, ${needless} needless, '${end}'`;
}

const CELLS = CALLERS.flatMap((caller) => {
  // Only a tool that a model or a step calls leaves its result or its outcome to a person. The
  // others keep their answers the same way on every storage.
  const isTool = caller === 'model' || caller === 'step';
  const kinds: Kind[] = isTool
    ? [
        'swap',
        'guarded',
      ]
    : [
        'swap',
      ];
  const questions = QUESTIONS.filter((question) => isTool || question === 'approval');
  return kinds.flatMap((kind) =>
    questions.flatMap((question) =>
      FAULTS.map((fault) => ({
        caller,
        kind,
        question,
        fault,
      })),
    ),
  );
});

describe('a turn that is cut off once a person has answered', () => {
  it.each(CELLS)('at each storage operation: %j', async (cell) => {
    const options: Options = {
      ...cell,
      isTwice: true,
    };
    const wrong: string[] = [];
    const phases = new Set<string>();
    let at = 1;
    for (; at < MAX_OPS; at += 1) {
      const outcome = await outcomeOf(options, at);
      if (!outcome) {
        break;
      }
      phases.add(outcome.phase);
      const problem = problemOf(outcome, options);
      if (problem) {
        wrong.push(`operation ${at}, ${problem}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(at).toBeGreaterThan(30);
    expect(at).toBeLessThan(MAX_OPS);
    expect(phases.has(UNRECORDED)).toBe(true);
    expect(phases.has(BEFORE)).toBe(cell.question === 'approval');
  }, 6e4);

  it.each(
    CELLS.filter(
      ({ question, fault }) => question === 'approval' && fault === 'is the last of its host',
    ),
  )('as the tool runs: %j', async (cell) => {
    const options: Options = {
      ...cell,
      isTwice: true,
    };
    const outcome = await outcomeOf(options, 'running');
    expect(outcome && problemOf(outcome, options)).toBe('');
  });
});
