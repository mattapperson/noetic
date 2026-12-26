/**
 * A decision that was accepted holds on the next host too, also for a tool whose result is not
 * recorded: "Its answer is kept all the same" (spec 23a § Tool calls in a round).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { DecisionItem } from '@noetic-tools/types';
import { SteerPoint } from '@noetic-tools/types';
import { hold } from '../../src/builders/tool-builder';
import {
  allow,
  as,
  leftIn,
  STORAGES,
  sentTexts,
  settle,
  steerLayer,
  stopServers,
  THREAD,
  toldOf,
  twoHolds,
  untilOpen,
  userText,
  within,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

const STEER = 'and hurry';
const SKIPPED = 'Skipped: a new message arrived before this tool call ran.';
/** Long enough that no turn parks. */
const LIVE = 6e4;

const ANSWERS: ReadonlyArray<{
  what: string;
  answer: DecisionItem;
  /** The tool asks for its result and not for approval. */
  isHeldResult?: true;
  /** How often the tool runs on the host that dies, and on the next. */
  runs: readonly [
    number,
    number,
  ];
  told: unknown;
}> = [
  {
    what: 'allowed',
    answer: allow('a'),
    runs: [
      1,
      1,
    ],
    told: 'a',
  },
  {
    what: 'denied',
    answer: {
      type: 'noetic:decision',
      callId: 'call_a',
      action: 'deny',
    },
    runs: [
      0,
      0,
    ],
    told: expect.stringMatching(/^Tool call denied/),
  },
  {
    what: 'given its result',
    answer: {
      type: 'noetic:decision',
      callId: 'call_a',
      output: 'the new address',
    },
    isHeldResult: true,
    runs: [
      1,
      0,
    ],
    told: 'the new address',
  },
];

//#endregion

describe.each([
  ...STORAGES,
])("a call to a tool with 'durable: false' (storage: $kind)", ({ make }) => {
  it.each([
    ...ANSWERS,
  ])('that was $what is not skipped nor asked about on the next host', async (scenario) => {
    const { answer, isHeldResult = false, runs, told } = scenario;
    const rig = (): ReturnType<typeof twoHolds> =>
      twoHolds(async () => (isHeldResult ? hold<string>() : undefined), undefined, {
        durable: false,
        needsApproval: !isHeldResult,
      });
    const storage = make();
    const first = rig();
    const dying = first.open(storage, LIVE);
    await dying.execute('go', as('start'));
    await untilOpen(dying, [
      'a',
      'b',
    ]);
    await dying.execute(
      [
        answer,
      ],
      THREAD,
    );
    await untilOpen(dying, [
      'b',
    ]);
    await settle();
    expect(first.runs).toHaveLength(runs[0]);

    const second = rig();
    const next = second.open(await leftIn(storage, make), LIVE, {
      contextLayers: [
        steerLayer([
          SteerPoint.BeforeToolCall,
          SteerPoint.Held,
        ]),
      ],
    });
    const response = next.execute('go', as('start'));
    await next.execute(
      [
        userText(STEER),
      ],
      as('steer', 'next-item'),
    );
    await response;
    await within(next.getAgentResponse(THREAD), 'the turn');

    const { a, b } = toldOf(second.server);
    expect<unknown>(a).toEqual(told);
    expect(b).toBe(SKIPPED);
    expect(second.runs).toHaveLength(runs[1]);
    expect(sentTexts(second.server)).toContain(STEER);
    expect(await next.pending(THREAD)).toEqual([]);
  });

  it('is asked about once when its host dies and no message comes', async () => {
    const opts = {
      durable: false,
    };
    const storage = make();
    const first = twoHolds(undefined, undefined, opts);
    const dying = first.open(storage, LIVE);
    await dying.execute('go', as('start'));
    await untilOpen(dying, [
      'a',
      'b',
    ]);
    await dying.execute(
      [
        allow('a'),
      ],
      THREAD,
    );
    await untilOpen(dying, [
      'b',
    ]);
    await settle();

    const second = twoHolds(undefined, undefined, opts);
    const next = second.open(await leftIn(storage, make), LIVE);
    await next.execute('go', as('start'));
    await untilOpen(next, [
      'b',
    ]);
    await settle();
    expect(second.runs).toEqual([
      'a',
    ]);
    expect((await next.pending(THREAD)).map(({ callId }) => callId)).toEqual([
      'call_b',
    ]);
  });
});
