/**
 * What the model is told of a call that a steer skips fits what happened: a tool that had begun
 * may have taken effect (spec 08 § Steers).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { SteerPoint } from '@noetic-tools/types';
import { hold } from '../../src/builders/tool-builder';
import {
  allow,
  as,
  leftIn,
  STORAGES,
  sentTexts,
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
/** Long enough that no turn parks. */
const LIVE = 6e4;
const NEVER_BEGUN = 'Skipped: a new message arrived before this tool call ran.';
const BEGUN =
  'Skipped: a new message arrived while this tool call was open. It may have taken effect.';

//#endregion

describe.each([
  ...STORAGES,
])('a call that a steer skips once its tool had begun (storage: $kind)', ({ make }) => {
  it('may have taken effect when it ran after its approval and left its result open', async () => {
    const { server, runs, open } = twoHolds(async () => hold<string>());
    const harness = open(make(), LIVE);
    await harness.execute('go', as('start'));
    await untilOpen(harness, [
      'a',
      'b',
    ]);
    await harness.execute(
      [
        allow('a'),
      ],
      THREAD,
    );
    const askedAgain = async (): Promise<void> => {
      while (runs.length === 0 || (await harness.pending(THREAD)).length < 2) {
        await Bun.sleep(1);
      }
    };
    await within(askedAgain(), 'the second question');
    await harness.execute(
      [
        userText(STEER),
      ],
      as('steer', 'next-item'),
    );
    await within(harness.getAgentResponse(THREAD), 'the turn');

    expect(toldOf(server)).toEqual({
      a: BEGUN,
      b: NEVER_BEGUN,
    });
    expect(sentTexts(server)).toContain(STEER);
  });

  it.each([
    undefined,
    true,
    false,
  ])('may have taken effect when its host died while it ran (durable: %p)', async (durable) => {
    const running = Promise.withResolvers<void>();
    const free = {
      durable,
      needsApproval: false,
    };
    const first = twoHolds(
      () => {
        running.resolve();
        return new Promise(() => {});
      },
      undefined,
      free,
    );
    const storage = make();
    const dying = first.open(storage, LIVE);
    await dying.execute('go', as('start'));
    await within(running.promise, 'the tool');
    await dying.execute(
      [
        userText(STEER),
      ],
      as('steer', 'next-item'),
    );

    const { server, runs, open } = twoHolds(undefined, undefined, free);
    const next = open(await leftIn(storage, make), LIVE, {
      contextLayers: [
        steerLayer([
          SteerPoint.BeforeToolCall,
        ]),
      ],
    });
    await next.execute('go', as('start'));
    await within(next.getAgentResponse(THREAD), 'the turn');

    expect(runs).toEqual([]);
    expect(toldOf(server).a).toBe(BEGUN);
  });
});
