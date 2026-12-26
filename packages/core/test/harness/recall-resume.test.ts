/**
 * A steer whose layers ask for recall ends the model call, and the step calls the model again on
 * the new view. "The rounds of all these calls are numbered in one sequence" (spec 23a
 * § Model-loop rounds), so a host that resumes the step at any write goes on from there.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { ContextLayer, StorageAdapter } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import type { AgentHarness } from '../../src/harness/agent-harness';
import {
  allow,
  as,
  leftIn,
  STORAGES,
  savedTurn,
  sentTexts,
  stopServers,
  THREAD,
  twoHolds,
  userText,
  within,
  writing,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

const STEER = 'and hurry';
/** Long enough that no turn parks. */
const LIVE = 6e4;
/** Far more recalls than any run here has: a run that loops stops there. */
const MAX_RECALLS = 20;
const LEDGER = /:ledger:/;

/** Asks for recall with every steer, and counts the recalls. */
function recalling(): {
  layers: ContextLayer[];
  queries: string[];
} {
  const queries: string[] = [];
  const layer = frameworkCast<ContextLayer>({
    id: 'recalling',
    slot: 0,
    scope: 'execution',
    hooks: {
      recall: async ({ query }: { query: string }) => {
        queries.push(query);
        assert(queries.length < MAX_RECALLS, 'recall runs again and again');
        return 'a memory';
      },
      onSteer: async () => ({
        recall: true,
      }),
    },
  });
  return {
    layers: [
      layer,
    ],
    queries,
  };
}

/** What a host that died right after one write left, and which tools had run and recorded. */
interface Left {
  key: string;
  storage: StorageAdapter;
  ran: string[];
}

async function untilHeld(harness: AgentHarness, count: number): Promise<void> {
  const held = async (): Promise<void> => {
    while ((await harness.pending(THREAD)).length !== count) {
      await Bun.sleep(1);
    }
  };
  await within(held(), 'the question');
}

function callsIn(input: ReadonlyArray<unknown>): string[] {
  return JSON.stringify(input).match(/"call_id":"call_[ab]"/g) ?? [];
}

type Rig = ReturnType<typeof twoHolds>;

interface Scenario {
  what: string;
  /** Sends the steer from within the tool that runs. */
  isSentByTool: boolean;
  /** Takes the held turn on to where the model answers. */
  go(harness: AgentHarness): Promise<unknown>;
  ran: string[];
}

const steer = (harness: AgentHarness, mode: 'next-item' | 'between-rounds'): Promise<unknown> =>
  harness.execute(
    [
      userText(STEER),
    ],
    as('steer', mode),
  );

const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    what: 'skips every call',
    isSentByTool: false,
    go: (harness) => steer(harness, 'next-item'),
    ran: [],
  },
  {
    what: 'skips one call after another ran',
    isSentByTool: false,
    go: async (harness) => {
      await harness.execute(
        [
          allow('a'),
        ],
        THREAD,
      );
      await untilHeld(harness, 1);
      await steer(harness, 'next-item');
    },
    ran: [
      'a',
    ],
  },
  {
    what: 'comes between two rounds',
    isSentByTool: true,
    go: (harness) =>
      harness.execute(
        [
          allow('a'),
          allow('b'),
        ],
        THREAD,
      ),
    ran: [
      'a',
      'b',
    ],
  },
];

/** Every state that a host could have left from the steer on, once no tool is running. */
async function statesOf(
  { isSentByTool, go, ran }: Scenario,
  make: () => StorageAdapter,
): Promise<Left[]> {
  const left: Left[] = [];
  const storage = make();
  const rig: Rig = twoHolds((harness) =>
    isSentByTool ? steer(harness, 'between-rounds').then(() => undefined) : Promise.resolve(),
  );
  const { layers, queries } = recalling();
  const after = async (key: string): Promise<void> => {
    const recorded = JSON.stringify(
      await Promise.all((await storage.list('')).map((each) => storage.get(each))),
    );
    // A tool that ran and did not get to record its result does run again (spec 23a).
    const isDone = ran.every((name) => recorded.includes(`"output":"${name}"`));
    if (isDone && recorded.includes(STEER) && (await savedTurn(storage))) {
      left.push({
        key,
        storage: await leftIn(storage, make),
        ran: [
          ...rig.runs,
        ],
      });
    }
  };
  const dying = rig.open(writing(storage, after), LIVE, {
    contextLayers: layers,
  });
  await dying.execute('go', as('start'));
  await untilHeld(dying, 2);
  await go(dying);
  const { text } = await within(dying.getAgentResponse(THREAD), 'the first turn');
  expect(text).toBe('done');
  expect(rig.runs).toEqual(ran);
  expect(queries).toHaveLength(2);
  return left;
}

//#endregion

for (const { kind, make } of STORAGES) {
  describe(`a steer that asks for recall, on storage of kind ${kind}`, () => {
    for (const scenario of SCENARIOS) {
      it(`${scenario.what}, and is resumed from any write with one recall`, async () => {
        const states = await statesOf(scenario, make);
        expect(states.filter(({ key }) => LEDGER.test(key)).length).toBeGreaterThan(2);
        for (const { storage, ran } of states) {
          const { open, runs, server } = twoHolds();
          const { layers, queries } = recalling();
          const next = open(storage, LIVE, {
            contextLayers: layers,
          });
          await next.execute('go', as('start'));
          const { text } = await within(next.getAgentResponse(THREAD), 'the resumed turn');
          expect(text).toBe('done');
          // Each call that ran is on record.
          expect([
            ...ran,
            ...runs,
          ]).toEqual(scenario.ran);
          expect(queries.length).toBeLessThanOrEqual(2);
          expect(server.rounds.length).toBeLessThanOrEqual(1);
          const [asked] = server.rounds;
          if (!asked) {
            continue;
          }
          expect(queries).toHaveLength(2);
          expect(queries.at(-1)).toBe(STEER);
          expect(callsIn(asked.input).sort()).toEqual([
            '"call_id":"call_a"',
            '"call_id":"call_a"',
            '"call_id":"call_b"',
            '"call_id":"call_b"',
          ]);
          expect(sentTexts(server).filter((heard) => heard === STEER)).toHaveLength(1);
        }
      });
    }
  });
}
