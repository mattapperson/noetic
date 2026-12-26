/**
 * An `interrupt` sent right behind a message, before that message has started its turn, stops that
 * turn all the same (spec 08 § Delivery Modes). Queued as a plain message, it let the turn take
 * the next steer and then replaced the turn as it parked, and the steer went with it.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import type { FakeOpenRouter } from '../_helpers';
import { as, LEASED, stopServers, THREAD, twoHolds, within } from './_two-holds';
import { storageOf } from './_worker';

afterEach(stopServers);

const ALL = [
  {
    kind: 'storage without swap',
    make: (): StorageAdapter => storageOf('plain'),
  },
  ...LEASED,
];

const UserTextSchema = z.object({
  role: z.literal('user'),
  content: z.string(),
});

const textsOf = (input: unknown[]): string[] =>
  input.flatMap((item) => UserTextSchema.safeParse(item).data?.content ?? []);

/** The user texts of the first model round that has `text` among them. */
async function roundWith(
  harness: AgentHarness,
  server: FakeOpenRouter,
  text: string,
): Promise<string[]> {
  const poll = async (): Promise<string[]> => {
    for (;;) {
      const round = server.rounds
        .map(({ input }) => textsOf(input))
        .find((texts) => texts.includes(text));
      if (round) {
        return round;
      }
      await Bun.sleep(1);
    }
  };
  return within(poll(), `a round with ${text}, of a thread ${harness.getStatus(THREAD).kind}`);
}

describe('an interrupt sent before the message ahead of it has started its turn', () => {
  for (const { kind, make } of ALL) {
    for (const graceMs of [
      0,
      1e8,
    ]) {
      it(`${kind}: stops that turn, and a steer sent after it is heard (grace ${graceMs})`, async () => {
        const { open, server } = twoHolds();
        const harness = open(make(), graceMs);
        const sent = [
          harness.execute('start', as('start', 'between-rounds')),
          harness.execute('stop', as('stop', 'interrupt')),
          harness.execute('steer', as('steer', 'between-rounds')),
        ];
        await Promise.all(sent);

        expect(await roundWith(harness, server, 'stop')).toEqual([
          'start',
          'stop',
          'steer',
        ]);
        await harness.abort(THREAD);
      });
    }
  }
});
