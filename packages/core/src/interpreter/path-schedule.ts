/**
 * Runs the paths of an `all` or `settle` `inParallel` under its concurrency
 * limit, each as soon as the paths it depends on have completed (spec 03 § Path
 * dependencies). Without dependencies every path is ready from the start. In a graph that
 * stays open, a path can also be settled from outside before it starts (spec 03 § Open Graphs).
 */

//#region Types

/** How one path ended: it ran, a person withdrew it, or a path it depends on (at any distance) failed. */
export type PathOutcome<T> =
  | PromiseSettledResult<T>
  | {
      status: 'withdrawn';
    }
  | {
      status: 'skipped';
      /** Index of the failed path that caused the skip. */
      failedDependency: number;
    };

/** A path's place under the concurrency limit. */
export interface PathSlot {
  /** Give it to another path before this one ends, for a path that only waits. */
  give(): void;
  /** Wait for a place again after giving it away. Paths are served in declaration order. */
  take(): Promise<void>;
}

/** What a graph that stays open tells its schedule. */
export interface ScheduleControl<T> {
  /** Decides how a path that has not started ends. `false` when it has started, or has ended. */
  settle(index: number, outcome: PathOutcome<T>): boolean;
  /** Takes up the paths from `first` on, which the schedule was given since. */
  add(first: number): void;
  /** Looks again whether anything is left to do, once `open.isGrowing` may answer otherwise. */
  look(): void;
}

export interface PathSchedule<T> {
  /** The paths to run, by index. One that has an outcome already does not. */
  readonly indices: number[];
  readonly concurrency: number;
  /** Per path, the indices of the paths it depends on. */
  readonly dependsOn: ReadonlyArray<ReadonlyArray<number> | undefined> | undefined;
  /** The paths an earlier run had started, which go on before any other starts. */
  readonly started?: ReadonlyArray<number>;
  /** Outcomes by path index. Read for dependencies, and filled in as paths end. */
  readonly outcomes: Array<PathOutcome<T> | undefined>;
  /** Runs one path. A rejection is a `rejected` outcome. */
  run(index: number, slot: PathSlot): Promise<PathOutcome<T>>;
  /** Called once a path has ended and every path that was waiting for it has started. */
  ended?(index: number): void;
  /**
   * Makes the graph stay open: a path behind a failure is not skipped until nothing else is
   * left to run, since it may still be settled from outside. `close` is then called with
   * the paths still waiting, and answers with the outcomes some of them got after all; with
   * none, the graph ends.
   */
  readonly open?: {
    attach(control: ScheduleControl<T>): void;
    /** Whether paths may still be added: the graph does not end meanwhile. */
    isGrowing(): boolean;
    close(waiting: ReadonlyArray<number>): Promise<ReadonlyMap<number, PathOutcome<T>>>;
  };
}

//#endregion

//#region Helpers

/** The first dependency of `index`, as declared, that did not complete. */
function blockerOf<T>(schedule: PathSchedule<T>, index: number): number | undefined {
  return schedule.dependsOn?.[index]?.find((dependency) => {
    const status = schedule.outcomes[dependency]?.status;
    return status !== undefined && status !== 'fulfilled';
  });
}

/** The failed path behind a skipped one, following `blockerOf` through the skipped paths between. */
function failedDependencyOf<T>(schedule: PathSchedule<T>, index: number): number {
  let failed = index;
  for (
    let blocker = blockerOf(schedule, index);
    blocker !== undefined;
    blocker =
      schedule.outcomes[blocker]?.status === 'skipped' ? blockerOf(schedule, blocker) : undefined
  ) {
    failed = blocker;
  }
  return failed;
}

function isReady<T>(schedule: PathSchedule<T>, index: number): boolean {
  return (schedule.dependsOn?.[index] ?? []).every(
    (dependency) => schedule.outcomes[dependency]?.status === 'fulfilled',
  );
}

/** Marks every waiting path behind a failure as skipped, however many edges away it is. */
function skipBlocked<T>(schedule: PathSchedule<T>, waiting: Set<number>): void {
  if (!schedule.dependsOn) {
    return;
  }
  let skipped = true;
  while (skipped) {
    skipped = false;
    for (const index of waiting) {
      const blocker = blockerOf(schedule, index);
      if (blocker === undefined) {
        continue;
      }
      waiting.delete(index);
      schedule.outcomes[index] = {
        status: 'skipped',
        failedDependency: blocker,
      };
      skipped = true;
    }
  }
}

/**
 * Names the failed path behind each skip once every path has ended. When several failed,
 * the first one declared counts, not the first to fail, so a replay names the same one.
 */
function nameFailures<T>(schedule: PathSchedule<T>): void {
  for (const index of schedule.indices) {
    if (schedule.outcomes[index]?.status === 'skipped') {
      schedule.outcomes[index] = {
        status: 'skipped',
        failedDependency: failedDependencyOf(schedule, index),
      };
    }
  }
}

//#endregion

//#region PathRunner

/** One run of a schedule. */
class PathRunner<T> {
  private readonly waiting: Set<number>;
  /** Paths that gave their place away and want one again. */
  private readonly returning = new Map<number, () => void>();
  /** The running paths that have a place. */
  private readonly placed = new Set<number>();
  private running = 0;
  private readonly finished = Promise.withResolvers<void>();

  constructor(private readonly schedule: PathSchedule<T>) {
    this.waiting = new Set(schedule.indices.filter((i) => schedule.outcomes[i] === undefined));
  }

  run(): Promise<void> {
    this.skipUnlessOpen();
    this.schedule.open?.attach({
      settle: (index, outcome) => this.settle(index, outcome),
      add: (first) => this.add(first),
      look: () => this.startReady(),
    });
    this.startReady();
    return this.finished.promise;
  }

  /** A path behind a failure is skipped at once, unless it may still be settled from outside. */
  private skipUnlessOpen(): void {
    if (!this.schedule.open) {
      skipBlocked(this.schedule, this.waiting);
    }
  }

  private startReady(): void {
    this.goOn();
    for (const index of this.schedule.indices) {
      const resume = this.returning.get(index);
      if (!resume && !this.canStart(index)) {
        continue;
      }
      if (this.placed.size + this.reserved() >= this.schedule.concurrency) {
        break;
      }
      if (resume) {
        this.returning.delete(index);
        resume();
        continue;
      }
      this.start(index);
    }
    if (this.running === 0) {
      this.finish();
    }
  }

  /** The paths an earlier run had started go on first: it had places for them. */
  private goOn(): void {
    for (const index of this.schedule.started ?? []) {
      if (this.placed.size < this.schedule.concurrency && this.canStart(index)) {
        this.start(index);
      }
    }
  }

  /**
   * How many places to keep for paths that an earlier run had started and that only wait for
   * paths that are replaying: they go on once what they depend on has.
   */
  private reserved(): number {
    const started = (this.schedule.started ?? []).filter((index) => this.waiting.has(index));
    const coming = new Map<number, boolean>();
    const isComing = (index: number): boolean => {
      const known = coming.get(index);
      if (known !== undefined) {
        return known;
      }
      const answer = (this.schedule.dependsOn?.[index] ?? []).every(
        (dependency) =>
          this.schedule.outcomes[dependency]?.status === 'fulfilled' ||
          this.placed.has(dependency) ||
          (started.includes(dependency) && isComing(dependency)),
      );
      coming.set(index, answer);
      return answer;
    };
    return started.filter(isComing).length;
  }

  private canStart(index: number): boolean {
    return this.waiting.has(index) && isReady(this.schedule, index);
  }

  private start(index: number): void {
    this.waiting.delete(index);
    this.running += 1;
    this.placed.add(index);
    this.schedule.run(index, this.slotOf(index)).then(
      (outcome) => this.end(index, outcome),
      (reason: unknown) =>
        this.end(index, {
          status: 'rejected',
          reason,
        }),
    );
  }

  private slotOf(index: number): PathSlot {
    return {
      give: () => {
        this.placed.delete(index);
        this.startReady();
      },
      take: () =>
        new Promise((granted) => {
          this.returning.set(index, () => {
            this.placed.add(index);
            granted();
          });
          this.startReady();
        }),
    };
  }

  private end(index: number, outcome: PathOutcome<T>): void {
    this.schedule.outcomes[index] = outcome;
    this.running -= 1;
    this.placed.delete(index);
    this.skipUnlessOpen();
    this.startReady();
    this.schedule.ended?.(index);
  }

  private settle(index: number, outcome: PathOutcome<T>): boolean {
    if (!this.waiting.delete(index)) {
      return false;
    }
    this.schedule.outcomes[index] = outcome;
    this.startReady();
    return true;
  }

  private add(first: number): void {
    for (let index = first; index < this.schedule.outcomes.length; index += 1) {
      this.schedule.indices.push(index);
      if (this.schedule.outcomes[index] === undefined) {
        this.waiting.add(index);
      }
    }
    this.startReady();
  }

  private finish(): void {
    const { open } = this.schedule;
    if (open?.isGrowing()) {
      return;
    }
    if (!open || this.waiting.size === 0) {
      this.conclude();
      return;
    }
    // Counts as running, so the graph is closed once.
    this.running += 1;
    open
      .close([
        ...this.waiting,
      ])
      .then((late) => this.closed(late))
      .catch(this.finished.reject);
  }

  /** `open.close` answered with the outcomes that paths behind a failure got after all. */
  private closed(late: ReadonlyMap<number, PathOutcome<T>>): void {
    this.running -= 1;
    if (late.size === 0) {
      this.conclude();
      return;
    }
    for (const [index, outcome] of late) {
      this.waiting.delete(index);
      this.schedule.outcomes[index] = outcome;
    }
    this.startReady();
  }

  private conclude(): void {
    skipBlocked(this.schedule, this.waiting);
    nameFailures(this.schedule);
    this.finished.resolve();
  }
}

//#endregion

//#region Public API

/**
 * Runs `schedule` to the end: each path's outcome is in `schedule.outcomes`, and it
 * rejects only when `open.close` does. Ready paths start in declaration order. A path whose
 * dependency is neither in `indices` nor settled is left without an outcome.
 */
export function runPaths<T>(schedule: PathSchedule<T>): Promise<void> {
  return new PathRunner(schedule).run();
}

//#endregion
