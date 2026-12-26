/**
 * Whoever sent a message here is told of it by the thread's record, however it left this host: late,
 * after a read that failed, or once for each time that it was sent (spec 23a § Sessions).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { StorageAdapter } from '@noetic-tools/types';
import { z } from 'zod';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { runToEnd } from './_delivery';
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
  userText,
} from './_two-holds';
import { gated } from './_worker';

afterEach(stopServers);

interface Told {
  /** `started` for a turn, with its messages, and what was told of a message. */
  readonly what: string;
  readonly ids: ReadonlyArray<string>;
}

const IdsSchema = z.array(z.string());

/** What `host` tells from now on. */
function follow(host: AgentHarness): Told[] {
  const told: Told[] = [];
  const listen = async (): Promise<void> => {
    let running: ReadonlyArray<string> = [];
    for await (const { type, data } of host.getFullStream(THREAD)) {
      const [, what] = /:turn_(started|replayed|aborted|completed)$/.exec(type) ?? [];
      if (what === undefined) {
        continue;
      }
      const { success, data: ids } = IdsSchema.safeParse(data.messageIds);
      running = success ? ids : running;
      told.push({
        what,
        ids: running,
      });
    }
  };
  void listen();
  return told;
}

/** What was told of `id`, but for the turns that started with it. */
const outcomesOf = (told: ReadonlyArray<Told>, id: string): string[] =>
  told.flatMap(({ what, ids }) => (what !== 'started' && ids.includes(id) ? what : []));

/** The turn of `messageIds` finished on another host. */
const finishElsewhere = (
  storage: StorageAdapter,
  messageIds: ReadonlyArray<string>,
): Promise<void> =>
  storage.set(RECORD, {
    items: [],
    done: [
      {
        executionId: 'theirs',
        messageIds,
        text: 'their answer',
      },
    ],
  });

/** The turn of `messageIds` that another host left, cut or running. */
const theirTurn = (messageIds: ReadonlyArray<string>) => ({
  items: [],
  turn: {
    executionId: 'theirs',
    messageIds,
    inputItems: messageIds.map(userText),
  },
});

for (const { kind, make } of LEASED) {
  describe(`whoever sent a message here (${kind})`, () => {
    it('hears its answer though another host runs its turn for longer than this one waits', async () => {
      const storage = make();
      const free = await holdElsewhere(storage);
      await storage.set(
        RECORD,
        theirTurn([
          'm',
        ]),
      );
      const harness = twoHolds().open(storage, 0, {
        lease: {
          waitMs: 60,
        },
      });
      const told = follow(harness);
      await harness.execute('m', as('m'));
      const response = harness.getAgentResponse(THREAD);
      await Bun.sleep(150);
      await harness.waitForIdle();
      expect(outcomesOf(told, 'm')).toEqual([]);
      await finishElsewhere(storage, [
        'm',
      ]);
      await free();
      expect((await harness.getAgentResponse(THREAD)).text).toBe('their answer');
      expect((await response).text).toBe('their answer');
      expect(outcomesOf(told, 'm')).toEqual([
        'replayed',
      ]);
    });

    it('is told that one did not run which no host has, once this one has waited', async () => {
      const storage = make();
      await holdElsewhere(storage);
      await storage.set(
        RECORD,
        theirTurn([
          'm',
        ]),
      );
      const harness = twoHolds().open(storage, 0, {
        lease: {
          waitMs: 60,
        },
      });
      const told = follow(harness);
      await harness.execute('new', as('new'));
      await expect(harness.getAgentResponse(THREAD)).rejects.toMatchObject({
        noeticError: {
          kind: 'lease_lost',
        },
      });
      expect(outcomesOf(told, 'new')).toEqual([
        'aborted',
      ]);
    });

    it.each([
      0,
      1,
      2,
      3,
      4,
      5,
      6,
      8,
      10,
      12,
    ])('is told once for each time it was sent, with storage slow at operation %i', async (slowAt) => {
      const storage = make();
      let count: number | undefined;
      const harness = twoHolds().open(
        gated(storage, () => {
          if (count === undefined) {
            return undefined;
          }
          count += 1;
          return count === slowAt ? Bun.sleep(15) : undefined;
        }),
      );
      const told = follow(harness);
      await park(harness, as('start'));
      await settle();
      count = 0;
      const sent = [
        ignore(harness.abort(THREAD)),
        harness.execute('start', as('start')),
      ];
      await Promise.all(sent);
      await harness.waitForIdle();
      await settle();
      count = undefined;
      expect(outcomesOf(told, 'start')).toEqual([
        'aborted',
      ]);
      // Another host gives up the turn that it has now.
      await storage.set(RECORD, {
        items: [],
        unanswered: [
          {
            id: 'start',
            status: 'dropped',
          },
        ],
      });
      await ignore(harness.getAgentResponse(THREAD));
      expect(outcomesOf(told, 'start')).toEqual([
        'aborted',
        'aborted',
      ]);
    });

    it('hears the answer to a copy, whichever read of the record fails', async () => {
      const heardWhenFails = async (failAt: number): Promise<string[]> => {
        const storage = make();
        let count: number | undefined;
        const harness = twoHolds().open(
          gated(storage, (key, next) => {
            if (count === undefined || key !== RECORD || next !== undefined) {
              return;
            }
            count += 1;
            if (count === failAt) {
              throw new Error('disk');
            }
          }),
        );
        const told = follow(harness);
        await finishElsewhere(storage, [
          'copy',
        ]);
        const free = await holdElsewhere(storage);
        await harness.execute('m', as('m'));
        await settle();
        await harness.execute('copy', as('copy'));
        await settle();
        count = 0;
        await free();
        await Bun.sleep(150);
        count = undefined;
        await ignore(runToEnd(harness));
        await Promise.race([
          ignore(harness.getAgentResponse(THREAD)),
          settle(),
        ]);
        return outcomesOf(told, 'copy');
      };
      const heard = await Promise.all(
        Array.from(
          {
            length: 30,
          },
          (_, at) => heardWhenFails(at + 1),
        ),
      );
      expect(heard).toEqual(
        heard.map(() => [
          'replayed',
        ]),
      );
    });

    it('is named first when its message came to a wake that was to resume the turn', async () => {
      const storage = make();
      await storage.set(
        RECORD,
        theirTurn([
          'earlier',
          'later',
        ]),
      );
      const free = await holdElsewhere(storage);
      const harness = twoHolds().open(storage);
      const told = follow(harness);
      const woken = ignore(harness.wake(THREAD));
      await settle();
      await harness.execute('later', as('later'));
      await settle();
      await free();
      await woken;
      await harness.waitForIdle();
      await settle();
      expect(told[0]).toEqual({
        what: 'started',
        ids: [
          'later',
          'earlier',
        ],
      });
    });
  });
}
