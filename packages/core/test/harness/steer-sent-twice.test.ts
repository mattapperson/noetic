/**
 * A steer is known by its message id: "A steer that the turn has taken already, because it was
 * sent twice …, is taken off the queue without being applied again" (spec 23a § Sessions).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { ContextLayer, Item } from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import {
  ALLOW_AGAIN,
  as,
  askAgainAfter,
  rewritingLayer,
  STORAGES,
  sentTexts,
  settle,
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
/** Long enough that no turn parks. */
const LIVE = 6e4;

/** The steer as its sender gives it, with or without an id for its item. */
function steerItem(id: string | undefined): Item {
  return frameworkCast<Item>({
    ...userText(STEER),
    id,
  });
}

const COPIES: ReadonlyArray<{
  what: string;
  copy: (nth: number) => Item;
  layers?: ContextLayer[];
}> = [
  {
    what: 'the same items',
    copy: () => steerItem('steer'),
  },
  {
    what: 'items without an id',
    copy: () => steerItem(undefined),
  },
  {
    what: 'items with a new id',
    copy: (nth) => steerItem(`steer-${nth}`),
  },
  {
    what: 'items that a layer rewrote',
    copy: () => steerItem('steer'),
    layers: [
      rewritingLayer(),
    ],
  },
];

//#endregion

describe.each([
  ...STORAGES,
])('a steer sent twice into a running turn (storage: $kind)', ({ make }) => {
  it.each([
    ...COPIES,
  ])('is applied once, and skips no call held since: $what', async ({ copy, layers }) => {
    const { server, runs, open } = twoHolds(undefined, askAgainAfter(STEER));
    const harness = open(make(), LIVE, {
      contextLayers: layers,
    });
    const steer = (nth: number): Promise<unknown> =>
      harness.execute(
        [
          copy(nth),
        ],
        as('steer', 'next-item'),
      );
    await harness.execute('go', as('start'));
    await untilOpen(harness, [
      'a',
      'b',
    ]);
    await steer(1);
    await untilOpen(harness, [
      'again',
    ]);

    await steer(2);
    await settle();
    await untilOpen(harness, [
      'again',
    ]);
    await harness.execute(
      [
        ALLOW_AGAIN,
      ],
      THREAD,
    );
    const { text } = await within(harness.getAgentResponse(THREAD), 'the turn');

    expect(text).toBe('done');
    expect(runs).toEqual([
      'a',
    ]);
    expect(toldOf(server).again).toBe('a');
    expect(sentTexts(server).filter((sent) => sent === STEER)).toHaveLength(1);
    await settle();
    expect(server.rounds).toHaveLength(3);
  });
});
