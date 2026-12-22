/**
 * Runs the paths of an `inParallel` with `onFailure: 'hold'` (spec 03 § Open Graphs): a path
 * that fails waits for a person instead of ending its dependents, and a path that has not
 * started can be settled from outside. Every path's state is in its record
 * (`runtime/path-records`), so a decision counts whichever process takes it, whether the
 * turn is running, coming to rest or parked.
 */

import type { Context, StepInParallelSettle } from '@noetic-tools/types';
import { frameworkCast, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { recordedScopeOf, recordStepOutput } from '../expression/step-outputs';
import type { ContextImpl } from '../runtime/context-impl';
import { isBeneath } from '../runtime/durable/parking';
import { hashStepInput } from '../runtime/durable/step-ledger';
import type { HeldCalls } from '../runtime/held-calls';
import { announcerOf, HELD_POLL_MS, heldCallsOf, heldScopeOf } from '../runtime/held-calls';
import type { PathRecord } from '../runtime/path-records';
import { heldCallOf, withoutNews } from '../runtime/path-records';
import { releasePathLeases } from './connection-steps';
import type { PathRun } from './parallel-run';
import { assertParentRunning, underLease } from './parallel-run';
import { decodeError, encodeError } from './path-failures';
import { dropPending, renewPath } from './path-renewal';
import type { PathOutcome, PathSlot, SettlePath } from './path-schedule';
import { needsPerson, refusedEntryIn, runStopIn, toNoeticError } from './turn-ending';

//#region Helpers

/** What changes a record; `undefined` leaves it as it is. */
type Transition = (record: PathRecord) => PathRecord | undefined;

/** The graph has acted on what was decided. */
const acknowledge: Transition = (record) => (record.isNews ? withoutNews(record) : undefined);

/** The path starts, unless a decision came first. */
const claim: Transition = (record) => {
  if (record.state !== 'pending' && record.state !== 'skipped') {
    return acknowledge(record);
  }
  const { error: _error, failure: _failure, ...rest } = withoutNews(record);
  return {
    ...rest,
    state: 'running',
  };
};

/** Whether a person set the path to run again after a failure, and it has not started since. */
function runsAgain(record: PathRecord): boolean {
  return record.state === 'pending' && record.error !== undefined;
}

/** `claim`, but for a path that runs again. */
const claimFirst: Transition = (record) => (runsAgain(record) ? undefined : claim(record));

/** The path completed on its own, which counts over an output given in case it failed. */
const complete: Transition = (record) => {
  if (record.state !== 'running') {
    return undefined;
  }
  const { output: _output, hasOutput: _hasOutput, ...rest } = record;
  return {
    ...rest,
    state: 'done',
  };
};

/** The graph is over: a path left behind a failure can no longer be settled. */
const skip: Transition = (record) =>
  record.state === 'pending' || record.state === 'held'
    ? {
        ...withoutNews(record),
        state: 'skipped',
      }
    : acknowledge(record);

/**
 * Leaves only what a person decided. A path with nothing decided is `skipped`, which takes no
 * decision any more; an output given in case the path fails is kept, as it still may.
 */
const keepDecided: Transition = (record) => {
  if (record.state === 'done' || record.state === 'failed' || record.state === 'withdrawn') {
    return acknowledge(record);
  }
  const { error: _error, failure: _failure, ...rest } = withoutNews(record);
  return {
    ...rest,
    state: record.hasOutput ? 'pending' : 'skipped',
  };
};

/** The graph goes on after all. */
const reopen: Transition = (record) =>
  record.state === 'skipped'
    ? {
        ...record,
        state: 'pending',
      }
    : undefined;

/** The path failed: it takes the output kept for that, or waits for a decision. */
function fail(error: NoeticErrorImpl): Transition {
  return (record) => {
    if (record.hasOutput) {
      return {
        ...record,
        state: 'done',
      };
    }
    // The last decision was on an earlier failure.
    const { decided: _decided, ...rest } = record;
    return {
      ...rest,
      state: 'held',
      error: {
        kind: error.noeticError.kind,
        message: error.message,
      },
      failure: encodeError(error),
    };
  };
}

/** The path is held again before it ran: another effect of it is as uncertain as the one just allowed. */
function askNext(question: NoeticErrorImpl): Transition {
  return (record) => (runsAgain(record) ? fail(question)(record) : claim(record));
}

/** What the path failed with; for an error no record can hold, a `step_failed` whose cause bears its kind. */
function failureOf(record: PathRecord): NoeticErrorImpl {
  const failure = record.failure === undefined ? undefined : decodeError(record.failure);
  if (isNoeticError(failure)) {
    return failure;
  }
  const cause = new Error(record.error?.message);
  cause.name = record.error?.kind ?? cause.name;
  return new NoeticErrorImpl(toNoeticError(cause, record.id));
}

//#endregion

//#region OpenGraph

/** @internal One run of an open graph. */
export class OpenGraph<TContext, I, O> {
  /** Outcomes by path index: at first those decided before this run. */
  readonly outcomes: Array<PathOutcome<O> | undefined>;
  private readonly holds: HeldCalls;
  private readonly executionId: string;
  private readonly graph: string;
  /** Per path, its record's `callId`: its place in the execution, which no other path has. */
  private readonly callIds: ReadonlyArray<string>;
  /** Paths held here, and what to call once one no longer is. */
  private readonly waiters = new Map<number, (record: PathRecord) => void>();
  private readonly watching = new AbortController();
  private settle: SettlePath<O> | undefined;
  /** The graph is being closed, which looks for decisions itself: none is to start a path meanwhile. */
  private isClosing = false;
  /** How the step fails, once storage failed under a path where no lease lets the turn be cut. */
  storageError: NoeticErrorImpl | undefined;
  /** The paths an earlier run had started. */
  readonly started: number[] = [];

  constructor(
    private readonly step: StepInParallelSettle<TContext, I, O>,
    private readonly run: PathRun<TContext, I, O>,
  ) {
    const ctx = frameworkCast<ContextImpl>(run.ctx);
    this.holds = heldCallsOf(run.childContexts[0].harness);
    this.executionId = heldScopeOf(ctx);
    this.graph = ctx.currentPath();
    this.callIds = run.childContexts.map((child) => child.currentPath());
    this.outcomes = new Array<PathOutcome<O> | undefined>(run.paths.length);
  }

  /** Finds the graph's records, or makes them, and starts listening for decisions. */
  async open(): Promise<void> {
    const [first] = this.run.childContexts;
    first.ledger?.keepResultsOf(this.callIds);
    await this.openPaths().catch((error: unknown) => {
      throw this.stepFailure(error);
    });
    void this.watch();
  }

  private openPaths(): Promise<void> {
    const inputHash = hashStepInput(this.run.input);
    return this.stored(async () => {
      // The records of paths this flow does not have stay as they are. Nobody can tell which of
      // two flows is newer, and an older one must not cost the paths that were added since.
      const records = await Promise.all(
        this.callIds.map((_callId, index) => this.openPath(index, inputHash)),
      );
      for (const [index, record] of records.entries()) {
        this.outcomes[index] = this.outcomeOf(index, record);
        if (record.state !== 'pending' && record.state !== 'skipped') {
          this.started.push(index);
        }
      }
    });
  }

  /** Stops listening. The records stay: a run that comes back to this graph goes by them. */
  stop(): void {
    this.watching.abort();
  }

  /**
   * Forgets the graph's paths and what was open beneath them, also of paths this flow does not
   * have: its result is kept, or lost for good.
   */
  async forget(): Promise<void> {
    const within = (graph: string): boolean => graph === this.graph || isBeneath(graph, this.graph);
    const records = await this.holds.paths.list(this.executionId);
    await this.holds.dropPaths(
      this.executionId,
      records.filter(({ graph }) => within(graph)),
    );
    await this.holds.dropWithin(this.executionId, this.graph);
    await dropPending(frameworkCast<ContextImpl>(this.run.ctx), this.graph);
  }

  /**
   * The graph was cancelled for a sibling's failure, and what encloses it may run it again:
   * no path waits for a person meanwhile, and what was decided stays.
   */
  async giveUp(): Promise<void> {
    const records = await Promise.all(
      (await this.records()).map(({ callId }) =>
        this.holds.paths.change(
          this.executionId,
          callId,
          (current) => current && keepDecided(current),
        ),
      ),
    );
    await this.holds.dropPaths(
      this.executionId,
      records.flatMap((record) =>
        record?.state === 'skipped'
          ? [
              record,
            ]
          : [],
      ),
    );
  }

  /** How the graph is run by `runPaths`. */
  readonly schedule = {
    attach: (settle: SettlePath<O>): void => {
      this.settle = settle;
      this.holds.notify(this.executionId);
    },
    close: async (waiting: ReadonlyArray<number>): Promise<ReadonlyMap<number, PathOutcome<O>>> => {
      this.isClosing = true;
      const late = await this.close(waiting).catch((error: unknown) => {
        throw this.stepFailure(error);
      });
      if (late.size > 0) {
        // The graph goes on: whatever was decided meanwhile is still news.
        this.isClosing = false;
        this.holds.notify(this.executionId);
      }
      return late;
    },
  };

  /**
   * Runs path `index` until it completes or a person settles it. Storage that fails meanwhile
   * is no failure of the path: it ends the step, which may be retried.
   */
  async runPath(index: number, slot: PathSlot, attempt: () => Promise<O>): Promise<PathOutcome<O>> {
    try {
      return await this.goThrough(index, slot, attempt);
    } catch (error) {
      if (isNoeticError(error)) {
        throw error;
      }
      this.storageError ??= this.stepFailure(error);
      throw this.storageError;
    }
  }

  /** Each failure holds the path, and `allow` runs it again, going on from its last recorded step. */
  private async goThrough(
    index: number,
    slot: PathSlot,
    attempt: () => Promise<O>,
  ): Promise<PathOutcome<O>> {
    for (;;) {
      this.assertRunning(index);
      const claimed = await this.claimPath(index);
      const settled = this.outcomeOf(index, claimed);
      if (settled) {
        return settled;
      }
      if (claimed.state !== 'held') {
        const outcome = await this.tryPath(index, attempt);
        if (outcome) {
          return outcome;
        }
      }
      const decided = await this.awaitDecision(index, slot);
      const outcome = this.outcomeOf(index, decided);
      if (outcome) {
        return outcome;
      }
      // As new, so that the path goes from its start through the steps that completed.
      const child = await this.run.renewChild(index);
      child.ledger?.replayWithin(child.currentPath());
      // Whoever has the places may keep them for long, so the turn may park meanwhile.
      await this.run.holds.waiting(index, () => slot.take());
    }
  }

  /** One attempt: how the path ended, or `undefined` when it is held. */
  private async tryPath(
    index: number,
    attempt: () => Promise<O>,
  ): Promise<PathOutcome<O> | undefined> {
    let value: O;
    try {
      value = await attempt();
    } catch (error) {
      const refused = refusedEntryIn(error);
      const failure = new NoeticErrorImpl(
        toNoeticError(refused ?? error, this.run.paths[index].id),
      );
      if (!this.mayHold(index, error)) {
        throw isNoeticError(error) ? error : failure;
      }
      return this.outcomeOf(index, await this.transition(index, fail(failure)));
    }
    const lost = this.run.childContexts[index].ledger?.takeLostResult(this.callIds[index]);
    if (lost) {
      // Said to be done, it would run again on every resume. A person can give an output that fits.
      const failure = new NoeticErrorImpl(toNoeticError(lost, this.run.paths[index].id));
      return this.outcomeOf(index, await this.transition(index, fail(failure)));
    }
    await this.transition(index, complete);
    return {
      status: 'fulfilled',
      value,
    };
  }

  /** False for an error that ends the turn and no person can put right, and for one a cassette replays. */
  private mayHold(index: number, error: unknown): boolean {
    const { cassette, childContexts } = this.run;
    const child = childContexts[index];
    const isReplayed = cassette?.recorded?.outcomes[index] === 'rejected' && !child.cassetteTainted;
    const ending = runStopIn(error, frameworkCast<Context>(child));
    return !isReplayed && !child.aborted && (!ending || needsPerson(ending));
  }

  /** Waits until the held path is decided. The turn may park meanwhile, with no time to wake. */
  private async awaitDecision(index: number, slot: PathSlot): Promise<PathRecord> {
    const child = this.run.childContexts[index];
    // What it used goes back: a decision may take days.
    await releasePathLeases([
      child,
    ]);
    const leaveWaiter = this.holds.enterActiveWaiter(child.threadId);
    try {
      slot.give();
      const decided = await this.untilDecided(index);
      this.assertRunning(index);
      return decided ?? (await this.transition(index, () => undefined));
    } finally {
      leaveWaiter();
    }
  }

  /** The record once it is no longer held, or `undefined` when the path was aborted. */
  private async untilDecided(index: number): Promise<PathRecord | undefined> {
    const { abortSignal } = this.run.childContexts[index];
    let abort: () => void = () => {};
    const decided = new Promise<PathRecord | undefined>((resolve) => {
      abort = () => resolve(undefined);
      this.waiters.set(index, resolve);
      abortSignal.addEventListener('abort', abort, {
        once: true,
      });
    });
    try {
      // Now that the waiter is there, a decision can no longer slip past it. The turn may not
      // park before this is through: a decision acknowledged as it parks would wake nothing.
      const record = await this.transition(index, acknowledge);
      if (record.state !== 'held') {
        return record;
      }
      this.announce(record);
      this.holds.notify(this.executionId);
      if (abortSignal.aborted) {
        return undefined;
      }
      return await this.run.holds.waiting(index, () => decided);
    } finally {
      this.waiters.delete(index);
      abortSignal.removeEventListener('abort', abort);
    }
  }

  private announce(record: PathRecord): void {
    const child = this.run.childContexts[record.index];
    announcerOf(child.harness, frameworkCast<Context>(child))(heldCallOf(record));
  }

  /**
   * Starts the path, unless a decision came first. One that runs again after a failure starts
   * what failed in it anew, before its record says that it runs: a process that dies in
   * between leaves that to the next.
   */
  private async claimPath(index: number): Promise<PathRecord> {
    let record = await this.transition(index, claimFirst);
    while (runsAgain(record)) {
      const child = this.run.childContexts[index];
      const ending = runStopIn(failureOf(record), frameworkCast<Context>(child));
      const answered = ending && needsPerson(ending) ? ending.noeticError : undefined;
      const question = await this.stored(async () => {
        await this.holds.forgetDenials(this.executionId, this.callIds[index]);
        return renewPath(child, answered);
      });
      record = await this.transition(index, question ? askNext(question) : claim);
    }
    return record;
  }

  //#region Decisions from outside

  /** Follows the graph's records until `stop`: at once in this process, by polling on shared storage. */
  private async watch(): Promise<void> {
    const { signal } = this.watching;
    while (!signal.aborted) {
      const listening = this.holds.listen(this.executionId, signal);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const isMissed = await this.takeDecisions().then(
          () => false,
          () => true,
        );
        await Promise.race([
          listening.changed,
          new Promise<void>((resolve) => {
            if (this.holds.shared || isMissed) {
              timer = setTimeout(resolve, HELD_POLL_MS);
            }
          }),
        ]);
      } finally {
        clearTimeout(timer);
        listening.stop();
      }
    }
  }

  /** Hands each new decision to the path it is for, if that path is held or has not started. */
  private async takeDecisions(): Promise<void> {
    if (!this.settle || !(await this.hasNews())) {
      return;
    }
    const ctx = frameworkCast<ContextImpl>(this.run.ctx);
    // The turn must not come to rest between a decision taken and the paths it starts.
    const release = ctx.ledger?.parking.enter(undefined);
    try {
      for (const index of this.callIds.keys()) {
        const record = await this.read(index);
        // At rest already: the decision stays news, which wakes the turn.
        if (ctx.aborted || this.watching.signal.aborted || this.isClosing) {
          return;
        }
        if (record.isNews) {
          // Delivered first: a write that fails here must not cost the decision.
          this.deliver(index, record);
          await this.transition(index, acknowledge);
        }
      }
    } finally {
      release?.();
    }
  }

  private deliver(index: number, record: PathRecord): void {
    this.holds.noteAnswered(this.executionId, record.callId);
    const waiter = this.waiters.get(index);
    if (waiter) {
      if (record.state !== 'held') {
        waiter(record);
      }
      return;
    }
    const outcome = this.outcomeOf(index, record);
    if (outcome) {
      this.settle?.(index, outcome);
    }
  }

  private async hasNews(): Promise<boolean> {
    // A decision on a path this flow does not have is for a run on one that does.
    return (await this.records()).some(
      ({ isNews, callId }) => isNews && this.callIds.includes(callId),
    );
  }

  private async records(): Promise<PathRecord[]> {
    return (await this.holds.paths.list(this.executionId)).filter(
      (record) => record.graph === this.graph,
    );
  }

  /** Nothing is left to run: what the paths behind a failure were given after all, or nothing. */
  private async close(
    waiting: ReadonlyArray<number>,
  ): Promise<ReadonlyMap<number, PathOutcome<O>>> {
    const late = new Map<number, PathOutcome<O>>();
    if (this.run.childContexts.some((child) => child.aborted)) {
      return late;
    }
    for (const index of waiting) {
      const outcome = this.outcomeOf(index, await this.transition(index, skip));
      if (outcome) {
        late.set(index, outcome);
      }
    }
    if (late.size > 0) {
      for (const index of waiting) {
        await this.transition(index, reopen);
      }
    }
    return late;
  }

  //#endregion

  //#region Records

  /** The path's record: the one an earlier run left for the same input, or a new one. */
  private async openPath(index: number, inputHash: string | undefined): Promise<PathRecord> {
    const { paths, childContexts } = this.run;
    const place = {
      callId: this.callIds[index],
      id: paths[index].id,
      graph: this.graph,
      parallel: this.step.id,
      dependsOn: (this.step._dependsOn?.[index] ?? []).map((dependency) => paths[dependency].id),
      index,
    };
    const fresh: PathRecord = {
      ...place,
      ...(inputHash !== undefined && {
        inputHash,
      }),
      nonce: crypto.randomUUID(),
      attempt: 1,
      state: 'pending',
    };
    const opened = await this.holds.paths.change(this.executionId, place.callId, (record) => {
      if (!record || record.id !== place.id || record.inputHash !== inputHash) {
        return fresh;
      }
      const next = {
        ...withoutNews(record),
        ...place,
      };
      return JSON.stringify(next) === JSON.stringify(record) ? undefined : next;
    });
    // A cassette holds what was decided, and replays it without asking again.
    const replayed = childContexts[index].cassetteTainted
      ? undefined
      : this.run.cassette?.recorded?.decided?.[index];
    return {
      ...(opened ?? fresh),
      ...replayed,
    };
  }

  /** How a decision ended the path, or `undefined` when it has to run, runs or waits. */
  private outcomeOf(index: number, record: PathRecord): PathOutcome<O> | undefined {
    if (record.state === 'done' && record.hasOutput) {
      this.run.cassette?.noteDecided(index, {
        state: 'done',
        hasOutput: true,
        output: record.output,
      });
      return {
        status: 'fulfilled',
        value: this.givenOutput(index, record.output),
      };
    }
    if (record.state === 'withdrawn') {
      this.run.cassette?.noteDecided(index, {
        state: 'withdrawn',
      });
      return {
        status: 'withdrawn',
      };
    }
    return record.state === 'failed'
      ? {
          status: 'rejected',
          reason: failureOf(record),
        }
      : undefined;
  }

  /** The output a person gave a path, which its document reads like one the path made itself. */
  private givenOutput(index: number, output: unknown): O {
    const value = frameworkCast<O>(this.step._givenOutput?.(output) ?? output);
    const path = this.run.paths[index];
    const scope = recordedScopeOf(path);
    if (scope) {
      recordStepOutput(
        frameworkCast<Context>(this.run.ctx),
        {
          scope,
          id: path.id,
        },
        value,
      );
    }
    return value;
  }

  private read(index: number): Promise<PathRecord> {
    return this.transition(index, () => undefined);
  }

  /**
   * Changes the path's record as the turn's writer.
   *
   * @throws NoeticError `cancelled` when the record is gone, as after the turn was aborted.
   */
  private transition(index: number, change: Transition): Promise<PathRecord> {
    return this.stored(async () => {
      const record = await this.holds.paths.change(
        this.executionId,
        this.callIds[index],
        (current) => current && change(current),
      );
      if (!record) {
        throw new NoeticErrorImpl({
          kind: 'cancelled',
          reason: `inParallel '${this.step.id}' is no longer open`,
        });
      }
      return record;
    });
  }

  /** The step's own failure, for storage that failed under it. */
  private stepFailure(error: unknown): NoeticErrorImpl {
    return isNoeticError(error) ? error : new NoeticErrorImpl(toNoeticError(error, this.step.id));
  }

  private stored<T>(work: () => Promise<T>): Promise<T> {
    return underLease(this.run, work);
  }

  private assertRunning(index: number): void {
    assertParentRunning(frameworkCast<Context>(this.run.childContexts[index]));
  }

  //#endregion
}

//#endregion
