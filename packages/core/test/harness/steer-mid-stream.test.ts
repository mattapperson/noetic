/**
 * A steer that stops the stream just before a call becomes held "must not wait behind a question
 * that a steer sent a moment later would skip" (spec 08 § Steers).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { DecisionItem } from '@noetic-tools/types';
import { SteerPoint } from '@noetic-tools/types';
import {
  as,
  askOnce,
  STORAGES,
  sentTexts,
  settle,
  steerLayer,
  stopServers,
  THREAD,
  toldOf,
  twoHolds,
  userText,
  within,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

const STEER = 'and hurry';
const SKIPPED = 'Skipped: a new message arrived before this tool call ran.';
/** Long enough that no turn parks. */
const LIVE = 6e4;

type Rig = ReturnType<typeof twoHolds>;

/** The steer is queued once the model was asked, before the stream gives its first item. */
function steeredMidStream(
  make: () => Parameters<Rig['open']>[0],
  options: Parameters<Rig['open']>[2],
) {
  let steer = async (): Promise<unknown> => undefined;
  const rig = twoHolds(undefined, async (input) => {
    const send = steer;
    steer = async () => undefined;
    await send();
    return askOnce(input);
  });
  const harness = rig.open(make(), LIVE, options);
  steer = () =>
    harness.execute(
      [
        userText(STEER),
      ],
      as('steer', 'next-item'),
    );
  return {
    ...rig,
    harness,
  };
}

const DEFERRED: ReadonlyArray<{
  who: string;
  options: Parameters<Rig['open']>[2];
}> = [
  {
    who: 'steerWhileHeld',
    options: {
      steerWhileHeld: 'defer',
    },
  },
  {
    who: 'a layer',
    options: {
      contextLayers: [
        steerLayer([
          SteerPoint.ItemDone,
          SteerPoint.BeforeRound,
        ]),
      ],
    },
  },
];

//#endregion

describe.each([
  ...STORAGES,
])("a 'next-item' steer that lands in mid-stream (storage: $kind)", ({ make }) => {
  it('skips the call that the stream finished and that needs approval', async () => {
    const { server, runs, harness } = steeredMidStream(make, {});
    await harness.execute('go', as('start'));
    const { text } = await within(harness.getAgentResponse(THREAD), 'the turn');

    expect(text).toBe('done');
    expect(runs).toEqual([]);
    // The stream stopped after its first item, so `b` was never asked for.
    expect(toldOf(server)).toEqual({
      a: SKIPPED,
    });
    expect(sentTexts(server).filter((sent) => sent === STEER)).toHaveLength(1);
    expect(await harness.pending(THREAD)).toEqual([]);
  });

  it.each([
    ...DEFERRED,
  ])('waits behind the calls when $who says so', async ({ options }) => {
    const { server, runs, harness } = steeredMidStream(make, options);
    const isHeld = async (): Promise<void> => {
      while ((await harness.pending(THREAD)).length === 0) {
        await Bun.sleep(1);
      }
    };
    await harness.execute('go', as('start'));
    await within(isHeld(), 'the question');
    await settle();
    // Whether the stream was stopped before it gave `b` too depends on how fast the layer is.
    const held = (await harness.pending(THREAD)).map(({ callId }) => callId);
    expect(held).toContain('call_a');
    expect(server.rounds).toHaveLength(1);
    await harness.execute(
      held.map(
        (callId): DecisionItem => ({
          type: 'noetic:decision',
          callId,
          action: 'allow',
        }),
      ),
      THREAD,
    );
    await within(harness.getAgentResponse(THREAD), 'the turn');

    expect(runs).toHaveLength(held.length);
    expect(Object.values(toldOf(server)).toSorted()).toEqual(runs.toSorted());
    expect(sentTexts(server)).toContain(STEER);
  });
});
