/**
 * A message sent again to a host that has it only in a wake of its turn, which waits for the lease,
 * as a turn of another host's message takes the place of that cut turn: it runs by itself (spec 23a
 * § Sessions).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { AgentHarness } from '../../src/harness/agent-harness';
import { runToEnd } from './_delivery';
import {
  as,
  holdElsewhere,
  ignore,
  LEASED,
  RECORD,
  sentTexts,
  settle,
  stopServers,
  THREAD,
  twoHolds,
  userText,
} from './_two-holds';

afterEach(stopServers);

/** Why `host` says that a turn there, or a message, has no answer. */
function follow(host: AgentHarness): string[] {
  const failures: string[] = [];
  const listen = async (): Promise<void> => {
    for await (const { type, data } of host.getFullStream(THREAD)) {
      if (type.endsWith(':turn_aborted')) {
        failures.push(String(data.reason));
      }
    }
  };
  void listen();
  return failures;
}

const MODES = [
  'next-turn',
  'between-rounds',
] as const;

for (const { kind, make } of LEASED) {
  describe(`a message whose cut turn another message replaces as a wake waits (${kind})`, () => {
    /** A host that is to wake the turn of `m`, and what puts the other host's turn in its place. */
    async function waking() {
      const storage = make();
      const free = await holdElsewhere(storage);
      await storage.set(RECORD, {
        items: [],
        turn: {
          executionId: 'cut',
          messageIds: [
            'm',
          ],
          inputItems: [
            userText('m'),
          ],
        },
      });
      const { open, server } = twoHolds();
      const harness = open(storage);
      const woken = ignore(harness.wake(THREAD));
      await settle();
      expect(harness.getStatus(THREAD).kind).toBe('generating');
      return {
        harness,
        server,
        open: () => open(storage),
        replace: (status: 'retry' | 'dropped' = 'retry') =>
          storage.set(RECORD, {
            items: [],
            done: [
              {
                executionId: 'theirs',
                messageIds: [
                  'other',
                ],
                text: 'done',
              },
            ],
            unanswered: [
              {
                id: 'm',
                status,
              },
            ],
          }),
        finish: async () => {
          await free();
          await woken;
          await runToEnd(harness);
        },
      };
    }

    for (const mode of MODES) {
      for (const when of [
        'before',
        'after',
      ]) {
        it(`runs once when it comes ${when} that (${mode})`, async () => {
          const { harness, server, replace, finish } = await waking();
          if (when === 'after') {
            await replace();
          }
          await harness.execute('m', as('m', mode));
          await harness.execute('m', as('m', mode));
          const told = harness.getAgentResponse(THREAD).then(
            () => 'no failure',
            (error: unknown) => String(error),
          );
          if (when === 'before') {
            await replace();
          }
          await finish();
          // It can be told while the turn still waits for its approvals.
          expect(await told).toBe('no failure');
          expect(sentTexts(server)).toEqual([
            'm',
          ]);
          expect(await harness.getAgentResponse(THREAD)).toMatchObject({
            text: 'done',
          });
          expect((await harness.getStoredThread('t'))?.messages).toContainEqual({
            id: 'm',
            status: 'answered',
            text: 'done',
          });
        });
      }
    }

    for (const gap of [
      0,
      1,
      2,
      5,
      20,
    ]) {
      it(`runs once when it is sent again ${gap} ms after the lease is free, and a third host has it`, async () => {
        const { harness, server, open, replace, finish } = await waking();
        const third = open();
        const told = [
          follow(harness),
          follow(third),
        ];
        const woken = ignore(third.wake(THREAD));
        await settle();
        await harness.execute('m', as('m'));
        await third.execute('m', as('m'));
        await replace();
        const finished = finish();
        await Bun.sleep(gap);
        await harness.execute('m', as('m'));
        await finished;
        await woken;
        await runToEnd(third);
        await runToEnd(harness);
        expect(sentTexts(server)).toEqual([
          'm',
        ]);
        // One turn: it asks for its two calls, and answers.
        expect(server.rounds).toHaveLength(2);
        expect(told.flat()).toEqual([]);
        expect((await harness.getStoredThread('t'))?.messages).toContainEqual({
          id: 'm',
          status: 'answered',
          text: 'done',
        });
      });
    }

    it.each([
      'retry',
      'dropped',
    ] as const)('is not lost when the delivery opens a turn without it (%s)', async (status) => {
      const storage = make();
      const free = await holdElsewhere(storage);
      await storage.set(RECORD, {
        items: [],
        turn: {
          executionId: 'cut',
          messageIds: [
            'm',
            'n',
          ],
          inputItems: [
            userText('m'),
            userText('n'),
          ],
        },
      });
      const { open, server } = twoHolds();
      const harness = open(storage);
      const failures = follow(harness);
      // Its delivery is to bring back the turn that has both. Then that is replaced elsewhere.
      await harness.execute('n', as('n'));
      await settle();
      await harness.execute('m', as('m'));
      await settle();
      await storage.set(RECORD, {
        items: [],
        unanswered: [
          {
            id: 'n',
            status: 'retry',
          },
          {
            id: 'm',
            status,
          },
        ],
      });
      await free();
      await runToEnd(harness);
      expect(sentTexts(server)).toEqual(
        status === 'retry'
          ? [
              'n',
              'm',
            ]
          : [
              'n',
            ],
      );
      // With a turn run here meanwhile, the record is looked at again once somebody asks.
      await ignore(harness.getAgentResponse(THREAD));
      await settle();
      expect(failures).toHaveLength(status === 'retry' ? 0 : 1);
    });

    for (const isReplaced of [
      true,
      false,
    ]) {
      it(`goes ahead of an interrupt that ends the wake, its turn ${isReplaced ? 'replaced' : 'on record'}`, async () => {
        const { harness, server, replace, finish } = await waking();
        const failures = follow(harness);
        await harness.execute('m', as('m'));
        if (isReplaced) {
          await replace();
        }
        await harness.execute('now', as('now', 'interrupt'));
        await finish();
        expect(sentTexts(server)).toEqual([
          'm',
          'now',
        ]);
        expect(failures).toEqual([]);
        for (const id of [
          'm',
          'now',
        ]) {
          expect((await harness.getStoredThread('t'))?.messages).toContainEqual({
            id,
            status: 'answered',
            text: 'done',
          });
        }
      });
    }

    for (const how of [
      'elsewhere',
      'by an abort here',
      'by an interrupt and an abort here',
    ]) {
      it(`does not run when it was given up ${how} after it came`, async () => {
        const { harness, server, replace, finish } = await waking();
        const failures = follow(harness);
        await harness.execute('m', as('m'));
        if (how === 'elsewhere') {
          await replace('dropped');
          await finish();
        } else {
          const interrupt = how.includes('interrupt')
            ? harness.execute('now', as('now', 'interrupt'))
            : undefined;
          await ignore(harness.abort(THREAD));
          await interrupt;
          await replace();
          await finish();
        }
        await harness.wake(THREAD);
        await harness.waitForIdle();
        // An `interrupt` that waits behind what was aborted runs.
        expect(server.rounds.length > 0).toBe(how.includes('interrupt'));
        expect(JSON.stringify(server.rounds.map(({ input }) => input))).not.toContain('"m"');
        expect(failures).toHaveLength(1);
        expect(failures[0]).toStartWith('Cancelled');
      });
    }
  });
}
