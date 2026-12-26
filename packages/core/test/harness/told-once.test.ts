/**
 * Whoever waits here for a message asks what became of it, and a wake of its turn begins before the
 * record is read: the turn was given up on another host by then, and they are told. The wake finds no
 * turn either, and tells nobody again (spec 23a § New or a copy).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import {
  as,
  holdElsewhere,
  ignore,
  LEASED,
  park,
  RECORD,
  settle,
  stopServers,
  THREAD,
  twoHolds,
} from './_two-holds';

afterEach(stopServers);

/** `storage`, whose next read of the thread's record waits once `holdRead` was called, until it is let go. */
function slowToRead(storage: StorageAdapter): {
  storage: StorageAdapter;
  holdRead: () => () => void;
} {
  let held: Promise<void> | undefined;
  return {
    storage: {
      ...storage,
      get: async <T>(key: string) => {
        if (key === RECORD && held) {
          const wait = held;
          held = undefined;
          await wait;
        }
        return storage.get<T>(key);
      },
    },
    holdRead: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      held = promise;
      return resolve;
    },
  };
}

for (const { kind, make } of LEASED) {
  describe(`a message that was given up elsewhere (${kind})`, () => {
    it.each([
      {
        isSentAgain: false,
      },
      {
        isSentAgain: true,
      },
    ])('is told of once for each time that it was sent: %j', async ({ isSentAgain }) => {
      const { storage, holdRead } = slowToRead(make());
      const { open, server } = twoHolds();
      const harness = open(storage);
      const failures: string[] = [];
      const follow = async (): Promise<void> => {
        for await (const { type, data } of harness.getFullStream(THREAD)) {
          if (type.endsWith(':turn_aborted')) {
            failures.push(String(data.reason));
          }
        }
      };
      void follow();
      await park(harness, as('start'));
      const free = await holdElsewhere(storage);
      const read = holdRead();
      const answer = ignore(harness.getAgentResponse(THREAD));
      const woken = ignore(harness.wake(THREAD));
      await settle();
      const giveUp = (): Promise<void> =>
        storage.set(RECORD, {
          items: [],
          unanswered: [
            {
              id: 'start',
              status: 'dropped',
            },
          ],
        });
      const before = await storage.get(RECORD);
      await giveUp();
      read();
      await settle();
      expect(failures).toHaveLength(1);
      if (isSentAgain) {
        // It joins the wake while its turn is there, and goes with that.
        await storage.set(RECORD, before);
        await harness.execute('start', as('start'));
        await giveUp();
      }
      await free();
      await woken;
      await answer;
      await harness.waitForIdle();
      expect(failures).toHaveLength(isSentAgain ? 2 : 1);
      expect(server.rounds).toHaveLength(1);
    });
  });
}
