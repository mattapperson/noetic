/**
 * A wake finds a failed turn with messages kept behind it, just as an `interrupt` opens its turn on
 * the same harness. The wake takes no lease from that: the `interrupt` runs, once (spec 23 § One
 * writer per turn).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { count, runToEnd } from './_delivery';
import {
  as,
  ignore,
  LEASED,
  RECORD,
  sentTexts,
  stopServers,
  THREAD,
  twoHolds,
  userText,
} from './_two-holds';
import { gated } from './_worker';

afterEach(stopServers);

const GAPS = Array.from(
  {
    length: 24,
  },
  (_, gap) => gap,
);

for (const { kind, make } of LEASED) {
  describe(`a wake beside an interrupt that opens (${kind})`, () => {
    it.each([
      'the interrupt',
      'the wake',
    ])('does not take the lease from it, whichever storage operation it comes at, %s first', async (first) => {
      const wrong: string[] = [];
      for (const gap of GAPS) {
        const storage = make();
        await storage.set(RECORD, {
          items: [],
          turn: {
            executionId: 'failed',
            messageIds: [
              'theirs',
            ],
            inputItems: [
              userText('theirs'),
            ],
            stopped: {
              at: 1,
              reason: 'bad',
            },
          },
          steers: [
            {
              id: 'kept',
              input: 'kept',
              deliveryMode: 'next-turn',
              enqueuedAt: 1,
            },
          ],
        });
        let left = gap;
        let isSent = false;
        let second: Promise<unknown> = Promise.resolve();
        const { open, server } = twoHolds();
        const harness = open(
          gated(storage, async () => {
            // Each operation takes a while, so that the two can meet at any of them.
            await Bun.sleep(0);
            left -= 1;
            if (left < 0 && !isSent) {
              isSent = true;
              second = first === 'the wake' ? send() : wake();
            }
          }),
        );
        const send = (): Promise<unknown> => harness.execute('now', as('now', 'interrupt'));
        const wake = (): Promise<unknown> => ignore(harness.wake());
        const failures: string[] = [];
        const follow = async (): Promise<void> => {
          for await (const { type, data } of harness.getFullStream(THREAD)) {
            // The interrupt stops the turn of what was kept, when the wake had begun that.
            if (type.endsWith(':turn_aborted') && data.reason !== 'Cancelled: interrupt') {
              failures.push(String(data.reason));
            }
          }
        };
        void follow();
        await (first === 'the wake' ? wake() : send());
        if (!isSent) {
          break;
        }
        await second;
        await runToEnd(harness);
        const heard = JSON.stringify(server.rounds.map(({ input }) => input)).includes('"now"');
        if (!heard || count(sentTexts(server), 'now') > 1 || failures.length > 0) {
          wrong.push(`${gap}: ${heard ? 'heard' : 'not heard'}, ${failures.join()}`);
        }
      }
      expect(wrong).toEqual([]);
    });
  });
}
