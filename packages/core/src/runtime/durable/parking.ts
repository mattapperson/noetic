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

/** @internal The abort reason a `deliveryMode: 'interrupt'` message cancels its turn with. */
export const INTERRUPT_REASON = 'interrupt';

/** A sibling dropped its local work so the turn can resume. */
export const TURN_CUT_ABORT = 'turn_cut';

/** @internal Why paths are aborted when a sibling's error ends the turn, or closing the harness cut it off. */
export const TURN_ENDED_ABORT: string = 'parallel path failed';

/** @internal Why the other paths of a race are aborted once one has won. */
export const RACE_LOST_ABORT = 'race lost';

/**
 * @internal
 * Whether a run aborted for `reason` goes on later, here or on another host: its turn parked,
 * was cut off, or lost its lease. What such an abort made a step throw is no result of the step.
 */
export function willRunAgain(reason: string | undefined): boolean {
  return (
    reason === PARK_REASON ||
    reason === TURN_CUT_ABORT ||
    reason?.startsWith('lease_lost: ') === true
  );
}

/**
 * @internal
 * Whether what `reason` made of a tool call or its approval is no result of it: the run goes on
 * later, or may, once someone put right what ended the turn on a path beside it.
 */
export function mayRunAgain(reason: string | undefined): boolean {
  return reason === TURN_ENDED_ABORT || willRunAgain(reason);
}

const OWN_REASONS: ReadonlySet<string> = new Set([
  PARK_REASON,
  INTERRUPT_REASON,
  TURN_CUT_ABORT,
  TURN_ENDED_ABORT,
  RACE_LOST_ABORT,
]);

/**
 * @internal
 * What a run is stopped for when a host does it with `reason`: any text, but none that the harness
 * tells its own stops by.
 */
export function reasonOfHost(reason: string | undefined): string | undefined {
  return reason !== undefined && (OWN_REASONS.has(reason) || willRunAgain(reason))
    ? `aborted: ${reason}`
    : reason;
}

/** @public How long every in-flight step must stay waiting before a turn parks, by default. */
export const DEFAULT_PARK_GRACE_MS = 100;

/** How long a woken step is given to hear what the turn was woken for before it counts as waiting. */
const HEARING_MS = 3e4;

/** @internal How a step waits for others to come to what is on record (`Parking.untilQuiet`). */
export const LOOKING = {
  /** How long nothing may go on before it takes it that nothing more comes. Code awaits other things too. */
  quietMs: 1e3,
  /** How long it waits for that at most: what goes on can itself wait for the step. */
  movingMs: 3e4,
  /** How often it looks. */
  everyMs: 5,
};

/** What the key of a step in flight begins with that gave no path. */
const UNNAMED = '~';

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
  /** How long every in-flight step must stay waiting before the turn parks. None: only on `hurry`. */
  readonly graceMs: number | undefined;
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
  /** Set while that is for a person. */
  isForPerson?: boolean;
  /** It only waits for a call that the step there makes, and keeps the turn from parking meanwhile. */
  readonly within?: string;
}

//#endregion

//#region Paths

/** Whether `path` lies in the subtree under `parent` — a lane below it or a child context's prefix. */
export function isBeneath(path: string, parent: string): boolean {
  return path.startsWith(`${parent}/`) || path.startsWith(`${parent}[`);
}

/** `path`, and the places that it is in (`isBeneath`), the nearest first. */
export function placesIn(path: string): string[] {
  const found = [
    path,
  ];
  for (let end = path.length - 1; end > 0; end -= 1) {
    if (path[end] === '/' || path[end] === '[') {
      found.push(path.slice(0, end));
    }
  }
  return found;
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
  private isHurried = false;
  /** Steps that do not count as waiting until they have heard what the turn was woken for. */
  private readonly hearing = new Map<string, () => void>();

  /** The steps in `untilQuiet`. */
  private readonly lookers = new Set<string>();

  /** Turn parking on for this execution. Without it nothing ever parks. */
  arm(options: ParkingOptions): void {
    this.armed = options;
  }

  /**
   * The harness closes: a turn that waits for a person parks as soon as all of its steps in flight
   * wait, for another harness to take the answer.
   */
  hurry(): void {
    this.isHurried = true;
    this.settle();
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
   * with no path is tracked on its own, so it still keeps the turn live. So is one that waits for
   * a call of the step at `within`, but it is no work that goes on.
   */
  enter(path: string | undefined, within?: string): () => void {
    const key = path ?? `${UNNAMED}${this.anonymous++}`;
    const parent = path === undefined ? undefined : this.parentOf(path);
    if (parent) {
      parent.children += 1;
    }
    const entry: Running = {
      children: 0,
      within,
    };
    this.running.set(key, entry);
    this.settle();
    let hasLeft = false;
    return () => {
      if (hasLeft) {
        return;
      }
      hasLeft = true;
      // A retry may have come to the same place since, while this was still on its way out.
      if (this.running.get(key) === entry) {
        this.running.delete(key);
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
   * has yet to hear it, and the turn must not park before. `isForPerson`: a person ends the wait.
   */
  wait(
    path: string | undefined,
    deadline: number,
    {
      key,
      due = Number.POSITIVE_INFINITY,
      isForPerson = false,
    }: {
      key?: string;
      due?: number;
      isForPerson?: boolean;
    } = {},
  ): () => void {
    const entry = path === undefined ? undefined : this.running.get(path);
    if (!entry) {
      return () => {};
    }
    const start = (next: number): void => {
      entry.until = Math.min(deadline, next);
      entry.isForPerson = isForPerson;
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

  /**
   * Resolves for the step at `path` once `isSettled`, or once all the other steps in flight have
   * waited for a while, or for this too. Settles in any case, though what goes on may not. Meanwhile
   * the turn does not park. A step that waits twice has one limit, counted from `start`.
   */
  async untilQuiet(path: string, isSettled: () => boolean, start = Date.now()): Promise<void> {
    let quietSince: number | undefined;
    this.lookers.add(path);
    try {
      while (!isSettled()) {
        const now = Date.now();
        quietSince = this.isQuiet() ? (quietSince ?? now) : undefined;
        const isQuiet = quietSince !== undefined && now - quietSince >= LOOKING.quietMs;
        if (isQuiet || now - start >= LOOKING.movingMs) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, LOOKING.everyMs));
      }
    } finally {
      this.lookers.delete(path);
    }
  }

  private isQuiet(): boolean {
    // Steps that nothing is recorded of are in flight without their path.
    const unnamed = [
      ...this.lookers,
    ].filter((path) => !this.running.has(path));
    let left = unnamed.length;
    const isLooking = (path: string): boolean => {
      if (path.startsWith(UNNAMED)) {
        left -= 1;
        return left >= 0;
      }
      return this.lookers.has(path) || unnamed.some((looker) => isBeneath(looker, path));
    };
    const isLookedFor = (within: string | undefined): boolean =>
      within !== undefined &&
      [
        ...this.lookers,
      ].some((looker) => looker === within || isBeneath(looker, within));
    return [
      ...this.running,
    ].every(
      ([path, { children, until, within }]) =>
        children > 0 || until !== undefined || isLookedFor(within) || isLooking(path),
    );
  }

  /** Whether a step at `path` is in flight. */
  isRunning(path: string): boolean {
    return this.running.has(path);
  }

  /** The step in flight that `path` is directly beneath. */
  private parentOf(path: string): Running | undefined {
    const parent = placesIn(path).find((place) => place !== path && this.running.has(place));
    return parent === undefined ? undefined : this.running.get(parent);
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
    const isLeft =
      this.isHurried &&
      [
        ...this.running.values(),
      ].some(({ until, isForPerson }) => until !== undefined && isForPerson);
    const graceMs = isLeft ? 0 : armed.graceMs;
    if (graceMs === undefined || this.wakeAt() === undefined) {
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
    }, graceMs);
  }
}

//#endregion
