/** The root executions a harness runs: what each needs before its first step, and what ends with it. */

import type {
  AgentHarnessContract,
  Context,
  ContextData,
  Step,
  Steps,
  StorageAdapter,
  Tool,
} from '@noetic-tools/types';
import { frameworkCast } from '@noetic-tools/types';
import { turnEndingIn } from '../interpreter/turn-ending';
import { realHarnessOf } from '../util/harness-internals';
import type { CassetteCloseHost, PendingRoot } from './cassette-close';
import { drainCassetteForClose } from './cassette-close';
import type { ConnectionGate } from './connection-gate';
import { execute, isRootRunning, toStep } from './deps/interpreter';
import type { CassetteManager, ChannelStore } from './deps/runtime';
import { ContextImpl, collectContextTree, laneBase, liveRootOf } from './deps/runtime';
import type { DurableRunsHost } from './durable-runs';
import { DurableRuns } from './durable-runs';
import { unknownFlowParam } from './flow-version';
import { openGraphRefusal } from './graph-changes';
import type { HarnessLayers } from './harness-layers';
import { closeRunAgents, dropRunQuestions } from './harness-lifetime';
import type { LlmGateway } from './llm-client';
import { RootCassetteTurn } from './root-cassette-turn';
import { RunTools } from './run-tools';

//#region Types

/** A root context with a `run()` in flight. */
export interface LiveRoot {
  ctx: Context;
  /** How many runs on it are nested in each other — see `executeClosingChannels`. */
  depth: number;
  /** Epoch ms the outermost run began. */
  startedAt: number;
  /** Whether any run on this root threw, so the run's start stays the resume point. */
  failed: boolean;
  /** Settles once the outermost run has rebuilt the context and fixed its start. */
  ready: Promise<void>;
}

export interface RootRunsOptions {
  readonly harness: DurableRunsHost['harness'] &
    AgentHarnessContract & {
      readonly channelStore: ChannelStore;
      readonly cassetteManager?: CassetteManager;
      start(): Promise<void>;
    };
  /** The harness's own flow, whose connection needs were registered when it was built. */
  readonly agentGraph: Step<ContextData, string, string> | undefined;
  readonly storage: StorageAdapter | undefined;
  readonly llm: LlmGateway;
  readonly layers: HarnessLayers;
  readonly connections: ConnectionGate;
  /** Harness-wide tools, offered on every run. */
  readonly harnessTools: ReadonlyArray<Tool>;
  /** Whether `execute()` threads, and so their turns, are kept in storage. */
  storesTurns(): boolean;
  /** Whether `execute()` turns run under a lease. */
  leasesTurns(): boolean;
  /** Wait for what a run streamed to be saved. Never rejects. */
  saveOutput(threadId: string): Promise<void>;
  /** A root run on the thread ended. */
  runEnded(threadId: string): void;
  /** `ctx`'s execution was cancelled: drop the parked turn it was, if any. */
  finishCancelledPark(ctx: Context): Promise<void>;
}

interface RootRun {
  ctx: Context;
  /** It is the run of a session's turn. */
  isTurn?: true;
  /** Whether a thread record keeps this run's turn. */
  storedTurn?: boolean;
}

//#endregion

//#region Public API

export class RootRuns {
  readonly tools: RunTools;
  readonly durable: DurableRuns;
  readonly #options: RootRunsOptions;
  /**
   * Root contexts with a `run()` in flight, keyed by id, with their
   * re-entrant run depth — see `executeClosingChannels`.
   */
  readonly #live = new Map<string, LiveRoot>();
  /**
   * In-flight cassette root `run()`s, each under the promise that resolves once
   * its `finally` has run. A `nested` one runs inside a tool of another turn,
   * which owns what it records.
   */
  readonly #pending = new Map<Promise<void>, PendingRoot>();

  constructor(options: RootRunsOptions) {
    this.#options = options;
    this.tools = new RunTools(options);
    this.durable = new DurableRuns(options);
  }

  /** Every root context with a `run()` in flight, by execution id. */
  get live(): ReadonlyMap<string, LiveRoot> {
    return this.#live;
  }

  /** Wait until every in-flight cassette root run and session turn settles (spec 39). */
  settleForClose(
    host: Pick<CassetteCloseHost, 'manager' | 'interactive' | 'sessions'>,
  ): Promise<void> {
    return drainCassetteForClose({
      ...host,
      harness: this.#options.harness,
      pendingRoots: this.#pending,
    });
  }

  /** Why this harness cannot run `root`: no model provider for it, or a param the harness lacks. */
  refusalOf<I, O>(root: Step<ContextData, I, O>): Error | undefined {
    const { harness, llm } = this.#options;
    const refusal = openGraphRefusal(
      frameworkCast<Step>(root),
      harness.cassetteManager !== undefined,
    );
    if (refusal) {
      return refusal;
    }
    const missingModel = harness.cassetteManager ? undefined : llm.missingModelFor(root);
    return missingModel ?? this.unknownParamOf(root);
  }

  async run<I, O>(s: Steps<ContextData, I, O>, input: I, ctx: Context): Promise<O> {
    const root = toStep<ContextData, I, O>(s);
    if (ctx instanceof ContextImpl) {
      ctx.assertNotLeft();
    }
    // Called from inside a step that a bare `execute()` is running on this
    // root (a tool running a step on `toolCtx.ctx`): join that run. Treating
    // the context as a fresh root would initialize its layers mid-run and, on
    // return, close its channels and ACP sessions under the outer step.
    if (ctx.parent === null && !this.#live.has(ctx.id) && isRootRunning(ctx)) {
      return execute(root, input, ctx);
    }
    // Register as pending synchronously BEFORE `prepareRun` so `close()` called
    // on the same tick still waits for this root run to finish and commit.
    const settle = this.trackPending(ctx);
    let restore: (() => void) | undefined;
    try {
      await this.dropRerunsOnFailure(ctx, async () => {
        restore = await this.prepareRun(root, ctx);
      });
      return await this.executeClosingChannels(root, input, {
        ctx,
      });
    } finally {
      restore?.();
      settle?.();
    }
  }

  /**
   * Run a session turn's flow. The agent graph's connection needs were registered
   * when the harness was built; a flow rebuilt from a thread's stored source
   * (spec 23 § Versions) is negotiated here, as any other root is.
   */
  async runTurn(graph: Step<ContextData, string, string>, ctx: Context): Promise<string> {
    const { agentGraph, connections, layers, storesTurns } = this.#options;
    if (storesTurns()) {
      layers.namespaces.requireStorage(
        ctx instanceof ContextImpl && ctx.ledger?.writerTerm !== undefined,
        frameworkCast<Step>(graph),
      );
    }
    if (graph !== agentGraph) {
      connections.negotiateRoot(frameworkCast<Step>(graph));
    }
    // A turn resumed on its stored flow may read a param this harness no longer has.
    const unknownParam = this.unknownParamOf(graph);
    if (unknownParam) {
      throw unknownParam;
    }
    await this.dropRerunsOnFailure(ctx, () => layers.ensureInit(ctx));
    return this.executeClosingChannels(graph, '', {
      ctx,
      isTurn: true,
      storedTurn: storesTurns(),
    });
  }

  /** Abort `ctx`'s tree and tear its layers down. The abort happens before the first `await`. */
  async cancel(ctx: Context, reason: string | undefined): Promise<void> {
    if (ctx.aborted) {
      await this.saveCancellation(ctx);
      return;
    }
    // Snapshot the tree first: `abort()` cascades and clears each context's
    // child registry, so collecting afterwards would find nothing.
    const tree = collectContextTree(ctx);
    const saved = this.saveCancellation(ctx);
    ctx.abort(reason);
    try {
      if (saved) {
        await saved;
      }
    } finally {
      for (const node of tree.reverse()) {
        await this.#options.layers.teardownCancelled(node);
      }
      // Cancellation completes the root execution (spec 06 Lifecycle): close
      // its external channels so handles flip `closed` and streams end.
      if (ctx.parent === null) {
        this.#options.harness.channelStore.closeExecution(ctx.id);
      }
    }
  }

  /** Record that `ctx`'s execution was cancelled, so nothing resumes it. */
  saveCancellation(ctx: Context): Promise<void> | undefined {
    const { harness, finishCancelledPark } = this.#options;
    const scope = laneBase(ctx);
    if (scope instanceof ContextImpl && realHarnessOf(scope.harness) === harness) {
      if (scope.parent !== null) {
        return scope.ledger?.cancelSpawn(scope.dispatchPath());
      }
      return scope.ledger?.cancelSpawn()?.then(() => finishCancelledPark(scope));
    }
  }

  //#region Before the first step

  private unknownParamOf<I, O>(root: Step<ContextData, I, O>): Error | undefined {
    return unknownFlowParam(frameworkCast<Step>(root), this.#options.harness.config.params);
  }

  /** Count a cassette root run as in flight. Returns what marks it done. */
  private trackPending(ctx: Context): (() => void) | undefined {
    if (
      !this.#options.harness.cassetteManager ||
      ctx.parent !== null ||
      !(ctx instanceof ContextImpl) ||
      this.#live.has(ctx.id)
    ) {
      return undefined;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#pending.set(promise, {
      threadId: ctx.threadId,
      nested: ctx.cassetteCollector !== undefined,
    });
    void promise.finally(() => {
      this.#pending.delete(promise);
    });
    return resolve;
  }

  /**
   * Everything `run()` does before the root executes: fail fast on a missing
   * model provider, connect, negotiate the root, wire the tool pool and run the
   * layers' `init` hooks. Returns what puts the tool pool back when the run
   * attached connections into a pool it found already built.
   */
  private async prepareRun<I, O>(
    root: Step<ContextData, I, O>,
    ctx: Context,
  ): Promise<(() => void) | undefined> {
    const { connections, harness, layers } = this.#options;
    const refusal = this.refusalOf(root);
    if (refusal) {
      throw refusal;
    }
    await harness.start();
    connections.negotiateRoot(frameworkCast<Step>(root));
    // Populate the unified tool pool when an embedder drives a step directly on
    // a bare `createContext()` context (the turn pipeline does this per turn).
    // Without it, steps that resolve tools dynamically from `ctx.unifiedTools`
    // — and any sub-agents spawned from them — would see no tools.
    if (!ctx.unifiedTools) {
      await this.tools.setForRun(root, ctx);
    }
    const restore = ctx.unifiedTools
      ? await this.tools.attachGraph(frameworkCast<Step>(root), ctx)
      : undefined;
    // Hydrate/recall/persist context on the bare `run()` path too (issue #48):
    // configuring `context` + `storage` must "just work" without going through
    // `execute()`/`seedSessionHistory`. Idempotent — see `ensureInit`.
    await layers.ensureInit(ctx);
    return restore;
  }

  /**
   * Runs `prepare`, ending any rerun allowance `ctx` carries from its restore
   * when it throws: a run that fails before executing still ends the restore's
   * allowance, as one that executes does.
   */
  private async dropRerunsOnFailure(ctx: Context, prepare: () => Promise<void>): Promise<void> {
    const { connections } = this.#options;
    try {
      await prepare();
    } catch (error) {
      connections.dropReruns(ctx);
      if (ctx.parent === null && !this.#live.has(ctx.id)) {
        await connections.release(ctx.id);
      }
      throw error;
    }
  }

  //#endregion

  //#region The run

  /**
   * Run `execute`, closing the execution's external channels when the
   * OUTERMOST run on a root context finishes (spec 06 Lifecycle: handles flip
   * `closed`, channel streams end). Patterns re-enter `run()` with the same
   * root context (`ctx.harness.run(step, input, ctx)`), so a depth count —
   * not the return itself — marks root completion. Child-context runs never
   * close anything.
   */
  private async executeClosingChannels<I, O>(
    s: Step<ContextData, I, O>,
    input: I,
    run: RootRun,
  ): Promise<O> {
    const { ctx } = run;
    if (ctx.parent !== null) {
      return execute(s, input, ctx);
    }
    const live = this.liveFor(run);
    const entry = live ?? {
      ctx,
      depth: 0,
      startedAt: Date.now(),
      failed: false,
      ready: Promise.resolve(),
    };
    entry.depth += 1;
    this.#live.set(ctx.id, entry);

    let cassetteTurn: RootCassetteTurn | undefined;
    if (!live) {
      const opening = this.openCassetteTurn(ctx);
      if (opening) {
        cassetteTurn = await opening;
      }
      this.beginOutermost(entry, run);
    }
    try {
      await entry.ready;
      const result = await execute(s, input, ctx);
      if (cassetteTurn) {
        await cassetteTurn.commit();
      }
      return result;
    } catch (error) {
      entry.failed = true;
      const thrown = cassetteTurn ? cassetteTurn.fail(error) : error;
      if (ctx.aborted && ctx instanceof ContextImpl && !turnEndingIn(thrown)) {
        ctx.thrownOnceAborted = thrown;
      }
      throw thrown;
    } finally {
      entry.depth -= 1;
      if (entry.depth <= 0) {
        if (this.#live.get(ctx.id) === entry) {
          await this.endOutermost(entry, run);
        }
        cassetteTurn?.abandon();
      }
    }
  }

  /**
   * The run in flight that `run` is part of. A turn that comes back on a context of its own is not
   * part of the one that stopped, though work that it left may still go on: that is over with it.
   */
  private liveFor({ ctx, isTurn }: RootRun): LiveRoot | undefined {
    const live = this.#live.get(ctx.id);
    if (!live || !isTurn || liveRootOf(live.ctx) === liveRootOf(ctx)) {
      return live;
    }
    if (live.ctx instanceof ContextImpl) {
      live.ctx.endAttempt();
    }
    return undefined;
  }

  /** The cassette turn an outermost run records into, when it opens one of its own. */
  private openCassetteTurn(ctx: Context): Promise<RootCassetteTurn> | undefined {
    try {
      return RootCassetteTurn.open(this.#options.harness.cassetteManager, ctx)?.catch(
        (error: unknown) => {
          this.#live.delete(ctx.id);
          throw error;
        },
      );
    } catch (error) {
      this.#live.delete(ctx.id);
      throw error;
    }
  }

  private beginOutermost(entry: LiveRoot, { ctx, storedTurn }: RootRun): void {
    const { connections, harness, storage } = this.#options;
    if (ctx instanceof ContextImpl) {
      ctx.beginAttempt();
    }
    // A restored or sequentially re-run root context reuses its id — clear
    // any closure from a previous completion so its channels work again.
    harness.channelStore.openExecution(ctx.id);
    connections.grantReruns(ctx);
    entry.ready = this.durable
      .begin(ctx, storedTurn)
      .then(() => connections.reconcile(ctx, storage));
  }

  private async endOutermost(entry: LiveRoot, { ctx, storedTurn }: RootRun): Promise<void> {
    const { connections, harness, runEnded, saveOutput } = this.#options;
    this.#live.delete(ctx.id);
    harness.channelStore.closeExecution(ctx.id);
    await closeRunAgents(harness, ctx.id);
    if (ctx instanceof ContextImpl) {
      // After its agents are let go of: the calls that they wait for are for the next host.
      const asked = ctx.holdsOfRun();
      ctx.endAttempt();
      // A cassette keeps no ledger either, but its host may keep the questions.
      if (entry.failed && !ctx.ledger && !ctx.cassetteTurn) {
        await dropRunQuestions(harness, ctx.id, asked);
      }
    }
    if (entry.failed) {
      // A failed run keeps its pool leases, unrenewed, so a resume within the
      // reclaim window gets the same connections back and an abandoned one
      // frees them (spec 35 § Pools and leases).
      connections.orphanRun(ctx.id);
    } else {
      await connections.releaseRun(ctx.id);
      // A turn's ledger is still needed if the host goes away before the
      // thread record commits the answer. ThreadRecord.end clears it.
      if (!storedTurn) {
        await this.durable.end(ctx);
      }
    }
    // The turn's own connections end with it; a resume attaches them again.
    await connections.release(ctx.id);
    await saveOutput(ctx.threadId);
    runEnded(ctx.threadId);
  }

  //#endregion
}

//#endregion
