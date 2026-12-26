/**
 * What another harness does with a turn that parked or was cut here, or with a message that was set aside
 * here: its events are its own, so whoever waits here is told from the thread's record.
 */

import { startLongTimer } from '../util/long-timer';
import type { Session } from './session';
import { tellOwed } from './session';
import { outcomeOf } from './thread-record';

/** Tell whoever waits here for what another harness has answered or given up. */
export async function lookElsewhere(session: Session): Promise<void> {
  if (session.runner.isIdle()) {
    await tellOwed(session);
  }
}

/**
 * Resolves once the message `id`, which was sent here, is answered, or is on record for whichever
 * harness goes on with the thread: its answer can be days away then. Rejects when neither is to come.
 */
export async function accepted({ runner, record }: Session, id: string): Promise<void> {
  await runner.whenIdle();
  const outcome = record && outcomeOf(await record.stored(), id);
  if (outcome !== undefined && !(outcome instanceof Error)) {
    return;
  }
  // What the last turn here came to says more: the record forgets all but the latest answers.
  const failure = runner.lastOutcome ?? outcome;
  if (failure instanceof Error) {
    throw failure;
  }
}

const followed = new WeakSet<Session>();

/** So many messages are owed an outcome before the record is read though nobody waits here. */
const MAX_UNREAD = 100;

/**
 * Look every `everyMs` while anything sent here can end on another harness and `isOpen()`. Storage
 * is read only while somebody waits here, or when too many messages are still to be told of, and the
 * timer keeps no process alive.
 */
export function followElsewhere(session: Session, everyMs: number, isOpen: () => boolean): void {
  if (followed.has(session)) {
    return;
  }
  followed.add(session);
  const { runner } = session;
  const look = async (): Promise<void> => {
    if (isOpen() && (runner.isFollowed() || runner.owed.size > MAX_UNREAD)) {
      // Should storage fail here, the next look finds it.
      await lookElsewhere(session).catch(() => undefined);
    }
    if (isOpen() && runner.owed.size > 0) {
      lookLater();
      return;
    }
    followed.delete(session);
  };
  const lookLater = (): void => {
    startLongTimer(everyMs, () => void look(), {
      unref: true,
    });
  };
  lookLater();
}
