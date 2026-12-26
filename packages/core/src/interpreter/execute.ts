import type { AgentHooks, Context, ContextData, Step } from '@noetic-tools/types';
import {
  frameworkCast,
  isNoeticConfigError,
  isNoeticError,
  NoeticConfigError,
  NoeticErrorImpl,
} from '@noetic-tools/types';
import {
  loopRuns,
  recordedScopeOf,
  recordLoopRuns,
  recordStepOutput,
} from '../expression/step-outputs';
import type { EmitOption, EventSink } from '../runtime/broadcaster-utils';
import {
  emitFrameworkEvent,
  emitOn,
  getBroadcaster,
  shouldEmit,
} from '../runtime/broadcaster-utils';
import { ContextImpl } from '../runtime/context-impl';
import { drainsOf } from '../runtime/drain';
import { REPLAY_KEY_PREFIX } from '../runtime/durable/step-ledger';
import { allowCustomItems, beginEmitItems, emitStepItems } from './emit-items';
import { assertNamedRunning, primeNamedHistory, stageNamedStep } from './named-context';
import { keepStepAnswers } from './step-answers';
import { callOf, dispatchStepKind, executeLocally } from './step-kind-dispatch';
import type { ReplayedStep } from './step-recording';
import {
  openStepRecord,
  RecordedCleanups,
  recordToLedger,
  replayFromLedger,
  StepReceipt,
} from './step-recording';
import { dispatchWithRetry } from './step-retry';
import { isMutableContext } from './typeguards';
import { pinAroundStep, replayAroundStep } from './wait-around';

//#region Constants

const MAX_DEPTH = 64;

const CASSETTE_KEY_OWNING_KINDS = new Set<string>([
  'callModel',
  'decide',
  'extract',
  'invokeTool',
  'acp-agent',
  'call',
  'wait',
  'verify',
  'loop',
  'inParallel',
  'conditional',
]);

//#endregion

//#region Helpers

/**
 * Return the underlying `ContextImpl` when the context is one we produced
 * in-process. Out-of-process descendants reach us through the adapter
 * boundary and are not `ContextImpl` instances, so frontier bookkeeping is
 * a no-op for them.
 */
function asContextImpl(ctx: Context): ContextImpl | null {
  return ctx instanceof ContextImpl ? ctx : null;
}

/**
 * Resolve the per-step framework-event emit option. `callModel`, `decide`, and
 * the harness step kinds carry an `emit` field; every other kind defaults to
 * enabled.
 */
function resolveStepEmit<TContext, I, O>(step: Step<TContext, I, O>): EmitOption | undefined {
  if (step.kind === 'callModel' || step.kind === 'decide' || step.kind === 'acp-agent') {
    return step.emit;
  }
  return undefined;
}

/** The lifecycle events of one dispatch, which the step's `emit` option can filter. */
interface StepEvents {
  readonly broadcaster: EventSink | undefined;
  readonly agentName: string;
  /** Joins a decision completion to its step's lifecycle events. */
  readonly invocationId: string | undefined;
  emit(eventType: 'step_started' | 'step_completed'): void;
}

function stepEvents<TContext, I, O>(step: Step<TContext, I, O>, ctx: Context): StepEvents {
  const broadcaster = getBroadcaster(ctx);
  const agentName = ctx.harness.config.name;
  const invocationId = step.kind === 'decide' && broadcaster ? crypto.randomUUID() : undefined;
  const data = {
    stepId: step.id,
    kind: step.kind,
    ...(invocationId && {
      invocationId,
    }),
  };
  const emitOption = emitOn(resolveStepEmit(step), ctx);
  return {
    broadcaster,
    agentName,
    invocationId,
    emit: (eventType) => {
      if (shouldEmit(emitOption, eventType, data)) {
        emitFrameworkEvent({
          broadcaster,
          agentName,
          eventType,
          data,
        });
      }
    },
  };
}

/** @throws When the step may not start: spawned too deep, or its context was aborted. */
function assertCanStart(stepId: string, ctx: Context): void {
  // Depth guard — classified as step_failed (not budget_exceeded) because depth
  // is a structural safety limit, not a user-configurable budget field.
  if (ctx.depth >= MAX_DEPTH) {
    throw new NoeticErrorImpl({
      kind: 'step_failed',
      stepId,
      cause: new Error(`Maximum spawn depth ${MAX_DEPTH} exceeded (depth: ${ctx.depth})`),
      retriesExhausted: true,
    });
  }

  // Abort check
  if (ctx.aborted) {
    throw new NoeticErrorImpl({
      kind: 'cancelled',
      reason: ctx.abortReason ?? 'context aborted',
    });
  }
}

function countStep(ctx: Context): void {
  if (isMutableContext(ctx)) {
    ctx.stepCount = (ctx.stepCount || 0) + 1;
  }
}

/** @throws `NoeticConfigError` `CASSETTE_EMPTY_STEP_ID` for a step whose entries would have no path of their own. */
function assertCassetteId<TContext, I, O>(
  step: Step<TContext, I, O>,
  impl: ContextImpl | null,
): void {
  if (
    impl?.cassetteTurn &&
    !impl.cassetteCollector &&
    step.id.length === 0 &&
    CASSETTE_KEY_OWNING_KINDS.has(step.kind)
  ) {
    throw new NoeticConfigError({
      code: 'CASSETTE_EMPTY_STEP_ID',
      message: `Step kind '${step.kind}' requires a non-empty id in cassette mode.`,
      hint: 'Set a stable, non-empty `id` on this step so cassette entries have a unique path.',
    });
  }
}

/**
 * Pins the step to its slot while a durable wait runs its actions (see `pinAroundStep`).
 * Undefined, rather than a settled promise, when there is nothing to wait for.
 */
function pinToSlot(
  lane: ContextImpl | null,
  ledgerKey: string | undefined,
  kind: Step['kind'],
): Promise<void> | undefined {
  return lane ? pinAroundStep(lane, ledgerKey, kind) : undefined;
}

/**
 * @internal
 * Dispatch a step at the per-kind handler level without adapter routing.
 *
 * Used as the top-level `_localExecutor` for `StepRunCode` / `StepSpawn`
 * dispatches: the outer adapter call already recorded the request, so
 * running the handler directly avoids a re-entrant adapter round-trip
 * inside the same logical step. Nested step dispatches (e.g. `executeSpawn`
 * descending into `step.child`) still go through `execute()` and route
 * through the adapter as normal, so per-step overrides on descendants
 * continue to work.
 */
export async function executeNoAdapter<TContext, I, O>(
  step: Step<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
): Promise<O> {
  return executeLocally(step, input, ctx, (s, i, c) => execute(s, i, c));
}

/**
 * @internal
 * The ledger key this dispatch records and replays under, or undefined when the
 * step bypasses the ledger (spec 23a § Identity). A `durable: false` step and a
 * `schedule` (which never completes) are neither replayed nor recorded; the opt-out
 * covers this step only, so its children still resolve their own keys. A
 * `replayKey` replaces the positional path with `key:<key>`. A throwing `replayKey`
 * costs this dispatch its durability, not its run: the step executes unrecorded.
 */
export function resolveLedgerKey<TContext, I, O>(
  step: Step<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
): string | undefined {
  const impl = asContextImpl(frameworkCast<Context>(ctx));
  if (!impl?.ledger || step.id.length === 0) {
    return undefined;
  }
  if ((step.execution?.durable ?? step.durable) === false || step.kind === 'schedule') {
    return undefined;
  }
  const replay = step.execution?.replayKey ? step.execution : step;
  if (!replay.replayKey) {
    return impl.currentPath();
  }
  try {
    return `${REPLAY_KEY_PREFIX}${replay.replayKey(input, ctx)}`;
  } catch (error) {
    console.warn(
      `execute: replayKey for step "${step.id}" threw; running it without replay or recording:`,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

/**
 * Run one of the harness's step hooks (spec 08 § Step hooks). A hook that throws fails
 * the step it ran for: a Noetic error passes through as is, anything else becomes
 * `step_failed` with the hook's error as its cause.
 */
async function runStepHook(stepId: string, hook: () => Promise<void>): Promise<void> {
  try {
    await hook();
  } catch (error) {
    if (isNoeticError(error) || isNoeticConfigError(error)) {
      throw error;
    }
    throw new NoeticErrorImpl({
      kind: 'step_failed',
      stepId,
      cause:
        error instanceof Error
          ? error
          : new Error(String(error), {
              cause: error,
            }),
      retriesExhausted: false,
    });
  }
}

/** The step hooks a context's harness was configured with, when it has any. */
function stepHooksOf(ctx: Context): AgentHooks | undefined {
  const hooks = ctx.harness.config.hooks;
  return hooks?.beforeStep || hooks?.afterStep ? hooks : undefined;
}

function publishStepOutput<TContext, I, O>(
  step: Step<TContext, I, O>,
  ctx: Context,
  output: O,
): void {
  const scope = recordedScopeOf(step);
  if (scope) {
    recordStepOutput(
      ctx,
      {
        scope,
        id: step.id,
      },
      output,
    );
  }
}

/** Publishes a replayed step's output, and a loop's count of runs, for expressions to read. */
function publishReplay<TContext, I, O>(
  step: Step<TContext, I, O>,
  ctx: Context,
  replay: ReplayedStep<O>,
): void {
  publishStepOutput(step, ctx, replay.output);
  if (replay.runs !== undefined) {
    recordLoopRuns(ctx, step, replay.runs);
  }
}

//#endregion

/**
 * Executes a step within the interpreter, dispatching to the appropriate handler by step kind.
 *
 * @param step - The step to execute.
 * @param input - Input value passed to the step.
 * @param ctx - Execution context carrying state, tokens, and observability.
 * @returns The step's output value.
 * @throws `NoeticError` with kind `step_failed` if max depth is exceeded or an unknown step kind is encountered.
 * @throws `NoeticError` with kind `cancelled` if the context is aborted.
 */
export function execute<TContext = ContextData, I = unknown, O = unknown>(
  step: Step<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
): Promise<O> {
  // Only the outermost call on a root is marked; every step under it passes
  // straight through, adding no frame to deep recursion.
  if (ctx.parent !== null || runningRoots.has(ctx.id)) {
    const run = (): Promise<O> => executeStep(step, input, ctx);
    return ctx instanceof ContextImpl ? ctx.noteIfCut(run) : run();
  }
  if (ctx instanceof ContextImpl) {
    primeNamedHistory(ctx);
  }
  runningRoots.add(ctx.id);
  return executeStep(step, input, ctx).finally(() => {
    runningRoots.delete(ctx.id);
  });
}

/**
 * Root contexts some `execute()` call is running a step on, by id: a step runs
 * on a lane wrapping its context, which is a different object with the same id. A `harness.run`
 * made from inside one (a tool running a step on `toolCtx.ctx`) joins that
 * run rather than starting a new one, so it neither re-initializes the
 * context's layers nor, on finishing, closes what the outer run still uses.
 */
const runningRoots = new Set<string>();

/** True while an `execute()` call is running a step on this root context. */
export function isRootRunning(ctx: Context): boolean {
  return runningRoots.has(ctx.id);
}

async function executeStep<TContext, I, O>(
  step: Step<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
): Promise<O> {
  const context =
    (step.kind === 'callModel' || step.kind === 'decide' || step.kind === 'acp-agent') &&
    typeof step.context === 'string'
      ? step.context.trim()
      : undefined;
  if (context === undefined) {
    return runStep(step, input, ctx);
  }
  const impl = asContextImpl(frameworkCast<Context>(ctx));
  if (context === '' || !impl || !step.id) {
    throw new NoeticConfigError({
      code: 'WORKFLOW_VALIDATION_FAILED',
      message: `Step '${step.id}' cannot use a named context.`,
      hint: 'Use non-empty step and context names on an AgentHarness context.',
    });
  }
  impl.useScopedLayers(context);
  return impl.writeNamespace(context, () => runStep(step, input, ctx, context));
}

/**
 * The lane that `step` runs on. If an earlier release numbered some with its id, only its arguments
 * tell which of the calls there is this one, and it takes a while to have them.
 */
function enterLane<TContext, I, O>(
  step: Step<TContext, I, O>,
  input: I,
  {
    impl,
    frame,
    namespace,
  }: {
    impl: ContextImpl | null;
    frame: Parameters<ContextImpl['number']>[0];
    namespace: string | undefined;
  },
): ContextImpl | Promise<ContextImpl> | null {
  if (!impl || step.id.length === 0) {
    return null;
  }
  const dispatch = impl.number(frame);
  const enter = (call?: string): ContextImpl =>
    impl.enterStep(frame, step.kind, namespace, dispatch, call);
  const isCall = step.kind === 'invokeTool' || step.kind === 'call';
  if (!isCall || !impl.findsOlder(step.id, dispatch)) {
    return enter();
  }
  return callOf(step, input, impl.ledger).then((call) => {
    assertCanStart(step.id, impl);
    return enter(call);
  });
}

async function runStep<TContext, I, O>(
  step: Step<TContext, I, O>,
  input: I,
  ctx: Context<TContext>,
  namespace?: string,
): Promise<O> {
  const baseCtx = frameworkCast<Context>(ctx);
  // Under a graceful stop no new step starts: it waits here until the tree is cancelled.
  const drains = drainsOf(baseCtx);
  await drains?.hold(baseCtx);
  assertCanStart(step.id, baseCtx);
  countStep(baseCtx);
  const events = stepEvents(step, baseCtx);
  events.emit('step_started');

  /* Register the step as in flight, so a checkpoint records it in the frontier, and
   * run it on its own lane: a view of the context that carries this dispatch's path.
   * Steps this step dispatches hang under that path, so concurrent dispatches on one
   * context cannot interleave each other's paths. Steps with empty ids stay on the
   * caller's lane — they are not reattachable by id and add no path segment. */
  const impl = asContextImpl(baseCtx);
  assertCassetteId(step, impl);
  const frame = {
    stepId: step.id,
    input,
  };
  const entered = enterLane(step, input, {
    impl,
    frame,
    namespace,
  });
  const lane = entered instanceof Promise ? await entered : entered;
  const stepCtx = lane ? frameworkCast<Context<TContext>>(lane) : ctx;

  /* Resume: a previous run that completed this exact step replays its recorded
   * output instead of re-running it. `ledgerKey`/`ledger` are captured before
   * dispatch and reused by the record below. */
  // Before replay: a recorded entry may hold this step's custom items.
  allowCustomItems(step, stepCtx);
  const ledgerKey = resolveLedgerKey(step, input, stepCtx);
  const pinned = pinToSlot(lane, ledgerKey, step.kind);
  if (pinned) {
    await pinned.catch((error: unknown) => {
      lane?.leaveStep(frame);
      throw error;
    });
  }
  const record = openStepRecord(ledgerKey, impl, lane);
  const replay = replayFromLedger({
    record,
    step,
    stepCtx,
    broadcaster: events.broadcaster,
    agentName: events.agentName,
  });
  if (replay) {
    try {
      if (replay.restored.length) {
        await Promise.all(replay.restored);
      }
      if (lane) {
        replayAroundStep(lane);
      }
    } finally {
      lane?.leaveStep(frame);
    }
    assertNamedRunning(lane);
    publishReplay(step, baseCtx, replay);
    return replay.output;
  }

  // Parking needs to know which steps are in flight (spec 23 § Parked turns).
  const leaveParking = record.ledger?.parking.enter(lane?.currentDispatch()?.path);
  const receipt = new StepReceipt(record);
  try {
    const hooks = stepHooksOf(baseCtx);
    const hookStep = frameworkCast<Step>(step);
    const hookCtx = frameworkCast<Context>(stepCtx);
    let result: O;
    const cleanups = new RecordedCleanups();
    keepStepAnswers(lane, cleanups.add);
    let undo: (() => Promise<void>) | undefined;
    try {
      if (namespace !== undefined) {
        undo = await stageNamedStep(lane);
      }
      const before = hooks?.beforeStep;
      if (before) {
        await runStepHook(step.id, () => before(hookStep, hookCtx));
      }
      await beginEmitItems(step, input, stepCtx);
      const dispatch = () =>
        dispatchStepKind(step, input, {
          stepCtx,
          baseCtx,
          ledgerKey,
          invocationId: events.invocationId,
          onRecorded: cleanups.add,
          executeStep: (s, i, c) => execute(s, i, c),
        });
      result = await dispatchWithRetry({
        step,
        ctx: stepCtx,
        lane,
        dispatch,
        release: cleanups.releaseFailed,
      });
      lane?.assertNotParked();
      // Inside the try, so an item the schemas refuse fails the dispatch like any other
      // error; before the ledger record, so the entry holds the items and replays them.
      await emitStepItems(step, result, stepCtx);
      // The step completes only once afterStep returns: one that throws fails it, and
      // the step is not recorded, so a resume runs it again.
      const after = hooks?.afterStep;
      if (after) {
        const output = result;
        await runStepHook(step.id, () => after(hookStep, output, hookCtx));
      }
      if (namespace === undefined) {
        publishStepOutput(step, baseCtx, result);
      }
    } catch (error) {
      lane?.endAttempt();
      await cleanups.run(false, true, error);
      await undo?.();
      throw error;
    } finally {
      lane?.leaveStep(frame);
    }

    if (namespace === undefined) {
      events.emit('step_completed');
    }

    /* Record the completed step so a resumed run replays this output rather than
     * re-running the step. Only successes are recorded: a step that threw must run
     * again. */
    let stored = false;
    try {
      assertNamedRunning(lane);
      stored = await recordToLedger(record, {
        step,
        output: result,
        runs: step.kind === 'loop' ? loopRuns(baseCtx, step) : undefined,
      });
      receipt.accept();
    } catch (error) {
      if (!receipt.isWritten()) {
        await undo?.();
      }
      throw error;
    } finally {
      await cleanups.run(stored, false);
    }
    if (namespace !== undefined) {
      assertNamedRunning(lane);
      publishStepOutput(step, baseCtx, result);
      events.emit('step_completed');
    }

    /* Durability boundary (spec 23): snapshot after each completed step, so a crash
     * lands on a checkpoint that includes the item-log and layer-state mutations this
     * step produced. A no-op unless the harness has a CheckpointStore, and a failing
     * save is logged rather than thrown — durability must never fail a good step. */
    await baseCtx.checkpoint();

    return result;
  } finally {
    receipt.close();
    drains?.release(frameworkCast<Context>(stepCtx));
    leaveParking?.();
  }
}
