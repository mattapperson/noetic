/**
 * Two hosts of one thread whose clocks differ. What is sent to both of them is heard once, and
 * where it stands does not depend on whose clock is ahead (spec 23 § A message for a parked thread).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { DeliveryMode } from '@noetic-tools/types';
import type { Harness } from './_delivery';
import { holding, runToEnd, SHARED } from './_delivery';
import { as, sentTexts, steerLayer, stopServers, twoHolds } from './_two-holds';

afterEach(stopServers);

/** Less than a lease lasts: what a host holds stays its own. */
const APART = 5e3;

type Host = 'first' | 'second';

interface Sending {
  to: Host;
  text: string;
  mode: DeliveryMode;
}

/** It waits at the host that runs the turn, which keeps it as the turn parks. */
const HERE: Sending = {
  to: 'first',
  text: 'both',
  mode: 'next-turn',
};
const STEER: Sending = {
  to: 'first',
  text: 'steer',
  mode: 'between-rounds',
};
const there = (text: string, mode: DeliveryMode): Sending => ({
  to: 'second',
  text,
  mode,
});

const SCRIPTS: ReadonlyArray<{
  what: string;
  sendings: ReadonlyArray<Sending>;
  heard: ReadonlyArray<string>;
}> = [
  {
    what: 'the host that runs the turn first, and kept by the other one first',
    sendings: [
      HERE,
      STEER,
      there('other', 'between-rounds'),
      there('both', 'between-rounds'),
    ],
    heard: [
      'both',
      'steer',
      'other',
    ],
  },
  {
    what: 'the host that runs the turn first, and kept by it first',
    sendings: [
      HERE,
      STEER,
      there('other', 'next-turn'),
      there('both', 'next-turn'),
    ],
    heard: [
      'both',
      'steer',
      'other',
    ],
  },
  {
    what: 'the other host first, and kept by that first',
    sendings: [
      there('other', 'between-rounds'),
      there('both', 'between-rounds'),
      HERE,
      STEER,
    ],
    heard: [
      'other',
      'both',
      'steer',
    ],
  },
  {
    // What waits at the other host is kept behind what the host of the turn kept as that parked.
    what: 'the other host first, and kept by the one that runs the turn first',
    sendings: [
      there('other', 'next-turn'),
      there('both', 'next-turn'),
      HERE,
      STEER,
    ],
    heard: [
      'both',
      'steer',
      'other',
    ],
  },
];

for (const { kind, make } of SHARED) {
  describe(`hosts whose clocks differ (${kind})`, () => {
    for (const { what, sendings, heard } of SCRIPTS) {
      for (const ahead of [
        -APART,
        0,
        APART,
      ]) {
        it(`hear once what is sent to ${what}, the other's clock ${ahead} ms ahead`, async () => {
          const storage = make();
          const { server, open } = twoHolds();
          const now = Date.now;
          const clocks: Record<Host, () => number> = {
            first: now,
            second: () => now() + ahead,
          };
          const openAs = (host: Host): Harness =>
            open(storage, 100, {
              now: clocks[host],
              contextLayers: [
                steerLayer([]),
              ],
            });
          const hosts: Record<Host, Harness> = {
            first: openAs('first'),
            second: openAs('second'),
          };
          /** A message is stamped as `execute()` is called. */
          const send = ({ to, text, mode }: Sending): Promise<void> => {
            Date.now = clocks[to];
            try {
              return hosts[to].execute(text, as(text, mode));
            } finally {
              Date.now = now;
            }
          };
          await hosts.first.execute('start', as('start'));
          await holding(hosts.first);
          for (const sending of sendings) {
            await send(sending);
          }
          await hosts.first.waitForIdle();
          await hosts.second.waitForIdle();
          await runToEnd(hosts.first);
          await runToEnd(hosts.second);
          expect(sentTexts(server)).toEqual([
            'start',
            ...heard,
          ]);
        });
      }
    }
  });
}
