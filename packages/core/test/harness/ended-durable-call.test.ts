/**
 * A call to a `durable` tool leaves a note that the tool began, until the call has ended on
 * record (spec 23a § Tool calls in a round). A later call under its id is then a call of its own.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import type { StorageAdapter } from '@noetic-tools/types';
import { SteerPoint } from '@noetic-tools/types';
import { hold } from '../../src/builders/tool-builder';
import {
  as,
  askTwiceForA,
  leftIn,
  STORAGES,
  steerLayer,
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

/** Long enough that no turn parks. */
const LIVE = 6e4;
const DURABLE = {
  durable: true,
  needsApproval: false,
};
const GIVEN = {
  type: 'noetic:decision',
  callId: 'call_a',
  output: 'given',
} as const;

/** What a host leaves that dies while the tool of `a` runs. */
async function diedInA(make: () => StorageAdapter): Promise<StorageAdapter> {
  const running = Promise.withResolvers<void>();
  const storage = make();
  const { open } = twoHolds(
    () => {
      running.resolve();
      return new Promise(() => {});
    },
    askTwiceForA,
    DURABLE,
  );
  await open(storage, LIVE).execute('go', as('start'));
  await within(running.promise, 'the tool');
  return leftIn(storage, make);
}

const steer = () => [
  userText('and hurry'),
];

//#endregion

describe.each([
  ...STORAGES,
])('a call to a durable tool under the id of one that ended (storage: $kind)', ({ make }) => {
  it('runs when the first one was answered after its tool had left the result open', async () => {
    let calls = 0;
    const { open, runs } = twoHolds(
      async () => {
        calls += 1;
        return calls === 1 ? hold<string>() : 'made';
      },
      askTwiceForA,
      DURABLE,
    );
    const harness = open(make(), LIVE);
    await harness.execute('go', as('start'));
    await untilOpen(harness, [
      'a',
    ]);
    await harness.execute(GIVEN, THREAD);
    await within(harness.getAgentResponse(THREAD), 'the turn');
    expect(runs).toEqual([
      'a',
      'a',
    ]);
  });

  it('runs when a person said how the first one ended', async () => {
    const { open, runs } = twoHolds(undefined, askTwiceForA, DURABLE);
    const harness = open(await diedInA(make), LIVE);
    await harness.execute('go', as('start'));
    await untilOpen(harness, [
      'a',
    ]);
    await harness.execute(GIVEN, THREAD);
    await within(harness.getAgentResponse(THREAD), 'the turn');
    expect(runs).toEqual([
      'a',
    ]);
  });

  it('runs when a steer skipped the first one', async () => {
    const { open, runs } = twoHolds(undefined, askTwiceForA, DURABLE);
    const harness = open(await diedInA(make), LIVE);
    await harness.execute('go', as('start'));
    await untilOpen(harness, [
      'a',
    ]);
    await harness.execute(steer(), as('steer', 'next-item'));
    await within(harness.getAgentResponse(THREAD), 'the turn');
    expect(runs).toEqual([
      'a',
    ]);
  });

  it('is asked about when the host that skipped the first one died before that was on record', async () => {
    const storage = await diedInA(make);
    let left: StorageAdapter | undefined;
    let isSteered = false;
    let isRecorded = false;
    const first = twoHolds(undefined, askTwiceForA, DURABLE);
    const dying = first.open(
      writing(storage, async (key) => {
        isRecorded ||= isSteered && key.includes(':ledger:');
        // The last that it leaves before the round is on record.
        if (isSteered && !isRecorded) {
          left = await leftIn(storage, make);
        }
      }),
      LIVE,
      {
        contextLayers: [
          steerLayer([
            SteerPoint.Held,
          ]),
        ],
      },
    );
    await dying.execute('go', as('start'));
    await untilOpen(dying, [
      'a',
    ]);
    isSteered = true;
    await dying.execute(steer(), as('steer', 'next-item'));
    await within(dying.getAgentResponse(THREAD), 'the turn of the dying host');
    assert(left);
    const next = twoHolds(undefined, askTwiceForA, DURABLE);
    const harness = next.open(left, LIVE, {
      contextLayers: [
        steerLayer([]),
      ],
    });
    await harness.execute('go', as('start'));
    await untilOpen(harness, [
      'a',
    ]);
    expect(next.runs).toEqual([]);
  });
});
