/**
 * What waits for a turn is kept in the order sent when that parks or is cut, though a steer
 * among it is on record since it was sent. See specs/23-durable-execution § A message for a parked thread.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import assert from 'node:assert';
import { holding, runToEnd } from './_delivery';
import {
  allow,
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

const ORDER = [
  'before',
  'between',
  'steer',
  'after',
  'second steer',
  'last',
] as const;

/** Where a turn records what a step of it did. */
const STEP_KEY = /:\d{8}$/;

type Rest = 'parks' | 'is cut';

for (const { kind, make } of STORAGES.filter((storage) => storage.kind !== 'none')) {
  describe(`what waits for a turn (${kind})`, () => {
    for (const rest of [
      'parks',
      'is cut',
    ] satisfies Rest[]) {
      it(`is kept in the order sent when that ${rest}`, async () => {
        const isCut = rest === 'is cut';
        const storage = make();
        const { swap, swapGuarded } = storage;
        assert(swap);
        // With this set, storage refuses what the turn did, which cuts it.
        let isRefusing = false;
        const check = (key: string): void => {
          if (isRefusing && STEP_KEY.test(key)) {
            throw new Error('storage is down');
          }
        };
        const { server, open } = twoHolds(async () => {
          isRefusing = isCut;
        });
        const harness = open(
          {
            ...storage,
            set: async (key, value) => {
              check(key);
              return storage.set(key, value);
            },
            swap: async (key, prev, next) => {
              check(key);
              return swap(key, prev, next);
            },
            swapGuarded:
              swapGuarded &&
              (async (write) => {
                check(write.key);
                return swapGuarded(write);
              }),
          },
          isCut ? 1e4 : 100,
          {
            contextLayers: [
              steerLayer([]),
            ],
          },
        );
        await harness.execute('start', as('start'));
        await holding(harness);
        for (const id of ORDER) {
          await harness.execute(id, as(id, id.includes('steer') ? 'between-rounds' : 'next-turn'));
        }
        if (isCut) {
          await harness.execute(allow('a'), THREAD);
        }
        const response = await harness.getAgentResponse(THREAD);
        expect(response.cut !== undefined).toBe(isCut);
        const record = await storage.get<{
          steers?: ReadonlyArray<{
            id: string;
          }>;
        }>(RECORD);
        expect(record?.steers?.map(({ id }) => id)).toEqual([
          ...ORDER,
        ]);
        if (isCut) {
          return;
        }
        await runToEnd(harness);
        expect(sentTexts(server)).toEqual([
          'start',
          ...ORDER,
        ]);
      });
    }
  });
}
