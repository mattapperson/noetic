/** What the tests of delivery share: a thread that gets to its end, and one that is held on the way. */

import type { DecisionItem } from '@noetic-tools/types';
import type { twoHolds } from './_two-holds';
import { STORAGES, THREAD, untilOpen, within } from './_two-holds';

export type Harness = ReturnType<ReturnType<typeof twoHolds>['open']>;

/** Allows what the thread's turns hold, until none is left. */
export async function runToEnd(harness: Harness): Promise<void> {
  const idle = harness.waitForIdle();
  const isIdle = async (): Promise<boolean> =>
    (await Promise.race([
      idle.then(() => true),
      Bun.sleep(2),
    ])) === true;
  const allowAll = async (): Promise<void> => {
    while (!(await isIdle()) || (await harness.pending(THREAD)).length > 0) {
      const held = await harness.pending(THREAD);
      if (held.length > 0) {
        await harness.execute(
          held.map(
            ({ callId, questionId }): DecisionItem => ({
              type: 'noetic:decision',
              callId,
              questionId,
              action: 'allow',
            }),
          ),
          THREAD,
        );
        await harness.waitForIdle();
      }
    }
  };
  await within(allowAll(), 'the thread');
}

/** Waits until the turn holds its two calls, still running here. */
export const holding = (harness: Harness): Promise<void> =>
  untilOpen(harness, [
    'a',
    'b',
  ]);

/** How often `text` is among `texts`. */
export function count(texts: ReadonlyArray<string>, text: string): number {
  return texts.filter((each) => each === text).length;
}

/** The storages that hosts can share: a lease keeps them apart. */
export const SHARED = STORAGES.filter(({ kind }) => kind !== 'none');
