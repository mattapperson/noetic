/**
 * Runs the paths of an `all` or `settle` `inParallel` under its concurrency
 * limit, each as soon as the paths it depends on have completed (spec 03 § Path
 * dependencies). Without dependencies every path is ready from the start.
 */

//#region Types

/** How one path ended: it ran, or a path it depends on (at any distance) failed. */
export type PathOutcome<T> =
  | PromiseSettledResult<T>
  | {
      status: 'skipped';
      /** Index of the failed path that caused the skip. */
      failedDependency: number;
    };

export interface PathSchedule<T> {
  /** The paths to run, by index. */
  readonly indices: ReadonlyArray<number>;
  readonly concurrency: number;
  /** Per path, the indices of the paths it depends on. */
  readonly dependsOn: ReadonlyArray<ReadonlyArray<number> | undefined> | undefined;
  /** Outcomes by path index. Read for dependencies, and filled in as paths end. */
  readonly outcomes: Array<PathOutcome<T> | undefined>;
  /**
   * Runs one path. `yieldSlot` gives its place under the concurrency limit to
   * another path before it ends, for a path that only waits on others.
   */
  run(index: number, yieldSlot: () => void): Promise<T>;
  /** Called once a path has ended and every path that was waiting for it has started. */
  ended?(index: number): void;
}

//#endregion

//#region Helpers

/** The first dependency of `index`, as declared, that failed or was skipped. */
function blockerOf<T>(schedule: PathSchedule<T>, index: number): number | undefined {
  return schedule.dependsOn?.[index]?.find((dependency) => {
    const status = schedule.outcomes[dependency]?.status;
    return status === 'rejected' || status === 'skipped';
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

//#region Public API

/**
 * Runs `schedule` to the end and never rejects: each path's outcome is in
 * `schedule.outcomes`. Ready paths start in declaration order. A path whose
 * dependency is neither in `indices` nor settled is left without an outcome.
 */
export function runPaths<T>(schedule: PathSchedule<T>): Promise<void> {
  const waiting = new Set(schedule.indices);
  let running = 0;
  let slots = schedule.concurrency;

  return new Promise((resolve) => {
    const startReady = (): void => {
      for (const index of waiting) {
        if (slots <= 0) {
          break;
        }
        if (isReady(schedule, index)) {
          waiting.delete(index);
          start(index);
        }
      }
      if (running === 0) {
        nameFailures(schedule);
        resolve();
      }
    };

    const start = (index: number): void => {
      running += 1;
      slots -= 1;
      let holdsSlot = true;
      const freeSlot = (): void => {
        if (holdsSlot) {
          holdsSlot = false;
          slots += 1;
        }
      };
      const end = (outcome: PathOutcome<T>): void => {
        schedule.outcomes[index] = outcome;
        running -= 1;
        freeSlot();
        if (outcome.status === 'rejected') {
          skipBlocked(schedule, waiting);
        }
        startReady();
        schedule.ended?.(index);
      };
      schedule
        .run(index, () => {
          freeSlot();
          startReady();
        })
        .then(
          (value) =>
            end({
              status: 'fulfilled',
              value,
            }),
          (reason: unknown) =>
            end({
              status: 'rejected',
              reason,
            }),
        );
    };

    skipBlocked(schedule, waiting);
    startReady();
  });
}

//#endregion
