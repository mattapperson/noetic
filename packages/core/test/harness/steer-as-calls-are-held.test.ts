/**
 * "A round stuck on held calls has no boundary to reach, so the round offers queued steers at the
 * `held` steer point" (spec 08 § Held tool calls), whenever they come: also in the moment between
 * the round's last look at the queue and its wait for an answer.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { SteerPoint } from '@noetic-tools/types';
import type { AgentHarness } from '../../src/harness/agent-harness';
import {
  as,
  STORAGES,
  sentTexts,
  steerLayer,
  stopServers,
  THREAD,
  toldOf,
  twoHolds,
  userText,
  within,
  writing,
} from './_two-holds';

//#region Fixtures

afterEach(stopServers);

const STEER = 'and hurry';
const SKIPPED = 'Skipped: a new message arrived before this tool call ran.';
/** Long enough that no turn parks. */
const LIVE = 6e4;
/** Enough for the steer to be queued before the round goes on, whatever the storage. */
const TICKS = 60;
/** Less than the time after which a host reads shared storage again. */
const SOON = 1e3;

async function pass(ticks: number): Promise<void> {
  for (let tick = 0; tick < ticks; tick++) {
    await Promise.resolve();
  }
}

//#endregion

describe.each([
  ...STORAGES,
])('a steer that comes as the round starts to wait (storage: $kind)', ({ make }) => {
  it('skips the held calls at once, whichever moment it comes', async () => {
    for (let ticks = 0; ticks < TICKS; ticks++) {
      const { open, runs, server } = twoHolds();
      let sent: Promise<unknown> | undefined;
      const harness: AgentHarness = open(
        writing(make(), async (key) => {
          // The question about the last call: nothing is left to do but wait.
          if (!sent && key.endsWith(':held:call_b')) {
            sent = harness.execute(
              [
                userText(STEER),
              ],
              as('steer', 'next-item'),
            );
            // The round goes on this much later, while the steer is on its way.
            await pass(ticks);
          }
        }),
        LIVE,
      );
      await harness.execute('go', as('start'));
      const { text } = await within(
        harness.getAgentResponse(THREAD),
        `the round that went on ${ticks} ticks after the steer was sent`,
        SOON,
      );
      await sent;

      expect(text).toBe('done');
      expect(runs).toEqual([]);
      expect(toldOf(server)).toEqual({
        a: SKIPPED,
        b: SKIPPED,
      });
      expect(sentTexts(server).filter((each) => each === STEER)).toHaveLength(1);
      stopServers();
    }
  }, 6e4);
});

describe.each([
  ...STORAGES,
])('a steer that is applied before a call, once an earlier one is held (storage: $kind)', ({
  make,
}) => {
  it('skips the held one too, though its layer lets steers wait while calls are held', async () => {
    const { open, runs, server } = twoHolds();
    let sent: Promise<unknown> | undefined;
    const harness: AgentHarness = open(
      writing(make(), async (key) => {
        if (!sent && key.endsWith(':held:call_a')) {
          sent = harness.execute(
            [
              userText(STEER),
            ],
            as('steer', 'next-item'),
          );
          await pass(TICKS);
        }
      }),
      LIVE,
      {
        contextLayers: [
          steerLayer([
            SteerPoint.BeforeToolCall,
          ]),
        ],
      },
    );
    await harness.execute('go', as('start'));
    await within(harness.getAgentResponse(THREAD), 'the turn');
    await sent;
    expect(runs).toEqual([]);
    expect(toldOf(server)).toEqual({
      a: SKIPPED,
      b: SKIPPED,
    });
  });
});
