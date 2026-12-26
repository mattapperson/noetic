/**
 * A round's record names the steers it took, "a `cut` one too, so a host that ends the step from
 * the answer in it counts them as answered" (spec 23a § Sessions).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { spawn } from '../../src/builders/spawn-builder';
import type { AgentHarness } from '../../src/harness/agent-harness';
import {
  as,
  leftIn,
  rewritingLayer,
  STORAGES,
  savedTurn,
  sentTexts,
  settle,
  stopServers,
  THREAD,
  twoHolds,
  untilOpen,
  userText,
  within,
  writing,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

const STEER = 'and hurry';
/** Long enough that no turn parks. */
const LIVE = 6e4;
const ANSWER_ROUND = /round#1$/;

type OpenOptions = NonNullable<Parameters<ReturnType<typeof twoHolds>['open']>[2]>;

const GRAPHS: ReadonlyArray<{
  where: string;
  options: OpenOptions;
}> = [
  {
    where: 'the turn itself',
    options: {},
  },
  {
    where: 'a turn whose layer rewrites the steer',
    options: {
      contextLayers: [
        rewritingLayer(),
      ],
    },
  },
  {
    where: "a spawn with steers: 'forward'",
    options: {
      wrap: (agent) =>
        spawn({
          id: 'worker',
          child: agent,
          steers: 'forward',
        }),
    },
  },
];

const steer = (harness: AgentHarness): Promise<unknown> =>
  harness.execute(
    [
      userText(STEER),
    ],
    as('steer', 'between-rounds'),
  );

//#endregion

describe.each([
  ...STORAGES,
])('a steer whose answer was cut before its step recorded (storage: $kind)', ({ make }) => {
  it.each([
    ...GRAPHS,
  ])('is answered by the turn that the next host ends, in $where', async ({ options }) => {
    const storage = make();
    const left: Array<Awaited<ReturnType<typeof leftIn>>> = [];
    const after = async (): Promise<void> => {
      const keys = (await storage.list('')).filter((key) => key.includes(':ledger:'));
      const entries = await Promise.all(
        keys.map((key) =>
          storage.get<{
            path?: string;
          }>(key),
        ),
      );
      const hasAnswer = entries.some((entry) => ANSWER_ROUND.test(entry?.path ?? ''));
      if (hasAnswer && (await savedTurn(storage))) {
        left.push(await leftIn(storage, make));
      }
    };
    const first = twoHolds();
    const dying = first.open(writing(storage, after), LIVE, options);
    await dying.execute('go', as('start'));
    await untilOpen(dying, [
      'a',
      'b',
    ]);
    await steer(dying);
    await within(dying.getAgentResponse(THREAD), 'the first turn');
    expect(sentTexts(first.server)).toContain(STEER);
    expect(left.length).toBeGreaterThan(0);

    for (const found of left) {
      const { server, open } = twoHolds();
      const next = open(found, LIVE, options);
      await next.execute('go', as('start'));
      const { text } = await within(next.getAgentResponse(THREAD), 'the turn');
      expect(text).toBe('done');
      await settle();
      expect(server.rounds).toHaveLength(0);

      await steer(next);
      await settle();
      expect(server.rounds).toHaveLength(0);
      expect(await next.pending(THREAD)).toEqual([]);
    }
  });
});
