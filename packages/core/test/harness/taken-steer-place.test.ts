/**
 * A steer that a cut turn had taken comes again as a message, and replaces that turn: it runs in the
 * place that the thread has for it (spec 23a § New or a copy).
 */

import { afterEach, describe, expect, it } from 'bun:test';
import type { ContextData } from '@noetic-tools/types';
import { z } from 'zod';
import { loop } from '../../src/builders/loop-builder';
import { runCode } from '../../src/builders/step-builders';
import { until } from '../../src/until/predicates';
import { runToEnd } from './_delivery';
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

afterEach(stopServers);

const TURN = {
  executionId: 'cut',
  messageIds: [
    'ask',
  ],
  inputItems: [
    userText('ask'),
  ],
};

const RecordSchema = z.looseObject({
  steers: z.array(z.looseObject({})),
});

for (const { kind, make } of LEASED) {
  describe(`a steer that a cut turn had taken (${kind})`, () => {
    it('runs ahead of one that was sent to this host before it came again here', async () => {
      const storage = make();
      const { open, server } = twoHolds();
      const harness = open(storage);
      await storage.set(RECORD, {
        items: [],
        turn: {
          ...TURN,
          parked: {
            at: 1,
          },
        },
      });
      await harness.execute('second', as('second'));
      const { steers, ...record } = RecordSchema.parse(await storage.get(RECORD));
      // Another host was sent `first` before that. The turn went on there, took it, and was cut.
      await storage.set(RECORD, {
        ...record,
        turn: {
          ...TURN,
          takenSteers: [
            'first',
          ],
        },
        steers: [
          {
            id: 'first',
            input: 'first',
            deliveryMode: 'between-rounds',
            enqueuedAt: 1,
          },
          ...steers,
        ],
      });
      await harness.execute('first', as('first'));
      await runToEnd(harness);
      await ignore(harness.getAgentResponse(THREAD));
      const texts = sentTexts(server).filter((text) => text === 'first' || text === 'second');
      expect(texts.slice(0, 2)).toEqual([
        'first',
        'second',
      ]);
    });

    it('runs when it is sent again after the turn that goes on dropped it', async () => {
      const storage = make();
      const { open, server } = twoHolds();
      const harness = open(storage);
      // The run that took `first` failed before any model call had it.
      await storage.set(RECORD, {
        items: [],
        turn: {
          ...TURN,
          takenSteers: [
            'first',
          ],
        },
        steers: [
          {
            id: 'first',
            input: 'first',
            deliveryMode: 'between-rounds',
            enqueuedAt: 1,
          },
        ],
      });
      await harness.execute('ask', {
        ...as('ask'),
        keptSteers: 'drop',
      });
      await runToEnd(harness);
      await ignore(harness.getAgentResponse(THREAD));
      expect(sentTexts(server)).not.toContain('first');
      await harness.execute('first', as('first'));
      await runToEnd(harness);
      await ignore(harness.getAgentResponse(THREAD));
      expect(sentTexts(server)).toContain('first');
    });

    /** How the run that took the steer ended, before any model call had it. */
    const ENDINGS = {
      'its host died': {},
      'it failed': {
        stopped: {
          at: 1,
          reason: 'failed',
        },
      },
      'it got stuck': {
        stuck: {
          path: 'agent',
          from: '1',
          to: '2',
        },
      },
    } as const;

    it.each(
      Object.entries(ENDINGS).flatMap(([ending, mark]) =>
        (
          [
            'apply',
            'drop',
          ] as const
        ).flatMap((keptSteers) =>
          (
            [
              'resume',
              'continue',
              'restart',
              'abandon',
            ] as const
          )
            // Only a stuck turn is settled.
            .filter((then) => (then === 'resume') !== 'stuck' in mark)
            .flatMap((then) =>
              [
                0,
                1,
              ].map((failures) => ({
                ending,
                mark,
                keptSteers,
                then,
                failures,
              })),
            ),
        ),
      ),
    )('is answered only if the model had it: $ending, $then, $keptSteers, then $failures more failures', async ({
      mark,
      keptSteers,
      then,
      failures,
    }) => {
      const storage = make();
      const { open, server } = twoHolds();
      let left = failures;
      const harness = open(storage, 0, {
        wrap: (agent) =>
          loop<ContextData, string, string>({
            id: 'fail-then-agent',
            steps: [
              runCode<ContextData, string, string>({
                id: 'fail',
                execute: async (input) => {
                  if (left > 0) {
                    left -= 1;
                    throw new Error('no luck');
                  }
                  return input;
                },
              }),
              agent,
            ],
            until: until.maxSteps(1),
          }),
      });
      await storage.set(RECORD, {
        items: [],
        turn: {
          ...TURN,
          ...mark,
          takenSteers: [
            'first',
          ],
        },
        steers: [
          {
            id: 'first',
            input: 'first',
            deliveryMode: 'between-rounds',
            enqueuedAt: 1,
          },
        ],
      });
      if (then !== 'resume') {
        await ignore(
          harness.execute(
            {
              type: 'noetic:decision',
              action: then,
            },
            THREAD,
          ),
        );
      }
      const again = async (id: string): Promise<void> => {
        await ignore(
          harness.execute(id, {
            ...as(id),
            keptSteers,
          }),
        );
        await runToEnd(harness);
        await ignore(harness.getAgentResponse(THREAD));
      };
      // A sender that sees no answer sends it again.
      for (let at = 0; at <= failures; at += 1) {
        await again('ask');
      }
      const statusOf = async (): Promise<string | undefined> =>
        (await harness.getStoredThread(THREAD.threadId))?.messages?.find(({ id }) => id === 'first')
          ?.status;
      const isHeard = (): boolean => sentTexts(server).includes('first');
      if (!isHeard()) {
        expect(await statusOf()).not.toBe('answered');
        await again('first');
      }
      expect(isHeard()).toBe(true);
      expect(await statusOf()).toBe('answered');
    });
  });
}
