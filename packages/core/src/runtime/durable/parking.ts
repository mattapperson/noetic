/**
 * Parking: letting a turn stop holding a process while every part of it waits
 * (spec 23 § Parked turns).
 *
 * A turn that reaches a `wait` step today sits on a timer until the event comes.
 * What it waits for is already in storage (the pending entry: connection, event,
 * cursor, deadline), so the process adds nothing but its own uptime. A parked
 * turn drops the process: its record says `parked` and when to wake it, its lease
 * is handed back, and any harness on the same storage picks it up later. The
 * ledger replays what finished, and the wait listens again from its cursor.
 *
 * `Parking` decides when that is safe. It tracks the steps in flight and parks
 * only when every innermost one is a wait that can be resumed without loss. A
 * step doing anything else — a model call, user code, a tool — keeps the turn
 * live.
 */

//#region Types

/** The abort reason of a context whose turn parked. */
export const PARK_REASON = 'parked';

/** A sibling dropped its local work so the turn can resume. */
export const TURN_CUT_ABORT = 'turn_cut';

/** @public How long every in-flight step must stay waiting before a turn parks, by default. */
export const DEFAULT_PARK_GRACE_MS = 100;

/** How long a woken step is given to hear what the turn was woken for before it counts as waiting. */
const HEARING_MS = 3e4;

/** How long a turn rests before it looks again for an event that was due and did not come. */
const MISSED_MS = 6e4;

/** @internal Something a parked turn waits for: an event, or a state of a long operation. */
export interface News {
  /** The event's id, or the state. */
  readonly id: string;
  /** Where to listen on from, for an event that has a cursor. */
  readonly cursor?: string | null;
}

/**
 * @internal What a turn was woken for, by the key of the wait or the id of the operation. A
 * step comes to it a while after the turn resumes, by a read of its own.
 */
export interface ParkedNews {
  /** The id of what the turn was woken for and has not heard yet. */
  expected(key: string): string | undefined;
  /** The turn heard `news`, and goes on waiting. */
  heard(key: string, news: News): void;
  /** The step listened for long and did not hear it: the turn may be woken for it again. */
  missed(key: string): void;
}

/** @internal What arms a turn's parking. */
export interface ParkingOptions {
  /** How long every in-flight step must stay waiting before the turn parks. */
  readonly graceMs: number;
  /** Called once, with the earliest time a wait is due. */
  readonly onPark: (wakeAt: number) => void;
  /** The clock wake times are read from. */
  readonly now: () => number;
  /** Absent when nothing in this process wakes the turn. */
  readonly news?: ParkedNews;
}

interface Running {
  /** Steps in flight directly beneath this one. */
  children: number;
  /** Set while the step is a parkable wait: when it stops waiting on its own. */
  until?: number;
}

//#endregion

//#region Paths

/** Whether `path` lies in the subtree under `parent` — a lane below it or a child context's prefix. */
export function isBeneath(path: string, parent: string): boolean {
  return path.startsWith(`${parent}/`) || path.startsWith(`${parent}[`);
}

//#endregion

//#region Parking

/**
 * @internal
 * One execution's parking state. Lives on the step ledger, which every context
 * of the execution already shares.
 */
export class Parking {
  private readonly running = new Map<string, Running>();
  private armed: ParkingOptions | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private until: number | undefined;
  private anonymous = 0;
  /** Steps that do not count as waiting until they have heard what the turn was woken for. */
  private readonly hearing = new Map<string, () => void>();

  /** Turn parking on for this execution. Without it nothing ever parks. */
  arm(options: ParkingOptions): void {
    this.armed = options;
  }

  /** When the parked turn should be woken, or undefined while it has not parked. */
  get parkedUntil(): number | undefined {
    return this.until;
  }

  /**
   * A step's result was recorded. One that comes just as the turn parks leaves nothing to
   * wait for where it waited, so the turn is due at once.
   */
  recorded(): void {
    this.dueWithin(0);
  }

  /** The turn parked while work is left that this process cannot do: another is to try soon. */
  lookAgain(): void {
    this.dueWithin(MISSED_MS);
  }

  private dueWithin(ms: number): void {
    if (this.armed && this.until !== undefined) {
      this.until = Math.min(this.until, this.armed.now() + ms);
    }
  }

  /**
   * A step began running at `path`. Returns what to call when it is done. A step
   * with no path is tracked on its own, so it still keeps the turn live.
   */
  enter(path: string | undefined): () => void {
    const key = path ?? `~${this.anonymous++}`;
    const parent = path === undefined ? undefined : this.parentOf(path);
    if (parent) {
      parent.children += 1;
    }
    this.running.set(key, {
      children: 0,
    });
    this.settle();
    return () => {
      if (!this.running.delete(key)) {
        return;
      }
      if (parent) {
        parent.children -= 1;
      }
      this.settle();
    };
  }

  /**
   * The step at `path` is waiting until `deadline` and can be resumed without loss.
   * Returns what to call when it stops waiting. `key` names what it waits for, and `due` is
   * when that comes, if known. When the turn was woken for it, or its time has come, the step
   * has yet to hear it, and the turn must not park before.
   */
  wait(
    path: string | undefined,
    deadline: number,
    {
      key,
      due = Number.POSITIVE_INFINITY,
    }: {
      key?: string;
      due?: number;
    } = {},
  ): () => void {
    const entry = path === undefined ? undefined : this.running.get(path);
    if (!entry) {
      return () => {};
    }
    const start = (next: number): void => {
      entry.until = Math.min(deadline, next);
      this.settle();
    };
    const now = this.armed?.now() ?? 0;
    const stopHearing = this.hearFirst({
      key,
      isDue: due <= now,
      // What was due did not come: look again later, rather than at once and for ever.
      start: (isMissed) =>
        start(isMissed && due <= now ? (this.armed?.now() ?? now) + MISSED_MS : due),
    });
    if (!stopHearing) {
      start(due);
    }
    return () => {
      stopHearing?.();
      entry.until = undefined;
      this.settle();
    };
  }

  /** The step that waits for `key` heard `news`, which did not end its wait. */
  hear(key: string, news: News): void {
    const { news: parked } = this.armed ?? {};
    const isExpected = parked?.expected(key) === news.id;
    parked?.heard(key, news);
    if (isExpected) {
      this.hearing.get(key)?.();
    }
  }

  /** Puts `start` off until the step has heard what is expected; `undefined` when nothing is. */
  private hearFirst({
    key,
    isDue,
    start,
  }: {
    key: string | undefined;
    isDue: boolean;
    start: (isMissed: boolean) => void;
  }): (() => void) | undefined {
    if (key === undefined || (!isDue && this.armed?.news?.expected(key) === undefined)) {
      return undefined;
    }
    const stop = (): void => {
      clearTimeout(timer);
      this.hearing.delete(key);
    };
    const go = (isMissed: boolean): void => {
      stop();
      start(isMissed);
    };
    const timer = setTimeout(() => {
      this.armed?.news?.missed(key);
      go(true);
    }, HEARING_MS);
    this.hearing.set(key, () => go(false));
    return stop;
  }

  /** The step in flight that `path` is directly beneath. */
  private parentOf(path: string): Running | undefined {
    let found: string | undefined;
    for (const key of this.running.keys()) {
      if (isBeneath(path, key) && (found === undefined || key.length > found.length)) {
        found = key;
      }
    }
    return found === undefined ? undefined : this.running.get(found);
  }

  /** The earliest time a wait is due when every innermost step is waiting, else undefined. */
  private wakeAt(): number | undefined {
    let earliest: number | undefined;
    for (const entry of this.running.values()) {
      if (entry.children > 0) {
        continue;
      }
      if (entry.until === undefined) {
        return undefined;
      }
      earliest = earliest === undefined ? entry.until : Math.min(earliest, entry.until);
    }
    return earliest;
  }

  /** Start or cancel the countdown to parking, after any change. */
  private settle(): void {
    const armed = this.armed;
    if (!armed || this.until !== undefined) {
      return;
    }
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.wakeAt() === undefined) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const wakeAt = this.wakeAt();
      if (wakeAt === undefined) {
        return;
      }
      this.until = wakeAt;
      armed.onPark(wakeAt);
    }, armed.graceMs);
  }
}

//#endregion
