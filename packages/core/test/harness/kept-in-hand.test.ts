/**
 * What a turn takes when messages wait here that another host kept too, behind what this host was
 * sent after them (spec 23 § A message for a parked thread). It begins with nothing stored first.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { count, holding, runToEnd } from './_delivery';
import {
  as,
  RECORD,
  STORAGES,
  sentTexts,
  steerLayer,
  stopServers,
  THREAD,
  twoHolds,
} from './_two-holds';

afterEach(stopServers);

interface Kept {
  id: string;
  input: unknown;
  deliveryMode: string;
  enqueuedAt: number;
  sentAfter?: number;
}

interface Stored {
  turn?: object;
  keptCount?: number;
  steers?: Kept[];
}

for (const { kind, make } of STORAGES) {
  describe(`a turn that begins with messages in hand which another host kept too (${kind})`, () => {
    /**
     * The turn runs. `one`, `two` and `three` wait here for the next one, and the steer `five` is on
     * record. Then another host keeps its copy of `one`, and `four`, which only that was sent.
     */
    async function waiting(sentAfter: number | undefined) {
      const storage = make();
      const { server, open } = twoHolds();
      const harness = open(storage, 1e4, {
        contextLayers: [
          steerLayer([]),
        ],
      });
      await harness.execute('start', as('start'));
      await holding(harness);
      for (const text of [
        'one',
        'two',
        'three',
      ]) {
        await harness.execute(text, as(text, 'next-turn'));
      }
      await harness.execute('five', as('five', 'between-rounds'));
      const record = await storage.get<Stored>(RECORD);
      const [five] = record?.steers ?? [];
      assert(record && five?.id === 'five');
      const copyOf = (id: string): Kept => ({
        ...five,
        id,
        input: id,
        deliveryMode: 'next-turn',
        sentAfter,
      });
      await storage.set(RECORD, {
        ...record,
        keptCount: 3,
        steers: [
          five,
          copyOf('one'),
          copyOf('four'),
        ],
      });
      return {
        harness,
        server,
        storage,
      };
    }

    it.each([
      {
        what: 'before either had kept any',
        sentAfter: 0,
      },
      {
        what: 'later than here',
        sentAfter: 1,
      },
      {
        what: 'by a version that did not count',
        sentAfter: undefined,
      },
    ])('runs them in the order sent here, and what the other was sent alone last ($what)', async ({
      sentAfter,
    }) => {
      const { harness, server } = await waiting(sentAfter);
      await runToEnd(harness);
      expect(sentTexts(server)).toEqual([
        'start',
        'one',
        'two',
        'three',
        'five',
        'four',
      ]);
    });

    it('runs one where it was sent first when it comes again as another host gives the turn up', async () => {
      const { harness, server, storage } = await waiting(0);
      const record = await storage.get<Stored>(RECORD);
      assert(record?.turn);
      // An interrupt was sent there. It gives up what the turn has, and nothing that is kept behind it.
      await storage.set(RECORD, {
        ...record,
        turn: {
          ...record.turn,
          sentAgain: [],
        },
      });
      await harness.execute('one', as('one', 'next-turn'));
      await runToEnd(harness);
      const texts = sentTexts(server);
      expect(texts.filter((text) => text !== 'start')).toEqual([
        'one',
        'two',
        'three',
        'five',
        'four',
      ]);
    });

    it('has an interrupt go ahead of them, and runs each once in the order sent', async () => {
      const { harness, server } = await waiting(0);
      await harness.execute('now', as('now', 'interrupt'));
      await runToEnd(harness);
      await harness.wake(THREAD);
      await runToEnd(harness);
      const texts = sentTexts(server);
      expect(texts.filter((text) => text !== 'start')).toEqual([
        'now',
        'one',
        'two',
        'three',
        'five',
        'four',
      ]);
      expect(count(texts, 'one')).toBe(1);
    });
  });
}
