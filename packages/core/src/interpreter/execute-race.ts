/**
 * The `race` mode of `inParallel`: the first path to succeed wins, and the others are
 * aborted.
 */

import type { Context, ContextData, StepInParallelRace } from '@noetic-tools/types';
import { frameworkCast, NoeticErrorImpl } from '@noetic-tools/types';
import type { PathRun, StepError } from './parallel-run';
import { abortOthers, leaveRecording, wasCancelled } from './parallel-run';
import { RACE_LOST_ABORT, siblingAbort, toNoeticError, turnEndingIn } from './turn-ending';
import { isContextImpl } from './typeguards';

//#region Types

interface PathResult<O> {
  index: number;
  result: O;
}

/** The two ends of the promise a race settles. */
interface RaceOutcome<O> {
  resolve(result: O): void;
  reject(error: unknown): void;
}

//#endregion

//#region Race

class PathRace<TContext, I, O> {
  private settled = false;
  private nextIndex = 0;
  /** Paths the recording cancelled, which run only if no other path wins. */
  private readonly deferred: number[] = [];
  /** The deferred paths still to start, once they have to run after all. */
  private readonly queue: number[] = [];
  private runsDeferred = false;
  private readonly errors: StepError[] = [];
  /** Paths that succeeded ahead of the recorded winner, which still runs. */
  private readonly early: PathResult<O>[] = [];
  private readonly active = new Set<Promise<void>>();
  /** The winner an untainted replay waits for. */
  private pinnedWinner: number | undefined;

  constructor(
    private readonly stepId: string,
    private readonly run: PathRun<TContext, I, O>,
    private readonly outcome: RaceOutcome<O>,
  ) {
    this.pinnedWinner = run.cassette?.recorded?.winner;
  }

  /** Starts as many paths as the concurrency limit allows at once. */
  start(): void {
    const batch = Math.min(this.run.concurrency, this.run.paths.length);
    for (let i = 0; i < batch && !this.runsDeferred; i++) {
      this.startNext();
    }
  }

  private startNext(): void {
    while (!this.settled) {
      const index = this.takeNext();
      if (index === undefined) {
        return;
      }
      if (this.runsDeferred || !wasCancelled(this.run, index)) {
        this.startPath(index);
        return;
      }
      this.deferred.push(index);
      this.maybeSettle();
      if (this.runsDeferred) {
        // That was the last path, and the deferred ones just took every free slot.
        return;
      }
    }
  }

  private takeNext(): number | undefined {
    return this.nextIndex < this.run.paths.length ? this.nextIndex++ : this.queue.shift();
  }

  private startPath(index: number): void {
    const { paths, input, childContexts, executeStep } = this.run;
    const task = executeStep<TContext, I, O>(
      paths[index],
      input,
      frameworkCast<Context<TContext>>(childContexts[index]),
    )
      .then((result) =>
        this.pathSucceeded({
          index,
          result,
        }),
      )
      .catch((error: unknown) => this.pathFailed(index, error));
    this.active.add(task);
    void task.then(() => this.active.delete(task));
  }

  private pathSucceeded(path: PathResult<O>): void {
    if (this.settled) {
      return;
    }
    // On untainted replay, buffer fast losers while the pinned winner is still running.
    if (
      this.pinnedWinner !== undefined &&
      path.index !== this.pinnedWinner &&
      !this.run.childContexts[path.index].cassetteTainted
    ) {
      this.early.push(path);
      this.startNext();
      return;
    }
    this.settleWithWinner(path);
  }

  private pathFailed(index: number, error: unknown): void {
    const ending = turnEndingIn(error);
    if (ending && !this.settled) {
      this.endTurn(index, ending);
      return;
    }
    const stepId = this.run.paths[index].id;
    this.errors.push({
      stepId,
      error: toNoeticError(error, stepId),
    });
    if (this.pinnedWinner === index) {
      this.pinnedWinner = undefined;
    }
    this.startNext();
    this.maybeSettle();
  }

  /** An error that ends the turn ends the race, once every other path has stopped. */
  private endTurn(index: number, ending: NoeticErrorImpl): void {
    this.settled = true;
    abortOthers(this.run.childContexts, index, {
      reason: siblingAbort(ending, frameworkCast<Context>(this.run.ctx)),
    });
    void Promise.allSettled(this.active).then(() => this.outcome.reject(ending));
  }

  /** Settles the race when no path that could still win is left to wait for. */
  private maybeSettle(): void {
    if (this.settled) {
      return;
    }
    if (this.pinnedWinner === undefined) {
      const fallback = this.early.shift();
      if (fallback) {
        this.settleWithWinner(fallback);
        return;
      }
    }
    const { length: total } = this.run.paths;
    const needsDeferred =
      !this.runsDeferred &&
      this.deferred.length > 0 &&
      this.errors.length === total - this.deferred.length;
    if (needsDeferred) {
      this.runDeferred();
      return;
    }
    if (this.errors.length === total) {
      this.settled = true;
      this.outcome.reject(
        new NoeticErrorImpl({
          kind: 'fork_partial',
          stepId: this.stepId,
          succeeded: [],
          failed: this.errors,
        }),
      );
    }
  }

  private runDeferred(): void {
    this.runsDeferred = true;
    const divergence = leaveRecording(this.run, this.stepId, this.deferred);
    if (divergence) {
      this.settled = true;
      this.outcome.reject(divergence);
      return;
    }
    this.queue.push(...this.deferred);
    // Fixed up front: each start takes a path off the queue.
    const batch = Math.min(this.run.concurrency, this.queue.length);
    for (let i = 0; i < batch; i++) {
      this.startNext();
    }
  }

  private settleWithWinner({ index, result }: PathResult<O>): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    const { cassette, childContexts } = this.run;
    cassette?.noteWinner(index);
    // Winner's state replaces parent's
    const ctx = frameworkCast<Context<ContextData>>(this.run.ctx);
    if (isContextImpl(ctx)) {
      ctx.state = childContexts[index].state;
    }
    const replaysRecording = index === this.pinnedWinner && !childContexts[index].cassetteTainted;
    abortOthers(childContexts, index, {
      reason: RACE_LOST_ABORT,
      canAbort: (path) => !replaysRecording || !this.fulfilledInRecording(path),
    });
    if (!cassette) {
      this.outcome.resolve(result);
      return;
    }
    // In cassette mode, wait for aborted losers (and recorded-fulfilled siblings) to settle
    // before resolving so draft recording and strict-mode consumption are deterministic.
    void Promise.allSettled(this.active).then(() => this.outcome.resolve(result));
  }

  private fulfilledInRecording(index: number): boolean {
    const { cassette, childContexts } = this.run;
    return (
      cassette?.recorded?.outcomes[index] === 'fulfilled' && !childContexts[index].cassetteTainted
    );
  }
}

//#endregion

//#region Public API

export async function executeRace<TContext, I, O>(
  step: StepInParallelRace<TContext, I, O>,
  run: PathRun<TContext, I, O>,
): Promise<O> {
  return new Promise<O>((resolve, reject) => {
    new PathRace<TContext, I, O>(step.id, run, {
      resolve,
      reject,
    }).start();
  });
}

//#endregion
