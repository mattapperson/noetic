/**
 * Random scripts over a thread that people share, each with a Workflow instance: see
 * `_workflow-sim.ts`. To play others by hand:
 * `WORKFLOW_SIM_RUNS=10000 WORKFLOW_SIM_FROM=1 bun test test/workflow-sim.test.ts`.
 */

import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import type { Script } from './_workflow-sim';
import { play, scriptOf, shrink } from './_workflow-sim';

const RUNS = Number(process.env.WORKFLOW_SIM_RUNS ?? 100);
const FROM = Number(process.env.WORKFLOW_SIM_FROM ?? 1);
const TIMEOUT_MS = 2e4 + RUNS * 100;

// Losing a lease is part of the game, and the harness says so each time.
let warnings: ReturnType<typeof spyOn>;
beforeAll(() => {
  warnings = spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterAll(() => warnings.mockRestore());

async function report(script: Script): Promise<string> {
  const smallest = await shrink(script);
  const { problems, trace } = await play(smallest);
  return [
    `seed ${script.seed} on ${script.storage}: ${problems.join('; ')}`,
    JSON.stringify(smallest),
    ...trace,
  ].join('\n');
}

describe('people’s Workflows on one thread, whatever happens', () => {
  for (const storage of [
    'D1',
    'a Durable Object',
  ] as const) {
    it(
      `end each with their own outcome, over ${storage}`,
      async () => {
        const failed = new Map<string, Script[]>();
        for (let seed = FROM; seed < FROM + RUNS; seed += 1) {
          const script = scriptOf(seed, storage);
          const { problems } = await play(script);
          for (const problem of problems) {
            const kind = problem.replace(/alice|bob|carol/g, 'X');
            failed.set(kind, [
              ...(failed.get(kind) ?? []),
              script,
            ]);
          }
        }
        if (process.env.WORKFLOW_SIM_RUNS !== undefined) {
          const counts = [
            ...failed,
          ].map(([kind, { length }]) => `${length} ${kind}`);
          console.log(
            `${storage}: ${RUNS} from seed ${FROM}: ${counts.join('\n  ') || 'none failed'}`,
          );
        }
        // The first script of each kind of problem.
        const reports: string[] = [];
        for (const [script] of failed.values()) {
          reports.push(script ? await report(script) : '');
        }
        expect(reports.join('\n\n')).toBe('');
      },
      TIMEOUT_MS,
    );
  }
});
