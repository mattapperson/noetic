/**
 * Runs the paths of an `inParallel` with `onFailure: 'hold'` (spec 03 § Open Graphs): a path
 * that fails waits for a person instead of ending its dependents, and a path that has not
 * started can be settled from outside. Every path's state is in its record
 * (`runtime/path-records`), so a decision counts whichever process takes it, whether the
 * turn is running, coming to rest or parked.
 */

import type { Context, Step, StepInParallelSettle, StorageGuard } from '@noetic-tools/types';
import { frameworkCast, isNoeticError, NoeticErrorImpl } from '@noetic-tools/types';
import { recordedScopeOf, recordStepOutput } from '../expression/step-outputs';
import type { ContextImpl } from '../runtime/context-impl';
import { isBeneath } from '../runtime/durable/parking';
import { hashStepInput } from '../runtime/durable/step-ledger';
import type { GraphPlace, GraphRecord } from '../runtime/graph-records';
import { isOfEarlier } from '../runtime/graph-records';
import type { HeldCalls, HoldHost, MayWrite } from '../runtime/held-calls';
import {
  announcerOf,
  forgetSentWithin,
  HELD_POLL_MS,
  heldCallsOf,
  heldScopeOf,
  mayWriteHolds,
} from '../runtime/held-calls';
import type { PathRecord } from '../runtime/path-records';
import { givenTo, heldCallOf, withoutNews } from '../runtime/path-records';
import { harnessInternal } from '../util/harness-internals';
import { releasePathLeases } from './connection-steps';
import type { PathRun } from './parallel-run';
import { assertParentRunning, underLease } from './parallel-run';
import { decodeError, encodeError } from './path-failures';
import { dropPending, renewPath } from './path-renewal';
import type { PathOutcome, PathSlot, ScheduleControl } from './path-schedule';
import { needsPerson, refusedEntryIn, runStopIn, toNoeticError } from './turn-ending';

/** @internal Says why nobody could add to the open graph `parallel` of the turn on `ctx`. */
export type OpenGraphCheck = (ctx: Context, parallel: string) => Error | undefined;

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
  const { output: _output, hasOutput: _hasOutput, ...rest } = withoutNews(record);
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

/** The path waits for a decision on `error`, unless it has the output that was kept for that. */
function hold(error: NoeticErrorImpl): Transition {
  return (record) => {
    if (record.hasOutput) {
      return {
        ...withoutNews(record),
        state: 'done',
      };
    }
    // The last decision was on an earlier failure.
    const { decided: _decided, ...rest } = record;
    return {
      ...rest,
      given: givenTo(record),
      state: 'held',
      error: {
        kind: error.noeticError.kind,
        message: error.message,
      },
      about:
        error.noeticError.kind === 'connection_outcome_unknown' ? error.noeticError.key : undefined,
      failure: encodeError(error),
    };
  };
}

/** The path failed. One that its record says ended meanwhile, or never ran, is left as it is. */
function fail(error: NoeticErrorImpl): Transition {
  return (record) => (record.state === 'running' ? hold(error)(record) : undefined);
}

/** The path is held again before it ran: another effect of it is as uncertain as the one just allowed. */
function askNext(question: NoeticErrorImpl): Transition {
  return (record) => (runsAgain(record) ? hold(question)(record) : claim(record));
}

/** The path as new, for another input of the graph. */
function startedOver(
  record: PathRecord,
  inputHash: string | undefined,
  writerTerm: number | undefined,
): PathRecord {
  const { callId, id, graph, graphNonce, parallel, dependsOn, gone, node, index, addedRevision } =
    record;
  const given = givenTo(record);
  const bornTerm = Math.max(record.bornTerm ?? 0, writerTerm ?? 0);
  return {
    callId,
    id,
    graph,
    ...(graphNonce !== undefined && {
      graphNonce,
    }),
    parallel,
    dependsOn,
    ...(gone && {
      gone,
    }),
    ...(given && {
      given,
    }),
    node,
    index,
    ...(addedRevision !== undefined && {
      addedRevision,
    }),
    ...(bornTerm > 0 && {
      bornTerm,
    }),
    ...(inputHash !== undefined && {
      inputHash,
    }),
    nonce: crypto.randomUUID(),
    attempt: 1,
    state: 'pending',
  };
}

/** The dependencies whose outputs an added path is given, or `undefined` when it declares none. */
function givenDependencies({ node, dependsOn, gone }: PathRecord): string[] | undefined {
  const isDependent =
    typeof node === 'object' && node !== null ? 'dependsOn' in node : dependsOn.length > 0;
  return isDependent ? dependsOn.filter((id) => !gone?.includes(id)) : undefined;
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
  private readonly threadId: string | undefined;
  private readonly graph: string;
  /** Per path, its record's `callId`: its place in the execution, which no other path has. */
  private readonly callIds: string[];
  /** How many of them the flow has itself: those it was given since come after. */
  private readonly declared: number;
  /** Dropped paths of the flow that had completed: what depends on one goes on without its output. */
  private readonly gone = new Set<number>();
  /** Paths held here, and what to call once one no longer is. */
  private readonly waiters = new Map<number, (record: PathRecord) => void>();
  private readonly watching = new AbortController();
  private control: ScheduleControl<O> | undefined;
  /** Whether paths may still be added: `open` on the node, and nobody has closed the graph. */
  private isGrowing: boolean;
  /** Ends the wait for more paths, during which the turn may park. */
  private stopWaiting: () => void = () => {};
  /** The indices of the paths that were dropped after they ended. */
  readonly dropped = new Set<number>();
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
    this.isGrowing = step._openPath !== undefined;
    this.holds = heldCallsOf(ctx.harness);
    this.executionId = heldScopeOf(ctx);
    const host: HoldHost = ctx.harness;
    this.threadId = host.heldThreadOf?.(frameworkCast<Context>(ctx));
    this.graph = ctx.currentPath();
    this.callIds = run.childContexts.map((child) => child.currentPath());
    this.declared = this.callIds.length;
    this.outcomes = new Array<PathOutcome<O> | undefined>(run.paths.length);
  }

  /** Finds the graph's records, or makes them, and starts listening for decisions. */
  async open(): Promise<void> {
    if (this.isGrowing) {
      this.assertReachable();
    }
    this.ctx.ledger?.keepResultsOf(this.callIds);
    await this.openPaths().catch((error: unknown) => {
      throw this.stepFailure(error);
    });
    void this.watch();
  }

  private get ctx(): ContextImpl {
    return frameworkCast<ContextImpl>(this.run.ctx);
  }

  /** @throws NoeticConfigError when nobody could add to the graph, or close it. */
  private assertReachable(): void {
    const check = harnessInternal<OpenGraphCheck>(this.ctx.harness, 'openGraphProblem');
    const problem = check?.(frameworkCast<Context>(this.ctx), this.step.id);
    if (problem) {
      throw problem;
    }
  }

  private get place(): GraphPlace {
    return {
      executionId: this.executionId,
      graph: this.graph,
    };
  }

  private openPaths(): Promise<void> {
    const inputHash = hashStepInput(this.run.input);
    return this.stored(async () => {
      if (this.step._openPath) {
        await this.noteDropped();
      }
      // The records of paths this flow does not have stay as they are. Nobody can tell which of
      // two flows is newer, and an older one must not cost the paths that were added since.
      const records = await Promise.all(
        this.callIds.map((_callId, index) =>
          this.dropped.has(index) ? undefined : this.openPath(index, inputHash),
        ),
      );
      for (const [index, record] of records.entries()) {
        if (record) {
          this.noteOpened(index, record);
        }
      }
      if (this.step._openPath) {
        // Last: once the graph has a record, paths may be added beside those it lists.
        const graph = await this.holds.graphs.open(
          this.executionId,
          {
            graph: this.graph,
            parallel: this.step.id,
            inputHash,
            next: this.callIds.length,
            declared: this.callIds.slice(0, this.declared),
            ...this.owner,
          },
          this.mayWrite,
          this.writeGuard,
        );
        await this.adopt(await this.records(), graph);
        this.isGrowing = !graph.closed;
        if (!graph.isNews && !graph.leftovers?.length) {
          await this.compactRetention();
        }
      }
    });
  }

  private noteOpened(index: number, record: PathRecord): void {
    this.outcomes[index] = this.outcomeOf(index, record);
    if (record.state !== 'pending' && record.state !== 'skipped') {
      this.started.push(index);
    }
  }

  /** Stops listening. The records stay: a run that comes back to this graph goes by them. */
  stop(): void {
    this.watching.abort();
    this.ctx.abortSignal.removeEventListener('abort', this.end);
    this.stopWaiting();
  }

  /** Takes no more paths in this run, which is ending. */
  readonly end = (): void => {
    this.isGrowing = false;
    this.stopWaiting();
    this.control?.look();
  };

  /**
   * Forgets the graph's paths and what was open beneath them, also of paths this flow does not
   * have: its result is kept, or lost for good.
   */
  async forget(): Promise<void> {
    const within = (graph: string): boolean => graph === this.graph || isBeneath(graph, this.graph);
    const graphs = await this.holds.graphs.recordsOf(this.executionId, within);
    const records = await this.holds.paths.list(this.executionId);
    // After the reads: what they found is this turn's own, and nothing else goes.
    await this.ctx.ledger?.verifyHeld();
    await this.holds.dropPaths(
      this.executionId,
      records.filter(({ graph }) => within(graph)),
      this.mayWrite,
    );
    await this.holds.graphs.forget(this.executionId, graphs, this.mayWrite);
    await this.holds.dropWithin(this.executionId, this.graph, this.mayWrite);
    await dropPending(this.ctx, [
      this.graph,
    ]);
  }

  /**
   * The graph was cancelled for a sibling's failure, and what encloses it may run it again:
   * no path waits for a person meanwhile, and what was decided stays.
   */
  async giveUp(): Promise<void> {
    const records = await Promise.all(
      (await this.records()).map(({ callId }) =>
        this.changePath(callId, (current) => current && keepDecided(current)),
      ),
    );
    const declared = new Set(this.callIds.slice(0, this.declared));
    await this.holds.dropPaths(
      this.executionId,
      records.flatMap((record) =>
        // One that was added, or that only an earlier release declared, is not in this document:
        // its record is all there is of it.
        record?.state === 'skipped' && record.node === undefined && declared.has(record.callId)
          ? [
              record,
            ]
          : [],
      ),
      this.mayWrite,
    );
  }

  /** How the graph is run by `runPaths`. */
  readonly schedule = {
    attach: (control: ScheduleControl<O>): void => {
      this.control = control;
      if (this.isGrowing) {
        this.waitForMore();
      }
      this.holds.notify(this.executionId);
    },
    isGrowing: (): boolean => this.isGrowing,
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
   * While paths may be added the step waits, beside whatever its paths do: with nothing else
   * running the turn may park, with no time to wake at.
   */
  private waitForMore(): void {
    const { abortSignal, ledger } = this.ctx;
    const place = `${this.graph}/more`;
    const leave = ledger?.parking.enter(place);
    const stopWaiting = ledger?.parking.wait(place, Number.POSITIVE_INFINITY);
    this.stopWaiting = () => {
      this.stopWaiting = () => {};
      stopWaiting?.();
      leave?.();
    };
    abortSignal.addEventListener('abort', this.end, {
      once: true,
    });
    if (abortSignal.aborted) {
      this.end();
    }
  }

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

  /**
   * False for an error that ends the turn and no person can put right, for one a cassette replays, and
   * once the code around the graph failed: no decision could reach it.
   */
  private mayHold(index: number, error: unknown): boolean {
    const { cassette, childContexts } = this.run;
    const child = childContexts[index];
    const isReplayed = cassette?.recorded?.outcomes[index] === 'rejected' && !child.cassetteTainted;
    const ending = runStopIn(error, frameworkCast<Context>(child));
    return !isReplayed && !child.aborted && !child.isLeftBehind && (!ending || needsPerson(ending));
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
      this.announce(index, record);
      this.holds.notify(this.executionId);
      if (abortSignal.aborted) {
        return undefined;
      }
      return await this.run.holds.waiting(index, () => decided, true);
    } finally {
      this.waiters.delete(index);
      abortSignal.removeEventListener('abort', abort);
    }
  }

  private announce(index: number, record: PathRecord): void {
    const child = this.run.childContexts[index];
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
        await this.holds.forgetDenials(
          this.executionId,
          [
            this.callIds[index],
          ],
          this.mayWrite,
        );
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

  /**
   * Hands each new decision to the path it is for, if that path is held or has not started,
   * and takes up what was changed about the graph itself.
   */
  private async takeDecisions(): Promise<void> {
    if (!this.control || !(await this.hasNews())) {
      return;
    }
    // The turn must not come to rest between a decision taken and the paths it starts.
    const release = this.ctx.ledger?.parking.enter(undefined);
    try {
      await this.takeChanges();
      for (const record of (await this.records()).filter(({ isNews }) => isNews)) {
        // At rest already: the decision stays news, which wakes the turn.
        if (this.isAtRest()) {
          return;
        }
        const index = this.activeIndexOf(record.callId);
        if (index !== -1) {
          // Delivered first: a write that fails here must not cost the decision.
          this.deliver(index, record);
          await this.transition(index, acknowledge);
        }
      }
    } finally {
      release?.();
    }
  }

  /** Index of the active (non-dropped) path with `callId`, or `-1` when none is active. */
  private activeIndexOf(callId: string): number {
    for (let i = this.callIds.length - 1; i >= 0; i -= 1) {
      if (this.callIds[i] === callId && !this.dropped.has(i)) {
        return i;
      }
    }
    return -1;
  }

  private isAtRest(): boolean {
    return this.ctx.aborted || this.watching.signal.aborted || this.isClosing;
  }

  /** Takes up the paths that were added, those that were dropped, and that the graph was closed. */
  private async takeChanges(): Promise<void> {
    if (!this.step._openPath) {
      return;
    }
    // Read before the paths: those it knows of are all there by then.
    const graph = await this.holds.graphs.current(this.executionId, this.graph);
    const records = await this.records();
    if (!graph || this.isAtRest()) {
      return;
    }
    await this.stored(() => this.adopt(records, graph));
    if (graph.closed && this.isGrowing) {
      this.end();
    }
    await this.stored(() =>
      this.holds.graphs.acknowledge(this.executionId, graph, this.mayWrite, this.writeGuard),
    );
    await this.compactRetention();
  }

  /** Runs bounded background compaction when the open graph node declares a retention policy. */
  private async compactRetention(): Promise<void> {
    const retention = this.step._openRetention;
    if (!retention || !this.step._openPath || this.isAtRest()) {
      return;
    }
    await this.stored(() =>
      this.holds.graphs.compactByRetention(this.place, retention, this.ctx.ledger?.writerTerm),
    );
  }

  /** Brings the run's paths in line with the graph's `records`, and deletes what dropped ones left. */
  private async adopt(records: ReadonlyArray<PathRecord>, graph: GraphRecord): Promise<void> {
    const compactedRevision = graph.compactedRevision ?? 0;
    const ghosts: Array<{
      readonly callId: string;
      readonly nonce: string;
    }> = [];
    const liveRecords: PathRecord[] = [];
    for (const record of records) {
      if (isOfEarlier(graph, record)) {
        continue;
      }
      if (record.addedRevision !== undefined && record.addedRevision <= compactedRevision) {
        ghosts.push({
          callId: record.callId,
          nonce: record.nonce,
        });
        continue;
      }
      liveRecords.push(record);
    }
    if (ghosts.length > 0) {
      await this.holds.graphs.deleteCompactedGhosts(
        this.executionId,
        graph,
        ghosts,
        this.mayWrite,
        this.deleteGuard,
      );
    }
    await this.adoptAdded(liveRecords, graph);
    const { leftovers = [] } = graph;
    if (leftovers.length === 0) {
      return;
    }
    for (const callId of leftovers) {
      this.leaveOut(this.activeIndexOf(callId));
    }
    // Drop any live nested `inParallel(onFailure: 'hold')` paths strictly beneath dropped `leftovers`
    // (e.g., settled paths retained by `giveUp()` before the outer path was dropped).
    const nestedLive = (await this.holds.paths.list(this.executionId)).filter((path) =>
      leftovers.some((callId) => isBeneath(path.callId, callId)),
    );
    if (nestedLive.length > 0) {
      await this.holds.dropPaths(this.executionId, nestedLive, this.mayWrite);
    }
    // Again: a run that was just opening the path may have made its record anew.
    await this.holds.graphs.clearPaths(
      this.executionId,
      graph,
      leftovers.map((callId) => ({
        callId,
        nonce: graph.leftoverNonces?.[callId],
      })),
      this.mayWrite,
    );
    await this.holds.graphs.deleteClearedPaths(
      this.executionId,
      graph,
      leftovers,
      this.mayWrite,
      this.deleteGuard,
    );
    await this.holds.forgetDenials(this.executionId, leftovers, this.mayWrite);
    await dropPending(this.ctx, leftovers);
    for (const callId of leftovers) {
      forgetSentWithin(frameworkCast<Context>(this.ctx), callId);
      await this.ctx.ledger?.forgetWithin(callId);
    }
  }

  /** Takes up the added paths, and starts them: what fails later must not cost them that. */
  private async adoptAdded(records: ReadonlyArray<PathRecord>, graph: GraphRecord): Promise<void> {
    // One from `next` on is of an addition made since `graph` was read, and may be there without
    // the others of its item.
    const unknown = records.filter(
      ({ node, callId, index }) =>
        node !== undefined && index < graph.next && this.activeIndexOf(callId) === -1,
    );
    if (unknown.length === 0) {
      return;
    }
    // A process that was slow to add a path may have done so after the path ran and was dropped.
    const dropped = await this.holds.graphs.droppedAmong(
      this.place,
      unknown.map(({ callId }) => callId),
    );
    const droppedGhosts = unknown.filter(({ callId }) => dropped.has(callId));
    if (droppedGhosts.length > 0) {
      await this.holds.graphs.clearPaths(
        this.executionId,
        graph,
        droppedGhosts.map(({ callId, nonce }) => ({
          callId,
          nonce,
        })),
        this.mayWrite,
      );
      await this.holds.graphs.deleteClearedPaths(
        this.executionId,
        graph,
        droppedGhosts.map(({ callId }) => callId),
        this.mayWrite,
        this.deleteGuard,
      );
    }
    const inputHash = hashStepInput(this.run.input);
    const added: PathRecord[] = [];
    for (const record of this.withMissing(
      unknown.filter(({ callId }) => !dropped.has(callId)),
      records,
    )) {
      added.push(await this.openAdded(record, inputHash));
    }
    this.ctx.ledger?.keepResultsOf(added.map(({ callId }) => callId));
    const first = this.run.addPaths(
      added.map((record) => ({
        step: this.stepOf(record),
        dependsOn: givenDependencies(record),
      })),
    );
    this.callIds.push(...added.map(({ callId }) => callId));
    this.outcomes.length = this.callIds.length;
    for (const [offset, record] of added.entries()) {
      this.noteOpened(first + offset, record);
    }
    this.control?.add(first);
  }

  /**
   * `added`, and each path they depend on that an earlier release declared and this one does not:
   * its result still counts, and without one a person has to decide on it.
   */
  private withMissing(
    added: ReadonlyArray<PathRecord>,
    records: ReadonlyArray<PathRecord>,
  ): PathRecord[] {
    const missing = new Map(
      records
        .filter(({ callId }) => this.activeIndexOf(callId) === -1)
        .map((record) => [
          record.id,
          record,
        ]),
    );
    const all = new Set(added);
    // Those that are added on the way are gone through as well.
    for (const { dependsOn, gone } of all) {
      for (const id of dependsOn) {
        if (gone?.includes(id)) {
          continue;
        }
        const record = missing.get(id);
        if (record) {
          all.add(record);
        }
      }
    }
    return [
      ...all,
    ];
  }

  /** An added path's record: as an earlier run left it for the same input, but open again, or started over. */
  private async openAdded(record: PathRecord, inputHash: string | undefined): Promise<PathRecord> {
    const opened = await this.changePath(record.callId, (current) =>
      current && current.inputHash !== inputHash
        ? startedOver(current, inputHash, this.ctx.ledger?.writerTerm)
        : current && (reopen(current) ?? current),
    );
    return opened ?? record;
  }

  /**
   * The step of an added path. One this release cannot make fails, which holds the path, but one
   * that finished has its result all the same.
   */
  private stepOf({ callId, id, node, state }: PathRecord): Step<TContext, I, O> {
    const step = this.step._openPath?.({
      id,
      node,
      result: () => (state === 'done' ? this.ctx.ledger?.resultOf(callId) : undefined),
    });
    if (!step) {
      throw new Error(`Path '${id}' was added to inParallel '${this.step.id}', which is not open.`);
    }
    return step;
  }

  /** Notes which of the flow's own paths were dropped by an earlier run. */
  private async noteDropped(): Promise<void> {
    if (this.callIds.length === 0) {
      return;
    }
    const dropped = await this.holds.graphs.droppedAmong(this.place, this.callIds);
    for (const [index, callId] of this.callIds.entries()) {
      const path = dropped.get(callId);
      if (path) {
        this.leaveOut(index);
        if (path.isDone) {
          this.gone.add(index);
        }
      }
    }
    const { dependsOn } = this.run;
    for (const [index, dependencies] of (dependsOn ?? []).entries()) {
      if (dependsOn && dependencies?.some((dependency) => this.gone.has(dependency))) {
        dependsOn[index] = dependencies.filter((dependency) => !this.gone.has(dependency));
      }
    }
  }

  /** The path was dropped: nothing depends on it, and the graph's result is without it. */
  private leaveOut(index: number): void {
    if (index === -1) {
      return;
    }
    this.dropped.add(index);
    const outcome: PathOutcome<O> = {
      status: 'withdrawn',
    };
    if (!this.control?.settle(index, outcome)) {
      this.outcomes[index] ??= outcome;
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
      this.control?.settle(index, outcome);
    }
  }

  private async hasNews(): Promise<boolean> {
    if (this.step._openPath && (await this.holds.graphs.isChanged(this.executionId, this.graph))) {
      return true;
    }
    // A decision on a path this flow does not have is for a run on one that does.
    return (await this.records()).some(
      ({ isNews, callId }) => isNews && this.activeIndexOf(callId) !== -1,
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
    if (this.ctx.aborted || this.run.childContexts.some((child) => child.aborted)) {
      return late;
    }
    for (const index of waiting) {
      const record = await this.changeWaiting(index, skip);
      const outcome = record && this.outcomeOf(index, record);
      if (outcome) {
        late.set(index, outcome);
      }
    }
    if (late.size > 0) {
      for (const index of waiting) {
        await this.changeWaiting(index, reopen);
      }
    }
    return late;
  }

  /** `transition` of a path that is behind an ended one: it may have been dropped just now. */
  private async changeWaiting(index: number, change: Transition): Promise<PathRecord | undefined> {
    try {
      return await this.transition(index, change);
    } catch (error) {
      const callId = this.callIds[index];
      if (!this.step._openPath || !(await this.holds.graphs.dropped(this.place, callId))) {
        throw error;
      }
      this.dropped.add(index);
      return undefined;
    }
  }

  //#endregion

  //#region Records

  /** The path's record: the one an earlier run left for the same input, or a new one. */
  private async openPath(index: number, inputHash: string | undefined): Promise<PathRecord> {
    const { paths, childContexts } = this.run;
    const dependencies = this.step._dependsOn?.[index] ?? [];
    const idsOf = (of: ReadonlyArray<number>): string[] => of.map((path) => paths[path].id);
    const gone = idsOf(dependencies.filter((dependency) => this.gone.has(dependency)));
    const place = {
      callId: this.callIds[index],
      id: paths[index].id,
      graph: this.graph,
      parallel: this.step.id,
      dependsOn: idsOf(dependencies),
      ...(gone.length > 0 && {
        gone,
      }),
      index,
    };
    const writerTerm = this.ctx.ledger?.writerTerm;
    const fresh: PathRecord = {
      ...place,
      ...(inputHash !== undefined && {
        inputHash,
      }),
      ...(writerTerm !== undefined && {
        bornTerm: writerTerm,
      }),
      nonce: crypto.randomUUID(),
      attempt: 1,
      state: 'pending',
    };
    const opened = await this.changePath(
      place.callId,
      (record) => {
        if (!record || record.id !== place.id || record.inputHash !== inputHash) {
          return fresh;
        }
        // The flow has it, whichever record of the graph it was added to.
        const { graphNonce: _graphNonce, ...own } = withoutNews(record);
        return {
          ...own,
          ...place,
        };
      },
      this.step._openPath
        ? async (record) => {
            if (record !== undefined) {
              return true;
            }
            const fenced = await this.holds.graphs.fencedTermOf(this.place);
            return (
              fenced === 0 ||
              this.mayWrite({
                compactedTerm: fenced,
              })
            );
          }
        : undefined,
    );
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

  /**
   * Changes the path's record as the turn's writer.
   *
   * @throws NoeticError `cancelled` when the record is gone, as after the turn was aborted.
   */
  private transition(index: number, change: Transition): Promise<PathRecord> {
    return this.stored(async () => {
      const record = await this.changePath(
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

  /**
   * `PathRecords.change` as the turn's writer. What it writes bears the term of its lease, and so
   * does each record as it opens the graph: a write that an earlier holder still has under way then
   * finds another record than the one it read, and leaves it alone.
   */
  private changePath(
    callId: string,
    change: (record: PathRecord | undefined) => PathRecord | undefined,
    verify?: (record: PathRecord | undefined, changed: PathRecord) => Promise<boolean>,
  ): Promise<PathRecord | undefined> {
    return this.holds.paths.change(
      this.executionId,
      callId,
      (record) => {
        const changed = this.mayWrite(record) ? change(record) : undefined;
        const next = changed && {
          ...changed,
          ...this.owner,
        };
        return JSON.stringify(next) === JSON.stringify(record) ? undefined : next;
      },
      this.writeGuard,
      verify,
    );
  }

  /** Atomic lease guard for `swapGuarded` storage, preventing stale-term resurrection. */
  private get writeGuard(): StorageGuard | undefined {
    return this.ctx.ledger?.checkpointGuard();
  }

  /** Atomic lease guard for `deleteIf` storage (including SQLite, FileStorage, and D1). */
  private get deleteGuard(): StorageGuard | undefined {
    return this.ctx.ledger?.deleteGuard();
  }

  /** The step's own failure, for storage that failed under it. */
  private stepFailure(error: unknown): NoeticErrorImpl {
    return isNoeticError(error) ? error : new NoeticErrorImpl(toNoeticError(error, this.step.id));
  }

  private readonly mayWrite: MayWrite = (found) =>
    mayWriteHolds(frameworkCast<Context>(this.ctx), found);

  /** The term of the lease that the turn runs under, if it runs under one, and its thread, if any. */
  private get owner(): Pick<PathRecord, 'term' | 'threadId'> {
    const term = this.ctx.ledger?.writerTerm;
    return {
      ...(term !== undefined && {
        term,
      }),
      ...(this.threadId !== undefined && {
        threadId: this.threadId,
      }),
    };
  }

  private stored<T>(work: () => Promise<T>): Promise<T> {
    return underLease(this.run, work);
  }

  private assertRunning(index: number): void {
    const child = this.run.childContexts[index];
    assertParentRunning(frameworkCast<Context>(child));
    child.assertNotLeft();
  }

  //#endregion
}

//#endregion
